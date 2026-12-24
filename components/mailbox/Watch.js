/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * mailbox/Watch — drains plaintext <seq>.msg job files from a spool/out/
 * route and emits them as decoded records. One file per poll; `empty`
 * (true) when the route has no pending files. Malformed files and
 * wrong-schema jobs are consumed (deleted) and reported through the
 * error envelope, so they cannot loop the route.
 *
 * Spool contract: docs/components.md §4; layout per docs/utility.md §7.6
 * (volvelle repository). The filesystem port is injectable for tests
 * (lib/fs-port.js MemoryFs) and defaults to real files under the gateway
 * working root (lib/node-fs.js). Modernized from
 * platform/web/noflo/components/mailbox/Watch.js onto the Assembly Line
 * Component base.
 */

// @ts-check
import { Component } from "@noflo/assembly";

import { ERR_BAD_INPUT, ERR_PARSE, errorEnvelope } from "../../lib/err.js";
import { parseMsgFile } from "../../lib/msgfile.js";
import { NodeFs } from "../../lib/node-fs.js";

/**
 * The Process API input handle: activation data availability and reads.
 *
 * @typedef {{ hasData(port: string): boolean, getData(port: string): any }} ProcessInput
 */

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();

  class Watch extends Component {
    constructor() {
      super({
        description:
          "Drains a spool/out route into decoded records (side effects: reads and deletes spool files)",
        icon: "inbox",
        inPorts: {
          port: {
            datatype: "string",
            control: true,
            description: "Spool route name (latched)",
          },
          schema: {
            datatype: "string",
            control: true,
            description: "Expected schema header (latched; empty accepts any)",
          },
          poll: { datatype: "bang", description: "Drain one pending file" },
        },
        outPorts: {
          record: {
            datatype: "object",
            description: "Decoded record map: seq, headers, and body fields",
          },
          empty: {
            datatype: "boolean",
            description: "True when the route has no pending files",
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
      if (!input.hasData("poll")) return;
      input.getData("poll");
      if (!input.hasData("port")) return output.done();
      const port = input.getData("port");
      if (
        typeof port !== "string" ||
        port === "" ||
        port.split("/").includes("..")
      ) {
        return output.sendDone({
          error: errorEnvelope(
            ERR_BAD_INPUT,
            "mailbox/Watch",
            "port must be a non-empty route name",
          ),
        });
      }
      const dir = `spool/out/${port}`;
      const files = fs.listFiles(dir).filter((name) => name.endsWith(".msg"));
      if (files.length === 0) return output.sendDone({ empty: true });
      const filename = files[0];
      const path = `${dir}/${filename}`;
      const bytes = fs.read(path);
      if (bytes === null) {
        return output.sendDone({
          error: errorEnvelope(
            ERR_PARSE,
            "mailbox/Watch",
            `cannot read ${path}`,
          ),
        });
      }
      const parsed = parseMsgFile(bytes, "mailbox/Watch");
      if (!parsed.ok) {
        // Drop malformed files rather than looping on them; the
        // envelope names the file for triage
        fs.remove(path);
        return output.sendDone({
          error: errorEnvelope(ERR_PARSE, "mailbox/Watch", parsed.reason),
        });
      }
      const schema = input.hasData("schema") ? input.getData("schema") : "";
      if (schema !== "" && parsed.value.headers.schema !== schema) {
        // Drained and rejected: the file is removed so a wrong-schema
        // job cannot loop the route
        fs.remove(path);
        return output.sendDone({
          error: errorEnvelope(
            ERR_BAD_INPUT,
            "mailbox/Watch",
            `schema mismatch: ${parsed.value.headers.schema ?? "none"}`,
          ),
        });
      }
      const record = {
        seq: filename.replace(/\.msg$/, ""),
        ...parsed.value.headers,
        ...parsed.value.body,
      };
      fs.remove(path);
      output.sendDone({ record });
    }
  }

  return new Watch();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
