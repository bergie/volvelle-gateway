// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// Gemtext-to-Markdown conversion for the Gemini fetch leg
// (docs/reader.md §9.3 Stage 1). Single bounded pass, no dependencies,
// producing the read.rom Markdown subset of §5.2: ATX headings, links,
// lists, blockquotes, fenced code, and plain paragraphs. Gemtext joins
// consecutive plain lines into one paragraph (soft-wrapped text);
// blank lines separate paragraphs.

// @ts-check

/**
 * Convert a Gemtext document to Markdown.
 *
 * @param {string} text the Gemtext source
 * @returns {string} the Markdown document
 */
export function gemtextToMarkdown(text) {
	/** @type {string[]} */
	const out = [];
	/** @type {string[]} */
	const para = [];
	/** @type {string[]} */
	const list = [];
	/** @type {string[]} */
	const quote = [];
	let inPre = false;
	let preAlt = "";
	/** @type {string[]} */
	const preLines = [];
	const flush = () => {
		if (para.length) {
			out.push(para.join(" "));
			para.length = 0;
		}
		if (list.length) {
			out.push(list.join("\n"));
			list.length = 0;
		}
		if (quote.length) {
			out.push(quote.join("\n"));
			quote.length = 0;
		}
	};
	const emitPre = () => {
		// The preformatted block is one verbatim block: fence, lines, fence
		out.push([`\`\`\`${fenceInfo(preAlt)}`, ...preLines, "```"].join("\n"));
		inPre = false;
		preAlt = "";
		preLines.length = 0;
	};
	const fenceInfo = (/** @type {string} */ alt) => {
		const clean = alt.replace(/\s+/g, " ").trim();
		return clean && !clean.includes("`") ? ` ${clean}` : "";
	};
	for (const rawLine of text.split("\n")) {
		const line = rawLine.replace(/\r$/, "");
		if (inPre) {
			if (line.startsWith("```")) {
				emitPre();
			} else {
				preLines.push(line);
			}
			continue;
		}
		if (line.startsWith("```")) {
			flush();
			inPre = true;
			preAlt = line.slice(3).trim();
			continue;
		}
		if (/^#{1,3}[ \t]/.test(line)) {
			flush();
			const level = /^#+/.exec(line)?.[0].length ?? 1;
			out.push(`${"#".repeat(level)} ${line.replace(/^#+[ \t]?/, "").trim()}`);
			continue;
		}
		if (/^=>/.test(line)) {
			flush();
			const link = /^=>[ \t]*(\S+)(?:[ \t]+(.*))?$/.exec(line);
			if (link) {
				const label = (link[2] ?? "").trim() || link[1];
				out.push(`[${label}](${link[1]})`);
			} else {
				out.push(line);
			}
			continue;
		}
		if (/^\*[ \t]/.test(line)) {
			if (quote.length || para.length) flush();
			list.push(`- ${line.slice(1).trim()}`);
			continue;
		}
		if (/^>[ \t]?/.test(line)) {
			if (list.length || para.length) flush();
			const rest = line.slice(1).replace(/^[ \t]/, "");
			quote.push(rest ? `> ${rest}` : ">");
			continue;
		}
		if (line.trim() === "") {
			flush();
			continue;
		}
		if (list.length || quote.length) flush();
		para.push(line.trim());
	}
	if (inPre) {
		emitPre();
	}
	flush();
	return out.length ? `${out.join("\n\n")}\n` : "";
}
