// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// The curl-impersonate transport (docs/reader.md §9.3 Stage 1): one
// invocation of a configured curl-impersonate binary per request hop.
// The binary carries the browser TLS/HTTP2 fingerprint; the gateway
// only supplies the BonBon headers. Redirect hops stay in the gateway
// (each hop re-runs the SSRF address guard), so the binary must not
// follow redirects itself. No npm dependency: the host installs the
// binary and the deployment latch (`curl_bin` in gateway.conf or
// GATEWAY_CURL_BIN) points at it. Without the latch the platform
// `fetch` stays the transport.

// @ts-check

import { execFile } from "node:child_process";

/** The default per-request timeout (matches the Stage 1 fetch). */
const DEFAULT_TIMEOUT_MS = 30000;

/** The stdout cap for one response (execFile buffers the whole body). */
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * @typedef {Object} RawResponse
 * @property {number} status
 * @property {Record<string, string>} headers lowercase header names
 * @property {string} body the decoded body (UTF-8)
 */

/**
 * Build the curl argument list for one request: one response, no
 * redirect following, bounded time, decompressed, with the caller's
 * headers.
 *
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {number} timeoutSec the --max-time value in seconds
 * @returns {string[]}
 */
export function buildCurlArgs(url, headers, timeoutSec) {
  const args = [
    "--silent",
    "--show-error",
    "--include",
    "--compressed",
    "--max-time",
    String(timeoutSec),
  ];
  for (const [name, value] of Object.entries(headers)) {
    args.push("--header", `${name}: ${value}`);
  }
  args.push("--url", url);
  return args;
}

/**
 * Parse one raw `curl --include` response: status line, header block,
 * blank line, body. Handles HTTP/1.1 and HTTP/2 status lines and both
 * CRLF and bare-LF separators. Duplicate headers keep the last value.
 *
 * @param {Buffer | Uint8Array | string} raw the raw response bytes
 * @returns {RawResponse | null} null when the status line is missing
 */
export function parseRawResponse(raw) {
  const text =
    typeof raw === "string" ? raw : Buffer.from(raw).toString("utf-8");
  const separator = text.indexOf("\r\n\r\n") >= 0 ? "\r\n\r\n" : "\n\n";
  const split = text.indexOf(separator);
  const head = split >= 0 ? text.slice(0, split) : text;
  const body = split >= 0 ? text.slice(split + separator.length) : "";
  const lines = head.split(/\r?\n/);
  const statusMatch = /^HTTP\/[\d.]+\s+(\d\d\d)\b/i.exec(lines[0] ?? "");
  if (!statusMatch) return null;
  /** @type {Record<string, string>} */
  const headers = {};
  for (const line of lines.slice(1)) {
    const sep = line.indexOf(":");
    if (sep <= 0) continue;
    headers[line.slice(0, sep).trim().toLowerCase()] = line
      .slice(sep + 1)
      .trim();
  }
  return { status: Number(statusMatch[1]), headers, body };
}

/**
 * Run one curl-impersonate request. The runner is injectable for
 * tests; the default shells out with execFile (no shell interpolation,
 * argument array only) and bounds the buffer and the process lifetime.
 *
 * @typedef {Object} CurlOptions
 * @property {number} [timeoutMs] per-request timeout (default 30000)
 * @property {(bin: string, args: string[]) => Promise<Buffer | Uint8Array | string>} [runner]
 */

/**
 * @param {string} bin the curl-impersonate binary path
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {CurlOptions} [options]
 * @returns {Promise<RawResponse>}
 */
export function curlImpersonateRequest(bin, url, headers, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const args = buildCurlArgs(url, headers, Math.ceil(timeoutMs / 1000));
  const runner =
    options.runner ??
    (/** @type {(bin: string, args: string[]) => Promise<Buffer>} */ (
      (b, a) =>
        new Promise((resolve, reject) => {
          execFile(
            b,
            a,
            { timeout: timeoutMs, maxBuffer: MAX_BUFFER_BYTES, encoding: "buffer" },
            (err, stdout, stderr) => {
              if (err) {
                const detail = String(stderr ?? "")
                  .trim()
                  .slice(0, 160);
                reject(
                  new Error(
                    `fetch-failed: curl ${err.code ?? err.signal ?? "error"}${
                      detail ? `: ${detail}` : ""
                    }`,
                  ),
                );
                return;
              }
              resolve(stdout);
            },
          );
        })
    ));
  return runner(bin, args).then((stdout) => {
    const parsed = parseRawResponse(stdout);
    if (!parsed) {
      throw new Error("fetch-failed: malformed curl-impersonate response");
    }
    return parsed;
  });
}
