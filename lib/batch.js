// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// content-sync batch stream codec (profiles/content-sync.md §4.1, rrcp
// repository): `#!`-delimited blocks, one per record, plus the trailing
// reference manifest. Each block:
//
//   #! <kind> <byte-length> <args...> sha256=<hex>
//   <bytes>
//
// Args are space-separated key=value tokens (values may be %-escaped by
// callers via lib/ndb.js helpers; this codec treats them as opaque
// tokens). The manifest closes the stream:
//
//   refs=<slot>:<url_hash>
//  <slot>:<url_hash>
//
// (further pairs newline-continued with a single leading space).

// @ts-check

import { createHash } from "node:crypto";

/**
 * @typedef {Object} BatchBlock
 * @property {string} kind slot | event | item | article
 * @property {Record<string, string>} args
 * @property {Uint8Array} bytes
 */

/**
 * @typedef {Object} Batch
 * @property {BatchBlock[]} blocks
 * @property {[string, string][]} refs slot → url_hash pairs
 */

/**
 * Serialize blocks into the batch stream.
 *
 * @param {Batch} batch
 * @param {string} source component id for error messages
 * @returns {{ ok: true, value: string } | { ok: false, reason: string }}
 */
export function serializeBatch(batch, source) {
	/** @type {string[]} */
	const out = [];
	for (const block of batch.blocks) {
		if (!["slot", "event", "item", "article"].includes(block.kind)) {
			return { ok: false, reason: `${source}: unknown block kind ${block.kind}` };
		}
		const sha256 = createHash("sha256").update(block.bytes).digest("hex");
		const args = Object.entries(block.args)
			.map(([key, value]) => `${key}=${value}`)
			.join(" ");
		out.push(
			`#! ${block.kind} ${block.bytes.length} ${args} sha256=${sha256}`,
			// The decoder(new TextDecoder().decode()) round trip keeps the
			// stream a text document: binary payloads are not part of this
			// prototype's record set
			new TextDecoder().decode(block.bytes),
		);
	}
	if (batch.refs.length > 0) {
		const [first, ...rest] = batch.refs;
		out.push(`refs=${first[0]}:${first[1]}`);
		for (const [slot, urlHash] of rest) {
			out.push(` ${slot}:${urlHash}`);
		}
	}
	return { ok: true, value: `${out.join("\n")}\n` };
}

/**
 * Parse a batch stream, verifying every block's byte length and digest.
 *
 * @param {string} text
 * @param {string} source component id for error messages
 * @returns {{ ok: true, value: Batch } | { ok: false, reason: string }}
 */
export function parseBatch(text, source) {
	/** @type {BatchBlock[]} */
	const blocks = [];
	/** @type {[string, string][]} */
	const refs = [];
	const lines = text.split("\n");
	let index = 0;
	while (index < lines.length) {
		const line = lines[index];
		if (line === "" || line === "\r") {
			index += 1;
			continue;
		}
		if (line.startsWith("refs=")) {
			refs.push(...parseRefsValue(line.slice(5)));
			index += 1;
			continue;
		}
		if (line.startsWith(" ") && refs.length > 0) {
			refs.push(...parseRefsValue(line.slice(1)));
			index += 1;
			continue;
		}
		if (!line.startsWith("#! ")) {
			return { ok: false, reason: `${source}: line ${index + 1} is not a block header: ${JSON.stringify(line.slice(0, 40))}` };
		}
		const header = /^#! (\S+) (\d+)(?: (.+))? sha256=([0-9a-f]{64})$/.exec(line);
		if (!header) {
			return { ok: false, reason: `${source}: line ${index + 1} is a malformed block header` };
		}
		const [, kind, lengthText, argsText, sha256] = header;
		const length = Number.parseInt(lengthText, 10);
		/** @type {string[]} */
		const payload = [];
		let taken = 0;
		index += 1;
		while (index < lines.length && taken < length) {
			payload.push(lines[index]);
			taken += lines[index].length + 1;
			index += 1;
		}
		const bytes = new TextEncoder().encode(`${payload.join("\n")}\n`);
		if (bytes.length !== length) {
			return { ok: false, reason: `${source}: ${kind} block declares ${length} bytes, payload is ${bytes.length}` };
		}
		const digest = createHash("sha256").update(bytes).digest("hex");
		if (digest !== sha256) {
			return { ok: false, reason: `${source}: ${kind} block digest mismatch` };
		}
		/** @type {Record<string, string>} */
		const args = {};
		for (const pair of (argsText ?? "").split(" ")) {
			if (!pair) continue;
			const sep = pair.indexOf("=");
			if (sep > 0) args[pair.slice(0, sep)] = pair.slice(sep + 1);
		}
		blocks.push({ kind, args, bytes });
	}
	return { ok: true, value: { blocks, refs } };
}

/**
 * Parse the refs value into pairs.
 *
 * @param {string} value
 * @returns {[string, string][]}
 */
function parseRefsValue(value) {
	/** @type {[string, string][]} */
	const pairs = [];
	for (const pair of value.split(" ")) {
		if (!pair) continue;
		const sep = pair.indexOf(":");
		if (sep > 0) pairs.push([pair.slice(0, sep), pair.slice(sep + 1)]);
	}
	return pairs;
}
