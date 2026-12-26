/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * PinPool — the content-pin / content-unpin verbs (profiles/
 * content-sync.md §4.4): a client bookmark exempting a pool object
 * from gateway GC on both ends. Pins ride at grade G and are
 * idempotent — pinning an already-pinned object changes nothing, and
 * unpinning a never-pinned one is a no-op success.
 *
 * `state/pinned.tsv` holds one url_hash per line. The `pin` latch
 * selects the verb (default true).
 */

// @ts-check
import { Component } from "@noflo/assembly";
import { NodeFs } from "../../lib/node-fs.js";
import { readPins } from "./GcPool.js";

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();

  class PinPool extends Component {
    constructor() {
      super({
        description:
          "Pin or unpin a pool object for GC exemption (content-sync §4.4)",
        icon: "thumb-tack",
        inPorts: {
          url_hash: {
            datatype: "string",
            description: "The pool object to pin or unpin",
            required: true,
          },
          pin: {
            datatype: "boolean",
            control: true,
            default: true,
            description: "True pins, false unpins (latched)",
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "{ url_hash, pinned }",
          },
          error: {
            datatype: "array",
            description: "Standard error envelope [code, source, message]",
          },
        },
      });
    }

    /**
     * @param {{ hasData(port: string): boolean, getData(port: string): any }} input
     * @param {{ done(): void, sendDone(map?: Record<string, unknown>): void }} output
     */
    processMessage(input, output) {
      if (!input.hasData("url_hash")) return;
      const urlHash = input.getData("url_hash");
      if (typeof urlHash !== "string" || !/^[0-9a-f]{16}$/.test(urlHash)) {
        output.sendDone({
          error: [
            2,
            "store/PinPool",
            "url_hash must be 16 lowercase hex characters",
          ],
        });
        return;
      }
      const pin = input.hasData("pin") ? input.getData("pin") === true : true;
      const pins = readPins(fs);
      if (pin) {
        pins.add(urlHash);
      } else {
        pins.delete(urlHash);
      }
      const lines = [...pins].sort().join("\n");
      fs.write(
        "state/pinned.tsv",
        new TextEncoder().encode(lines ? `${lines}\n` : ""),
      );
      output.sendDone({ out: { url_hash: urlHash, pinned: pin } });
    }
  }

  return new PinPool();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
