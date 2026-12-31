// Unit tests for the fetch stage: HttpFetch conditional negotiation,
// QualityGate §9.3.1 checks, PoolRegister rev discipline, and the
// Completion state mapping.
//
// @ts-check
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { createComponent as createCompletion } from "../components/fetch/Completion.js";
import { getComponent as createHtmlToMarkdown } from "../components/fetch/HtmlToMarkdown.js";
import { createComponent as createHttpFetch } from "../components/fetch/HttpFetch.js";
import { createComponent as createGate } from "../components/fetch/QualityGate.js";
import { createComponent as createWayback } from "../components/fetch/WaybackFetch.js";
import { fnv1a64 } from "../components/NormalizeUrl.js";
import { createComponent as createPoolRegister } from "../components/store/PoolRegister.js";
import { createComponent as createUrlMark } from "../components/store/UrlMark.js";
import { parseGeminiHeader } from "../lib/gemini.js";
import { parseNdbBytes } from "../lib/ndb.js";
import { MemoryFs } from "./helpers.js";

const encoder = new TextEncoder();

/**
 * Relay a message through a component and return the settled message.
 * Components using the full Process API hook (no relay, e.g. the
 * Completion reducer) are driven through a stubbed input handle.
 *
 * @template {import("@noflo/noflo").Component} C
 * @param {C} component
 * @param {Record<string, any>} msg
 * @returns {Promise<Record<string, any>>}
 */
async function relay(component, msg) {
  if (typeof (/** @type {any} */ (component).relay) === "function") {
    await /** @type {any} */ (component).relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    return msg;
  }
  /** @type {Record<string, any>} */
  let sent = {};
  await /** @type {any} */ (component).processMessage(
    {
      hasData: () => true,
      getData: () => msg,
    },
    {
      done() {},
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        sent = map ?? {};
      },
    },
  );
  return { ...msg, ...sent };
}

