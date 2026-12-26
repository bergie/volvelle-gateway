// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// OPDS catalog translation (docs/reader.md §8, the sys/opds/ adapter's
// gateway half): an OPDS 1.x document is an Atom feed of publication
// entries. The translator renders it as the Markdown page read.rom
// displays: one list entry per publication with an opds-acq:// link
// (§5.8), and the feed's rel="next" navigation link when present.
// Bounded and dependency-free, like the rest of lib/.

// @ts-check

import { decodeEntities } from "./htmlmd.js";

/**
 * @typedef {Object} OpdsEntry
 * @property {string} title
 * @property {string} author
 * @property {string} acquisitionUrl empty when the entry offers no download
 */

/**
 * @typedef {Object} OpdsPage
 * @property {OpdsEntry[]} entries
 * @property {string} nextUrl the rel="next" navigation link, empty when none
 */

/**
 * Read the inner text of one tag, case-insensitive, CDATA-tolerant.
 *
 * @param {string} block
 * @param {string} tag
 * @returns {string}
 */
function tagText(block, tag) {
	const open = new RegExp(`<(?:[a-zA-Z0-9-]+:)?${tag}((?:\\s[^<>]*)?)>`, "i").exec(block);
	if (!open) return "";
	const from = open.index + open[0].length;
	const close = new RegExp(`</(?:[a-zA-Z0-9-]+:)?${tag}\\s*>`, "i").exec(block.slice(from));
	const inner = block.slice(from, close ? from + close.index : block.length);
	const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>/.exec(inner.trim());
	return (cdata ? cdata[1] : inner).trim();
}

/**
 * Parse one OPDS document into entries and navigation.
 *
 * @param {string} atom
 * @returns {OpdsPage}
 */
export function parseOpds(atom) {
	/** @type {OpdsEntry[]} */
	const entries = [];
	for (const block of atom.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
		const body = block[1];
		const title = decodeEntities(tagText(body, "title"));
		const authorMatch = /<author\b[^>]*>[\s\S]*?<name[^>]*>([\s\S]*?)<\/name>/i.exec(body);
		const author = authorMatch ? decodeEntities(authorMatch[1].replace(/<[^>]*>/g, "").trim()) : "";
		/** @type {string} */
		let acquisitionUrl = "";
		for (const link of body.matchAll(/<link\b([^>]*?)\/?>/gi)) {
			const attrs = link[1];
			const rel = /\brel\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] ?? "";
			const href = decodeEntities(/\bhref\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] ?? "");
			if (!href) continue;
			if (rel.includes("acquisition") || /\btype\s*=\s*["']application\/(epub\+zip|pdf|zip)["']/i.test(attrs)) {
				acquisitionUrl = href;
				break;
			}
		}
		entries.push({ title, author, acquisitionUrl });
	}
	let nextUrl = "";
	for (const link of atom.matchAll(/<link\b([^>]*?)\/?>/gi)) {
		const attrs = link[1];
		if (/\brel\s*=\s*["']next["']/i.test(attrs)) {
			nextUrl = decodeEntities(/\bhref\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] ?? "");
			break;
		}
	}
	return { entries, nextUrl };
}

/**
 * Render an OPDS document as the Markdown page for read.rom: one list
 * entry per publication, the `Next Page` link at the end (§8: 15
 * entries per page, driven by the feed's own rel=next).
 *
 * @param {string} atom
 * @param {string} pageTitle
 * @returns {string}
 */
export function opdsToMarkdown(atom, pageTitle = "Catalog") {
	const { entries, nextUrl } = parseOpds(atom);
	/** @type {string[]} */
	const lines = [`# ${pageTitle}`];
	for (const entry of entries) {
		if (!entry.acquisitionUrl) continue;
		const label = entry.author ? `${entry.title} — ${entry.author}` : entry.title;
		lines.push(`- [${label}](opds-acq://${entry.acquisitionUrl})`);
	}
	if (nextUrl) {
		lines.push(`— [Next Page](${nextUrl})`);
	}
	return `${lines.join("\n")}\n`;
}
