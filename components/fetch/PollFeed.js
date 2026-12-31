/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * PollFeed — the gateway's per-feed poll (docs/reader.md §9.4,
 * profiles/content-sync.md §2.1 and §3): conditional GET of the feed
 * (stored ETag/Last-Modified replayed; a 304 ends the poll), item
 * identity dedup (guid, falling back to the canonicalized link hash),
 * the lossless `<source:markdown>` body path with the §8.2 HTML
 * description fallback, pool registration of bodies, append-class item
 * records under `items/<slug>/`, the replace-class index slot
 * `slots/feed-<slug>.ndb` with a rev bump, and the dedup set
 * `state/dedup/<slug>.ndb`.
 *
 * Retention (profile §2.1): the default `read` policy keeps items
 * across the catch-up horizon (default 30 days); a `latest` policy with
 * `keep=N` prunes the retained log to the newest N before writing,
 * while dedup identities stay one sync-latency longer so a reappearing
 * entry is never re-delivered.
 */

import dns from "node:dns";
// @ts-check
import { Component, fail } from "@noflo/assembly";
import { parseFeed, parseTimestamp } from "../../lib/feedxml.js";
import { htmlToMarkdown } from "../../lib/htmlmd.js";
import {
  parseNdbBytes,
  parseNdbLines,
  serializeNdb,
  serializeNdbLines,
} from "../../lib/ndb.js";
import { NodeFs } from "../../lib/node-fs.js";
import { storePoolObject } from "../../lib/pool.js";
import { canonicalizeUrl, fnv1a64 } from "../NormalizeUrl.js";
import { refusedAddress } from "./GuardUrl.js";

/** Catch-up horizon in seconds (profile §2.1 default: 30 days). */
const CATCHUP_HORIZON_S = 30 * 24 * 3600;
const FETCH_TIMEOUT_MS = 30000;

/**
 * An injected HTTP transport: SSRF-guarded by the caller.
 *
 * @typedef {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: string, finalUrl?: string }>} HttpTransport
 */

/**
 * Read the retained dedup identities of a slot.
 *
 * @param {import("../../lib/fs-port.js").FsPort} fs
 * @param {string} slug
 * @returns {Set<string>}
 */
function readDedup(fs, slug) {
  const bytes = fs.read(`state/dedup/${slug}.ndb`);
  if (bytes === null) return new Set();
  const parsed = parseNdbLines(
    new TextDecoder().decode(bytes),
    "fetch/PollFeed",
  );
  /** @type {Set<string>} */
  const set = new Set();
  if (parsed.ok) {
    for (const record of parsed.value) {
      if (record.guid_hash) set.add(record.guid_hash);
    }
  }
  return set;
}

/**
 * Read the slot's retained item records.
 *
 * @param {import("../../lib/fs-port.js").FsPort} fs
 * @param {string} slug
 * @returns {{ cursor: number, items: Record<string, string>[] }}
 */
function readLog(fs, slug) {
  const items = [];
  for (const name of fs.listFiles(`items/${slug}`)) {
    const bytes = fs.read(`items/${slug}/${name}`);
    if (bytes === null) continue;
    const parsed = parseNdbBytes(bytes, "fetch/PollFeed");
    if (parsed.ok) items.push(parsed.value);
  }
  items.sort(
    (a, b) =>
      Number.parseInt(a.cursor ?? "0", 10) -
      Number.parseInt(b.cursor ?? "0", 10),
  );
  const last = items.length
    ? Number.parseInt(
        /** @type {Record<string, string>} */ (items[items.length - 1])
          .cursor ?? "0",
        10,
      )
    : 0;
  return { cursor: Number.isSafeInteger(last) ? last : 0, items };
}