describe("fetch/HttpFetch", () => {
  it("sends the BonBon Accept header and conditional headers from pooled meta", async () => {
    /** @type {Array<{ url: string, headers: Record<string, string> }>} */
    const calls = [];
    const fetcher = createHttpFetch({
      transport: async (url, options) => {
        calls.push({ url, headers: options.headers });
        return { status: 304, headers: {}, body: "", finalUrl: url };
      },
    });
    const msg = await relay(fetcher, {
      errors: [],
      url: "https://example.com/a",
      pooled: {
        etag: '"9a1f"',
        last_modified: "Wed, 14 May 2025 08:12:00 GMT",
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.Accept, "text/markdown, text/x-opml");
    assert.equal(calls[0].headers["If-None-Match"], '"9a1f"');
    assert.equal(
      calls[0].headers["If-Modified-Since"],
      "Wed, 14 May 2025 08:12:00 GMT",
    );
    assert.equal(msg.not_modified, true);
    assert.equal(msg.status, 304);
  });

  it("keeps markdown bodies losslessly", async () => {
    const fetcher = createHttpFetch({
      transport: async () => ({
        status: 200,
        headers: { "content-type": "text/markdown; charset=utf-8" },
        body: "# Hello\n",
        finalUrl: "https://example.com/a",
      }),
    });
    const msg = await relay(fetcher, {
      errors: [],
      url: "https://example.com/a",
    });
    assert.equal(msg.body, "# Hello\n");
    assert.equal(msg.body_kind, "markdown");
    assert.equal(msg.not_modified, undefined);
  });

  it("prefers the alternate Markdown copy of an HTML page", async () => {
    /** @type {string[]} */
    const urls = [];
    const fetcher = createHttpFetch({
      transport: async (url) => {
        urls.push(url);
        if (url === "https://example.com/post") {
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: '<html><head><link rel="alternate" type="text/markdown" href="/post.md"></head></html>',
            finalUrl: url,
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/markdown" },
          body: "markdown body",
          finalUrl: url,
        };
      },
    });
    const msg = await relay(fetcher, {
      errors: [],
      url: "https://example.com/post",
    });
    assert.deepEqual(urls, [
      "https://example.com/post",
      "https://example.com/post.md",
    ]);
    assert.equal(msg.body, "markdown body");
    assert.equal(msg.body_kind, "markdown");
    assert.equal(msg.fetched_url, "https://example.com/post.md");
  });

  it("re-canonicalizes the final URL of a redirect chain", async () => {
    const fetcher = createHttpFetch({
      transport: async () => ({
        status: 200,
        headers: { "content-type": "text/markdown" },
        body: "moved",
        finalUrl: "https://example.com/moved-path?utm_source=x",
      }),
    });
    const msg = await relay(fetcher, {
      errors: [],
      url: "https://example.com/old",
    });
    assert.equal(msg.url, "https://example.com/moved-path");
    assert.match(msg.url_hash, /^[0-9a-f]{16}$/);
  });

  it("accumulates fetch-failed when the transport throws", async () => {
    const fetcher = createHttpFetch({
      transport: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    const msg = await relay(fetcher, {
      errors: [],
      url: "https://example.com/a",
    });
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /fetch-failed/);
    assert.equal(msg.body, undefined);
  });
});

describe("fetch/QualityGate", () => {
  const gate = createGate();

  /**
   * @param {Record<string, any>} msg
   * @returns {Promise<Record<string, any>>}
   */
  const run = (msg) => relay(gate, msg);

  it("passes a 304 re-verification", async () => {
    const msg = await run({ errors: [], not_modified: true, status: 304 });
    assert.equal(msg.gate, "pass");
  });

  it("escalates 401/403 as login and 429 as rate-limit", async () => {
    assert.equal(
      (await run({ errors: [], status: 401, body: "", body_kind: "html" }))
        .gate_reason,
      "login",
    );
    assert.equal(
      (await run({ errors: [], status: 403, body: "", body_kind: "html" }))
        .gate_reason,
      "login",
    );
    assert.equal(
      (await run({ errors: [], status: 429, body: "", body_kind: "html" }))
        .gate_reason,
      "rate-limit",
    );
  });

  it("marks other non-2xx as failed", async () => {
    const msg = await run({
      errors: [],
      status: 404,
      body: "",
      body_kind: "html",
    });
    assert.equal(msg.gate, "failed");
  });

  it("passes markdown bodies without HTML checks", async () => {
    const msg = await run({
      errors: [],
      status: 200,
      body_kind: "markdown",
      body: "short",
    });
    assert.equal(msg.gate, "pass");
  });

  it("escalates Cloudflare challenge fingerprints as challenge", async () => {
    const msg = await run({
      errors: [],
      status: 200,
      body_kind: "html",
      body: "<html>Checking your browser — challenges.cloudflare.com/turnstile</html>",
    });
    assert.equal(msg.gate, "needs-browser");
    assert.equal(msg.gate_reason, "challenge");
  });

  it("escalates script-dominated bodies under the prose floor", async () => {
    const script = `<script>${"x".repeat(1200)}</script>`;
    const msg = await run({
      errors: [],
      status: 200,
      body_kind: "html",
      body: `<html><body>${script}<p>tiny</p></body></html>`,
    });
    assert.equal(msg.gate, "needs-browser");
    assert.equal(msg.gate_reason, "paywall");
  });

  it("escalates paywall markers under the prose floor", async () => {
    const msg = await run({
      errors: [],
      status: 200,
      body_kind: "html",
      body: "<html><body>Subscribe to continue reading this article.</body></html>",
    });
    assert.equal(msg.gate, "needs-browser");
    assert.equal(msg.gate_reason, "paywall");
  });

  it("escalates consent-only shells under the prose floor", async () => {
    const msg = await run({
      errors: [],
      status: 200,
      body_kind: "html",
      body: "<html><body>We use cookies. OneTrust consent required.</body></html>",
    });
    assert.equal(msg.gate, "needs-browser");
    assert.equal(msg.gate_reason, "paywall");
  });

  it("passes real prose over the floor", async () => {
    const prose = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    const msg = await run({
      errors: [],
      status: 200,
      body_kind: "html",
      body: `<html><body><p>${prose}</p></body></html>`,
    });
    assert.equal(msg.gate, "pass");
  });
});

describe("store/PoolRegister", () => {
  it("stores a gated body with rev 1 and a payload digest", async () => {
    const fs = new MemoryFs();
    const register = createPoolRegister({ fs });
    const msg = await relay(register, {
      errors: [],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
      gate: "pass",
      body: "# Yanmar\n",
      source_url: "https://example.com/a?utm_source=x",
      kind: "article",
      resp_etag: '"e1"',
    });
    assert.equal(msg.revision, 1);
    assert.equal(
      msg.stored?.payload_sha256,
      createHash("sha256").update("# Yanmar\n").digest("hex"),
    );
    const meta = parseNdbBytes(
      /** @type {Uint8Array} */ (fs.read("web/1a2b3c4d5e6f7a8b/meta.ndb")),
      "test",
    );
    assert.ok(meta.ok);
    assert.equal(meta.value.rev, "1");
    assert.equal(meta.value.etag, '"e1"');
    assert.equal(meta.value.source_url, "https://example.com/a?utm_source=x");
    assert.equal(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("web/1a2b3c4d5e6f7a8b/body.md")),
      ),
      "# Yanmar\n",
    );
  });

  it("bumps the revision on refetch without creating a second object", async () => {
    const fs = new MemoryFs();
    fs.write(
      "web/1a2b3c4d5e6f7a8b/meta.ndb",
      encoder.encode("url_hash=1a2b3c4d5e6f7a8b\nrev=4\n"),
    );
    const register = createPoolRegister({ fs });
    const msg = await relay(register, {
      errors: [],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
      gate: "pass",
      body: "updated",
    });
    assert.equal(msg.revision, 5);
    assert.equal(
      fs.listFiles("web/1a2b3c4d5e6f7a8b").join(","),
      "body.md,meta.ndb",
    );
  });

  it("relays unchanged when the gate did not pass or the fetch re-verified", async () => {
    const fs = new MemoryFs();
    const register = createPoolRegister({ fs });
    const notModified = await relay(register, {
      errors: [],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
      gate: "pass",
      not_modified: true,
    });
    assert.equal(notModified.stored, undefined);
    const gated = await relay(register, {
      errors: [],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
      gate: "needs-browser",
      gate_reason: "challenge",
      body: "junk",
    });
    assert.equal(gated.stored, undefined);
    assert.equal(fs.listFiles("web").length, 0);
  });

  it("refuses to overwrite a corrupt meta record", async () => {
    const fs = new MemoryFs();
    fs.write("web/1a2b3c4d5e6f7a8b/meta.ndb", encoder.encode("garbage line\n"));
    const register = createPoolRegister({ fs });
    const msg = await relay(register, {
      errors: [],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
      gate: "pass",
      body: "x",
    });
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /pool meta corrupt/);
    assert.equal(msg.stored, undefined);
  });
});

