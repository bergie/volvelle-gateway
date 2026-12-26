// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// Dependency-free EPUB reader for gateway-side pre-extraction
// (docs/reader.md §8, sys/book/ row): ZIP central-directory walk with
// zlib inflate, container.xml lookup, OPF spine order, and XHTML
// chapter conversion through lib/htmlmd.js. The device adapters
// (MicroFlo C++ on T-Deck, the platform host graphs) stay the
// normative consumers of the .epub; this pre-extracted cache is the
// big-host acceleration, mirroring the PDF path's PyMuPDF pattern
// (§8.3).
//
// ZIP64 is not supported (books are far below the 4 GB boundary).
// Data-descriptor entries read their sizes from the central directory,
// which is always present.

// @ts-check

import { inflateRawSync } from "node:zlib";

import { htmlToMarkdown, decodeEntities } from "./htmlmd.js";

const EOCD_SIG = 0x06054b50;
const CD_ENTRY_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/**
 * Read a little-endian unsigned integer from a buffer.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {4 | 2} width
 * @returns {number}
 */
function readUint(bytes, offset, width) {
	let value = 0;
	for (let i = width - 1; i >= 0; i--) {
		value = value * 256 + bytes[offset + i];
	}
	return value;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @returns {string}
 */
function readText(bytes, offset, length) {
	return new TextDecoder().decode(bytes.slice(offset, offset + length));
}

/**
 * Locate the End Of Central Directory record.
 *
 * @param {Uint8Array} bytes
 * @returns {number} byte offset of the EOCD signature
 */
export function findEocd(bytes) {
	const minStart = Math.max(0, bytes.length - (22 + 0xffff));
	for (let i = bytes.length - 22; i >= minStart; i--) {
		if (
			bytes[i] === 0x50 &&
			bytes[i + 1] === 0x4b &&
			bytes[i + 2] === 0x05 &&
			bytes[i + 3] === 0x06
		) {
			return i;
		}
	}
	return -1;
}

/**
 * One extracted ZIP entry.
 *
 * @typedef {Object} ZipEntry
 * @property {string} name
 * @property {Uint8Array} bytes inflated contents
 */

/**
 * Extract every entry of a ZIP archive.
 *
 * @param {Uint8Array} bytes
 * @returns {{ ok: true, entries: ZipEntry[] } | { ok: false, reason: string }}
 */
export function readZip(bytes) {
	const eocd = findEocd(bytes);
	if (eocd === -1) {
		return { ok: false, reason: "not a ZIP archive (no central directory)" };
	}
	const count = readUint(bytes, eocd + 10, 2);
	let offset = readUint(bytes, eocd + 16, 4);
	/** @type {ZipEntry[]} */
	const entries = [];
	for (let index = 0; index < count; index++) {
		if (readUint(bytes, offset, 4) !== CD_ENTRY_SIG) {
			return { ok: false, reason: "corrupt central directory entry" };
		}
		const method = readUint(bytes, offset + 10, 2);
		const compressedSize = readUint(bytes, offset + 20, 4);
		const nameLength = readUint(bytes, offset + 28, 2);
		const extraLength = readUint(bytes, offset + 30, 2);
		const commentLength = readUint(bytes, offset + 32, 2);
		const localOffset = readUint(bytes, offset + 42, 4);
		const name = readText(bytes, offset + 46, nameLength);
		const localNameLength = readUint(bytes, localOffset + 26, 2);
		const localExtraLength = readUint(bytes, localOffset + 28, 2);
		const dataStart = localOffset + 30 + localNameLength + localExtraLength;
		const compressed = bytes.slice(dataStart, dataStart + compressedSize);
		let contents;
		if (method === 0) {
			contents = compressed;
		} else if (method === 8) {
			try {
				contents = inflateRawSync(compressed);
			} catch {
				return { ok: false, reason: `cannot inflate ${name}` };
			}
		} else {
			return { ok: false, reason: `unsupported compression method ${method} for ${name}` };
		}
		entries.push({ name, bytes: contents });
		offset += 46 + nameLength + extraLength + commentLength;
	}
	return { ok: true, entries };
}

/**
 * @param {ZipEntry[]} entries
 * @param {string} name
 * @returns {Uint8Array | null}
 */
function entryByName(entries, name) {
	return entries.find((entry) => entry.name === name)?.bytes ?? null;
}

/**
 * One chapter of a book, in reading order.
 *
 * @typedef {Object} BookChapter
 * @property {string} title
 * @property {string} markdown
 */

/**
 * @typedef {Object} ExtractedBook
 * @property {string} title
 * @property {string} creator
 * @property {BookChapter[]} chapters
 */

/**
 * Extract a book: container.xml → OPF → spine order → chapters as
 * Markdown.
 *
 * @param {Uint8Array} bytes the .epub file bytes
 * @returns {{ ok: true, value: ExtractedBook } | { ok: false, reason: string }}
 */
export function extractEpub(bytes) {
	const zip = readZip(bytes);
	if (!zip.ok) return { ok: false, reason: zip.reason };
	const { entries } = zip;
	const container = entryByName(entries, "META-INF/container.xml");
	if (container === null) {
		return { ok: false, reason: "missing META-INF/container.xml" };
	}
	const containerText = new TextDecoder().decode(container);
	const opfPath = /full-path\s*=\s*["']([^"']+)["']/i.exec(containerText)?.[1];
	if (!opfPath) {
		return { ok: false, reason: "container.xml names no rootfile" };
	}
	const opfBytes = entryByName(entries, opfPath);
	if (opfBytes === null) {
		return { ok: false, reason: `missing package document ${opfPath}` };
	}
	const opf = new TextDecoder().decode(opfBytes);
	const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
	const title = decodeEntities(
		(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf)?.[1] ?? "").replace(/<[^>]*>/g, ""),
	).trim();
	const creator = decodeEntities(
		(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opf)?.[1] ?? "").replace(/<[^>]*>/g, ""),
	).trim();
	/** @type {Map<string, string>} */
	const manifest = new Map();
	for (const item of opf.matchAll(/<item\b[^>]*>/gi)) {
		const id = /\bid\s*=\s*["']([^"']+)["']/i.exec(item[0])?.[1];
		const href = decodeEntities(/\bhref\s*=\s*["']([^"']+)["']/i.exec(item[0])?.[1] ?? "");
		const mediaType = /\bmedia-type\s*=\s*["']([^"']+)["']/i.exec(item[0])?.[1] ?? "";
		if (id && href && mediaType.includes("xhtml")) {
			manifest.set(id, href);
		}
	}
	/** @type {BookChapter[]} */
	const chapters = [];
	for (const ref of opf.matchAll(/<itemref\b[^>]*idref\s*=\s*["']([^"']+)["'][^>]*\/?>/gi)) {
		const href = manifest.get(ref[1]);
		if (!href) continue;
		const entryPath = opfDir + href.replace(/^\.\//, "");
		const xhtml = entryByName(entries, entryPath) ?? entryByName(entries, href);
		if (xhtml === null) continue;
		const text = new TextDecoder().decode(xhtml);
		const docTitle = decodeEntities(tagTextCase(text, "title"));
		chapters.push({
			title: docTitle || `Chapter ${chapters.length + 1}`,
			markdown: htmlToMarkdown(text),
		});
	}
	if (chapters.length === 0) {
		return { ok: false, reason: "the spine holds no readable chapters" };
	}
	return { ok: true, value: { title: title || "Untitled", creator, chapters } };
}

/**
 * Case-insensitive inner-text read for one tag (the feed parser's
 * tagText, local copy to keep lib/epub.js independent of feedxml).
 *
 * @param {string} block
 * @param {string} tag
 * @returns {string}
 */
function tagTextCase(block, tag) {
	const open = new RegExp(`<(?:[a-zA-Z0-9-]+:)?${tag}((?:\\s[^<>]*)?)>`, "i").exec(block);
	if (!open) return "";
	const from = open.index + open[0].length;
	const close = new RegExp(`</(?:[a-zA-Z0-9-]+:)?${tag}\\s*>`, "i").exec(block.slice(from));
	return block.slice(from, close ? from + close.index : block.length).trim();
}
