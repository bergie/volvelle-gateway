/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Completion — reduces a settled fetch message into a spool completion
 * record for the origin route (`spool/in/fetch/`, docs/reader.md §9.1
 * "Inbound completions") and closes the job's custody in the URL
 * ledger (§4, §9.2). Terminal states:
 *
 * - `DONE` — stored in the pool; carries the object revision
 * - `REVERIFY` — upstream 304; the stored object stands unchanged
 * - `NEEDS_BROWSER` — the quality gate escalated; carries the reason
 * - `TOMBSTONE` — every stage failed; the link is dead, custody closes
 *   with the reason (§9.2 terminal resolution)
 *
 * DONE/REVERIFY write the pooled-object ledger row (priority 4),
 * TOMBSTONE writes `TOMBSTONE:<reason>` (priority 9); NEEDS_BROWSER
 * leaves the intake's PENDING row standing. The outport emits a plain
 * record map (not an assembly message) so mailbox/Publish can
 * serialize it directly.
 */

// @ts-check
import { Component } from "@noflo/assembly";

import { NodeFs } from "../../lib/node-fs.js";
import {
  LEDGER_POOLS,
  tombstoneReason,
  writeLedgerRow,
} from "../../lib/urlledger.js";

/**
 * The ledger target of a pooled object, by job kind.
 *
 * @param {string} kind
 * @param {string} urlHash
 * @returns {string}
 */
function pooledTarget(kind, urlHash) {
  if (kind === "book") return `doc/${urlHash}/index.md`;
  if (kind === "image") return `img/${urlHash}.pbm`;
  if (kind === "catalog-search") return `opds/${urlHash}/page.md`;
  return `web/${urlHash}/body.md`;
}

export class Completion extends Component {
  /**
   * The filesystem port backs the URL ledger writes (reader.md §4); it
   * is injectable and graph runners must bind it explicitly — the
   * discovered default would write the wrong tree.
   *
   * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
   */
  constructor(env = {}) {
    super({
      description:
        "Reduce a settled fetch message into a spool completion record",
      icon: "flag-checkered",
      inPorts: {
        in: {
          datatype: "object",
          description: "Settled fetch message",
          required: true,
        },
      },
      outPorts: {
        record: {
          datatype: "object",
          description: "Plain completion record map for mailbox/Publish",
        },
        out: {
          datatype: "object",
          description:
            "The settled message, relayed for graph-level observation",
        },
      },
    });
    /** @type {import("../../lib/fs-port.js").FsPort} */
    this.fs = env.fs ?? new NodeFs();
  }

  /**
   * The base class skips `relay` for messages that already carry
   * errors — but a TOMBSTONE completion is exactly what this component
   * must emit, so the full Process API hook is used instead: no
   * validation gate, every settled message reduces to a record.
   *
   * @param {{ hasData(port: string): boolean, getData(port: string): any }} input
   * @param {{ done(): void, sendDone(map?: Record<string, unknown>): void }} output
   */
  processMessage(input, output) {
    if (!input.hasData("in")) {
      return;
    }
    const msg = input.getData("in");
    // Gateway-proactive arrivals (reader.md §9.2, for example wallabag
    // sync injections) resolve without a completion notification: no
    // origin device awaits a status record for them
    if (msg.origin_node === "gateway") {
      output.sendDone({ out: msg });
      return;
    }
    /** @type {Record<string, string>} */
    const record = {
      schema: "reader/fetch-status",
      id: typeof msg.id === "string" ? msg.id : "",
      seq: typeof msg.seq === "string" ? msg.seq : "",
      url_hash: /** @type {string} */ (msg.url_hash),
      url: /** @type {string} */ (msg.url),
    };
    const failures = /** @type {Error[]} */ (msg.errors ?? []);
    const urlHash = typeof msg.url_hash === "string" ? msg.url_hash : "";
    const kind = typeof msg.kind === "string" ? msg.kind : "article";
    if (/** @type {string} */ (msg.gate) === "needs-browser") {
      record.state = "NEEDS_BROWSER";
      record.reason = /** @type {string} */ (msg.gate_reason);
    } else if (msg.not_modified) {
      const pooled = /** @type {Record<string, string> | null} */ (msg.pooled);
      record.state = "REVERIFY";
      record.rev = pooled?.rev ?? "";
    } else if (failures.length > 0) {
      // All stages failed: the link is dead and custody closes (§9.2)
      record.state = "TOMBSTONE";
      record.reason = failures[0].message;
    } else if (/** @type {string} */ (msg.gate) === "failed") {
      // Gate rejection after the archive fallback: same terminal shape
      record.state = "TOMBSTONE";
      record.reason = /** @type {string} */ (msg.gate_reason);
    } else {
      record.state = "DONE";
      record.rev = String(msg.revision ?? "");
      if (typeof msg.stored_path === "string") {
        record.path = msg.stored_path;
      }
    }
    // Custody closure in the URL ledger (§4, §9.2): DONE/REVERIFY
    // point at the pooled object, TOMBSTONE marks the dead link,
    // NEEDS_BROWSER leaves the intake's PENDING row standing
    if (urlHash !== "") {
      if (record.state === "DONE" || record.state === "REVERIFY") {
        // An outline fetch (§3.3) carries its cached path; everything
        // else points at the pooled object
        const ledgerTarget =
          typeof msg.stored_path === "string" && msg.stored_path !== ""
            ? msg.stored_path
            : pooledTarget(kind, urlHash);
        writeLedgerRow(this.fs, urlHash, LEDGER_POOLS.ARTICLE, ledgerTarget);
      } else if (record.state === "TOMBSTONE") {
        writeLedgerRow(
          this.fs,
          urlHash,
          LEDGER_POOLS.TOMBSTONE,
          `TOMBSTONE:${tombstoneReason(String(record.reason ?? ""))}`,
        );
      }
    }
    output.sendDone({ out: msg, record });
  }
}

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Completion}
 */
export function getComponent(env = {}) {
  return new Completion(env);
}

/**
 * Factory alias matching the env-injectable components' shape.
 *
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Completion}
 */
export function createComponent(env = {}) {
  return getComponent(env);
}
