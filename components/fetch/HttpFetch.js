/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * HttpFetch — the content-sync Stage 1 conditional fetch
 * (profiles/content-sync.md §3.2, docs/reader.md §9.3 Stage 1):
 *
 * - Conditional first: a pooled object's stored ETag/Last-Modified are
 *   replayed as If-None-Match / If-Modified-Since, so an upstream 304
 *   re-verifies the object without transferring a byte.
 * - BonBon content negotiation (docs/reader.md §3.3): every fetch sends
 *   `Accept: text/markdown, text/x-opml`; a `text/markdown` response is
 *   stored losslessly (body_kind "markdown").
 * - Alternate Markdown copies (§3.3): every HTML response is scanned for
 *   `<link rel="alternate" type="text/markdown" href="...">`; when present
 *   the Markdown copy is fetched and the HTML conversion never runs.
 * - Redirect chains resolve per hop with a bounded hop count, and every
 *   hop passes the SSRF address guard; the final URL is canonical
 *   (§3.2), re-normalized and re-hashed when it differs.
 *
 * The HTTP transport is injectable for tests; the default uses the
 * platform `fetch`. The production fingerprint-matched transport
 * (curl-impersonate, docs/reader.md §9.3 Stage 1) swaps in behind the
 * same port — a deliberate later decision.
 */

import dns from "node:dns";
// @ts-check
import { Component, fail } from "@noflo/assembly";
import { canonicalizeUrl, fnv1a64 } from "../NormalizeUrl.js";
import { refusedAddress } from "./GuardUrl.js";

/**
 * @typedef {Object} HttpResponse
 * @property {number} status
 * @property {Record<string, string>} headers lowercase header names
 * @property {string} body
 * @property {string} [finalUrl] the URL after redirect resolution; when
 *   present and different from the requested URL it re-canonicalizes
 */

/**
 * @typedef {(url: string, options: { headers: Record<string, string> }) => Promise<HttpResponse>} HttpTransport
 */

/** The BonBon + OPML negotiation header (docs/reader.md §3.3). */
const ACCEPT = "text/markdown, text/x-opml";

const REDIRECT_LIMIT = 5;
const FETCH_TIMEOUT_MS = 30000;

/**
 * Scan an HTML body for an alternate Markdown copy and return its href.
 *
 * @param {string} html
 * @returns {string | null}
 */
