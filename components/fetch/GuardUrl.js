/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * GuardUrl — the Content Sync profile's mandatory SSRF guard
 * (profiles/content-sync.md §6, rrcp repository): before any gateway
 * connection is opened for a requested URL, refuse every scheme except
 * http/https/gemini and refuse loopback, link-local, RFC 1918, ULA, and
 * multicast addresses (plus unspecified and broadcast), so a mesh peer
 * can never turn the gateway into a port scanner of its own network.
 *
 * Refusals accumulate into `msg.errors` with a `url-unsafe:` reason and
 * the message still relays, per the Assembly Line error convention.
 * The DNS resolver is injectable for tests.
 */

import dns from "node:dns";
import { isIP } from "node:net";
// @ts-check
import { Component, fail } from "@noflo/assembly";

/**
 * Parse a dotted-quad IPv4 address into octets.
 *
 * @param {string} address
 * @returns {number[] | null} null when unparseable
 */
function parseIpv4(address) {
  const octets = address.split(".").map((part) => Number.parseInt(part, 10));
  if (
    octets.length !== 4 ||
    octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  return octets;
}

/**
 * Check an IPv4 address against the refused ranges.
 *
 * @param {string} address
 * @returns {string | null} refused range name, or null when allowed
 */
function refusedIpv4(address) {
  const octets = parseIpv4(address);
  if (octets === null) {
    return "unparseable IPv4";
  }
  const [a, b] = octets;
  if (a === 0) return "unspecified network";
  if (a === 127) return "loopback";
  if (a === 10) return "RFC 1918";
  if (a === 169 && b === 254) return "link-local";
  if (a === 172 && b >= 16 && b <= 31) return "RFC 1918";
  if (a === 192 && b === 168) return "RFC 1918";
  if (a >= 224 && a <= 239) return "multicast";
  if (a === 255 && b === 255 && octets[2] === 255 && octets[3] === 255) {
    return "broadcast";
  }
  return null;
}

/**
 * Expand an IPv6 address to its 16 bytes as a bigint. Handles the
 * `::` contraction and `::ffff:a.b.c.d` v4-mapped tails.
 *
 * @param {string} address
 * @returns {bigint | null} null when unparseable
 */
function ipv6ToBigInt(address) {
  const text = address;
  const mappedMatch = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text);
  if (mappedMatch) {
    const octets = parseIpv4(mappedMatch[1]);
    if (octets === null) return null;
    // ::ffff:a.b.c.d — the mapped prefix ::ffff:0:0/96 plus the
    // embedded IPv4 in the low 32 bits
    return (
      (0xffffn << 32n) |
      (BigInt(octets[0]) << 24n) |
      (BigInt(octets[1]) << 16n) |
      (BigInt(octets[2]) << 8n) |
      BigInt(octets[3])
    );
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (/** @type {string} */ part) =>
    part === ""
      ? []
      : part
          .split(":")
          .map((/** @type {string} */ group) => Number.parseInt(group, 16));
  const head = parseGroups(halves[0]);
  const tail = halves.length === 2 ? parseGroups(halves[1]) : [];
  if ([...head, ...tail].some((g) => Number.isNaN(g))) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const groups = [...head, ...new Array(fill).fill(0), ...tail];
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return value;
}

/**
 * Check an IPv6 address against the refused ranges.
 *
 * @param {string} address
 * @returns {string | null} refused range name, or null when allowed
 */
function refusedIpv6(address) {
  const value = ipv6ToBigInt(address);
  if (value === null) return "unparseable IPv6";
  const inPrefix = (/** @type {bigint} */ base, /** @type {number} */ bits) => {
    const shift = 128n - BigInt(bits);
    return value >> shift === base >> shift;
  };
  if (value === 0n) return "unspecified address";
  if (value === 1n) return "loopback";
  if (inPrefix(0xfe80n << 112n, 10)) return "link-local";
  if (inPrefix(0xfc00n << 112n, 7)) return "unique local address";
  if (inPrefix(0xff00n << 112n, 8)) return "multicast";
  if (inPrefix(0xffffn << 32n, 96)) {
    // v4-mapped: apply the IPv4 rules to the embedded address
    const embedded = [
      Number((value >> 24n) & 0xffn),
      Number((value >> 16n) & 0xffn),
      Number((value >> 8n) & 0xffn),
      Number(value & 0xffn),
    ];
    return refusedIpv4(embedded.join("."));
  }
  return null;
}

/**
 * Check any address against the refused ranges.
 *
 * @param {string} address
 * @returns {string | null} refused range name, or null when allowed
 */
export function refusedAddress(address) {
  const family = isIP(address);
  if (family === 4) return refusedIpv4(address);
  if (family === 6) return refusedIpv6(address);
  return "not an IP address";
}

/**
 * Resolve one hostname and refuse private ranges. Shared by every
 * component that opens a connection (GuardUrl, HttpFetch, BookFetch,
 * PollFeed).
 *
 * @param {URL} parsed
 * @param {(hostname: string) => Promise<string[]>} lookup
 * @returns {Promise<void>} rejects with an Error when refused
 */
export async function guardAddress(parsed, lookup) {
  const records = await lookup(parsed.hostname);
  for (const record of records) {
    // Injected lookups return plain address strings, matching the
    // GuardUrl resolver contract
    const address = typeof record === "string" ? record : String(record);
    const refused = refusedAddress(address);
    if (refused !== null) {
      throw new Error(
        `url-unsafe: ${parsed.hostname} resolves to ${address} (${refused})`,
      );
    }
  }
}

/**
 * The schemes the fetch pipeline serves (profiles/content-sync.md §6).
 *
 * @type {string[]}
 */
const ALLOWED_SCHEMES = ["http:", "https:", "gemini:"];

/**
 * @param {{ lookup?: (hostname: string) => Promise<string[]> }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /**
   * Default resolver: all addresses for the hostname.
   *
   * @type {(hostname: string) => Promise<string[]>}
   */
  const lookup =
    env.lookup ??
    (async (hostname) => {
      const records = await dns.promises.lookup(hostname, {
        all: true,
        verbatim: true,
      });
      return records.map((record) => record.address);
    });

  class GuardUrl extends Component {
    constructor() {
      super({
        description:
          "Apply the content-sync SSRF guard to a message URL (scheme and address ranges)",
        icon: "shield",
        inPorts: {
          in: {
            datatype: "object",
            description: "Assembly message carrying the URL in `url`",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description:
              "Message with guard verdict in `url_safe` (errors accumulate)",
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
      /** @type {URL} */
      let parsed;
      try {
        parsed = new URL(/** @type {string} */ (msg.url));
      } catch {
        fail(msg, new Error("url-unsafe: URL does not parse"));
        msg.url_safe = false;
        output.sendDone(msg);
        return;
      }
      if (!ALLOWED_SCHEMES.includes(parsed.protocol)) {
        fail(msg, new Error(`url-unsafe: scheme ${parsed.protocol} refused`));
        msg.url_safe = false;
        output.sendDone(msg);
        return;
      }
      /** @type {string[]} */
      let addresses;
      try {
        addresses = await lookup(parsed.hostname);
      } catch {
        fail(msg, new Error(`url-unsafe: cannot resolve ${parsed.hostname}`));
        msg.url_safe = false;
        output.sendDone(msg);
        return;
      }
      for (const address of addresses) {
        const refused = refusedAddress(address);
        if (refused !== null) {
          fail(
            msg,
            new Error(
              `url-unsafe: ${parsed.hostname} resolves to ${address} (${refused})`,
            ),
          );
          msg.url_safe = false;
          output.sendDone(msg);
          return;
        }
      }
      msg.url_safe = true;
      output.sendDone(msg);
    }
  }

  return new GuardUrl();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
