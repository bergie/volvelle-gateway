/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * PoolRegister — lands a gated, modified fetch into the canonical
 * content-addressed pool (profiles/content-sync.md §3.2-§3.3): writes
 * `web/<url_hash>/meta.ndb` and `body.md`, bumps the object's `rev`
 * in place on genuine upstream changes, and never creates a second
 * object for the same canonical URL. The payload digest is recomputed
 * on every write.
 *
 * Defensive by contract: only messages whose gate passed and whose
 * body is a real modified fetch reach the store — re-verifications,
 * gate failures, and error-carrying messages relay unchanged. The rev
 * bump re-reads the stored meta, so a redirect re-keyed by HttpFetch
 * still lands on the right revision.
 *
 * The filesystem port is injectable for tests (lib/fs-port.js
 * MemoryFs) and defaults to real files under the gateway working root
 * (lib/node-fs.js).
 */

import { createHash } from "node:crypto";
// @ts-check
import { Component, fail } from "@noflo/assembly";
import { parseNdbBytes, serializeNdb } from "../../lib/ndb.js";
import { NodeFs } from "../../lib/node-fs.js";

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();

  class PoolRegister extends Component {
    constructor() {
      super({
        description:
          "Store a gated fetch in the content-addressed web pool with a rev bump (content-sync §3.2)",
        icon: "database",
        inPorts: {
          in: {
            datatype: "object",
            description: "Assembly message carrying the gated fetch result",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "Message with `stored` (meta map) and `revision` set",
          },
        },
        validates: { url_hash: "str", url: "str" },
      });
    }

    /**
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {{ sendDone(map?: Record<string, unknown>): void }} output
     */
    relay(msg, output) {
      // Defensive: only gated, modified fetches land in the pool
      if (
        msg.not_modified ||
        msg.gate !== "pass" ||
        typeof msg.body !== "string"
      ) {
        output.sendDone(msg);
        return;
      }
      const urlHash = /** @type {string} */ (msg.url_hash);
      const dir = `web/${urlHash}`;
      const metaPath = `${dir}/meta.ndb`;
      const existingBytes = fs.read(metaPath);
      let rev = 1;
      if (existingBytes !== null) {
        const existing = parseNdbBytes(existingBytes, "store/PoolRegister");
        if (!existing.ok) {
          // Never silently overwrite a corrupt object
          fail(
            msg,
            new Error(`pool meta corrupt: ${metaPath}: ${existing.reason}`),
          );
          output.sendDone(msg);
          return;
        }
        const last = Number.parseInt(existing.value.rev ?? "0", 10);
        rev = Number.isSafeInteger(last) && last > 0 ? last + 1 : 1;
      }
      const payloadSha256 = createHash("sha256")
        .update(msg.body, "utf8")
        .digest("hex");
      /** @type {Record<string, string>} */
      const meta = {
        url_hash: urlHash,
        canonical_url: /** @type {string} */ (msg.url),
        source_url:
          typeof msg.source_url === "string"
            ? msg.source_url
            : /** @type {string} */ (msg.url),
        fetched_url:
          typeof msg.fetched_url === "string"
            ? msg.fetched_url
            : /** @type {string} */ (msg.url),
        rev: String(rev),
        payload_sha256: payloadSha256,
        updated: String(Math.floor(Date.now() / 1000)),
        kind: typeof msg.kind === "string" ? msg.kind : "article",
      };
      if (typeof msg.resp_etag === "string") {
        meta.etag = msg.resp_etag;
      }
      if (typeof msg.resp_last_modified === "string") {
        meta.last_modified = msg.resp_last_modified;
      }
      const serialized = serializeNdb(meta, "store/PoolRegister");
      if (!serialized.ok) {
        fail(msg, new Error(serialized.reason));
        output.sendDone(msg);
        return;
      }
      // Both files before the message relays: a reader never sees a
      // meta record without its body
      fs.write(metaPath, new TextEncoder().encode(serialized.value));
      fs.write(`${dir}/body.md`, new TextEncoder().encode(msg.body));
      msg.stored = meta;
      msg.revision = rev;
      output.sendDone(msg);
    }
  }

  return new PoolRegister();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
