/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * mailbox/Publish — serializes a record map into a plaintext <seq>.msg
 * response in spool/in/<port>/ and emits the sequence id. The sequence
 * counter lives in spool/in/<port>/.seq (host-managed, single writer,
 * eight-digit zero-padded, wrapping after 99999999). Publish never
 * writes a partial file: the record is serialized and validated before
 * anything touches the route, and a full route (>= 32 pending files) is
 * refused.
 *
 * Spool contract: docs/components.md §4; layout per docs/utility.md §7.6
 * (volvelle repository). The filesystem port is injectable for tests
 * (lib/fs-port.js MemoryFs) and defaults to real files under the gateway
 * working root (lib/node-fs.js). Modernized from
 * platform/web/noflo/components/mailbox/Publish.js onto the Assembly
 * Line Component base. */

// @ts-check
import { Component } from "@noflo/assembly";
import { coerceMap } from "../../lib/bytes.js";
import {
  ERR_BAD_INPUT,
  ERR_LIMIT,
  errorEnvelope,
  errorFromException,
} from "../../lib/err.js";
import { MSG_MAX_PENDING, serializeMsgFile } from "../../lib/msgfile.js";
import { NodeFs } from "../../lib/node-fs.js";

/**
 * The Process API input handle: activation data availability and reads.
 *
 * @typedef {{ hasData(port: string): boolean, getData(port: string): any }} ProcessInput
 */

/**
 * Advance the per-route sequence counter. Dotfiles are skipped by
 * listFiles, so .seq is private state.
 *
 * @param {import("../../lib/fs-port.js").FsPort} fs
 * @param {string} dir
 * @returns {string} eight-digit zero-padded sequence id
 */
function nextSeq(fs, dir) {
  const seqPath = `${dir}/.seq`;
  const raw = fs.read(seqPath);
  const last =
    raw === null
      ? 0
      : Number.parseInt(new TextDecoder().decode(raw).trim(), 10);
  const next =
    Number.isSafeInteger(last) && last >= 0 && last < 99999999 ? last + 1 : 1;
  const text = String(next).padStart(8, "0");
  fs.write(seqPath, new TextEncoder().encode(`${text}\n`));
  return text;
}

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();

  class Publish extends Component {
    constructor() {
      super({
        description:
          "Publishes a record as a plaintext spool message in spool/in (side effects: writes spool files)",
        icon: "upload",
        inPorts: {
          port: {
            datatype: "string",
            control: true,
            description: "Spool route name (latched)",
          },
          schema: {
            datatype: "string",
            control: true,
            description: "Schema header when the record lacks one (latched)",
          },
          retain: {
            datatype: "boolean",
            control: true,
            description: "Emit a retain header (latched)",
          },
          record: {
            datatype: "object",
            description:
              "Record map (or wire-shaped MsgPack Uint8Array) to publish",
          },
        },
        outPorts: {
          sent: {
            datatype: "string",
            description: "Eight-digit sequence id of the published message",
          },
          error: {
            datatype: "array",
            description: "Standard error envelope [code, source, message]",
          },
        },
      });
    }

    /**
     * @param {ProcessInput} input
     * @param {{ done(): void, sendDone(map?: Record<string, unknown>): void }} output
     */
    processMessage(input, output) {
      if (!input.hasData("record")) return;
      const port = input.hasData("port") ? input.getData("port") : "";
      if (
        typeof port !== "string" ||
        port === "" ||
        port.split("/").includes("..")
      ) {
        return output.sendDone({
          error: errorEnvelope(
            ERR_BAD_INPUT,
            "mailbox/Publish",
            "port must be a non-empty route name",
          ),
        });
      }
      const coerced = coerceMap(input.getData("record"), "mailbox/Publish");
      if (!coerced.ok) return output.sendDone({ error: coerced.error });
      const schema = input.hasData("schema") ? input.getData("schema") : "";
      const retain = input.hasData("retain")
        ? input.getData("retain") === true
        : false;
      const record = { ...coerced.value };
      if (schema !== "" && typeof record.schema !== "string") {
        record.schema = schema;
      }
      const dir = `spool/in/${port}`;
      if (
        fs.listFiles(dir).filter((name) => name.endsWith(".msg")).length >=
        MSG_MAX_PENDING
      ) {
        return output.sendDone({
          error: errorEnvelope(
            ERR_LIMIT,
            "mailbox/Publish",
            `route ${port} is full`,
          ),
        });
      }
      let seq;
      try {
        seq = nextSeq(fs, dir);
      } catch (error) {
        return output.sendDone({
          error: errorFromException(
            /** @type {Error} */ (error),
            "mailbox/Publish",
          ),
        });
      }
      const serialized = serializeMsgFile(record, { retain });
      if (!serialized.ok) {
        return output.sendDone({
          error: errorEnvelope(
            ERR_BAD_INPUT,
            "mailbox/Publish",
            serialized.reason,
          ),
        });
      }
      fs.write(`${dir}/${seq}.msg`, new TextEncoder().encode(serialized.value));
      output.sendDone({ sent: seq });
    }
  }

  return new Publish();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
