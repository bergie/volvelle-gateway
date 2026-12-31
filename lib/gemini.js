// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// The Gemini request leg (docs/reader.md §9.3 Stage 1): one TLS
// connection on port 1965, the full-URL request line, the CRLF-delimited
// `<STATUS> <META>` response header, and the bounded 2x body. No
// conditional fetch exists in the Gemini protocol, so every fetch
// transfers the body and PoolRegister's digest comparison decides the
// revision. TLS verification is strict; a self-signed capsule fails
// until TOFU trust storage lands (reader.md §4 ledger).

// @ts-check

import tls from "node:tls";

/** The Gemini well-known port. */
export const GEMINI_PORT = 1965;

/** The Gemini request-line limit (gemini spec §2.1). */
const GEMINI_REQUEST_MAX = 1024;

/** The response header limit (gemini spec §2.2). */
const GEMINI_HEADER_MAX = 1024 + 2;

/** The default body cap (2 MiB of text is more than the reader wants). */
const GEMINI_BODY_MAX = 2 * 1024 * 1024;

/** The default request timeout. */
const GEMINI_TIMEOUT_MS = 30000;

/**
 * @typedef {Object} GeminiResponse
 * @property {number} status the two-digit Gemini status (10..69)
 * @property {string} meta the META field (mime type, redirect target, …)
 * @property {string} body the decoded body; only 2x responses carry one
 */

/**
 * @typedef {Object} GeminiOptions
 * @property {number} [timeoutMs] per-request timeout (default 30000)
 * @property {number} [maxBytes] body cap (default 2 MiB)
 */

/**
 * Parse one Gemini response header line: two digits, then an optional
 * space and META. Tolerates the CRLF and a bare LF.
 *
 * @param {string} line the header line including its line terminator
 * @returns {{ status: number, meta: string } | null} null when malformed
 */
export function parseGeminiHeader(line) {
	const match = /^(\d\d)(?: ([^\r\n]*))?\r?\n?$/.exec(line);
	if (!match) return null;
	return { status: Number(match[1]), meta: (match[2] ?? "").trim() };
}

/**
 * Issue one Gemini request over TLS. The promise settles when the
 * server closes the connection (2x) or when the header names a
 * non-success class (the body, when a server sends one anyway, is
 * discarded).
 *
 * @param {string} url the full gemini:// URL sent as the request line
 * @param {GeminiOptions} [options]
 * @returns {Promise<GeminiResponse>}
 */
export function geminiRequest(url, options = {}) {
	return new Promise((resolve, reject) => {
		/** @type {URL} */
		let parsed;
		try {
			parsed = new URL(url);
		} catch {
			reject(new Error("fetch-failed: invalid gemini URL"));
			return;
		}
		if (parsed.protocol !== "gemini:") {
			reject(new Error(`fetch-failed: scheme ${parsed.protocol} refused`));
			return;
		}
		const host = parsed.hostname;
		const port = parsed.port ? Number(parsed.port) : GEMINI_PORT;
		if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
			reject(new Error("fetch-failed: invalid gemini port"));
			return;
		}
		const request = `${parsed.toString()}\r\n`;
		if (Buffer.byteLength(request, "utf-8") > GEMINI_REQUEST_MAX) {
			reject(new Error("fetch-failed: gemini request exceeds 1024 bytes"));
			return;
		}
		const timeoutMs = options.timeoutMs ?? GEMINI_TIMEOUT_MS;
		const maxBytes = options.maxBytes ?? GEMINI_BODY_MAX;
		const socket = tls.connect({
			host,
			port,
			servername: host,
			rejectUnauthorized: true,
		});
		let settled = false;
		/** @type {{ status: number, meta: string } | null} */
		let header = null;
		/** @type {Buffer[]} */
		const headerChunks = [];
		let headerLength = 0;
		/** @type {Buffer[]} */
		const bodyChunks = [];
		let bodyLength = 0;
		const settle = (/** @type {() => void} */ fn) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			fn();
		};
		socket.setTimeout(timeoutMs, () =>
			settle(() => reject(new Error("fetch-failed: gemini request timed out"))),
		);
		socket.on("error", (err) =>
			settle(() => reject(new Error(`fetch-failed: ${err.message}`))),
		);
		socket.on("data", (chunk) => {
			if (header) {
				bodyChunks.push(chunk);
				bodyLength += chunk.length;
				if (bodyLength > maxBytes) {
					settle(() =>
						reject(
							new Error(`fetch-failed: gemini body exceeds ${maxBytes} bytes`),
						),
					);
				}
				return;
			}
			headerChunks.push(chunk);
			headerLength += chunk.length;
			const bytes = headerChunks.length === 1 ? chunk : Buffer.concat(headerChunks);
			const crlf = bytes.indexOf(Buffer.from("\r\n"));
			const end =
				crlf >= 0
					? crlf + 2
					: (() => {
							// A bare LF is out of spec but tolerated
							const lf = bytes.indexOf(10);
							return lf >= 0 ? lf + 1 : -1;
						})();
			if (end < 0) {
				if (headerLength > GEMINI_HEADER_MAX) {
					settle(() =>
						reject(new Error("fetch-failed: gemini header exceeds 1024 bytes")),
					);
				}
				return;
			}
			const parsedHeader = parseGeminiHeader(
				bytes.subarray(0, end).toString("utf-8"),
			);
			if (!parsedHeader) {
				settle(() =>
					reject(new Error("fetch-failed: malformed gemini response header")),
				);
				return;
			}
			const hdr = parsedHeader;
			header = hdr;
			if (hdr.status < 20 || hdr.status >= 30) {
				// Only 2x carries a body; anything else settles on the header
				settle(() =>
					resolve({ status: hdr.status, meta: hdr.meta, body: "" }),
				);
				return;
			}
			const rest = bytes.subarray(end);
			if (rest.length > 0) {
				bodyChunks.push(rest);
				bodyLength += rest.length;
				if (bodyLength > maxBytes) {
					settle(() =>
						reject(
							new Error(`fetch-failed: gemini body exceeds ${maxBytes} bytes`),
						),
					);
				}
			}
		});
		socket.on("close", () => {
			if (settled) return;
			settle(() => {
				if (header) {
					resolve({
						status: header.status,
						meta: header.meta,
						body: Buffer.concat(bodyChunks).toString("utf-8"),
					});
					return;
				}
				reject(new Error("fetch-failed: no gemini response header"));
			});
		});
		socket.write(request, "utf-8");
	});
}
