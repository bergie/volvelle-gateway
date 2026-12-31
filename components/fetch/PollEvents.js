/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * PollEvents — the gateway-proactive hazard/meteo event poller
 * (docs/reader.md §9.5): drains `notes/events.opml`, polls each RSS
 * source, and reduces items into ttl-class event records in the
 * replace-class `events-<slug>` slot (profiles/content-sync.md §4.1
 * event blocks). Severity follows the GDACS alert levels —
 * red/orange ride the flash grade, green the priority grade
 * (content-sync §5) — with a description fallback. Expired events
 * prune before the slot rebuild; an unchanged feed keeps its
 * revision, so delivery stays quiet.
 *
 * Event identity: the GDACS event type + id when present, else the
 * FNV-1a hash of the guid/link. `expires_at` follows `gdacs:todate`
 * when present, else publication + 7 days, capped at 7 days (§5).
 */

// @ts-check
import dns from "node:dns";
import { Component, fail } from "@noflo/assembly";
import { parseTimestamp, tagText } from "../../lib/feedxml.js";
import { decodeEntities } from "../../lib/htmlmd.js";
import { parseNdbLines, serializeNdbLines } from "../../lib/ndb.js";
import { NodeFs } from "../../lib/node-fs.js";
import { refusedAddress } from "./GuardUrl.js";

const FETCH_TIMEOUT_MS = 30000;

/** The event age cap (content-sync §5: expires_at capped at 7 days). */
export const EVENT_MAX_AGE_S = 7 * 24 * 3600;

/** Severity ranks for the slot header (red beats orange beats green). */
const SEVERITY_RANK = { green: 0, orange: 1, red: 2 };

