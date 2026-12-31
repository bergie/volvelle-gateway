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
 * - Gemini URLs (reader.md §9.3 Stage 1): one TLS request on port 1965,
 *   bounded and re-guarded redirect hops, 2x text/gemini emitted as
 *   body_kind "gemtext" for conversion. The protocol has no conditional
 *   fetch; strict TLS (TOFU trust storage is a later decision).
 * - BonBon site outlines (§3.3): a `text/x-opml` response caches as the
 *   host's site outline instead of pooling; a successful page fetch
 *   opportunistically discovers `/.well-known/toc.opml` (includes
 *   resolved at depth 4) and `/.well-known/bonbon.json` once per host.
 *   Both need the filesystem port; without one the outline branch and
 *   discovery stay off.
 *
 * The HTTP transport is injectable for tests; the default uses the
 * platform `fetch`. The production fingerprint-matched transport
 * (curl-impersonate, docs/reader.md §9.3 Stage 1) swaps in behind the
 * same port — a deliberate later decision.
 */

import dns from "node:dns";
// @ts-check
import { Component, fail } from "@noflo/assembly";
import { curlImpersonateRequest } from "../../lib/curlimpersonate.js";
import { geminiRequest } from "../../lib/gemini.js";
import {
  cacheSiteOutline,
  discoverWellKnown,
  outlinePath,
} from "../../lib/toc.js";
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

/**
 * @typedef {import("../../lib/gemini.js").GeminiResponse} GeminiResponse
 */

/**
 * @typedef {(url: string) => Promise<GeminiResponse>} GeminiTransport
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
export function findAlternateMarkdown(html) {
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
async function guardAddress(
  parsed,
  /** @type {(hostname: string) => Promise<string[]>} */ lookup,
) {
  const records = await lookup(parsed.hostname);
  for (const record of records) {
    const refused = refusedAddress(record);
    if (refused !== null) {
      throw new Error(
        `url-unsafe: ${parsed.hostname} resolves to ${record} (${refused})`,
      );
    }
  }
}

/**
 * The production-bound DNS resolver.
 *
 * @param {string} hostname
 * @returns {Promise<string[]>}
 */
async function defaultLookup(hostname) {
  const records = await dns.promises.lookup(hostname, {
    all: true,
    verbatim: true,
  });
  return records.map((record) => record.address);
}

/**
 * Follow a redirect chain manually with a bounded hop count and the SSRF
 * address guard on every hop.
 *
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {(hostname: string) => Promise<string[]>} lookup
 * @returns {Promise<HttpResponse>}
 */
/**
 * One request primitive: a single hop, no redirect following.
 *
 * @typedef {(url: string, headers: Record<string, string>) => Promise<{ status: number, headers: Record<string, string>, body: string }>} RequestOnce
 */

/**
 * The platform-fetch single-hop primitive.
 *
 * @type {RequestOnce}
 */
