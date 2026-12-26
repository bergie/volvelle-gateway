/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * ImageFetch — the `kind: image` leg (docs/reader.md §8.2, §9.1):
 * downloads an image and converts it to the cached raster form — the
 * Atkinson-dithered 1-bit Netpbm P4 the device blits directly
 * (§8.2). The P4 file lands at `img/<url_hash>.pbm` and delivers as a
 * file (the operator's decision this iteration: binaries ride the
 * store and file sync, not batch streams).
 */

import dns from "node:dns";
// @ts-check
import { Component, fail } from "@noflo/assembly";
import { imageToP4 } from "../../lib/img.js";
import { NodeFs } from "../../lib/node-fs.js";
import { fnv1a64 } from "../NormalizeUrl.js";
import { guardAddress } from "./GuardUrl.js";

const REDIRECT_LIMIT = 5;
const FETCH_TIMEOUT_MS = 60000;

/**
 * @typedef {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: Uint8Array }>} BinaryTransport
 */

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort, transport?: BinaryTransport }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();
  /** @type {BinaryTransport} */
  const transport =
    env.transport ??
    (async (url, options) => {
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
        return {
          status: response.status,
          headers,
          body: new Uint8Array(await response.arrayBuffer()),
        };
      }
      throw new Error(
        `fetch-failed: redirect chain exceeded ${REDIRECT_LIMIT} hops`,
      );
    });

  class ImageFetch extends Component {
    constructor() {
      super({
        description:
          "Download a kind: image job and cache the dithered 1-bit P4 raster (reader.md §8.2)",
        icon: "picture-o",
        inPorts: {
          in: {
            datatype: "object",
            description: "Assembly message carrying the image job",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "Message with stored_path set to the .pbm file",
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
          headers: { Accept: "image/png, image/*" },
        });
        if (response.status < 200 || response.status >= 300) {
          fail(
            msg,
            new Error(`fetch-failed: HTTP ${response.status} for image`),
          );
          msg.gate = "failed";
          msg.gate_reason = `HTTP ${response.status}`;
          output.sendDone(msg);
          return;
        }
        const converted = imageToP4(response.body);
        if (!converted.ok) {
          fail(msg, new Error(converted.reason));
          msg.gate = "failed";
          msg.gate_reason = converted.reason.startsWith("not a PNG")
            ? "unsupported-image"
            : converted.reason;
          output.sendDone(msg);
          return;
        }
        const path = `img/${fnv1a64(/** @type {string} */ (msg.url))}.pbm`;
        fs.write(path, converted.value);
        msg.gate = "pass";
        msg.stored_path = path;
        msg.width = converted.width;
        msg.height = converted.height;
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

  return new ImageFetch();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
