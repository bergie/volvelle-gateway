/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * OpdsSearch — the `kind: catalog-search` leg (docs/reader.md §9.1,
 * §5.6): fetches an OPDS search or navigation URL and renders it as
 * the Markdown page read.rom displays (§8: `opds/<hash>.md`, entries
 * with `opds-acq://` links, `Next Page` navigation). The page lands in
 * the gateway store at `opds/<url_hash>/page.md`; the completion
 * carries the path.
 */

import dns from "node:dns";
// @ts-check
import { Component, fail } from "@noflo/assembly";
import { NodeFs } from "../../lib/node-fs.js";
import { opdsToMarkdown } from "../../lib/opds.js";
import { fnv1a64 } from "../NormalizeUrl.js";
import { guardAddress } from "./GuardUrl.js";

const REDIRECT_LIMIT = 5;
const FETCH_TIMEOUT_MS = 30000;

/**
 * @typedef {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: string }>} TextTransport
 */

/**
 * The production-bound default text transport: a bounded, SSRF-guarded
 * redirect walk.
 *
 * @type {TextTransport}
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
    return { status: response.status, headers, body: await response.text() };
  }
  throw new Error(
    `fetch-failed: redirect chain exceeded ${REDIRECT_LIMIT} hops`,
  );
}

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort, transport?: TextTransport }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();
  /** @type {TextTransport} */
  const transport = env.transport ?? defaultTransport;

  class OpdsSearch extends Component {
    constructor() {
      super({
        description:
          "Fetch an OPDS catalog page and render it as the read.rom Markdown page (reader.md §8)",
        icon: "book",
        inPorts: {
          in: {
            datatype: "object",
            description: "Assembly message carrying the catalog-search job",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "Message with stored_path set to the rendered page",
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
          headers: { Accept: "application/atom+xml, application/xml" },
        });
        if (response.status < 200 || response.status >= 300) {
          fail(
            msg,
            new Error(`fetch-failed: HTTP ${response.status} for catalog`),
          );
          msg.gate = "failed";
          msg.gate_reason = `HTTP ${response.status}`;
          output.sendDone(msg);
          return;
        }
        const page = opdsToMarkdown(
          response.body,
          typeof msg.title === "string" && msg.title ? msg.title : "Catalog",
        );
        if (!page.trim()) {
          fail(msg, new Error("the catalog rendered no entries"));
          msg.gate = "failed";
          msg.gate_reason = "empty-catalog";
          output.sendDone(msg);
          return;
        }
        const dir = `opds/${fnv1a64(/** @type {string} */ (msg.url))}`;
        fs.write(`${dir}/page.md`, new TextEncoder().encode(page));
        msg.gate = "pass";
        msg.stored_path = `${dir}/page.md`;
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

  return new OpdsSearch();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
