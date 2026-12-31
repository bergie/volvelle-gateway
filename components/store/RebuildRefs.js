/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * RebuildRefs — recomputes `state/refs.tsv` from the active feed-index
 * slot rows (profiles/content-sync.md §3.4): every slot row naming a
 * `url_hash` counts as one reference. The rebuild is a full sequential
 * pass after every index change — the poller line triggers it after
 * each poll, so refcounts never drift from the slots they summarize.
 *
 * The file format is the `.tsv` its name promises: one
 * `<url_hash>⇥<refcount>` line per referenced object, hash-sorted.
 * The incoming message relays with the total reference count added.
 */

// @ts-check
import { Component } from "@noflo/assembly";

import { parseNdbLines } from "../../lib/ndb.js";
import { NodeFs } from "../../lib/node-fs.js";

/**
 * Read the current reference counts from the slot indexes.
 *
 * @param {import("../../lib/fs-port.js").FsPort} fs
 * @returns {Map<string, number>} url_hash → reference count
 */
export function countReferences(fs) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const name of fs.listFiles("slots")) {
    // Index slots naming article bodies: feed poller and wallabag
    // sync alike (reader.md §9.5: refcounted GC on both ends)
    if (
      !name.endsWith(".ndb") ||
      !(name.startsWith("feed-") || name.startsWith("wallabag-"))
    ) {
      continue;
    }
    const bytes = fs.read(`slots/${name}`);
    if (bytes === null) continue;
    const parsed = parseNdbLines(
      new TextDecoder().decode(bytes),
      "store/RebuildRefs",
    );
    if (!parsed.ok) continue;
    for (const row of parsed.value) {
      if (!row.url_hash) continue;
      counts.set(row.url_hash, (counts.get(row.url_hash) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();

  class RebuildRefs extends Component {
    constructor() {
      super({
        description:
          "Rebuild state/refs.tsv from the index-slot rows (content-sync §3.4)",
        icon: "list-ol",
        inPorts: {
          in: {
            datatype: "object",
            description: "Trigger message (relayed through)",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "The message with `refs` (total) added",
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
      if (!input.hasData("in")) return;
      const msg = input.getData("in");
      try {
        const counts = countReferences(fs);
        const lines = [...counts.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([urlHash, count]) => `${urlHash}\t${count}`);
        fs.write(
          "state/refs.tsv",
          new TextEncoder().encode(lines.length ? `${lines.join("\n")}\n` : ""),
        );
        if (msg && typeof msg === "object") {
          msg.refs = counts.size;
          output.sendDone(msg);
          return;
        }
        output.sendDone({ refs: counts.size });
      } catch (err) {
        output.sendDone({
          error: [
            1,
            "store/RebuildRefs",
            err instanceof Error ? err.message : String(err),
          ],
        });
      }
    }
  }

  return new RebuildRefs();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
