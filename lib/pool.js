// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// Shared pool-object writer for the canonical content store
// (profiles/content-sync.md §3.2-§3.3): web/<url_hash>/meta.ndb +
// body.md, revision bumped in place on genuine changes, SHA-256 payload
// digest, corrupt meta records never silently overwritten. Used by
// fetch/PoolRegister (fetch pipeline) and fetch/PollFeed (feed poller),
// so the §3.3 record shape stays identical wherever a body lands.

// @ts-check

import { createHash } from "node:crypto";

import { parseNdbBytes, serializeNdb } from "./ndb.js";

/**
 * Store (or update) one pool object. The meta record follows the §3.3
 * field set; ETag/Last-Modified persist for the next conditional fetch.
 *
 * @param {import("./fs-port.js").FsPort} fs
 * @param {{
 *   url_hash: string,
 *   url: string,
 *   source_url?: string,
 *   fetched_url?: string,
 *   archive_date?: string,
 *   body: string,
 *   kind?: string,
 *   etag?: string,
 *   last_modified?: string,
 * }} object_
 * @returns {{ ok: true, meta: Record<string, string>, rev: number } | { ok: false, reason: string }}
 */
export function storePoolObject(fs, object_) {
	const metaPath = `web/${object_.url_hash}/meta.ndb`;
	const existingBytes = fs.read(metaPath);
	let rev = 1;
	if (existingBytes !== null) {
		const existing = parseNdbBytes(existingBytes, "store/pool");
		if (!existing.ok) {
			return { ok: false, reason: `pool meta corrupt: ${metaPath}: ${existing.reason}` };
		}
		const last = Number.parseInt(existing.value.rev ?? "0", 10);
		rev = Number.isSafeInteger(last) && last > 0 ? last + 1 : 1;
	}
	/** @type {Record<string, string>} */
	const meta = {
		url_hash: object_.url_hash,
		canonical_url: object_.url,
		source_url: object_.source_url ?? object_.url,
		fetched_url: object_.fetched_url ?? object_.url,
		rev: String(rev),
		payload_sha256: createHash("sha256").update(object_.body, "utf8").digest("hex"),
		updated: String(Math.floor(Date.now() / 1000)),
		kind: object_.kind ?? "article",
	};
	if (object_.etag) meta.etag = object_.etag;
	if (object_.last_modified) meta.last_modified = object_.last_modified;
	if (object_.archive_date) meta.archive_date = object_.archive_date;
	const serialized = serializeNdb(meta, "store/pool");
	if (!serialized.ok) return { ok: false, reason: serialized.reason };
	// Both files before the caller reports success: a reader never sees
	// a meta record without its body
	fs.write(metaPath, new TextEncoder().encode(serialized.value));
	fs.write(`web/${object_.url_hash}/body.md`, new TextEncoder().encode(object_.body));
	return { ok: true, meta, rev };
}
