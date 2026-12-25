// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// HTML-to-Markdown emitter (docs/reader.md §8.2) producing the Markdown
// subset read.rom renders (§5.2): ATX headings, paragraphs, bullet and
// numbered lists, blockquotes, fenced code blocks, horizontal rules,
// bold/italic/code spans, links, and images. Tables flatten to
// pipe-joined rows. This is the no-DOM, bounded-memory path for
// gate-passed HTML — Readability extraction is Stage 2's (the browser
// WebExtension's) job on harder pages.
//
// Stripping rules (§8.2): script/style/nav/aside and friends with their
// content, comments, tracking pixels (width or height ≤ 2), and
// cookie/consent/paywall/newsletter modal containers (balanced scan).
// Image alt fallback order: img[alt], parent figcaption, img[title]/
// aria-label, then the cleaned filename stem with generic and UUID
// stems dropped.

// @ts-check

const VOID_TAGS = new Set([
	"img", "br", "hr", "input", "meta", "link", "source", "wbr", "area", "col", "embed", "track",
]);

/** Elements removed together with their content. */
const STRIP_WITH_CONTENT = new Set([
	"script", "style", "nav", "aside", "template", "head", "iframe", "svg",
	"form", "noscript", "button", "select", "option", "label", "dialog",
	// The caption text is already injected as the image alt (§8.2) before
	// the walk, so the element itself is stripped
	"figcaption",
]);

/** Container elements the modal strip may remove. */
const CONTAINER_TAGS = new Set([
	"div", "section", "article", "aside", "nav", "table", "form",
	"main", "header", "footer",
]);

/** Modal container markers (§8.2: cookie/paywall modals). */
const MODAL_PATTERN = /(cookie|consent|paywall|newsletter)/i;

const HEADER_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

const PARAGRAPH_TAGS = new Set([
	"p", "div", "section", "article", "header", "footer", "main",
	"figure", "figcaption", "address", "dl", "dt", "dd", "details", "summary",
]);

const LIST_TAGS = new Set(["ul", "ol"]);

/**
 * Entity decode map plus numeric character references.
 *
 * @type {Record<string, string>}
 */
const NAMED_ENTITIES = {
	amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
	copy: "\u00a9", reg: "\u00ae", trade: "\u2122", hellip: "\u2026",
	ndash: "\u2013", mdash: "\u2014", lsquo: "\u2018", rsquo: "\u2019",
	ldquo: "\u201c", rdquo: "\u201d", middot: "\u00b7", bull: "\u2022",
};

/**
 * Decode HTML entities in a text run.
 *
 * @param {string} text
 * @returns {string}
 */
export function decodeEntities(text) {
	return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
		if (body[0] === "#") {
			const code = body[1] === "x" || body[1] === "X"
				? Number.parseInt(body.slice(2), 16)
				: Number.parseInt(body.slice(1), 10);
			return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff
				? String.fromCodePoint(code)
				: match;
		}
		return NAMED_ENTITIES[body.toLowerCase()] ?? match;
	});
}

/**
 * Collapse a text run: entities decoded, whitespace runs to single
 * spaces, non-breaking spaces to spaces.
 *
 * @param {string} text
 * @returns {string}
 */
function collapseText(text) {
	return decodeEntities(text).replace(/[\s\u00a0]+/g, " ");
}

/**
 * Read an attribute value out of a tag string.
 *
 * @param {string} tag full open-tag text
 * @param {string} name attribute name
 * @returns {string} decoded value, empty when absent
 */
function attr(tag, name) {
	const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
	return decodeEntities(match?.[2] ?? match?.[3] ?? match?.[4] ?? "");
}

/**
 * True when an attribute value is a generic filename stem worth
 * dropping (§8.2: `img_001`, UUID strings).
 *
 * @param {string} stem
 * @returns {boolean}
 */
function isGenericStem(stem) {
	return (
		/^(img|image|photo|picture|media|Untitled)[-_ ]?\d*$/i.test(stem) ||
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stem) ||
		/^[0-9a-f]{32}$/i.test(stem)
	);
}

/**
 * The image alt fallback chain (§8.2).
 *
 * @param {string} tag the img open tag
 * @param {string | null} figcaption the enclosing figure's caption, when seen
 * @returns {string}
 */
export function imageAlt(tag, figcaption) {
	for (const candidate of [
		attr(tag, "alt"),
		figcaption ?? "",
		attr(tag, "title"),
		attr(tag, "aria-label"),
	]) {
		const cleaned = collapseText(candidate).trim();
		if (cleaned) return cleaned;
	}
	const src = attr(tag, "src");
	const stem = src.split("/").pop()?.split("?")[0].replace(/\.[a-zA-Z0-9]+$/, "") ?? "";
	const cleaned = collapseText(stem).replace(/[-_]+/g, " ").trim();
	return isGenericStem(stem) ? "" : cleaned;
}