/**
 * @param {{
 *   fs?: import("../../lib/fs-port.js").FsPort,
 *   transport?: HttpTransport,
 *   lookup?: (hostname: string) => Promise<string[]>,
 *   now?: () => number,
 * }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();
  /** @type {HttpTransport} */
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
  /** @type {(hostname: string) => Promise<string[]>} */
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

  class PollFeed extends Component {
    constructor() {
      super({
        description:
          "Poll one RSS/Atom feed: conditional GET, dedup, lossless Markdown path, pool and slot stores (reader.md §9.4)",
        icon: "rss",
        inPorts: {
          in: {
            datatype: "object",
            description:
              "Message carrying feed, slug, title; optional retention/keep",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "Poll status: slug, poll, new_count, head cursor, rev",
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
      // Operator-configured feeds still pass the SSRF address guard
      try {
        const parsed = new URL(feedUrl);
        if (!["http:", "https:"].includes(parsed.protocol)) {
          throw new Error(`url-unsafe: scheme ${parsed.protocol} refused`);
        }
        const records = await lookup(parsed.hostname);
        for (const record of /** @type {string[]} */ (records)) {
          // Injected lookups return plain address strings, matching
          // the GuardUrl resolver contract
          const address = typeof record === "string" ? record : String(record);
          const refused = refusedAddress(address);
          if (refused !== null) {
            throw new Error(
              `url-unsafe: ${parsed.hostname} resolves to ${address} (${refused})`,
            );
          }
        }
      } catch (err) {
        fail(msg, /** @type {Error} */ (err));
        output.sendDone(msg);
        return;
      }
      // Conditional first: the slot's header row carries the feed's
      // validators (line-record format, first record is the header)
      const slotPath = `slots/feed-${slug}.ndb`;
      const slotBytes = fs.read(slotPath);
      const slotRecords =
        slotBytes === null
          ? null
          : parseNdbLines(
              new TextDecoder().decode(slotBytes),
              "fetch/PollFeed",
            );
      const slotMeta =
        slotRecords?.ok && slotRecords.value.length
          ? slotRecords.value[0]
          : null;
      /** @type {Record<string, string>} */
      const headers = {
        Accept:
          "application/rss+xml, application/atom+xml, application/xml, text/xml",
      };
      if (slotMeta) {
        if (slotMeta.etag) headers["If-None-Match"] = slotMeta.etag;
        if (slotMeta.last_modified)
          headers["If-Modified-Since"] = slotMeta.last_modified;
      }
      /** @type {{ status: number, headers: Record<string, string>, body: string }} */
      let response;
      try {
        response = await transport(feedUrl, { headers });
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
      if (response.status === 304) {
        msg.poll = "unchanged";
        output.sendDone(msg);
        return;
      }
      if (response.status < 200 || response.status >= 300) {
        fail(
          msg,
          new Error(`fetch-failed: HTTP ${response.status} for feed ${slug}`),
        );
        output.sendDone(msg);
        return;
      }
      const feed = parseFeed(response.body);
      // Channel-level source:self deduplicates feeds reached under
      // multiple URLs (§9.4)
      const selfUrl = feed.selfUrl ? canonicalizeUrl(feed.selfUrl) : "";
      /** @type {Record<string, string>} */
      const slot = {
        slot: `feed-${slug}`,
        title: typeof msg.title === "string" ? msg.title : feed.title,
        feed: selfUrl || feedUrl,
        retention: msg.retention === "latest" ? "latest" : "read",
        keep:
          msg.retention === "latest" && Number.isSafeInteger(msg.keep)
            ? String(msg.keep)
            : "5",
        rev: String(
          (slotMeta ? Number.parseInt(slotMeta.rev ?? "0", 10) : 0) + 1,
        ),
        etag: response.headers.etag ?? "",
        last_modified: response.headers["last-modified"] ?? "",
        updated: String(now()),
      };

      const dedup = readDedup(fs, slug);
      const log = readLog(fs, slug);
      const horizon = now() - CATCHUP_HORIZON_S;
      /** @type {typeof feed.items} */
      const fresh = [];
      for (const item of feed.items) {
        const identity = item.guid || item.linkFull || item.link;
        if (!identity) continue;
        const guidHash = fnv1a64(identity);
        if (dedup.has(guidHash)) continue;
        dedup.add(guidHash);
        fresh.push(
          /** @type {typeof item & { guidHash: string }} */ ({
            ...item,
            guidHash,
          }),
        );
      }

      // Bodies: the lossless source:markdown path, else the §8.2
      // conversion of the description; empty results leave an
      // index-only item (§3.1: bodies sync on demand)
      const cursorStart = log.cursor;
      /** @type {Record<string, string>[]} */
      const newItems = [];
      let cursor = cursorStart;
      for (const [index, item] of fresh.entries()) {
        cursor += 1;
        const linkForId = item.linkFull || item.link;
        const url = linkForId ? canonicalizeUrl(linkForId) : "";
        const urlHash = url ? fnv1a64(url) : "";
        let body = item.markdownBody;
        if (!body && item.descriptionHtml) {
          body = htmlToMarkdown(item.descriptionHtml);
        }
        if (body?.trim() && urlHash) {
          const stored = storePoolObject(fs, {
            url_hash: urlHash,
            url,
            source_url: item.link || url,
            body,
            kind: "article",
          });
          if (!stored.ok) {
            fail(msg, new Error(stored.reason));
            output.sendDone(msg);
            return;
          }
        }
        const freshItem = /** @type {typeof item & { guidHash: string }} */ (
          item
        );
        // Line-record grammar: only present keys serialize, so empty
        // url_hash (guid-only items) and title (untitled items) stay
        // absent instead of rejecting the whole slot
        const itemTitle = item.title.replace(/\s+/g, " ").trim();
        const itemAuthor = item.author.replace(/\s+/g, " ").trim();
        newItems.push({
          cursor: String(cursor),
          guid_hash: freshItem.guidHash,
          ...(urlHash ? { url_hash: urlHash } : {}),
          ...(itemTitle ? { title: itemTitle } : {}),
          ...(itemAuthor ? { author: itemAuthor } : {}),
          published: String(item.published || parseTimestamp("") || 0),
        });
        if (
          msg.retention === "latest" &&
          newItems.length >= Number(slot.keep)
        ) {
          // The rolling window prunes before writing (§2.1); later
          // fresh items are identity-deduped but not logged
          fresh.splice(index + 1);
          break;
        }
      }

      // Retained log: horizon-pruned old items + the new ones
      const retained = log.items.filter(
        (item) =>
          slot.retention === "latest" ||
          !(
            Number.parseInt(item.published ?? "0", 10) &&
            Number.parseInt(item.published, 10) < horizon
          ),
      );
      const allItems = [...retained, ...newItems];
      for (const [index, item] of allItems.entries()) {
        fs.write(
          `items/${slug}/${String(index + 1).padStart(8, "0")}.ndb`,
          new TextEncoder().encode(
            /** @type {{ value: string }} */ (
              serializeNdb(item, "fetch/PollFeed")
            ).value,
          ),
        );
      }
      const dedupText = serializeNdbLines(
        [...dedup].map((guidHash) => ({ guid_hash: guidHash })),
        "fetch/PollFeed",
      );
      if (!dedupText.ok) {
        fail(msg, new Error(dedupText.reason));
        output.sendDone(msg);
        return;
      }
      fs.write(
        `state/dedup/${slug}.ndb`,
        new TextEncoder().encode(dedupText.value),
      );
      // The replace-class index: header row + one row per item. Only
      // present keys serialize — absent validators stay absent
      const slotClean = /** @type {Record<string, string>} */ ({});
      for (const [key, value] of Object.entries(slot)) {
        if (value !== "") slotClean[key] = value;
      }
      const indexText = serializeNdbLines(
        [slotClean, ...allItems],
        "fetch/PollFeed",
      );
      if (!indexText.ok) {
        fail(msg, new Error(indexText.reason));
        output.sendDone(msg);
        return;
      }
      fs.write(slotPath, new TextEncoder().encode(indexText.value));
      msg.poll = "ok";
      msg.new_count = newItems.length;
      msg.head = cursor;
      msg.rev = Number(slot.rev);
      output.sendDone(msg);
    }
  }

  return new PollFeed();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