describe("fetch/HttpFetch gemini leg", () => {
  const GEMTEXT =
    "# Capsule\n\nA log line.\n\n=>gemini://example.org/next Next";

  /**
   * A gemini transport stub serving one queued response per request.
   *
   * @param {{ status: number, meta: string, body?: string }[]} queue
   * @returns {{ calls: string[], lookup: (hostname: string) => Promise<string[]>, geminiTransport: (url: string) => Promise<{ status: number, meta: string, body: string }> }}
   */
  function geminiQueue(queue) {
    /** @type {string[]} */
    const calls = [];
    return {
      calls,
      /** @type {(hostname: string) => Promise<string[]>} */
      lookup: async () => ["93.184.216.34"],
      async geminiTransport(url) {
        calls.push(url);
        const next = queue.shift();
        if (!next) throw new Error("stub queue exhausted");
        return { body: "", ...next };
      },
    };
  }

  it("fetches a gemini capsule and emits the Gemtext body", async () => {
    const { calls, geminiTransport, lookup } = geminiQueue([
      { status: 20, meta: "text/gemini", body: GEMTEXT },
    ]);
    const fetcher = createHttpFetch({ geminiTransport, lookup });
    const msg = await relay(fetcher, {
      errors: [],
      url: "gemini://example.org/log/",
    });
    assert.equal(calls[0], "gemini://example.org/log/");
    assert.equal(msg.status, 200);
    assert.equal(msg.body_kind, "gemtext");
    assert.equal(msg.body, GEMTEXT);
  });

  it("follows bounded gemini redirect hops and re-canonicalizes", async () => {
    const { calls, geminiTransport, lookup } = geminiQueue([
      { status: 31, meta: "gemini://example.org/log/index.gmi" },
      { status: 20, meta: "text/gemini", body: GEMTEXT },
    ]);
    const fetcher = createHttpFetch({ geminiTransport, lookup });
    const msg = await relay(fetcher, {
      errors: [],
      url: "gemini://example.org/log",
    });
    assert.deepEqual(calls, [
      "gemini://example.org/log",
      "gemini://example.org/log/index.gmi",
    ]);
    assert.equal(msg.url, "gemini://example.org/log/index.gmi");
    assert.equal(msg.body_kind, "gemtext");
  });

  it("fails on a gemini redirect that leaves the scheme", async () => {
    const { geminiTransport, lookup } = geminiQueue([
      { status: 31, meta: "https://example.org/escape" },
    ]);
    const fetcher = createHttpFetch({ geminiTransport, lookup });
    const msg = await relay(fetcher, {
      errors: [],
      url: "gemini://example.org/log",
    });
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /url-unsafe: gemini redirect/);
  });

  it("fails on gemini input, permanent failure, and binary media", async () => {
    /** @type {Array<[{ status: number, meta: string, body?: string }[], RegExp]>} */
    const cases = [
      [[{ status: 10, meta: "name?" }], /gemini input required/],
      [[{ status: 51, meta: "not found" }], /gemini 51 not found/],
      [
        [{ status: 20, meta: "image/png", body: "x" }],
        /unsupported gemini media image\/png/,
      ],
    ];
    for (const [queue, pattern] of cases) {
      const { geminiTransport, lookup } = geminiQueue(queue);
      const fetcher = createHttpFetch({ geminiTransport, lookup });
      const msg = await relay(fetcher, {
        errors: [],
        url: "gemini://example.org/item",
      });
      assert.equal(msg.errors.length, 1);
      assert.match(msg.errors[0].message, pattern);
    }
  });

  it("gates gemtext like markdown and converts through the gemtext leg", async () => {
    const fetcher = createHttpFetch({
      geminiTransport: async () => ({
        status: 20,
        meta: "text/gemini",
        body: GEMTEXT,
      }),
      lookup: async () => ["93.184.216.34"],
    });
    const fetched = await relay(fetcher, {
      errors: [],
      url: "gemini://example.org/log/",
    });
    const gate = await relay(createGate(), fetched);
    assert.equal(gate.gate, "pass");
    const converted = await relay(createHtmlToMarkdown(), gate);
    assert.equal(converted.body_kind, "markdown");
    assert.match(converted.body, /# Capsule/);
    assert.match(converted.body, /\[Next\]\(gemini:\/\/example.org\/next\)/);
  });

  it("gate-fails a gemtext body that converts to nothing", async () => {
    const fetcher = createHttpFetch({
      geminiTransport: async () => ({
        status: 20,
        meta: "text/gemini",
        body: "   ",
      }),
      lookup: async () => ["93.184.216.34"],
    });
    const fetched = await relay(fetcher, {
      errors: [],
      url: "gemini://example.org/empty",
    });
    const gate = await relay(createGate(), fetched);
    const converted = await relay(createHtmlToMarkdown(), gate);
    assert.equal(converted.gate, "failed");
    assert.equal(converted.gate_reason, "empty-content");
  });

  it("parses gemini response headers", async () => {
    assert.deepEqual(parseGeminiHeader("20 text/gemini\r\n"), {
      status: 20,
      meta: "text/gemini",
    });
    assert.deepEqual(parseGeminiHeader("51\r\n"), { status: 51, meta: "" });
    assert.deepEqual(parseGeminiHeader("31 https://example.org\n"), {
      status: 31,
      meta: "https://example.org",
    });
    assert.equal(parseGeminiHeader("not a header\r\n"), null);
  });
});

