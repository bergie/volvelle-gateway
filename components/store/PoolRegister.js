/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * PoolRegister — lands a gated, modified fetch into the canonical
 * content-addressed pool (profiles/content-sync.md §3.2-§3.3) through
 * the shared lib/pool.js writer: web/<url_hash>/meta.ndb and body.md,
 * rev bumped in place on genuine upstream changes, never a second
 * object for the same canonical URL.
 *
 * Defensive by contract: only messages whose gate passed and whose
 * body is a real modified fetch reach the store — re-verifications,
 * gate failures, and error-carrying messages relay unchanged.
 */

// @ts-check
import { Component, fail } from "@noflo/assembly";

import { NodeFs } from "../../lib/node-fs.js";
import { storePoolObject } from "../../lib/pool.js";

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
      // Defensive: only gated, modified fetches land in the pool.
      // Site outlines (body_kind opml, §3.3) cache under var/cache/toc
      // instead and skip the pool entirely
      if (
        msg.not_modified ||
        msg.gate !== "pass" ||
        msg.body_kind === "opml" ||
        typeof msg.body !== "string"
      ) {
        output.sendDone(msg);
        return;
      }
      const stored = storePoolObject(fs, {
        url_hash: /** @type {string} */ (msg.url_hash),
        url: /** @type {string} */ (msg.url),
        source_url:
          typeof msg.source_url === "string" ? msg.source_url : undefined,
        fetched_url:
          typeof msg.fetched_url === "string" ? msg.fetched_url : undefined,
        archive_date:
          typeof msg.archive_date === "string" ? msg.archive_date : undefined,
        body: msg.body,
        kind: typeof msg.kind === "string" ? msg.kind : "article",
        etag: typeof msg.resp_etag === "string" ? msg.resp_etag : undefined,
        last_modified:
          typeof msg.resp_last_modified === "string"
            ? msg.resp_last_modified
            : undefined,
      });
      if (!stored.ok) {
        fail(msg, new Error(stored.reason));
        output.sendDone(msg);
        return;
      }
      msg.stored = stored.meta;
      msg.revision = stored.rev;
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
