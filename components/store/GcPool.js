/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * GcPool — the gateway-side pool garbage collector (profiles/
 * content-sync.md §3.4): a janitor sweep deleting `web/<url_hash>/`
 * objects whose reference count is 0 (state/refs.tsv), that carry no
 * client pin (state/pinned.tsv), and whose last update is older than
 * the grace window (default 7 days). Index rows were already pruned by
 * the owning slot's own retention — GC only removes the unreferenced
 * payload. Dedup identities stay: a reappearing entry is never
 * re-delivered.
 *
 * Grace is measured against the object's `updated` field: an
 * unreferenced, unpinned object untouched for the whole window is
 * garbage. A recently updated object gets the window from its update —
 * a deliberately conservative reading that never collects a fresh
 * object mid-sync.
 */

// @ts-check
import { Component } from "@noflo/assembly";

import { parseNdbBytes } from "../../lib/ndb.js";
import { NodeFs } from "../../lib/node-fs.js";

/** Default grace window in seconds (content-sync §3.4: 7 days). */
export const GRACE_DEFAULT_S = 7 * 24 * 3600;

/**
 * Read the pinned set from state/pinned.tsv (one url_hash per line).
 *
 * @param {import("../../lib/fs-port.js").FsPort} fs
 * @returns {Set<string>}
 */
export function readPins(fs) {
  const bytes = fs.read("state/pinned.tsv");
  if (bytes === null) return new Set();
  /** @type {Set<string>} */
  const pins = new Set();
  for (const line of new TextDecoder().decode(bytes).split("\n")) {
    const trimmed = line.trim();
    if (trimmed) pins.add(trimmed);
  }
  return pins;
}

/**
 * Read the reference counts from state/refs.tsv
 * (`<url_hash>⇥<refcount>` lines).
 *
 * @param {import("../../lib/fs-port.js").FsPort} fs
 * @returns {Map<string, number>}
 */
export function readRefs(fs) {
  const bytes = fs.read("state/refs.tsv");
  /** @type {Map<string, number>} */
  const refs = new Map();
  if (bytes === null) return refs;
  for (const line of new TextDecoder().decode(bytes).split("\n")) {
    if (!line.trim()) continue;
    const [hash, count] = line.split("\t");
    if (hash) refs.set(hash, Number.parseInt(count ?? "0", 10) || 0);
  }
  return refs;
}

/**
 * @param {{
 *   fs?: import("../../lib/fs-port.js").FsPort,
 *   now?: () => number,
 * }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();
  const now = env.now ?? (() => Math.floor(Date.now() / 1000));

  class GcPool extends Component {
    constructor() {
      super({
        description:
          "Janitor sweep: delete unreferenced, unpinned pool objects past the grace window (content-sync §3.4)",
        icon: "trash",
        inPorts: {
          janitor: { datatype: "bang", description: "Run one sweep" },
          grace: {
            datatype: "int",
            control: true,
            default: GRACE_DEFAULT_S,
            description: "Grace window in seconds (latched)",
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "{ deleted: [url_hash], kept: n }",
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
      if (!input.hasData("janitor")) return;
      input.getData("janitor");
      const grace = input.hasData("grace")
        ? Number(input.getData("grace"))
        : GRACE_DEFAULT_S;
      if (!Number.isSafeInteger(grace) || grace < 0) {
        output.sendDone({
          error: [2, "store/GcPool", "grace must be a non-negative integer"],
        });
        return;
      }
      const refs = readRefs(fs);
      const pins = readPins(fs);
      const cutoff = now() - grace;
      /** @type {string[]} */
      const deleted = [];
      let kept = 0;
      for (const entry of fs.listEntries("web")) {
        // Pool objects are directories
        if (entry.dir !== true) continue;
        const urlHash = entry.name;
        const metaBytes = fs.read(`web/${urlHash}/meta.ndb`);
        if (metaBytes === null) continue;
        const meta = parseNdbBytes(metaBytes, "store/GcPool");
        const updated = meta.ok
          ? Number.parseInt(meta.value.updated ?? "0", 10)
          : 0;
        if (
          (refs.get(urlHash) ?? 0) === 0 &&
          !pins.has(urlHash) &&
          updated < cutoff
        ) {
          fs.remove(`web/${urlHash}/meta.ndb`);
          fs.remove(`web/${urlHash}/body.md`);
          deleted.push(urlHash);
          continue;
        }
        kept += 1;
      }
      output.sendDone({ out: { deleted, kept } });
    }
  }

  return new GcPool();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