describe("fetch/WaybackFetch", () => {
  const CDX_ROWS = JSON.stringify([
    [
      "urlkey",
      "timestamp",
      "original",
      "mimetype",
      "statuscode",
      "digest",
      "length",
    ],
    [
      "example_org",
      "20250601000000",
      "https://example.com/dead-article",
      "text/html",
      "200",
      "abc",
      "123",
    ],
  ]);
  const SNAPSHOT_HTML =
    "<html><head><title>Archived</title></head><body><p>The archived article text lives here, long enough to satisfy the reader.</p></body></html>";

  /**
   * Drive one message through the recovery chain: gate, wayback,
   * retry gate, conversion. Returns the settled message.
   *
   * @param {Record<string, any>} msg
   * @param {(url: string) => Promise<{ status: number, headers: Record<string, string>, body: string }>} archiveTransport
   * @returns {Promise<Record<string, any>>}
   */
  async function recover(msg, archiveTransport) {
    const gate1 = await relay(createGate(), msg);
    const wayback = createWayback({
      lookup: async () => ["93.184.216.34"],
      transport: archiveTransport,
    });
    const recovered = await relay(wayback, gate1);
    const gate2 = await relay(createGate(), recovered);
    return relay(createHtmlToMarkdown(), gate2);
  }

  it("retries a 404 through the archive and lands the snapshot", async () => {
    /** @type {string[]} */
    const calls = [];
    const http = createHttpFetch({
      transport: async () => ({ status: 404, headers: {}, body: "" }),
      lookup: async () => ["93.184.216.34"],
    });
    const msg = await relay(http, {
      errors: [],
      url: "https://example.com/dead-article",
      url_hash: "h404",
      kind: "article",
      from_date: "2025-05-01",
    });
    const converted = await recover(
      msg,
      /** @type {(url: string) => Promise<{ status: number, headers: Record<string, string>, body: string }>} */ (
        async (url) => {
          calls.push(url);
          if (url.includes("/cdx/search/cdx")) {
            return { status: 200, headers: {}, body: CDX_ROWS };
          }
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: SNAPSHOT_HTML,
          };
        }
      ),
    );
    assert.equal(calls.length, 2);
    assert.match(calls[0], /closest=/);
    assert.match(calls[1], /web\/20250601000000id_\//);
    assert.equal(converted.gate, "pass");
    assert.match(converted.body, /archived article text/);
  });

  it("prefers a live alternate Markdown copy over the snapshot HTML", async () => {
    const http = createHttpFetch({
      transport: async () => ({ status: 404, headers: {}, body: "" }),
      lookup: async () => ["93.184.216.34"],
    });
    const msg = await relay(http, {
      errors: [],
      url: "https://example.com/dead-article",
      url_hash: "h404md",
      kind: "article",
      from_date: "2025-05-01",
    });
    const snapshotWithLink =
      '<html><head><link rel="alternate" type="text/markdown" href="original.md"></head><body>stub</body></html>';
    const converted = await recover(
      msg,
      /** @type {(url: string) => Promise<{ status: number, headers: Record<string, string>, body: string }>} */ (
        async (url) => {
          if (url.includes("/cdx/search/cdx")) {
            return { status: 200, headers: {}, body: CDX_ROWS };
          }
          if (url.endsWith("original.md")) {
            return {
              status: 200,
              headers: { "content-type": "text/markdown" },
              body: "# Lossless archive copy",
            };
          }
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: snapshotWithLink,
          };
        }
      ),
    );
    assert.equal(converted.body_kind, "markdown");
    assert.equal(converted.fetched_url, "https://example.com/original.md");
    assert.equal(converted.archive_date, "20250601000000");
    assert.match(converted.body, /Lossless archive copy/);
  });

  it("leaves the failure untouched when the archive has no snapshot", async () => {
    const http = createHttpFetch({
      transport: async () => ({ status: 404, headers: {}, body: "" }),
      lookup: async () => ["93.184.216.34"],
    });
    const msg = await relay(http, {
      errors: [],
      url: "https://example.com/never-archived",
      url_hash: "hnone",
      kind: "article",
    });
    const gate1 = await relay(createGate(), msg);
    assert.equal(gate1.gate, "failed");
    const wayback = createWayback({
      lookup: async () => ["93.184.216.34"],
      transport: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify([]),
      }),
    });
    const after = await relay(wayback, gate1);
    assert.equal(after.gate, "failed");
    assert.equal(after.gate_reason, "HTTP 404");
  });

  it("does not retry challenges, paywalls, or SSRF refusals", async () => {
    let calls = 0;
    const wayback = createWayback({
      transport: async () => {
        calls += 1;
        return { status: 200, headers: {}, body: "[]" };
      },
    });
    const challenge = await relay(wayback, {
      errors: [],
      url: "https://example.com/walled",
      gate: "needs-browser",
      gate_reason: "challenge",
    });
    assert.equal(challenge.gate, "needs-browser");
    const refused = await relay(wayback, {
      errors: [
        new Error("url-unsafe: localhost resolves to 127.0.0.1 (loopback)"),
      ],
      url: "https://example.com/scan",
    });
    assert.equal(refused.errors.length, 1);
    assert.equal(calls, 0);
  });

  it("keeps a transport failure when the snapshot fetch dies", async () => {
    const http = createHttpFetch({
      transport: async () => {
        throw new Error("fetch-failed: getaddrinfo ENOTFOUND");
      },
      lookup: async () => ["93.184.216.34"],
    });
    const msg = await relay(http, {
      errors: [],
      url: "https://example.com/ghost",
      url_hash: "hghost",
      kind: "article",
    });
    assert.equal(msg.errors.length, 1);
    const wayback = createWayback({
      lookup: async () => ["93.184.216.34"],
      transport: async (url) => {
        if (url.includes("/cdx/search/cdx")) {
          return { status: 200, headers: {}, body: CDX_ROWS };
        }
        throw new Error("fetch-failed: archive unreachable");
      },
    });
    const after = await relay(wayback, msg);
    assert.equal(after.errors.length, 1);
    assert.match(after.errors[0].message, /getaddrinfo/);
  });
});

