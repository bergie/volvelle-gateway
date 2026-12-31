// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// Minimal RSS 2.0 + Atom feed parser (docs/reader.md §9.4): bounded,
// dependency-free, tolerant of CDATA and namespace prefixes. The poller
// consumes the parsed shape; channel-level <source:self> (the Source
// namespace, source.scripting.com) canonicalizes feeds reached under
// multiple URLs, and item-level <source:markdown> / <source:linkFull>
// carry the lossless Markdown body and the unshortened link.

// @ts-check

import { decodeEntities } from "./htmlmd.js";

/**
 * @typedef {Object} FeedItem
 * @property {string} title
 * @property {string} link the item link (may be a shortener)
 * @property {string} linkFull the unshortened link when declared
 * @property {string} guid the item identity (RSS guid or Atom id)
 * @property {string} author the byline: item author, else the channel
 *   author, else the channel source:account (reader.md §9.4)
 * @property {number} published unix seconds, 0 when absent
 * @property {string} descriptionHtml the RSS description / Atom content
 * @property {string} markdownBody the lossless Markdown body when declared
 */

/**
 * @typedef {Object} Feed
 * @property {"rss" | "atom" | "json"} kind
 * @property {string} title
 * @property {string} selfUrl the canonical feed URL when declared
 * @property {FeedItem[]} items
 */

/**
 * Extract the inner text of one tag occurrence within a block,
 * handling CDATA and namespace prefixes.
 *
 * @param {string} block
 * @param {string} tag tag name without prefix, matched with any prefix
 * @returns {string} empty when absent
 */
/**
 * Extract the inner text of one tag occurrence within a block,
 * handling CDATA. A tag argument containing a colon ("source:markdown",
 * "content:encoded") matches literally, any leading prefix allowed in
 * the close. A plain tag name matches only unprefixed tags, so a
 * search for `link` never swallows `<atom:link …>`.
 *
 * @param {string} block
 * @param {string} tag tag name, with namespace prefix when needed
 * @returns {string} empty when absent
 */
export function tagText(block, tag) {
	const literal = tag.includes(":");
	const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
	const openPattern = literal
		? `<(?:[a-zA-Z0-9-]+:)?${escaped}((?:\\s[^<>]*)?)>`
		: `<(?![a-zA-Z0-9-]+:)${escaped}((?:\\s[^<>]*)?)>`
	const closePattern = literal
		? `</(?:[a-zA-Z0-9-]+:)?${escaped}\\s*>`
		: `</${escaped}\\s*>`
	const open = new RegExp(openPattern, "i").exec(block);
	if (!open) return "";
	const from = open.index + open[0].length;
	const close = new RegExp(closePattern, "i").exec(block.slice(from));
	const end = close ? from + close.index : block.length;
	const inner = block.slice(from, end);
	const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>/.exec(inner.trim());
	return (cdata ? cdata[1] : inner).trim();
}

/**
 * Parse a unix timestamp from RFC 822 / RFC 3339 dates; 0 when absent.
 *
 * @param {string} text
 * @returns {number}
 */
export function parseTimestamp(text) {
	if (!text) return 0;
	const value = Date.parse(text.trim());
	return Number.isFinite(value) ? Math.floor(value / 1000) : 0;
}

/**
 * Parse an RSS 2.0 or Atom document into the poller's feed shape.
 *
 * @param {string} xml
 * @returns {Feed}
 */
