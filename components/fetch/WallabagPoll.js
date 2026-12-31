/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * WallabagPoll — one-way sync of a wallabag account (docs/reader.md §9:
 * gateway-proactive ingest). The poller authenticates with the OAuth2
 * password grant (the token caches in state/wallabag-<slug>.ndb until
 * shortly before expiry, and re-authenticates once on a 401), lists the
 * entries changed since the slot cursor (GET /api/entries.json with
 * sort=updated&order=asc&updatedSince=<iso>; the first, cursor-less
 * poll takes the newest `initial` entries instead of backfilling the
 * whole archive), and ingests each surviving entry content-first:
 *
 * The wallabag-stored HTML (captured through the instance's own browser
 * plugin, often behind walls the gateway could never fetch
 * mechanically) converts through the §8.2 HTML-to-Markdown rules and
 * lands in the pool directly. No fetch of the entry URL happens on
 * this path, and the §9.3.1 quality gate does not apply: wallabag
 * already captured the page with a real browser session, so gating its
 * content would wrongly reject paywalled-but-readable captures.
 *
 * Entries without stored content fall back to the standard fetch
 * pipeline: they are emitted on the `defer` port and enter
 * fetch-intake through its INJECT export (GuardUrl, conditional fetch,
 * gate, conversion) like a device job. They carry origin_node
 * "gateway", which marks them gateway-proactive: Completion never
 * publishes a completion notification for them (reader.md §9.2).
 *
 * The dedup identity is fnv1a64("<id>:<sha256(content)>"), so an entry
 * whose content appears only later (saved empty, refetched by the
 * plugin afterwards) re-ingests with a pool revision bump instead of
 * being skipped forever. Store shapes mirror fetch/PollFeed: the
 * replace-class index slot slots/wallabag-<slug>.ndb, append-class item
 * records items/wallabag-<slug>/, and the dedup set
 * state/dedup/wallabag-<slug>.ndb. No catch-up horizon prunes the log:
 * a wallabag account is an archive, not a stream; the profile's
 * per-batch catch-up cap still bounds device delivery.
 */

// @ts-check

import { createHash } from "node:crypto";
import { Component, fail } from "@noflo/assembly";
import { parseTimestamp } from "../../lib/feedxml.js";
import { htmlToMarkdown } from "../../lib/htmlmd.js";
import {
  parseNdb,
  parseNdbBytes,
  parseNdbLines,
  serializeNdb,
  serializeNdbLines,
} from "../../lib/ndb.js";
import { NodeFs } from "../../lib/node-fs.js";
import { storePoolObject } from "../../lib/pool.js";
import { canonicalizeUrl, fnv1a64 } from "../NormalizeUrl.js";

const FETCH_TIMEOUT_MS = 30000;
/** Wallabag API page size (the server clamps above this anyway). */
const PER_PAGE = 30;
/** Hard bound on pages per poll so a huge archive cannot loop forever. */
const MAX_PAGES = 100;
/** Entries ingested from a first, cursor-less poll. */
const DEFAULT_INITIAL = 50;

/**
 * An injected HTTP transport. The base URL is operator-provisioned
 * configuration (not remote data), so no SSRF guard applies here;
 * entry URLs from API responses are never fetched by this component.
 *
 * @typedef {(url: string, options: {
 *   headers: Record<string, string>,
 *   method?: string,
 *   body?: string,
 * }) => Promise<{ status: number, headers: Record<string, string>, body: string }>} HttpTransport
 */

/** An API response status worth retrying with a fresh token. */
class ApiError extends Error {
  /**
   * @param {number} status
   */
  constructor(status) {
    super(`wallabag-api: HTTP ${status}`);
    this.status = status;
  }
}

/**
 * OAuth2 password grant against the instance's token endpoint.
 *
 * @param {HttpTransport} transport
 * @param {string} base
 * @param {Record<string, string>} credentials
 * @param {number} nowS current epoch seconds
 * @returns {Promise<{ token: string, expires_at: number }>}
 */