function findAlternateMarkdown(html) {
  const linkPattern = /<link\b[^>]*>/gi;
  for (const match of html.matchAll(linkPattern)) {
    const tag = match[0];
    if (!/rel\s*=\s*["']alternate["']/i.test(tag)) continue;
    if (!/type\s*=\s*["']text\/markdown["']/i.test(tag)) continue;
    const href = /href\s*=\s*["']([^"' ]+)["']/i.exec(tag);
    if (href) return href[1];
  }
  return null;
}

/**
 * Resolve one address set for a URL and refuse private ranges.
 *
 * @param {URL} parsed
 * @returns {Promise<void>} rejects with an Error when refused
 */
async function guardAddress(parsed) {
  const records = await dns.promises.lookup(parsed.hostname, {
    all: true,
    verbatim: true,
  });
  for (const record of records) {
    const refused = refusedAddress(record.address);
    if (refused !== null) {
      throw new Error(
        `url-unsafe: ${parsed.hostname} resolves to ${record.address} (${refused})`,
      );
    }
  }
}

/**
 * Follow a redirect chain manually with a bounded hop count and the SSRF
 * address guard on every hop.
 *
 * @param {string} url
 * @param {Record<string, string>} headers
 * @returns {Promise<HttpResponse>}
 */
async function followRedirects(url, headers) {
  let current = url;
  for (let hop = 0; hop <= REDIRECT_LIMIT; hop++) {
    const parsed = new URL(current);
    if (!["http:", "https:", "gemini:"].includes(parsed.protocol)) {
      throw new Error(`url-unsafe: scheme ${parsed.protocol} refused`);
    }
    await guardAddress(parsed);
    const response = await fetch(current, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const location = response.headers.get("location");
    /** @type {Record<string, string>} */
    const flatHeaders = {};
    response.headers.forEach((value, key) => {
      flatHeaders[key.toLowerCase()] = value;
    });
    if (
      response.status >= 300 &&
      response.status < 400 &&
      location &&
      hop < REDIRECT_LIMIT
    ) {
      current = new URL(location, current).toString();
      continue;
    }
    const body = await response.text();
    return {
      status: response.status,
      headers: { ...flatHeaders, ...(location ? { location } : {}) },
      body,
      finalUrl: current,
    };
  }
  throw new Error(
    `fetch-failed: redirect chain exceeded ${REDIRECT_LIMIT} hops`,
  );
}

/**
 * The production-bound default transport.
 *
 * @type {HttpTransport}
 */
async function defaultTransport(url, options) {
  return followRedirects(url, options.headers);
}

/**
 * @param {{ transport?: HttpTransport }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {HttpTransport} */
  const transport = env.transport ?? defaultTransport;

  class HttpFetch extends Component {
    constructor() {
      super({
        description:
          "Conditional Stage 1 fetch with BonBon negotiation and SSRF-guarded redirects (reader.md §9.3, content-sync §3.2)",
        icon: "cloud-download",
        inPorts: {
          in: {
            datatype: "object",
            description:
              "Assembly message carrying `url` and optional pooled meta",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description:
              "Message with status, body, body_kind, and conditional-fetch verdict",
          },
        },
        validates: { url: "str" },
      });
    }

    /**
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {{ sendDone(map?: Record<string, unknown>): void }} output
     */
    async relay(msg, output) {
      const pooled = /** @type {Record<string, string> | null} */ (msg.pooled);
      /** @type {Record<string, string>} */
      const headers = { Accept: ACCEPT };
      if (pooled?.etag) {
        headers["If-None-Match"] = pooled.etag;
      }
      if (pooled?.last_modified) {
        headers["If-Modified-Since"] = pooled.last_modified;
      }
      /** @type {HttpResponse} */
      let response;
      try {
        response = await transport(/** @type {string} */ (msg.url), {
          headers,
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
      msg.status = response.status;
      msg.resp_etag = response.headers.etag;
      msg.resp_last_modified = response.headers["last-modified"];
      if (response.status === 304) {
        // Re-verified without transferring a byte (content-sync §3.2)
        msg.not_modified = true;
        output.sendDone(msg);
        return;
      }
      const contentType = (
        response.headers["content-type"] ?? ""
      ).toLowerCase();
      msg.content_type = contentType;
      if (contentType.startsWith("text/markdown")) {
        msg.body = response.body;
        msg.body_kind = "markdown";
        this.#canonicalizeRedirect(msg, response);
        output.sendDone(msg);
        return;
      }
      if (contentType.includes("html")) {
        const alternate = findAlternateMarkdown(response.body);
        if (alternate) {
          const mdUrl = new URL(
            alternate,
            /** @type {string} */ (msg.url),
          ).toString();
          try {
            const md = await transport(mdUrl, { headers: { Accept: ACCEPT } });
            if (md.status >= 200 && md.status < 300) {
              msg.body = md.body;
              msg.body_kind = "markdown";
              msg.fetched_url = mdUrl;
              this.#canonicalizeRedirect(msg, response);
              output.sendDone(msg);
              return;
            }
          } catch {
            // The Markdown copy is unreachable; fall through with the HTML
          }
        }
      }
      msg.body = response.body;
      msg.body_kind = contentType.includes("html") ? "html" : "other";
      this.#canonicalizeRedirect(msg, response);
      output.sendDone(msg);
    }

    /**
     * The final URL of a resolved redirect chain is canonical
     * (content-sync §3.2): re-normalize and re-hash when it differs.
     *
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {HttpResponse} response
     * @returns {void}
     */
    #canonicalizeRedirect(msg, response) {
      if (!response.finalUrl) return;
      try {
        const canonical = canonicalizeUrl(response.finalUrl);
        if (canonical !== msg.url) {
          msg.url = canonical;
          msg.url_hash = fnv1a64(canonical);
        }
      } catch {
        // The pre-redirect identity stands when the final URL does not parse
      }
    }
  }

  return new HttpFetch();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
