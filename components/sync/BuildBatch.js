/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * BuildBatch — assembles a `content-sync` batch payload for one feed
 * slot (profiles/content-sync.md §4.1, rrcp repository): the replace-
 * class slot snapshot (header + index rows, one block), the append-
 * class item records, and — with the `bodies` latch — the article
 * blocks from the pool. The trailing `refs=` manifest enumerates the
 * batch's retained pool references for the receiver's refcount
 * reconciliation (§3.4).
 *
 * The delivery transport (RRCP envelopes, grades, custody) is the rrcp
 * implementation's job; this component pins the payload format and
 * hands it over as a string.
 */

// @ts-check
import { Component } from "@noflo/assembly";

import { serializeBatch } from "../../lib/batch.js";
import { parseNdbBytes, parseNdbLines } from "../../lib/ndb.js";
import { NodeFs } from "../../lib/node-fs.js";

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();

  class BuildBatch extends Component {
    constructor() {
      super({
        description:
          "Build a content-sync batch payload for one slot (content-sync §4.1)",
        icon: "gift",
        inPorts: {
          slot: {
            datatype: "string",
            control: true,
            description: "Slot name (feed-<slug>)",
          },
          bodies: {
            datatype: "boolean",
            control: true,
            default: false,
            description: "Include article blocks inline (latched)",
          },
          build: { datatype: "bang", description: "Build the batch" },
        },
        outPorts: {
          payload: {
            datatype: "string",
            description: "The #!-delimited batch stream",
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
      if (!input.hasData("build")) return;
      input.getData("build");
      const slot = input.hasData("slot") ? input.getData("slot") : "";
      // Index-slot families: feed-<slug> (reader.md §9.4) and
      // wallabag-<name> (reader.md §9 proactive ingest)
      if (
        typeof slot !== "string" ||
        !(slot.startsWith("feed-") || slot.startsWith("wallabag-")) ||
        slot.includes("/")
      ) {
        output.sendDone({
          error: [2, "sync/BuildBatch", "slot must be a feed-<slug> or wallabag-<name> name"],
        });
        return;
      }
      // The .fbp DSL carries JSON IIPs; any truthy latch value (the
      // number 1, a boolean true, the string "true") enables bodies
      const bodies = input.hasData("bodies")
        ? Boolean(input.getData("bodies"))
        : false;
      const slotBytes = fs.read(`slots/${slot}.ndb`);
      if (slotBytes === null) {
        output.sendDone({
          error: [3, "sync/BuildBatch", `slot ${slot} not found`],
        });
        return;
      }
      const slotText = new TextDecoder().decode(slotBytes);
      const records = parseNdbLines(slotText, "sync/BuildBatch");
      if (!records.ok) {
        output.sendDone({ error: [5, "sync/BuildBatch", records.reason] });
        return;
      }
      const header = records.value[0] ?? {};
      // The item directory mirrors the slot prefix: feed-<slug> keeps
      // items/<slug>, every other index slot (wallabag-<name>, §9)
      // stores its rows under items/<slot>
      const itemsDir = slot.startsWith("feed-") ? slot.slice(5) : slot;
      /** @type {Parameters<typeof serializeBatch>[0]["blocks"]} */
      const blocks = [
        {
          kind: "slot",
          args: { name: slot, rev: header.rev ?? "0" },
          bytes: slotBytes,
        },
      ];
      /** @type {[string, string][]} */
      const refs = [];
      for (const row of records.value.slice(1)) {
        if (!row.cursor || !row.guid_hash) continue;
        const itemBytes = fs.read(
          `items/${itemsDir}/${row.cursor.padStart(8, "0")}.ndb`,
        );
        if (itemBytes === null) continue;
        blocks.push({
          kind: "item",
          args: {
            slot,
            cursor: row.cursor,
            guid_hash: row.guid_hash,
            url_hash: row.url_hash ?? "",
          },
          bytes: itemBytes,
        });
        if (row.url_hash) refs.push([slot, row.url_hash]);
        if (bodies && row.url_hash) {
          const body = fs.read(`web/${row.url_hash}/body.md`);
          const meta = fs.read(`web/${row.url_hash}/meta.ndb`);
          if (body !== null) {
            let rev = "1";
            // Pool meta is single-record ndb (one key per line)
            if (meta !== null) {
              const parsedMeta = parseNdbBytes(meta, "sync/BuildBatch");
              if (parsedMeta.ok) rev = parsedMeta.value.rev ?? "1";
            }
            blocks.push({
              kind: "article",
              args: { url_hash: row.url_hash, rev },
              bytes: body,
            });
          }
        }
      }
      const serialized = serializeBatch({ blocks, refs }, "sync/BuildBatch");
      if (!serialized.ok) {
        output.sendDone({ error: [2, "sync/BuildBatch", serialized.reason] });
        return;
      }
      output.sendDone({ payload: serialized.value });
    }
  }

  return new BuildBatch();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
