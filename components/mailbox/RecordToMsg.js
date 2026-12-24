/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * RecordToMsg — lifts a spool record map into an Assembly Line message:
 * the record's fields become message fields and `errors` starts empty.
 * The adapter between the mailbox/ spool bridge (plaintext record maps)
 * and the assembly pipeline that consumes them.
 *
 * Spool contract: docs/components.md §4; assembly conventions:
 * @noflo/assembly (message envelope with `msg.errors`).
 */

// @ts-check
import { Component } from "@noflo/assembly";

export class RecordToMsg extends Component {
  constructor() {
    super({
      description: "Lift a spool record map into an assembly message",
      icon: "level-up",
      inPorts: {
        in: {
          datatype: "object",
          description: "Spool record map",
          required: true,
        },
      },
      outPorts: {
        out: {
          datatype: "object",
          description: "Assembly message with the record's fields",
        },
      },
    });
  }

  /**
   * The base class hands the raw packet to relay when no validation
   * rules are declared, so `msg` here is the record itself.
   *
   * @param {Record<string, unknown>} record
   * @param {{ sendDone(map?: Record<string, unknown>): void }} output
   */
  relay(record, output) {
    output.sendDone({ errors: [], ...record });
  }
}

/**
 * @returns {RecordToMsg}
 */
export function getComponent() {
  return new RecordToMsg();
}