/**
 * @param {{
 *   fs?: import("../../lib/fs-port.js").FsPort,
 *   transport?: (url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: string }>,
 *   lookup?: (hostname: string) => Promise<string[]>,
 *   now?: () => number,
 * }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();
  const transport =
    env.transport ??
    (async (url, options) => {
      const response = await fetch(url, {
        headers: options.headers,
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      /** @type {Record<string, string>} */
      const headers = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return { status: response.status, headers, body: await response.text() };
    });
  const lookup =
    env.lookup ??
    (async (hostname) => {
      const records = await dns.promises.lookup(hostname, {
        all: true,
        verbatim: true,
      });
      return records.map((record) => record.address);
    });
  const now = env.now ?? (() => Math.floor(Date.now() / 1000));

  class PollEvents extends Component {
    constructor() {
      super({
        description:
          "Poll one hazard/meteo source into an events-<slug> slot (reader.md §9.5, content-sync §4.1)",
        icon: "warning",
        inPorts: {
          in: {
            datatype: "object",
            description: "Message carrying feed, slug, title",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "Poll status: slug, poll, event_count, severity, rev",
          },
        },
        validates: { feed: "str", slug: "str" },
      });
    }

    /**
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {{ sendDone(map?: Record<string, unknown>): void }} output
     */
    async relay(msg, output) {
      const slug = /** @type {string} */ (msg.slug);
      const feedUrl = /** @type {string} */ (msg.feed);
      // Operator-configured sources still pass the SSRF address guard
      try {
        const parsed = new URL(feedUrl);
        if (!["http:", "https:"].includes(parsed.protocol)) {
          throw new Error(`url-unsafe: scheme ${parsed.protocol} refused`);
        }
        const records = await lookup(parsed.hostname);
        for (const record of records) {
          const refused = refusedAddress(record);
          if (refused !== null) {
            throw new Error(
              `url-unsafe: ${parsed.hostname} resolves to ${record} (${refused})`,
            );
          }
        }
      } catch (err) {
        fail(msg, /** @type {Error} */ (err));
        output.sendDone(msg);
        return;
      }
      /** @type {{ status: number, headers: Record<string, string>, body: string }} */
      let response;
      try {
        response = await transport(feedUrl, {
          headers: { Accept: "application/rss+xml, application/xml, text/xml" },
        });
      } catch (err) {
        fail(
          msg,
          new Error(
            `fetch-failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        output.sendDone(msg);
        return;
      }
      if (response.status < 200 || response.status >= 300) {
        fail(
          msg,
          new Error(`fetch-failed: HTTP ${response.status} for events ${slug}`),
        );
        output.sendDone(msg);
        return;
      }
      const nowS = now();
      /** @type {Record<string, string>[]} */
      const rows = [];
      let severityRank = SEVERITY_RANK.green;
      for (const match of response.body.matchAll(
        /<item\b[^>]*>([\s\S]*?)<\/item>/gi,
      )) {
        const body = match[1];
        const title = decodeEntities(tagText(body, "title"))
          .replace(/\s+/g, " ")
          .trim();
        const link = decodeEntities(tagText(body, "link")).trim();
        const guid = decodeEntities(tagText(body, "guid")).trim();
        const published = parseTimestamp(
          tagText(body, "pubdate") || tagText(body, "dc:date"),
        );
        const alertLevel = decodeEntities(tagText(body, "gdacs:alertlevel"))
          .trim()
          .toLowerCase();
        const description = decodeEntities(tagText(body, "description"));
        const severity = normalizeSeverity(
          alertLevel || severityFromDescription(description),
        );
        const eventId = decodeEntities(tagText(body, "gdacs:eventid")).trim();
        const eventType = decodeEntities(
          tagText(body, "gdacs:eventtype"),
        ).trim();
        const identity = eventId
          ? `${eventType ? `${eventType.toLowerCase()}-` : ""}${eventId}`
          : guid || link || title;
        if (!identity) continue;
        const toDate = parseTimestamp(tagText(body, "gdacs:todate"));
        const publishedS = published || nowS;
        const expires = Math.min(
          toDate > 0 ? toDate : publishedS + EVENT_MAX_AGE_S,
          nowS + EVENT_MAX_AGE_S,
        );
        // Expired events prune before the slot rebuild (content-sync §4.1)
        if (expires <= nowS) continue;
        severityRank = Math.max(severityRank, SEVERITY_RANK[severity]);
        rows.push({
          event_id: identity,
          severity,
          ...(title ? { title } : {}),
          ...(link ? { url: link } : {}),
          published: String(publishedS),
          expires_at: String(expires),
        });
      }
      const severityWord =
        severityRank >= SEVERITY_RANK.red
          ? "red"
          : severityRank >= SEVERITY_RANK.orange
            ? "orange"
            : "green";
      const slotPath = `slots/events-${slug}.ndb`;
      const slotBytes = fs.read(slotPath);
      const prevRecords = slotBytes
        ? parseNdbLines(new TextDecoder().decode(slotBytes), "fetch/PollEvents")
        : null;
      const prevHeader =
        prevRecords?.ok && prevRecords.value.length
          ? prevRecords.value[0]
          : null;
      const header = {
        slot: `events-${slug}`,
        rev: String(
          (prevHeader ? Number.parseInt(prevHeader.rev ?? "0", 10) : 0) + 1,
        ),
        severity: severityWord,
        updated: String(nowS),
      };
      const slotText = serializeNdbLines([header, ...rows], "fetch/PollEvents");
      if (!slotText.ok) {
        fail(msg, new Error(slotText.reason));
        output.sendDone(msg);
        return;
      }
      // An unchanged rebuild keeps the revision, so delivery stays quiet
      const rowsText = serializeNdbLines(rows, "fetch/PollEvents");
      const prevRowsText =
        prevRecords?.ok && prevRecords.value.length > 1
          ? serializeNdbLines(prevRecords.value.slice(1), "fetch/PollEvents")
          : null;
      if (
        prevRowsText?.ok &&
        rowsText.ok &&
        prevRowsText.value === rowsText.value
      ) {
        msg.poll = "unchanged";
        msg.rev = Number(header.rev) - 1;
        msg.severity = severityWord;
        output.sendDone(msg);
        return;
      }
      fs.write(slotPath, new TextEncoder().encode(slotText.value));
      msg.poll = "ok";
      msg.event_count = rows.length;
      msg.severity = severityWord;
      msg.rev = Number(header.rev);
      output.sendDone(msg);
    }
  }

  return new PollEvents();
}

/**
 * Normalize one severity token to the GDACS vocabulary.
 *
 * @param {string} token
 * @returns {"green" | "orange" | "red"}
 */
function normalizeSeverity(token) {
  const lower = token.toLowerCase();
  if (lower.startsWith("red")) return "red";
  if (lower.startsWith("orange")) return "orange";
  return "green";
}

/**
 * The description fallback: scan for an alert-level word when the
 * feed carries no gdacs:alertlevel field.
 *
 * @param {string} description
 * @returns {string}
 */
function severityFromDescription(description) {
  const match = /alert\s*level[:\s]*\b(red|orange|green)\b/i.exec(description);
  return match ? match[1] : "";
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
