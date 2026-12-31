/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * WaybackFetch — the Stage 3 archive fallback (docs/reader.md §9.3):
 * when the direct fetch died on a DNS/connection failure or a 404/410,
 * query the Wayback CDX API for the closest 200 snapshot, fetch the raw
 * `id_` HTML, prefer a live alternate Markdown copy from the snapshot
 * head (§3.3), and hand the recovered body back through the §9.3.1
 * gate, conversion, and pool path. A snapshot miss leaves the original
 * failure untouched for fetch/Completion.
 *
 * The hook is processMessage (not relay) on purpose: the recovered
 * message carries errors from Stage 1, which the assembly validation
 * gate skips in relay.
 */

// @ts-check
import dns from "node:dns";
import { Component } from "@noflo/assembly";

import { refusedAddress } from "./GuardUrl.js";
import { findAlternateMarkdown } from "./HttpFetch.js";

/** The BonBon negotiation header for the live alternate copy (§3.3). */
const ACCEPT = "text/markdown, text/x-opml";

/** The archive fetch timeout (reader.md §9.3 Stage 3: 60 s). */
const ARCHIVE_TIMEOUT_MS = 60000;

/** The CDX API and the raw `id_` snapshot base (§9.3 Stage 3). */
const CDX_ENDPOINT = "https://web.archive.org/cdx/search/cdx";

/**
 * @typedef {Object} ArchiveResponse
 * @property {number} status
 * @property {Record<string, string>} headers lowercase header names
 * @property {string} body
 */

/**
 * @typedef {(url: string, options?: { headers?: Record<string, string> }) => Promise<ArchiveResponse>} ArchiveTransport
 */