async function authorize(transport, base, credentials, nowS) {
  const response = await transport(`${base}/oauth/v2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "password",
      ...credentials,
    }).toString(),
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(
      `wallabag-auth: HTTP ${response.status} from ${base}/oauth/v2/token`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    throw new Error("wallabag-auth: token response is not JSON");
  }
  if (typeof parsed.access_token !== "string" || parsed.access_token === "") {
    throw new Error("wallabag-auth: no access_token in response");
  }
  const expiresIn = Number(parsed.expires_in);
  return {
    token: parsed.access_token,
    expires_at:
      nowS + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600),
  };
}

/**
 * List the account's entries, oldest-change-first when a cursor
 * exists, newest-first on the initial backfill. Throws ApiError(401)
 * when the access token went stale.
 *
 * @param {HttpTransport} transport
 * @param {string} base
 * @param {string} token
 * @param {string} cursor ISO8601 updatedSince value, "" on first poll
 * @param {number} maxItems bound for the cursor-less initial poll
 * @returns {Promise<Record<string, any>[]>}
 */
async function listEntries(transport, base, token, cursor, maxItems) {
  const params = new URLSearchParams({
    per_page: String(PER_PAGE),
    sort: "updated",
    order: cursor ? "asc" : "desc",
  });
  if (cursor) params.set("updatedSince", cursor);
  /** @type {Record<string, any>[]} */
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    params.set("page", String(page));
    const response = await transport(
      `${base}/api/entries.json?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    if (response.status === 401) throw new ApiError(401);
    if (response.status < 200 || response.status >= 300) {
      throw new ApiError(response.status);
    }
    let data;
    try {
      data = JSON.parse(response.body);
    } catch {
      throw new Error("wallabag-api: entries response is not JSON");
    }
    const pageItems =
      data?._embedded?.items ?? (Array.isArray(data) ? data : []);
    for (const item of pageItems) {
      if (item && typeof item === "object") {
        items.push(/** @type {Record<string, any>} */ (item));
      }
    }
    if (!cursor && items.length >= maxItems) break;
    const pages = Number(data?.pages ?? 1);
    if (!Number.isFinite(pages) || page >= pages) break;
  }
  if (!cursor && items.length > maxItems) items.length = maxItems;
  return items;
}

/**
 * Read the retained dedup identities of a wallabag slot.
 *
 * @param {import("../../lib/fs-port.js").FsPort} fs
 * @param {string} slug
 * @returns {Set<string>}
 */
