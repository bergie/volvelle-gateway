/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * UrlMark — marks an accepted fetch job in the URL ledger
 * (docs/reader.md §4, var/cache/url.tsv): a PENDING row (priority 8,
 * `PENDING:<job id>`) rides the job while the intake line works it.
 * fetch/Completion replaces the row with the pooled-object target
 * (priority 4) or a TOMBSTONE (priority 9) when the job settles.
 *
 * The filesystem port is injectable; the discovered default would
 * write the wrong tree, so graph runners must bind it explicitly.
 */

// @ts-check
import { Component } from "@noflo/assembly";
import { NodeFs } from "../../lib/node-fs.js";
import { LEDGER_POOLS, writeLedgerRow } from "../../lib/urlledger.js";

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  const fs = env.fs ?? new NodeFs();

  class UrlMark extends Component {
    constructor() {
      super({
        description:
          "Mark an accepted fetch job PENDING in the URL ledger (reader.md §4)",
        icon: "bookmark",
        inPorts: {
          in: {
            datatype: "object",
            description: "Assembly message with url_hash and the job id",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "The unchanged message",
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
     * @param {{ done(): void, send(map?: Record<string, unknown>): void, sendDone(map?: Record<string, unknown>): void }} output
     */
    processMessage(input, output) {
      if (!input.hasData("in")) return;
      const msg = input.getData("in");
      const urlHash = typeof msg.url_hash === "string" ? msg.url_hash : "";
      const jobId = typeof msg.id === "string" ? msg.id : "";
      if (urlHash !== "" && jobId !== "") {
        const written = writeLedgerRow(
          fs,
          urlHash,
          LEDGER_POOLS.PENDING,
          `PENDING:${jobId}`,
        );
        if (!written.ok) {
          // The ledger is bookkeeping: a write failure must not kill
          // the fetch, but it is observable on the error outport
          output.send({
            error: [
              3,
              "store/UrlMark",
              written.reason ?? "ledger write failed",
            ],
          });
        }
      }
      output.sendDone(msg);
    }
  }

  return new UrlMark();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