async function platformRequestOnce(url, headers) {
  const response = await fetch(url, {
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
  const body = await response.text();
  return {
    status: response.status,
    headers: { ...flatHeaders, ...(location ? { location } : {}) },
    body,
  };
}

/**
 * Follow a redirect chain manually with a bounded hop count and the SSRF
 * address guard on every hop.
 *
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {(hostname: string) => Promise<string[]>} lookup
 * @param {RequestOnce} [requestOnce] the per-hop primitive (default:
 *   the platform fetch; a curl-impersonate transport swaps in)
 * @returns {Promise<HttpResponse>}
 */
async function followRedirects(
  url,
  headers,
  lookup,
  requestOnce = platformRequestOnce,
) {
  let current = url;
  for (let hop = 0; hop <= REDIRECT_LIMIT; hop++) {
    const parsed = new URL(current);
    if (!["http:", "https:", "gemini:"].includes(parsed.protocol)) {
      throw new Error(`url-unsafe: scheme ${parsed.protocol} refused`);
    }
    await guardAddress(parsed, lookup);
    const response = await requestOnce(current, headers);
    const location = response.headers.location ?? "";
    if (
      response.status >= 300 &&
      response.status < 400 &&
      location &&
      hop < REDIRECT_LIMIT
    ) {
      current = new URL(location, current).toString();
      continue;
    }
    return {
      status: response.status,
      headers: { ...response.headers, ...(location ? { location } : {}) },
      body: response.body,
      finalUrl: current,
    };
  }
  throw new Error(
    `fetch-failed: redirect chain exceeded ${REDIRECT_LIMIT} hops`,
  );
}

/**
 * @param {{ transport?: HttpTransport, geminiTransport?: GeminiTransport, lookup?: (hostname: string) => Promise<string[]>, fs?: import("../../lib/fs-port.js").FsPort, curlBin?: string, curlRunner?: (bin: string, args: string[]) => Promise<Buffer | Uint8Array | string> }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {(hostname: string) => Promise<string[]>} */
  const lookup = env.lookup ?? defaultLookup;
  // The per-hop primitive: the curl-impersonate binary when the
  // deployment latch points at one (§9.3 Stage 1), else the platform
  // fetch. Both ride the same guarded redirect flow.
  const requestOnce = /** @type {RequestOnce} */ (
    env.curlBin
      ? (hopUrl, hopHeaders) =>
          curlImpersonateRequest(
            /** @type {string} */ (env.curlBin),
            hopUrl,
            hopHeaders,
            {
              runner: env.curlRunner,
            },
          )
      : platformRequestOnce
  );
  /** @type {HttpTransport} */
  const transport =
    env.transport ??
    ((url, options) =>
      followRedirects(url, options.headers, lookup, requestOnce));
  /** @type {GeminiTransport} */
  const geminiTransport = env.geminiTransport ?? geminiRequest;
  /** @type {import("../../lib/fs-port.js").FsPort | null} */
  const fs = env.fs ?? null;
  // The discovery transport wraps the fetch transport with the SSRF
  // address guard: well-known and include fetches never touch private
  // ranges, and lib/toc.js stays guard-free.
  const discoveryTransport = /** @type {HttpTransport} */ (
    async (url, options) => {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol)) {
        throw new Error(`url-unsafe: scheme ${parsed.protocol} refused`);
      }
      await guardAddress(parsed, lookup);
      return transport(url, options ?? { headers: {} });
    }
  );

  class HttpFetch extends Component {
    constructor() {
      super({
        description:
          "Conditional Stage 1 fetch with BonBon negotiation, SSRF-guarded redirects, and the Gemini leg (reader.md §9.3, content-sync §3.2)",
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
      if (typeof msg.url === "string" && msg.url.startsWith("gemini:")) {
        await this.#gemini(msg, output, geminiTransport);
        return;
      }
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
      // §3.3: a text/x-opml response is the site outline — cache it
      // under the host's toc path instead of pooling it as an article
      if (
        fs !== null &&
        response.status >= 200 &&
        response.status < 300 &&
        (contentType.includes("x-opml") || contentType.includes("text/opml"))
      ) {
        const parsedUrl = new URL(/** @type {string} */ (msg.url));
        const hostHash = fnv1a64(parsedUrl.host);
        cacheSiteOutline(fs, hostHash, response.body);
        msg.body = response.body;
        msg.body_kind = "opml";
        msg.stored_path = outlinePath(hostHash);
        this.#canonicalizeRedirect(msg, response);
        output.sendDone(msg);
        return;
      }
      if (contentType.startsWith("text/markdown")) {
        msg.body = response.body;
        msg.body_kind = "markdown";
        this.#maybeDiscover(msg, response);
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
              this.#maybeDiscover(msg, response);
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
      this.#maybeDiscover(msg, response);
      this.#canonicalizeRedirect(msg, response);
      output.sendDone(msg);
    }

    /**
     * First-contact well-known discovery (reader.md §3.3): after a
     * fresh 200 page fetch, opportunistically fetch and cache the
     * host's /.well-known/toc.opml and /.well-known/bonbon.json when
     * they are not cached (or missed) yet. Fire-and-forget: discovery
     * never fails or delays the page fetch, and it needs the
     * filesystem port (absent in minimal unit builds).
     *
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {HttpResponse} response
     * @returns {void}
     */
    #maybeDiscover(msg, response) {
      if (fs === null || response.status !== 200) return;
      const url = typeof msg.url === "string" ? msg.url : "";
      /** @type {URL} */
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return;
      }
      if (!["http:", "https:"].includes(parsed.protocol)) return;
      discoverWellKnown(
        fs,
        discoveryTransport,
        url,
        fnv1a64(parsed.host),
      ).catch(() => {});
    }

    /**
     * The Gemini leg (reader.md §9.3 Stage 1): TLS to port 1965 with
     * the full-URL request line, bounded redirect hops re-guarded per
     * hop, and status-class mapping. The protocol has no conditional
     * fetch, so every request transfers the body and PoolRegister's
     * digest comparison decides the revision. 2x text/gemini emits the
     * raw Gemtext as body_kind "gemtext" for HtmlToMarkdown; other text
     * types store verbatim as Markdown; non-text media fail.
     *
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {{ sendDone(map?: Record<string, unknown>): void }} output
     * @param {GeminiTransport} geminiTransport
     * @returns {Promise<void>}
     */
    async #gemini(msg, output, geminiTransport) {
      let current = /** @type {string} */ (msg.url);
      for (let hop = 0; hop <= REDIRECT_LIMIT; hop++) {
        /** @type {URL} */
        let parsed;
        try {
          parsed = new URL(current);
        } catch {
          fail(msg, new Error("fetch-failed: invalid gemini URL"));
          output.sendDone(msg);
          return;
        }
        if (parsed.protocol !== "gemini:") {
          fail(msg, new Error(`url-unsafe: scheme ${parsed.protocol} refused`));
          output.sendDone(msg);
          return;
        }
        try {
          await guardAddress(parsed, lookup);
        } catch (err) {
          fail(msg, /** @type {Error} */ (err));
          output.sendDone(msg);
          return;
        }
        /** @type {GeminiResponse} */
        let response;
        try {
          response = await geminiTransport(current);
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
        const { status, meta } = response;
        if (status >= 30 && status < 40) {
          if (hop >= REDIRECT_LIMIT) {
            fail(
              msg,
              new Error(
                `fetch-failed: redirect chain exceeded ${REDIRECT_LIMIT} hops`,
              ),
            );
            output.sendDone(msg);
            return;
          }
          /** @type {URL} */
          let target;
          try {
            target = new URL(meta.trim(), current);
          } catch {
            fail(
              msg,
              new Error(
                `fetch-failed: invalid gemini redirect target ${meta.trim()}`,
              ),
            );
            output.sendDone(msg);
            return;
          }
          if (target.protocol !== "gemini:") {
            fail(
              msg,
              new Error(
                `url-unsafe: gemini redirect to ${target.protocol} refused`,
              ),
            );
            output.sendDone(msg);
            return;
          }
          current = target.toString();
          continue;
        }
        if (status >= 10 && status < 20) {
          fail(
            msg,
            new Error(
              `fetch-failed: gemini input required${meta ? `: ${meta}` : ""}`,
            ),
          );
          output.sendDone(msg);
          return;
        }
        if (status >= 60 && status < 70) {
          fail(
            msg,
            new Error("fetch-failed: gemini client certificate required"),
          );
          output.sendDone(msg);
          return;
        }
        if (status < 20 || status >= 40) {
          fail(
            msg,
            new Error(
              `fetch-failed: gemini ${status}${meta ? ` ${meta}` : ""}`,
            ),
          );
          output.sendDone(msg);
          return;
        }
        // 2x success: the META carries the mime type, text/gemini default
        const mime =
          (meta.split(";")[0] ?? "").trim().toLowerCase() || "text/gemini";
        msg.status = 200;
        msg.content_type = meta;
        if (mime === "text/gemini") {
          msg.body = response.body;
          msg.body_kind = "gemtext";
        } else if (mime.startsWith("text/")) {
          msg.body = response.body;
          msg.body_kind = "markdown";
        } else {
          fail(
            msg,
            new Error(`fetch-failed: unsupported gemini media ${meta}`),
          );
          output.sendDone(msg);
          return;
        }
        this.#canonicalizeRedirect(msg, { finalUrl: current });
        output.sendDone(msg);
        return;
      }
      fail(
        msg,
        new Error(
          `fetch-failed: redirect chain exceeded ${REDIRECT_LIMIT} hops`,
        ),
      );
      output.sendDone(msg);
    }

    /**
     * The final URL of a resolved redirect chain is canonical
     * (content-sync §3.2): re-normalize and re-hash when it differs.
     *
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {{ finalUrl?: string }} response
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
