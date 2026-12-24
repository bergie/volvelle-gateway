/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * PoolLookup — reads a pool object's metadata from the canonical content
 * store (profiles/content-sync.md §3.3, rrcp repository):
 * `web/<url_hash>/meta.ndb`. A present meta record lands in `msg.pooled`
 * (the decoded ndb map); an absent object sets `msg.pooled` to null, so
 * downstream routing can branch "already pooled → revision check" from
 * "new → fetch". A corrupt meta record accumulates an error and reads as
 * unpooled; the fetch stage must not silently overwrite a corrupt object.
 *
 * The filesystem port is injectable for tests (lib/fs-port.js
 * MemoryFs) and defaults to real files under the gateway working root
 * (lib/node-fs.js).
 */

// @ts-check
import { Component, fail } from "@noflo/assembly";
import { parseNdbBytes } from "../../lib/ndb.js";
import { NodeFs } from "../../lib/node-fs.js";

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();

  class PoolLookup extends Component {
    constructor() {
      super({
        description:
          "Look up a web pool object's meta.ndb from the content store by url_hash",
        icon: "search",
        inPorts: {
          in: {
            datatype: "object",
            description: "Assembly message carrying `url_hash`",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "Message with `pooled` set to the meta record or null",
          },
        },
        validates: { url_hash: "str" },
      });
    }

    /**
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {{ sendDone(map?: Record<string, unknown>): void }} output
     */
    relay(msg, output) {
      const urlHash = /** @type {string} */ (msg.url_hash);
      const path = `web/${urlHash}/meta.ndb`;
      const bytes = fs.read(path);
      if (bytes === null) {
        msg.pooled = null;
        output.sendDone(msg);
        return;
      }
      const parsed = parseNdbBytes(bytes, "store/PoolLookup");
      if (!parsed.ok) {
        fail(msg, new Error(`pool meta corrupt: ${path}: ${parsed.reason}`));
        msg.pooled = null;
        output.sendDone(msg);
        return;
      }
      msg.pooled = parsed.value;
      output.sendDone(msg);
    }
  }

  return new PoolLookup();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
