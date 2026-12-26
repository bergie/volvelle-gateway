/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * BookFetch — the `kind: book` leg (docs/reader.md §9.1): downloads an
 * EPUB and stores it as a file under `books/<slug>.epub` in the gateway
 * store. Books are permanent Class A storage; they travel as binary
 * blobs and are never converted here. The §8 device adapters consume
 * the file on demand.
 *
 * The download runs the SSRF address guard on every redirect hop (the
 * message already passed GuardUrl for the original URL). Only
 * `application/epub+zip` content types (or `.epub` paths) store;
 * anything else fails with reason `not-an-ebook`. The transport is
 * injectable and returns the body as bytes; the daemon binds a binary
 * transport for the real network.
 */

import dns from "node:dns";
// @ts-check
import { Component, fail } from "@noflo/assembly";
import { NodeFs } from "../../lib/node-fs.js";
import { guardAddress } from "./GuardUrl.js";

/**
 * @typedef {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: Uint8Array }>} BinaryTransport
 */

const REDIRECT_LIMIT = 5;
const FETCH_TIMEOUT_MS = 60000;

/**
 * Derive the book slug from the URL: the cleaned basename with the
 * .epub suffix stripped.
 *
 * @param {string} url
 * @returns {string}
 */
export function bookSlug(url) {
  try {
    const stem = new URL(url).pathname.split("/").pop() ?? "";
    const cleaned = stem
      .replace(/\.epub$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return cleaned || "book";
  } catch {
    return "book";
  }
}

/**
 * The production-bound default binary transport: a bounded,
 * SSRF-guarded redirect walk returning bytes.
 *
 * @type {BinaryTransport}
 */
async function defaultTransport(url, options) {
  let current = url;
  for (let hop = 0; hop <= REDIRECT_LIMIT; hop++) {
    const parsed = new URL(current);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`url-unsafe: scheme ${parsed.protocol} refused`);
    }
    await guardAddress(parsed, async (hostname) => {
      const records = await dns.promises.lookup(hostname, {
        all: true,
        verbatim: true,
      });
      return records.map((record) => record.address);
    });
    const response = await fetch(current, {
      headers: options.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const location = response.headers.get("location");
    if (
      response.status >= 300 &&
      response.status < 400 &&
      location &&
      hop < REDIRECT_LIMIT
    ) {
      current = new URL(location, current).toString();
      continue;
    }
    /** @type {Record<string, string>} */
    const headers = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const buffer = await response.arrayBuffer();
    return { status: response.status, headers, body: new Uint8Array(buffer) };
  }
  throw new Error(
    `fetch-failed: redirect chain exceeded ${REDIRECT_LIMIT} hops`,
  );
}

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort, transport?: BinaryTransport }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();
  /** @type {BinaryTransport} */
  const transport = env.transport ?? defaultTransport;

  class BookFetch extends Component {
    constructor() {
      super({
        description:
          "Download a kind: book job and store it as books/<slug>.epub (reader.md §9.1)",
        icon: "book",
        inPorts: {
          in: {
            datatype: "object",
            description: "Assembly message carrying the book job",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "Message with `stored_path` set",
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
      try {
        const response = await transport(/** @type {string} */ (msg.url), {
          headers: { Accept: "application/epub+zip" },
        });
        if (response.status < 200 || response.status >= 300) {
          fail(
            msg,
            new Error(`fetch-failed: HTTP ${response.status} for book`),
          );
          msg.gate = "failed";
          msg.gate_reason = `HTTP ${response.status}`;
          output.sendDone(msg);
          return;
        }
        const contentType = (
          response.headers["content-type"] ?? ""
        ).toLowerCase();
        const urlPath = new URL(
          /** @type {string} */ (msg.url),
        ).pathname.toLowerCase();
        if (!contentType.includes("epub") && !urlPath.endsWith(".epub")) {
          fail(
            msg,
            new Error("not-an-ebook: the download is not an EPUB container"),
          );
          msg.gate = "failed";
          msg.gate_reason = "not-an-ebook";
          output.sendDone(msg);
          return;
        }
        const slug = bookSlug(/** @type {string} */ (msg.url));
        const path = `books/${slug}.epub`;
        fs.write(path, response.body);
        msg.gate = "pass";
        msg.stored_path = path;
        msg.bytes = response.body.length;
        output.sendDone(msg);
      } catch (err) {
        fail(
          msg,
          new Error(
            `fetch-failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        msg.gate = "failed";
        msg.gate_reason = "fetch-failed";
        output.sendDone(msg);
      }
    }
  }

  return new BookFetch();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