/**
 * Find the index just past the matching close tag of an element,
 * counting same-name nesting (depth-first scan, no DOM).
 *
 * @param {string} html
 * @param {string} tag
 * @param {number} from index of the open tag's '<'
 * @returns {number} index past the matching close tag, or html.length
 */
function matchingClose(html, tag, from) {
	const pattern = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
	pattern.lastIndex = html.indexOf(">", from) + 1;
	let depth = 1;
	for (let match = pattern.exec(html); match; match = pattern.exec(html)) {
		depth += match[1] === "/" ? -1 : 1;
		if (depth === 0) return match.index + match[0].length;
	}
	return html.length;
}

/**
 * True when an img tag is a tracking pixel (§8.2: width or height ≤ 2).
 *
 * @param {string} tag
 * @returns {boolean}
 */
function isTrackingPixel(tag) {
	for (const name of ["width", "height"]) {
		const value = Number.parseInt(attr(tag, name), 10);
		if (Number.isSafeInteger(value) && value >= 0 && value <= 2) return true;
	}
	return false;
}

/**
 * Give every figure's images the figcaption alt before the main walk:
 * a simple balanced scan over top-level figure blocks.
 *
 * @param {string} html
 * @returns {string}
 */
function applyFigcaptions(html) {
	let result = "";
	let cursor = 0;
	for (;;) {
		const open = /<figure\b[^>]*>/i.exec(html.slice(cursor));
		if (!open) return result + html.slice(cursor);
		const start = cursor + open.index;
		const end = matchingClose(html, "figure", start);
		let block = html.slice(start, end);
		const caption = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i.exec(block);
		if (caption) {
			const captionText = collapseText(caption[1].replace(/<[^>]*>/g, " ")).trim();
			block = block.replace(/<img\b[^>]*>/gi, (tag) =>
				attr(tag, "alt") ? tag : tag.replace(/>$/, ` alt="${captionText.replace(/"/g, "&quot;")}">`),
			);
		}
		result += html.slice(cursor, start) + block;
		cursor = end;
	}
}

/**
 * Convert gate-passed HTML into the read.rom Markdown subset.
 *
 * @param {string} html
 * @returns {string} the Markdown text (possibly empty for empty pages)
 */