function readDedup(fs, slug) {
  const bytes = fs.read(`state/dedup/wallabag-${slug}.ndb`);
  if (bytes === null) return new Set();
  const parsed = parseNdbLines(
    new TextDecoder().decode(bytes),
    "fetch/WallabagPoll",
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
 * Read the slot's retained item records and the head cursor.
 *
 * @param {import("../../lib/fs-port.js").FsPort} fs
 * @param {string} slug
 * @returns {{ cursor: number, items: Record<string, string>[] }}
 */
function readLog(fs, slug) {
  const items = [];
  for (const name of fs.listFiles(`items/wallabag-${slug}`)) {
    const bytes = fs.read(`items/wallabag-${slug}/${name}`);
    if (bytes === null) continue;
    const parsed = parseNdbBytes(bytes, "fetch/WallabagPoll");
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
        method: options.method ?? "GET",
        headers: options.headers,
        ...(options.body ? { body: options.body } : {}),
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      /** @type {Record<string, string>} */
      const headers = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return { status: response.status, headers, body: await response.text() };
    });
  const now = env.now ?? (() => Math.floor(Date.now() / 1000));

  class WallabagPoll extends Component {
    constructor() {
      super({
        description:
          "One-way wallabag sync: OAuth2, updatedSince listing, content-first ingest (plugin-captured HTML to Markdown), deferring contentless entries to the fetch pipeline",
        icon: "cloud-download",
        inPorts: {
          in: {
            datatype: "object",
            description:
              "Account: slug, base, client_id, client_secret, username, password; optional initial backfill count",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description:
              "Poll status: slug, poll, new_count, deferred_count, head, rev",
          },
          defer: {
            datatype: "object",
            description:
              "Contentless entries for fetch-intake's INJECT export: url, kind, origin_node gateway",
          },
        },
        validates: {
          slug: "str",
          base: "str",
          client_id: "str",
          client_secret: "str",
          username: "str",
          password: "str",
        },
      });
    }

    /**
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {{ send(map?: Record<string, unknown>): void, sendDone(map?: Record<string, unknown>): void }} output
     */
    async relay(msg, output) {
      const slug = /** @type {string} */ (msg.slug);
      const base = /** @type {string} */ (msg.base).replace(/\/+$/, "");
      // Operator-provisioned instance URL: scheme-guarded like every
      // configured upstream (PollFeed's feed-URL guard)
      try {
        const parsed = new URL(base);
        if (!["http:", "https:"].includes(parsed.protocol)) {
          throw new Error(`url-unsafe: scheme ${parsed.protocol} refused`);
        }
      } catch (err) {
        fail(msg, /** @type {Error} */ (err));
        output.sendDone({ out: msg });
        return;
      }
      const credentials = {
        client_id: /** @type {string} */ (msg.client_id),
        client_secret: /** @type {string} */ (msg.client_secret),
        username: /** @type {string} */ (msg.username),
        password: /** @type {string} */ (msg.password),
      };
      const initial =
        Number.isSafeInteger(msg.initial) && msg.initial > 0
          ? msg.initial
          : DEFAULT_INITIAL;

      // Conditional first: the slot's header row carries the wallabag
      // cursor (ISO8601 updatedSince value); absent on the first poll
      const slotPath = `slots/wallabag-${slug}.ndb`;
      const slotBytes = fs.read(slotPath);
      const slotRecords =
        slotBytes === null
          ? null
          : parseNdbLines(
              new TextDecoder().decode(slotBytes),
              "fetch/WallabagPoll",
            );
      const slotMeta =
        slotRecords?.ok && slotRecords.value.length
          ? slotRecords.value[0]
          : null;
      const sinceCursor = slotMeta?.cursor ?? "";

      // Token cache: reused until 60 s before expiry, then re-granted
      const statePath = `state/wallabag-${slug}.ndb`;
      const stateBytes = fs.read(statePath);
      const state =
        stateBytes === null
          ? null
          : parseNdb(
              new TextDecoder().decode(stateBytes),
              "fetch/WallabagPoll",
            );
      let token =
        state?.ok && typeof state.value.token === "string"
          ? state.value.token
          : "";
      const expiresAt = state?.ok
        ? Number.parseInt(state.value.expires_at ?? "0", 10)
        : 0;
      if (
        token === "" ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt - 60 <= now()
      ) {
        token = "";
      }

      /** @returns {Promise<string>} a valid access token */
      const ensureToken = async () => {
        if (token) return token;
        const fresh = await authorize(transport, base, credentials, now());
        token = fresh.token;
        const serialized = serializeNdb(
          { token: fresh.token, expires_at: String(fresh.expires_at) },
          "fetch/WallabagPoll",
        );
        if (!serialized.ok) throw new Error(serialized.reason);
        fs.write(statePath, new TextEncoder().encode(serialized.value));
        return fresh.token;
      };

      /** @type {Record<string, any>[]} */
      let entries;
      try {
        try {
          entries = await listEntries(
            transport,
            base,
            await ensureToken(),
            sinceCursor,
            initial,
          );
        } catch (err) {
          // A 401 mid-list means the cached token went stale or was
          // revoked: re-authenticate once and retry the whole list
          if (!(err instanceof ApiError) || err.status !== 401) throw err;
          token = "";
          entries = await listEntries(
            transport,
            base,
            await ensureToken(),
            sinceCursor,
            initial,
          );
        }
      } catch (err) {
        fail(msg, /** @type {Error} */ (err));
        output.sendDone({ out: msg });
        return;
      }

      const dedup = readDedup(fs, slug);
      const log = readLog(fs, slug);
      let cursor = log.cursor;
      /** @type {Record<string, string>[]} */
      const newItems = [];
      /** @type {Record<string, unknown>[]} */
      const deferred = [];
      let maxUpdatedEpoch = 0;
      for (const entry of entries) {
        const id =
          typeof entry.id === "number" || typeof entry.id === "string"
            ? String(entry.id)
            : "";
        const rawUrl = typeof entry.url === "string" ? entry.url : "";
        if (id === "" || rawUrl === "") continue;
        const content = typeof entry.content === "string" ? entry.content : "";
        // Identity covers the content bytes: a refetch that fills in
        // previously-empty content re-ingests (pool rev bump) instead
        // of being deduped away
        const identity = fnv1a64(
          `${id}:${createHash("sha256").update(content, "utf8").digest("hex")}`,
        );
        if (dedup.has(identity)) continue;
        dedup.add(identity);
        let canonical = "";
        try {
          canonical = canonicalizeUrl(rawUrl);
        } catch {
          canonical = "";
        }
        const urlHash = canonical === "" ? "" : fnv1a64(canonical);
        const updatedEpoch =
          parseTimestamp(
            typeof entry.updated_at === "string" ? entry.updated_at : "",
          ) ||
          parseTimestamp(
            typeof entry.created_at === "string" ? entry.created_at : "",
          );
        if (updatedEpoch > maxUpdatedEpoch) maxUpdatedEpoch = updatedEpoch;

        // Content-first ingest: the plugin-captured HTML converts and
        // lands in the pool directly. No fetch, no quality gate.
        const markdown = content.trim() !== "" ? htmlToMarkdown(content) : "";
        if (markdown.trim() !== "" && urlHash !== "") {
          const stored = storePoolObject(fs, {
            url_hash: urlHash,
            url: canonical,
            source_url: rawUrl,
            fetched_url: `${base}/api/entries/${id}`,
            body: markdown,
            kind: "article",
          });
          if (!stored.ok) {
            fail(msg, new Error(stored.reason));
            output.sendDone({ out: msg });
            return;
          }
        } else {
          // Contentless: defer to the fetch-intake line through its
          // INJECT export. Gateway-proactive (§9.2): no completion
          // notification is ever published for this URL.
          deferred.push({
            errors: [],
            url: rawUrl,
            kind: "article",
            origin_node: "gateway",
            origin: `wallabag-${slug}`,
            wallabag_id: id,
            created_at:
              typeof entry.created_at === "string" ? entry.created_at : "",
          });
        }

        // Line-record grammar: only present keys serialize, so empty
        // url_hash (unparseable URLs) and title (untitled entries)
        // stay absent instead of rejecting the whole slot
        cursor += 1;
        const title =
          typeof entry.title === "string"
            ? entry.title.replace(/\s+/g, " ").trim()
            : "";
        newItems.push({
          cursor: String(cursor),
          guid_hash: identity,
          ...(urlHash !== "" ? { url_hash: urlHash } : {}),
          ...(title !== "" ? { title } : {}),
          published: String(
            parseTimestamp(
              typeof entry.published_at === "string" ? entry.published_at : "",
            ) || updatedEpoch,
          ),
        });
      }

      if (newItems.length > 0) {
        const allItems = [...log.items, ...newItems];
        for (const [index, item] of allItems.entries()) {
          fs.write(
            `items/wallabag-${slug}/${String(index + 1).padStart(8, "0")}.ndb`,
            new TextEncoder().encode(
              /** @type {{ value: string }} */ (
                serializeNdb(item, "fetch/WallabagPoll")
              ).value,
            ),
          );
        }
        const dedupText = serializeNdbLines(
          [...dedup].map((guidHash) => ({ guid_hash: guidHash })),
          "fetch/WallabagPoll",
        );
        if (!dedupText.ok) {
          fail(msg, new Error(dedupText.reason));
          output.sendDone({ out: msg });
          return;
        }
        fs.write(
          `state/dedup/wallabag-${slug}.ndb`,
          new TextEncoder().encode(dedupText.value),
        );
        // The replace-class index: header row + one row per item. The
        // cursor (ISO8601) drives the next poll's updatedSince; when
        // no entry carried a parseable timestamp the key stays absent
        // and the next poll repeats the bounded initial backfill
        const host = (() => {
          try {
            return new URL(base).host;
          } catch {
            return base;
          }
        })();
        /** @type {Record<string, string>} */
        const slot = {
          slot: `wallabag-${slug}`,
          title: typeof msg.title === "string" ? msg.title : host,
          base,
          rev: String(
            (slotMeta ? Number.parseInt(slotMeta.rev ?? "0", 10) : 0) + 1,
          ),
          updated: String(now()),
          ...(maxUpdatedEpoch > 0
            ? {
                cursor: new Date(maxUpdatedEpoch * 1000).toISOString(),
              }
            : {}),
        };
        /** @type {Record<string, string>} */
        const slotClean = {};
        for (const [key, value] of Object.entries(slot)) {
          if (value !== "") slotClean[key] = value;
        }
        const indexText = serializeNdbLines(
          [slotClean, ...allItems],
          "fetch/WallabagPoll",
        );
        if (!indexText.ok) {
          fail(msg, new Error(indexText.reason));
          output.sendDone({ out: msg });
          return;
        }
        fs.write(slotPath, new TextEncoder().encode(indexText.value));
      }

      // Deferred entries first, then the status: downstream intake
      // processing is free to overtake the status message
      for (const entry of deferred) {
        output.send({ defer: entry });
      }
      msg.poll = newItems.length > 0 ? "ok" : "unchanged";
      msg.new_count = newItems.length;
      msg.deferred_count = deferred.length;
      msg.head = cursor;
      msg.rev =
        (slotMeta ? Number.parseInt(slotMeta.rev ?? "0", 10) : 0) +
        (newItems.length > 0 ? 1 : 0);
      output.sendDone({ out: msg });
    }
  }

  return new WallabagPoll();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
