/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Canonical URL normalization (reader.md §4, volvelle repository). The
 * `<url_hash>` computed here is the single canonical identity of a
 * document everywhere it is stored: the gateway content pool,
 * `var/cache/url.tsv` rows, and pending-fetch dedup all key on it.
 */

import { Component, fail } from "@noflo/assembly";

/**
 * Query parameter prefixes treated as tracking parameters.
 *
 * @type {string[]}
 */
const TRACKING_PREFIXES = ["utm_"];

/**
 * Query parameters stripped during canonicalization.
 *
 * @type {string[]}
 */
const TRACKING_PARAMS = ["fbclid", "gclid", "mc_cid", "mc_eid"];

/** @type {bigint} */
const FNV_BASIS = 0xcbf29ce484222325n;

/** @type {bigint} */
const FNV_PRIME = 0x100000001b3n;

/** @type {bigint} */
const FNV_MASK = 0xffffffffffffffffn;

/**
 * Compute the 64-bit FNV-1a hash of a string, rendered as 16 lowercase
 * hex characters (reader.md §4 and §11.3).
 *
 * @param {string} text
 * @returns {string}
 */
export function fnv1a64(text) {
  let hash = FNV_BASIS;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & FNV_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Canonicalize a URL per reader.md §4: lowercase scheme and host, strip
 * the fragment, strip tracking query parameters, and remove the trailing
 * slash unless the path is the root. Remaining query parameters keep
 * their original order.
 *
 * @param {string} url
 * @returns {string}
 */
export function canonicalizeUrl(url) {
  const parsed = new URL(url);
  parsed.hash = "";
  const keep = [...parsed.searchParams].filter(
    ([name]) =>
      !TRACKING_PARAMS.includes(name) &&
      !TRACKING_PREFIXES.some((prefix) => name.startsWith(prefix)),
  );
  parsed.search = "";
  for (const [name, value] of keep) {
    parsed.searchParams.append(name, value);
  }
  let pathname = parsed.pathname;
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.slice(0, -1);
  }
  const search = parsed.search;
  // Non-special schemes (gemini://) have a null Web origin, so rebuild
  // from protocol and host instead of URL.origin. WHATWG also keeps the
  // opaque host of non-special schemes case-preserved, so lowercase the
  // host here (reader.md §4: lowercase scheme and host)
  if (!parsed.host) {
    return `${parsed.protocol}${pathname}${search}`;
  }
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${search}`;
}

/**
 * Canonicalize the message URL and compute its `url_hash`.
 */
class NormalizeUrl extends Component {
  constructor() {
    super({
      description:
        "Canonicalize a URL and compute its 64-bit FNV-1a url_hash (reader.md §4)",
      icon: "link",
      inPorts: {
        in: {
          datatype: "object",
          description: "Assembly message carrying the raw URL in `url`",
          required: true,
        },
      },
      outPorts: {
        out: {
          datatype: "object",
          description: "Message with `url` canonicalized and `url_hash` set",
        },
      },
      validates: { url: "str" },
    });
  }

  /**
   * @param {import("@noflo/assembly").AssemblyMessage} msg
   * @param {{ sendDone(map?: Record<string, unknown>): void }} output
   */
  relay(msg, output) {
    try {
      // The raw tapped URL stays as the source (content-sync §3.3
      // source_url; reader.md §3.1 Source-URL)
      msg.source_url = msg.url;
      msg.url = canonicalizeUrl(/** @type {string} */ (msg.url));
      msg.url_hash = fnv1a64(msg.url);
    } catch (err) {
      fail(msg, /** @type {Error} */ (err));
    }
    output.sendDone(msg);
  }
}

/**
 * @returns {NormalizeUrl}
 */
export function getComponent() {
  return new NormalizeUrl();
}
