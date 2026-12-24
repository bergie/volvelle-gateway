// Unit tests for the fetch stage: HttpFetch conditional negotiation,
// QualityGate §9.3.1 checks, PoolRegister rev discipline, and the
// Completion state mapping.
//
// @ts-check
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { createComponent as createCompletion } from "../components/fetch/Completion.js";
import { createComponent as createHttpFetch } from "../components/fetch/HttpFetch.js";
import { createComponent as createGate } from "../components/fetch/QualityGate.js";
import { createComponent as createPoolRegister } from "../components/store/PoolRegister.js";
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

describe("fetch/Completion", () => {
  const completion = createCompletion();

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

  it("maps accumulated errors to FAILED with the first reason", async () => {
    const { record } = await run({
      errors: [new Error("fetch-failed: ENOTFOUND"), new Error("second")],
      url: "https://example.com/a",
      url_hash: "1a2b3c4d5e6f7a8b",
    });
    assert.equal(record.state, "FAILED");
    assert.equal(record.reason, "fetch-failed: ENOTFOUND");
  });
});