export function htmlToMarkdown(html) {
	const source = applyFigcaptions(html);
	/** @type {string[]} */
	const out = [];
	/** @type {string} */
	let inline = "";
	/** @type {string | null} */
	let cell = null;
	/** @type {{ ordered: boolean, index: number }[]} */
	const lists = [];
	/** @type {{ kind: string, level?: number, ordered?: boolean, index?: number, depth?: number } | null} */
	let block = null;
	let quoteDepth = 0;
	/** @type {string[] | null} */
	let row = null;
	/** @type {string[]} */
	const linkStack = [];

	/**
	 * Prefix a line for the enclosing blockquote depth.
	 *
	 * @param {string} line
	 * @returns {string}
	 */
	const quotePrefix = (line) => "> ".repeat(quoteDepth) + line;

	/**
	 * Flush the inline buffer as the current block's Markdown.
	 *
	 * @param {(text: string) => string[]} render renders the block from the trimmed text
	 * @returns {void}
	 */
	const flush = (render) => {
		const text = inline.trim();
		inline = "";
		if (!text) return;
		out.push(...render(text));
	};

	/** Flush a plain paragraph (blockquote-prefixed). */
	const flushParagraph = () => {
		flush((text) => [quotePrefix(text)]);
	};

	/** Flush the inline buffer according to the current block context. */
	const flushBlock = () => {
		if (block?.kind === "h") {
			const level = block.level ?? 1;
			flush((text) => [quotePrefix(`${"#".repeat(level)} ${text}`)]);
		} else if (block?.kind === "li") {
			flush((text) => {
				const list = lists[lists.length - 1];
				const depth = Math.max(0, lists.length - 1);
				const indent = "  ".repeat(depth);
				const marker = list?.ordered ? `${list.index}. ` : "- ";
				return [quotePrefix(indent + marker + text)];
			});
		} else {
			flushParagraph();
		}
		block = null;
	};

	/**
	 * @param {string} tag
	 * @returns {boolean}
	 */
	const isBlockTag = (tag) =>
		HEADER_TAGS.has(tag) || PARAGRAPH_TAGS.has(tag) || LIST_TAGS.has(tag) ||
		tag === "blockquote" || tag === "pre" || tag === "table" || tag === "tr";

	/**
	 * Walk a pre block: raw text until the matching close, tags stripped.
	 *
	 * @param {number} from index of the pre open tag
	 * @returns {number} index past the close tag
	 */
	const walkPre = (from) => {
		const end = matchingClose(source, "pre", from);
		const inner = source.slice(source.indexOf(">", from) + 1, end - "</pre>".length);
		const text = decodeEntities(inner.replace(/<[^>]*>/g, "")).replace(/^\n/, "");
		flushParagraph();
		out.push("```", text.replace(/\n$/, ""), "```");
		return end;
	};

	let i = 0;
	while (i < source.length) {
		const next = source.indexOf("<", i);
		const textEnd = next === -1 ? source.length : next;
		if (textEnd > i) {
			const text = collapseText(source.slice(i, textEnd));
			if (cell !== null) {
				// Table cell text accumulates separately from body text
				cell += cell && !cell.endsWith(" ") && text.startsWith(" ") ? text : text.trimStart();
			} else if (text.trim() || inline.trim()) {
				inline += inline && !inline.endsWith(" ") && text.startsWith(" ") ? text : text.trimStart();
			}
		}
		if (next === -1) break;
		i = next;
		if (source.startsWith("<!--", i)) {
			const end = source.indexOf("-->", i);
			i = end === -1 ? source.length : end + 3;
			continue;
		}
		if (source[i + 1] === "!" || source[i + 1] === "?") {
			// Doctypes, CDATA sections, and processing instructions are
			// skipped whole; a '<' inside them is markup, not text
			const end = source.indexOf(">", i);
			i = end === -1 ? source.length : end + 1;
			continue;
		}
		const tagMatch = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/.exec(source.slice(i));
		if (!tagMatch) {
			// A stray '<' is text
			inline += "<";
			i += 1;
			continue;
		}
		const full = tagMatch[0];
		const tag = tagMatch[1].toLowerCase();
		const closing = full[1] === "/";
		i += full.length;
		if (STRIP_WITH_CONTENT.has(tag) && !closing) {
			i = matchingClose(source, tag, i - full.length);
			continue;
		}
		if (
			!closing &&
			CONTAINER_TAGS.has(tag) &&
			MODAL_PATTERN.test(`${attr(full, "class")} ${attr(full, "id")}`)
		) {
			// Cookie/consent/paywall/newsletter modal containers go with
			// their whole balanced content (§8.2)
			i = matchingClose(source, tag, i - full.length);
			continue;
		}
		if (tag === "pre" && !closing) {
			i = walkPre(i - full.length);
			continue;
		}
		if (tag === "img" && !closing) {
			if (isTrackingPixel(full)) continue;
			const alt = imageAlt(full, null);
			const src = attr(full, "src");
			if (src) inline += `![${alt}](${src})`;
			continue;
		}
		if (tag === "br" && !closing) {
			inline += " ";
			continue;
		}
		if (tag === "hr" && !closing) {
			flushBlock();
			out.push(quotePrefix("---"));
			continue;
		}
		if (tag === "a") {
			if (closing) {
				const href = linkStack.pop() ?? "";
				inline += `](${href})`;
			} else {
				linkStack.push(attr(full, "href"));
				inline += "[";
			}
			continue;
		}
		if (tag === "strong" || tag === "b") {
			inline += closing ? "**" : "**";
			continue;
		}
		if (tag === "em" || tag === "i") {
			inline += "*";
			continue;
		}
		if (tag === "code") {
			inline += "`";
			continue;
		}
		if (tag === "blockquote") {
			flushBlock();
			quoteDepth += closing ? -1 : 1;
			if (quoteDepth < 0) quoteDepth = 0;
			continue;
		}
		if (LIST_TAGS.has(tag)) {
			// A nested list opening inside an li must flush the li with
			// its marker, not as a plain paragraph
			flushBlock();
			if (closing) {
				lists.pop();
			} else {
				lists.push({ ordered: tag === "ol", index: 0 });
			}
			continue;
		}
		if (tag === "li") {
			if (closing) {
				flushBlock();
			} else {
				flushBlock();
				const list = lists[lists.length - 1];
				if (list?.ordered) list.index += 1;
				block = { kind: "li" };
			}
			continue;
		}
		if (HEADER_TAGS.has(tag)) {
			if (closing) {
				flushBlock();
			} else {
				flushBlock();
				block = { kind: "h", level: Number.parseInt(tag[1], 10) };
			}
			continue;
		}
		if (tag === "table") {
			if (closing) flushBlock();
			continue;
		}
		if (tag === "tr") {
			if (closing) {
				if (row) {
					const cells = row.map((value) => value.trim()).filter(Boolean);
					if (cells.length) out.push(quotePrefix(cells.join(" | ")));
				}
				row = null;
				cell = null;
			} else {
				flushBlock();
				row = [];
			}
			continue;
		}
		if (tag === "td" || tag === "th") {
			if (closing) {
				if (row && cell !== null) row.push(cell.trim());
				cell = null;
			} else {
				cell = "";
			}
			continue;
		}
		if (isBlockTag(tag)) {
			flushBlock();
			if (!closing && PARAGRAPH_TAGS.has(tag)) {
				block = { kind: "p" };
			}
			continue;
		}
		// Unknown or inline-irrelevant tags are ignored
	}
	flushBlock();
	return out.join("\n") + (out.length ? "\n" : "");
}