export function parseFeed(xml) {
	const trimmed = xml.trimStart();
	if (trimmed.startsWith("{")) {
		const parsed = parseJsonFeed(trimmed);
		return parsed ?? { kind: "json", title: "", selfUrl: "", items: [] };
	}
	const entryMatch = /<entry\b[\s\S]*?<\/entry>/i.exec(xml);
	const isAtom = Boolean(
		entryMatch || /<feed\b[^>]*xmlns(:[a-zA-Z0-9-]+)?\s*=\s*["']http:\/\/www\.w3\.org\/2005\/Atom["']/i.exec(xml),
	);
	// Channel-level author fallbacks come from the head, before the
	// first item block, so an item-level <author> never counts as the
	// channel's (reader.md §9.4)
	const firstBlock = isAtom ? xml.search(/<entry\b/i) : xml.search(/<item\b/i);
	const head = firstBlock > 0 ? xml.slice(0, firstBlock) : xml;
	const channelAuthor = tagText(head, "author");
	const channelAccount = tagText(head, "source:account");
	/** @type {Feed} */
	const feed = {
		kind: isAtom ? "atom" : "rss",
		title: tagText(xml, "title"),
		selfUrl: tagText(xml, "source:self").startsWith("http") ? tagText(xml, "source:self") : "",
		items: [],
	};
	const blocks = isAtom
		? [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)]
		: [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
	for (const block of blocks) {
		const body = block[1];
		/** @type {FeedItem} */
		const item = {
			title: decodeEntities(tagText(body, "title")),
			link: "",
			linkFull: "",
			guid: "",
			author: "",
			published: 0,
			descriptionHtml: "",
			markdownBody: "",
		};
		if (isAtom) {
			item.link = atomLink(body);
			item.guid = tagText(body, "id");
			item.published = parseTimestamp(tagText(body, "published") || tagText(body, "updated"));
			// Atom type="html" content is entity-escaped
			item.descriptionHtml = decodeEntities(tagText(body, "content") || tagText(body, "summary"));
		} else {
			item.link = decodeEntities(tagText(body, "link"));
			item.guid = decodeEntities(tagText(body, "guid"));
			item.published = parseTimestamp(tagText(body, "pubdate") || tagText(body, "dc:date"));
			// content:encoded is the full body; description is the excerpt.
			// Escaped HTML is the common RSS encoding, so entities decode
			item.descriptionHtml = decodeEntities(
				tagText(body, "content:encoded") || tagText(body, "description"),
			);
		}
			// The Source namespace (source.scripting.com), RSS 2.0 only.
			// The body is XML text content, so entities unescape — that is
			// the XML parser's job, not Markdown flattening (§9.4 verbatim)
			item.markdownBody = decodeEntities(tagText(body, "source:markdown"));
			item.linkFull = decodeEntities(tagText(body, "source:linkFull"));
			item.author = decodeEntities(
				itemAuthor(body, channelAuthor, channelAccount),
			);
		feed.items.push(item);
	}
	return feed;
}

/**
 * Resolve an item byline (reader.md §9.4 BonBon front-matter synthesis):
 * the item's own author (`<author>` or Dublin Core `<dc:creator>`), else
 * the channel author, else the channel `source:account`. An RSS 2.0
 * `email (Name)` author keeps the name; an Atom person record unwraps
 * to its `<name>`.
 *
 * @param {string} body the item block
 * @param {string} channelAuthor the channel-level author text
 * @param {string} channelAccount the channel-level source:account text
 * @returns {string}
 */
function itemAuthor(body, channelAuthor, channelAccount) {
	let raw = tagText(body, "author") || tagText(body, "dc:creator") || channelAuthor || channelAccount;
	if (/<name[\s>]/i.test(raw)) raw = tagText(raw, "name");
	const emailed = /^\S+@\S+\s*\((.+)\)\s*$/.exec(raw);
	if (emailed) raw = emailed[1];
	return raw.trim();
}

/**
 * Parse a JSON Feed document (jsonfeed.org 1.0/1.1). JSON Feed entries
 * always take the §9.4 fallback path: no Source namespace, so
 * `content_html` runs the §8.2 conversion and `content_text` is the
 * plain-text body stored verbatim.
 *
 * @param {string} text
 * @returns {Feed | null} null when the document is not a JSON Feed
 */
function parseJsonFeed(text) {
	/** @type {any} */
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		return null;
	}
	if (!data || typeof data !== "object" || !Array.isArray(data.items)) {
		return null;
	}
	const channelAuthor = personName(data.authors?.[0]) || personName(data.author);
	/** @type {Feed} */
	const feed = {
		kind: "json",
		title: typeof data.title === "string" ? data.title : "",
		selfUrl: typeof data.feed_url === "string" ? data.feed_url : "",
		items: [],
	};
	for (const entry of data.items) {
		if (!entry || typeof entry !== "object") continue;
		/** @type {FeedItem} */
		const item = {
			title: typeof entry.title === "string" ? entry.title : "",
			link: typeof entry.url === "string" ? entry.url : "",
			linkFull: "",
			guid: entry.id === undefined ? "" : String(entry.id),
			author:
				personName(entry.authors?.[0]) ||
				personName(entry.author) ||
				channelAuthor,
			published:
				parseTimestamp(typeof entry.date_published === "string" ? entry.date_published : "") ||
				parseTimestamp(typeof entry.date_modified === "string" ? entry.date_modified : ""),
			descriptionHtml:
				typeof entry.content_html === "string" ? entry.content_html : "",
			markdownBody:
				typeof entry.content_text === "string" ? entry.content_text : "",
		};
		feed.items.push(item);
	}
	return feed;
}

/**
 * The display name of a JSON Feed person record (1.1 authors array or
 * the 1.0 singular author).
 *
 * @param {unknown} person
 * @returns {string}
 */
function personName(person) {
	if (!person || typeof person !== "object") return "";
	const name = /** @type {{ name?: unknown }} */ (person).name;
	return typeof name === "string" ? name : "";
}

/**
 * The alternate (or first) link href of an Atom entry.
 *
 * @param {string} body
 * @returns {string}
 */
function atomLink(body) {
	const links = [...body.matchAll(/<link\b([^>]*?)\/>/gi)];
	for (const link of links) {
		const attrs = link[1];
		if (/rel\s*=\s*["']alternate["']/i.test(attrs) || !/rel\s*=/i.test(attrs)) {
			return decodeEntities(/href\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] ?? "");
		}
	}
	return "";
}