describe("fetch/Completion", () => {
  const completion = createCompletion({ fs: new MemoryFs() });

  /**
   * @param {Record<string, any>} msg
   * @returns {Promise<Record<string, any>>}
   */
  const run = (msg) => relay(completion, msg);

  it("maps a stored fetch to DONE with the revision", async () => {
    const { record } = await run({
      errors: [],
      id: "abc123",
      seq: "00000001",
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
      gate: "pass",
      revision: 3,
    });
    assert.equal(record.schema, "reader/fetch-status");
    assert.equal(record.state, "DONE");
    assert.equal(record.rev, "3");
    assert.equal(record.id, "abc123");
    assert.equal(record.seq, "00000001");
  });

  it("maps a 304 to REVERIFY and gate escalation to NEEDS_BROWSER", async () => {
    const { record: reverify } = await run({
      errors: [],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
      not_modified: true,
      pooled: { rev: "7" },
    });
    assert.equal(reverify.state, "REVERIFY");
    assert.equal(reverify.rev, "7");
    const { record: escalated } = await run({
      errors: [],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
      gate: "needs-browser",
      gate_reason: "paywall",
    });
    assert.equal(escalated.state, "NEEDS_BROWSER");
    assert.equal(escalated.reason, "paywall");
  });

  it("maps accumulated errors to TOMBSTONE with the first reason", async () => {
    const { record } = await run({
      errors: [new Error("fetch-failed: ENOTFOUND"), new Error("second")],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
    });
    assert.equal(record.state, "TOMBSTONE");
    assert.equal(record.reason, "fetch-failed: ENOTFOUND");
  });

  it("closes custody in the ledger: DONE targets the pool, TOMBSTONE marks dead", async () => {
    const fs = new MemoryFs();
    const done = createCompletion({ fs });
    await relay(done, {
      errors: [],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
      gate: "pass",
      revision: 1,
      kind: "article",
    });
    const dead = createCompletion({ fs });
    const { record } = await relay(dead, {
      errors: [new Error("fetch-failed: HTTP 404")],
      url: "https://example.com/dead",
      url_hash: "9f8e7d6c5b4a3210",
    });
    assert.equal(record.state, "TOMBSTONE");
    const ledger = new TextDecoder().decode(
      /** @type {Uint8Array} */ (fs.read("var/cache/url.tsv")),
    );
    const rows = ledger.trim().split("\n");
    assert.deepEqual(rows, [
      "1a2b3c4d5e6f7a8b\t4\tweb/1a2b3c4d5e6f7a8b/body.md",
      "9f8e7d6c5b4a3210\t9\tTOMBSTONE:fetch-failed:HTTP+404",
    ]);
  });

  it("maps a gate rejection to TOMBSTONE with the gate reason", async () => {
    const { record } = await run({
      errors: [],
      url: "https://example.com/gone",
      url_hash: "1a2b3c4d5e6f7a8b",
      gate: "failed",
      gate_reason: "HTTP 410",
    });
    assert.equal(record.state, "TOMBSTONE");
    assert.equal(record.reason, "HTTP 410");
  });
});

