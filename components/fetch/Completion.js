/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Completion — reduces a settled fetch message into a spool completion
 * record for the origin route (`spool/in/fetch/`, docs/reader.md §9.1
 * "Inbound completions"). Terminal states:
 *
 * - `DONE` — stored in the pool; carries the object revision
 * - `REVERIFY` — upstream 304; the stored object stands unchanged
 * - `NEEDS_BROWSER` — the quality gate escalated; carries the reason
 * - `FAILED` — transport or guard failure; carries the first error
 *
 * The outport emits a plain record map (not an assembly message) so
 * mailbox/Publish can serialize it directly. The delivery contract for
 * real devices is content-sync (profiles/content-sync.md §4.1) plus the
 * platform notification contract — this spool completion is the
 * prototype's observable back-channel.
 */

// @ts-check
import { Component } from "@noflo/assembly";

export class Completion extends Component {
  constructor() {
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
  }

  /**
   * The base class skips `relay` for messages that already carry
   * errors — but a FAILED completion is exactly what this component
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
    if (/** @type {string} */ (msg.gate) === "needs-browser") {
      record.state = "NEEDS_BROWSER";
      record.reason = /** @type {string} */ (msg.gate_reason);
    } else if (msg.not_modified) {
      const pooled = /** @type {Record<string, string> | null} */ (msg.pooled);
      record.state = "REVERIFY";
      record.rev = pooled?.rev ?? "";
    } else if (failures.length > 0) {
      record.state = "FAILED";
      record.reason = failures[0].message;
    } else {
      record.state = "DONE";
      record.rev = String(msg.revision ?? "");
      if (typeof msg.stored_path === "string") {
        record.path = msg.stored_path;
      }
    }
    output.sendDone({ out: msg, record });
  }
}

/**
 * @returns {Completion}
 */
export function getComponent() {
  return new Completion();
}

/**
 * Factory alias matching the env-injectable components' shape.
 *
 * @returns {Completion}
 */
export function createComponent() {
  return getComponent();
}
