// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// ndb codec for the canonical content store (profiles/content-sync.md §1
// and §3.3 in the rrcp repository): one `key=value` pair per line, `#`
// comment lines and blank lines ignored, duplicate keys keep the first
// value (first wins, matching the spool message convention). Values are
// strings; numbers and booleans stringify on write.

// @ts-check

/**
 * @typedef {Record<string, string>} NdbRecord
 */

/**
 * Parse an ndb record from text.
 *
 * @param {string} text
 * @param {string} source component id for error messages
 * @returns {{ ok: true, value: NdbRecord } | { ok: false, reason: string }}
 */
export function parseNdb(text, source) {
	/** @type {NdbRecord} */
	const record = {}
	for (const [index, line] of text.split('\n').entries()) {
		const trimmed = line.trim()
		if (trimmed === '' || trimmed.startsWith('#')) continue
		const sep = trimmed.indexOf('=')
		if (sep <= 0) {
			return {
				ok: false,
				reason: `${source}: line ${index + 1} is not key=value: ${JSON.stringify(trimmed)}`,
			}
		}
		const key = trimmed.slice(0, sep)
		if (!(key in record)) record[key] = trimmed.slice(sep + 1)
	}
	return { ok: true, value: record }
}

/**
 * Parse an ndb record from bytes.
 *
 * @param {Uint8Array} bytes
 * @param {string} source component id for error messages
 * @returns {{ ok: true, value: NdbRecord } | { ok: false, reason: string }}
 */
export function parseNdbBytes(bytes, source) {
	return parseNdb(new TextDecoder('utf-8', { fatal: true }).decode(bytes), source)
}

/**
 * Decode a line-record value: %XX escapes resolved.
 *
 * @param {string} value
 * @returns {string}
 */
function decodeNdbLineValue(value) {
	return value.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex) =>
		String.fromCharCode(Number.parseInt(hex, 16)),
	)
}

/**
 * Encode a line-record value: percent, space, and equals signs escaped,
 * so one record per line stays unambiguous.
 *
 * @param {string} value
 * @returns {string}
 */
function encodeNdbLineValue(value) {
	return value
		.replace(/%/g, '%25')
		.replace(/ /g, '%20')
		.replace(/=/g, '%3D')
}

/**
 * Parse a multi-record ndb file: one record per line, each line a
 * space-separated key=value set (RRCP SPEC.md §7.1 shape). Values are
 * decoded from %XX escapes.
 *
 * @param {string} text
 * @param {string} source component id for error messages
 * @returns {{ ok: true, value: NdbRecord[] } | { ok: false, reason: string }}
 */
export function parseNdbLines(text, source) {
	/** @type {NdbRecord[]} */
	const records = []
	for (const [index, line] of text.split('\n').entries()) {
		const trimmed = line.trim()
		if (trimmed === '' || trimmed.startsWith('#')) continue
		/** @type {NdbRecord} */
		const record = {}
		for (const pair of trimmed.split(' ')) {
			const sep = pair.indexOf('=')
			if (sep <= 0) {
				return {
					ok: false,
					reason: `${source}: line ${index + 1} has a token without key=value: ${JSON.stringify(pair)}`,
				}
			}
			const key = pair.slice(0, sep)
			if (!(key in record)) record[key] = decodeNdbLineValue(pair.slice(sep + 1))
		}
		records.push(record)
	}
	return { ok: true, value: records }
}

/**
 * Serialize records into the one-record-per-line ndb shape. Values are
 * non-empty strings; spaces and equals signs are escaped as %XX.
 *
 * @param {Record<string, string>[]} records
 * @param {string} source component id for error messages
 * @returns {{ ok: true, value: string } | { ok: false, reason: string }}
 */
export function serializeNdbLines(records, source) {
	/** @type {string[]} */
	const lines = []
	for (const record of records) {
		/** @type {string[]} */
		const pairs = []
		for (const [key, value] of Object.entries(record)) {
			if (typeof value !== 'string' || value === '') {
				return { ok: false, reason: `${source}: ${key} is not a non-empty string` }
			}
			if (/[\s=]/.test(key) || /[\n]/.test(value)) {
				return { ok: false, reason: `${source}: ${key} value is not a line-safe token` }
			}
			pairs.push(`${key}=${encodeNdbLineValue(value)}`)
		}
		lines.push(pairs.join(' '))
	}
	return { ok: true, value: `${lines.join('\n')}${lines.length ? '\n' : ''}` }
}

/**
 * Serialize a record to ndb text. Values are strings, numbers, or
 * booleans; anything else (null, undefined) is skipped, nested values
 * are unrepresentable.
 *
 * @param {Record<string, unknown>} record
 * @param {string} source component id for error messages
 * @returns {{ ok: true, value: string } | { ok: false, reason: string }}
 */
export function serializeNdb(record, source) {
	/** @type {string[]} */
	const lines = []
	for (const [key, value] of Object.entries(record)) {
		if (value === null || value === undefined) continue
		if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
			return { ok: false, reason: `${source}: ${key} is not representable in ndb` }
		}
		const text = typeof value === 'boolean' ? (value ? '1' : '0') : String(value)
		if (text.includes('\n')) {
			return { ok: false, reason: `${source}: ${key} contains a newline` }
		}
		if (key.includes('\n') || key.includes('=')) {
			return { ok: false, reason: `${source}: invalid key ${JSON.stringify(key)}` }
		}
		lines.push(`${key}=${text}`)
	}
	return { ok: true, value: `${lines.join('\n')}\n` }
}