describe("store/UrlMark", () => {
  it("marks an accepted job PENDING and passes the message through", async () => {
    const fs = new MemoryFs();
    const mark = createUrlMark({ fs });
    const msg = {
      errors: [],
      id: "19b4e02a77c1d804",
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
    };
    const { ...out } = await relay(mark, msg);
    assert.equal(out.url, "https://example.com/a");
    const ledger = new TextDecoder().decode(
      /** @type {Uint8Array} */ (fs.read("var/cache/url.tsv")),
    );
    assert.equal(ledger, "1a2b3c4d5e6f7a8b\t8\tPENDING:19b4e02a77c1d804\n");
  });

  it("skips the ledger when the job carries no id", async () => {
    const fs = new MemoryFs();
    const mark = createUrlMark({ fs });
    await relay(mark, {
      errors: [],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
    });
    assert.equal(fs.read("var/cache/url.tsv"), null);
  });
});

describe("fetch/HttpFetch BonBon outlines", () => {
  it("caches a text/x-opml response as the site outline", async () => {
    const fs = new MemoryFs();
    const hash = fnv1a64("example.org");
    const fetcher = createHttpFetch({
      /** @type {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: string }>} */
      transport: async () => ({
        status: 200,
        headers: { "content-type": "text/x-opml" },
        body: '<opml><body><outline text="Home"/></body></opml>',
      }),
      fs,
      lookup: async () => ["93.184.216.34"],
    });
    const msg = await relay(fetcher, {
      errors: [],
      url: "https://example.org/toc.opml",
      url_hash: "1a2b3c4d5e6f7a8b",
      kind: "article",
    });
    assert.equal(msg.body_kind, "opml");
    assert.equal(msg.stored_path, `toc/${hash}.opml`);
    assert.ok(fs.read(`var/cache/toc/${hash}.opml`));
    // the outline skips the pool and completes DONE against its cache path
    const gated = await relay(createGate(), msg);
    assert.equal(gated.gate, "pass");
    const registered = await relay(createPoolRegister({ fs }), gated);
    assert.equal(registered.stored, undefined);
    const { record } = await relay(createCompletion({ fs }), registered);
    assert.equal(record.state, "DONE");
    const ledger = new TextDecoder().decode(
      /** @type {Uint8Array} */ (fs.read("var/cache/url.tsv")),
    );
    assert.match(
      ledger,
      new RegExp(`1a2b3c4d5e6f7a8b\\t4\\ttoc/${hash}\\.opml`),
    );
  });

  it("discovers well-known files on first contact with a host", async () => {
    const fs = new MemoryFs();
    const hash = fnv1a64("example.org");
    /** @type {string[]} */
    const fetched = [];
    const fetcher = createHttpFetch({
      /** @type {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: string }>} */
      transport: async (url) => {
        fetched.push(url);
        if (url.endsWith("/.well-known/toc.opml")) {
          return {
            status: 200,
            headers: {},
            body: "<opml><body><outline text='T'/></body></opml>",
          };
        }
        if (url.endsWith("/.well-known/bonbon.json")) {
          return { status: 200, headers: {}, body: "{}" };
        }
        return {
          status: 200,
          headers: { "content-type": "text/html" },
          body: "<html><body><p>page</p></body></html>",
        };
      },
      fs,
      lookup: async () => ["93.184.216.34"],
    });
    await relay(fetcher, {
      errors: [],
      url: "https://example.org/page",
      url_hash: "1a2b3c4d5e6f7a8b",
      kind: "article",
    });
    // discovery is fire-and-forget: let the microtasks settle
    for (let tick = 0; tick < 5; tick++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(fs.read(`var/cache/toc/${hash}.opml`));
    assert.ok(fs.read(`var/cache/site/${hash}.json`));
    // second contact does not rediscover
    fetched.length = 0;
    await relay(fetcher, {
      errors: [],
      url: "https://example.org/page2",
      url_hash: "2b3c4d5e6f7a8b9c",
      kind: "article",
    });
    for (let tick = 0; tick < 5; tick++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(
      fetched.filter((url) => url.includes(".well-known")),
      [],
    );
  });
});

describe("fetch/HttpFetch curl-impersonate latch", () => {
  it("drives the guarded redirect flow through the binary transport", async () => {
    /** @type {string[][]} */
    const calls = [];
    const fetcher = createHttpFetch({
      curlBin: "/usr/local/bin/curl-impersonate-chrome",
      curlRunner: async (bin, args) => {
        calls.push([bin, ...args]);
        const urlArg = args[args.indexOf("--url") + 1];
        if (urlArg === "https://example.org/old") {
          return Buffer.from(
            "HTTP/2 301\r\nlocation: https://example.org/final/\r\n\r\n",
          );
        }
        return Buffer.from(
          'HTTP/2 200\r\ncontent-type: text/markdown\r\netag: "c9"\r\n\r\n# Moved body',
        );
      },
      lookup: async () => ["93.184.216.34"],
    });
    const msg = await relay(fetcher, {
      errors: [],
      url: "https://example.org/old",
      url_hash: "1a2b3c4d5e6f7a8b",
      kind: "article",
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], "/usr/local/bin/curl-impersonate-chrome");
    // the BonBon header rides the binary invocation
    const headerIndex = calls[0].indexOf("--header");
    assert.equal(
      calls[0][headerIndex + 1],
      "Accept: text/markdown, text/x-opml",
    );
    // the redirect hop re-canonicalizes (§4)
    assert.equal(msg.status, 200);
    assert.equal(msg.url, "https://example.org/final");
    assert.equal(msg.body_kind, "markdown");
    assert.equal(msg.resp_etag, '"c9"');
  });

  it("keeps transport failures for the wayback path", async () => {
    const fetcher = createHttpFetch({
      curlBin: "/usr/local/bin/curl-impersonate-chrome",
      curlRunner: async () => {
        throw new Error("fetch-failed: curl 6: Could not resolve host");
      },
      lookup: async () => ["93.184.216.34"],
    });
    const msg = await relay(fetcher, {
      errors: [],
      url: "https://example.org/ghost",
      url_hash: "2b3c4d5e6f7a8b9c",
      kind: "article",
    });
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /curl 6/);
  });
});