/**
 * @param {{ transport?: ArchiveTransport, lookup?: (hostname: string) => Promise<string[]> }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {ArchiveTransport} */
  const transport =
    env.transport ??
    (async (url, options) => {
      const response = await fetch(url, {
        headers: options?.headers ?? {},
        signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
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

  class WaybackFetch extends Component {
    constructor() {
      super({
        description:
          "Stage 3 Wayback CDX fallback for dead direct fetches (reader.md §9.3)",
        icon: "history",
        inPorts: {
          in: {
            datatype: "object",
            description: "Assembly message with the Stage 1 outcome or failure",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description:
              "The message, recovered from the archive when a snapshot exists",
          },
        },
      });
    }

    /**
     * Decide whether the archive fallback applies: transport failures
     * (fetch-failed) and 404/410 gate failures retry; challenges,
     * paywalls, SSRF refusals, and healthy fetches do not.
     *
     * @param {Record<string, any>} msg
     * @returns {boolean}
     */
    #shouldAttempt(msg) {
      if (typeof msg.url !== "string" || msg.url === "") return false;
      if (msg.not_modified) return false;
      const failures = /** @type {unknown[] | undefined} */ (msg.errors);
      if (Array.isArray(failures) && failures.length > 0) {
        const first =
          failures[0] instanceof Error
            ? failures[0].message
            : String(failures[0]);
        // A refused address or scheme never goes to the archive
        return first.startsWith("fetch-failed:");
      }
      if (msg.gate === "failed") {
        return /^HTTP (404|410)\b/.test(String(msg.gate_reason ?? ""));
      }
      return false;
    }

    /**
     * @param {{ hasData(port: string): boolean, getData(port: string): any }} input
     * @param {{ done(): void, send(map?: Record<string, unknown>): void, sendDone(map?: Record<string, unknown>): void }} output
     */
    async processMessage(input, output) {
      if (!input.hasData("in")) return;
      const msg = input.getData("in");
      if (!this.#shouldAttempt(msg)) {
        output.sendDone(msg);
        return;
      }
      await this.#fallback(msg, output);
    }

    /**
     * @param {Record<string, any>} msg
     * @param {{ sendDone(map?: Record<string, unknown>): void }} output
     * @returns {Promise<void>}
     */
    async #fallback(msg, output) {
      const snapshot = await this.#findSnapshot(
        /** @type {string} */ (msg.url),
        typeof msg.from_date === "string" ? msg.from_date : "",
      ).catch(() => null);
      if (!snapshot) {
        output.sendDone(msg);
        return;
      }
      const rawUrl = `https://web.archive.org/web/${snapshot.timestamp}id_/${snapshot.original}`;
      /** @type {ArchiveResponse} */
      let response;
      try {
        response = await transport(rawUrl, { headers: {} });
      } catch {
        output.sendDone(msg);
        return;
      }
      if (response.status !== 200) {
        output.sendDone(msg);
        return;
      }
      const contentType = (
        response.headers["content-type"] ?? ""
      ).toLowerCase();
      // §3.3: a live alternate Markdown copy from the snapshot head wins
      if (contentType.includes("html")) {
        const alternate = findAlternateMarkdown(response.body);
        // §3.3: the copy lives on the original site, so the href
        // resolves against the archived original URL, not the
        // web.archive.org wrapper
        let mdUrl = "";
        if (alternate) {
          try {
            mdUrl = new URL(alternate, snapshot.original).toString();
          } catch {
            mdUrl = "";
          }
        }
        if (mdUrl) {
          const md = await this.#guardedFetch(mdUrl).catch(() => null);
          if (md && md.status >= 200 && md.status < 300) {
            this.#accept(
              msg,
              md.body,
              "markdown",
              "text/markdown",
              mdUrl,
              snapshot.timestamp,
            );
            output.sendDone(msg);
            return;
          }
        }
      }
      if (contentType.startsWith("text/markdown")) {
        this.#accept(
          msg,
          response.body,
          "markdown",
          "text/markdown",
          rawUrl,
          snapshot.timestamp,
        );
        output.sendDone(msg);
        return;
      }
      if (contentType.includes("html")) {
        this.#accept(
          msg,
          response.body,
          "html",
          contentType,
          rawUrl,
          snapshot.timestamp,
        );
        output.sendDone(msg);
        return;
      }
      // Non-text snapshots cannot feed the reader; leave the failure
      output.sendDone(msg);
    }

    /**
     * Fetch one live URL with the SSRF address guard; rejects on any
     * guard refusal or transport failure.
     *
     * @param {string} url
     * @returns {Promise<ArchiveResponse>}
     */
    async #guardedFetch(url) {
      const parsed = new URL(url);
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
      return transport(url, { headers: { Accept: ACCEPT } });
    }

    /**
     * A recovered fetch replaces the failure: the retry gate re-runs
     * the §9.3.1 checks on the snapshot, PoolRegister lands it, and
     * Completion reports DONE (content-sync §3.2).
     *
     * @param {Record<string, any>} msg
     * @param {string} body
     * @param {"html" | "markdown"} bodyKind
     * @param {string} contentType
     * @param {string} fetchedUrl
     * @param {string} archiveDate
     * @returns {void}
     */
    #accept(msg, body, bodyKind, contentType, fetchedUrl, archiveDate) {
      msg.errors = [];
      msg.gate = "";
      msg.gate_reason = "";
      msg.status = 200;
      msg.content_type = contentType;
      msg.body = body;
      msg.body_kind = bodyKind;
      msg.fetched_url = fetchedUrl;
      msg.archive_date = archiveDate;
    }

    /**
     * Query the CDX API for the closest 200 snapshot of the URL.
     *
     * @param {string} url
     * @param {string} fromDate the job's from_date (YYYY-MM-DD) or ""
     * @returns {Promise<{ timestamp: string, original: string } | null>}
     */
    async #findSnapshot(url, fromDate) {
      const cdx = new URL(CDX_ENDPOINT);
      cdx.searchParams.set("url", url);
      cdx.searchParams.set("output", "json");
      cdx.searchParams.set("filter", "statuscode:200");
      cdx.searchParams.set("fl", "timestamp,original");
      cdx.searchParams.set("limit", "1");
      if (/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
        cdx.searchParams.set("closest", fromDate);
        cdx.searchParams.set("sort", "closest");
      }
      const response = await transport(cdx.toString(), { headers: {} });
      if (response.status !== 200) return null;
      /** @type {unknown} */
      let rows;
      try {
        rows = JSON.parse(response.body);
      } catch {
        return null;
      }
      if (!Array.isArray(rows) || rows.length < 2 || !Array.isArray(rows[0])) {
        return null;
      }
      // The CDX JSON mirrors the requested fl columns in a header row;
      // index the data row by the header, not by fixed position
      const headerRow = rows[0].map((/** @type {unknown} */ cell) =>
        String(cell),
      );
      const timestampIndex = Math.max(headerRow.indexOf("timestamp"), 0);
      const originalIndex = Math.max(headerRow.indexOf("original"), 1);
      const row = rows[1];
      if (!Array.isArray(row)) return null;
      const timestamp = row[timestampIndex];
      const original = row[originalIndex];
      if (typeof timestamp !== "string" || typeof original !== "string") {
        return null;
      }
      return { timestamp, original };
    }
  }

  return new WaybackFetch();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
