// Unit tests for the curl-impersonate transport primitive
// (docs/reader.md §9.3 Stage 1): argument building, raw-response
// parsing, and the runner contract. The binary itself is not invoked
// in tests; the runner is injectable.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCurlArgs,
  curlImpersonateRequest,
  parseRawResponse,
} from "../lib/curlimpersonate.js";

describe("lib/curlimpersonate.js", () => {
  it("builds one-response curl arguments with the caller's headers", () => {
    const args = buildCurlArgs(
      "https://example.org/page",
      { Accept: "text/markdown, text/x-opml" },
      30,
    );
    assert.deepEqual(args, [
      "--silent",
      "--show-error",
      "--include",
      "--compressed",
      "--max-time",
      "30",
      "--header",
      "Accept: text/markdown, text/x-opml",
      "--url",
      "https://example.org/page",
    ]);
  });

  it("parses an HTTP/2 response block", () => {
    const raw =
      'HTTP/2 200\r\ncontent-type: text/html\r\netag: "a1"\r\n\r\n<html>body</html>';
    const parsed = parseRawResponse(Buffer.from(raw));
    assert.ok(parsed);
    assert.equal(parsed.status, 200);
    assert.equal(parsed.headers["content-type"], "text/html");
    assert.equal(parsed.headers.etag, '"a1"');
    assert.equal(parsed.body, "<html>body</html>");
  });

  it("parses an HTTP/1.1 response with bare-LF separators", () => {
    const raw = "HTTP/1.1 404 Not Found\ncontent-length: 0\n\n";
    const parsed = parseRawResponse(raw);
    assert.ok(parsed);
    assert.equal(parsed.status, 404);
    assert.equal(parsed.body, "");
  });

  it("keeps the last value of a duplicated header", () => {
    const raw = "HTTP/2 200\r\nx-a: one\r\nx-a: two\r\n\r\n";
    const parsed = parseRawResponse(raw);
    assert.ok(parsed);
    assert.equal(parsed.headers["x-a"], "two");
  });

  it("returns null without a status line", () => {
    assert.equal(parseRawResponse("garbage output"), null);
  });

  it("runs the injected runner and parses its stdout", async () => {
    /** @type {string[][]} */
    const calls = [];
    const response = await curlImpersonateRequest(
      "/usr/local/bin/curl-impersonate-chrome",
      "https://example.org/page",
      { Accept: "text/markdown" },
      {
        runner: async (bin, args) => {
          calls.push([bin, ...args]);
          return Buffer.from(
            "HTTP/2 200\r\ncontent-type: text/markdown\r\n\r\n# Hello",
          );
        },
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "/usr/local/bin/curl-impersonate-chrome");
    assert.ok(calls[0].includes("https://example.org/page"));
    assert.ok(!calls[0].includes("--location"));
    assert.equal(response.status, 200);
    assert.equal(response.body, "# Hello");
  });

  it("propagates a runner failure as a fetch-failed error", async () => {
    const failing = curlImpersonateRequest(
      "/usr/local/bin/curl-impersonate-chrome",
      "https://example.org/page",
      {},
      {
        runner: async () => {
          throw new Error("fetch-failed: curl 28: timed out");
        },
      },
    );
    await assert.rejects(failing, /curl 28/);
  });
});
