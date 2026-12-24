// Unit tests for the fetch-intake pieces: ndb codec, RecordToMsg,
// GuardUrl (SSRF ranges), and PoolLookup.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createComponent as createGuard,
  refusedAddress,
} from "../components/fetch/GuardUrl.js";
import { RecordToMsg } from "../components/mailbox/RecordToMsg.js";
import { createComponent as createPoolLookup } from "../components/store/PoolLookup.js";
import { parseNdb, parseNdbBytes, serializeNdb } from "../lib/ndb.js";
import { MemoryFs } from "./helpers.js";

/** @typedef {import("./helpers.js").TestMsg} TestMsg */

const encoder = new TextEncoder();

describe("lib/ndb.js", () => {
  it("round trips key=value records", () => {
    const record = {
      url_hash: "1a2b3c4d5e6f7a8b",
      canonical_url: "https://example.com/marine/yanmar-cooling",
      rev: "3",
      etag: '"9a1f..."',
      pinned: "0",
    };
    const serialized = serializeNdb(record, "test");
    assert.ok(serialized.ok);
    const parsed = parseNdb(serialized.value, "test");
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, record);
  });

  it("ignores comments and blank lines, first duplicate key wins", () => {
    const parsed = parseNdb("# a comment\n\nrev=1\nrev=2\n", "test");
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, { rev: "1" });
  });

  it("rejects lines without key=value shape", () => {
    const parsed = parseNdb("just text\n", "test");
    assert.ok(!parsed.ok);
    assert.match(parsed.reason, /not key=value/);
  });

  it("rejects unrepresentable and multiline values", () => {
    assert.ok(!serializeNdb({ obj: { nested: true } }, "test").ok);
    assert.ok(!serializeNdb({ text: "line one\nline two" }, "test").ok);
    assert.ok(!serializeNdb({ "bad=key": "v" }, "test").ok);
  });

  it("parses from bytes", () => {
    const parsed = parseNdbBytes(encoder.encode("rev=1\n"), "test");
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, { rev: "1" });
  });
});

describe("mailbox/RecordToMsg", () => {
  it("lifts a record into an assembly message", () => {
    const adapter = new RecordToMsg();
    /** @type {TestMsg} */
    let sent = { errors: [] };
    adapter.relay(
      { seq: "00000001", schema: "reader/fetch", url: "https://example.com/a" },
      {
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = /** @type {TestMsg} */ (map ?? { errors: [] });
        },
      },
    );
    assert.deepEqual(sent, {
      errors: [],
      seq: "00000001",
      schema: "reader/fetch",
      url: "https://example.com/a",
    });
  });
});

describe("fetch/GuardUrl SSRF ranges", () => {
  const forbidden = [
    "0.1.2.3",
    "10.1.2.3",
    "127.0.0.1",
    "169.254.1.1",
    "172.16.0.1",
    "172.31.255.1",
    "192.168.1.1",
    "224.0.0.1",
    "239.1.1.1",
    "255.255.255.255",
    "::",
    "::1",
    "fe80::1",
    "fc00::1",
    "fd12::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:192.168.0.5",
  ];
  const allowed = [
    "8.8.8.8",
    "93.184.216.34",
    "172.32.0.1",
    "2606:4700::6810:84e5",
  ];

  for (const address of forbidden) {
    it(`refuses ${address}`, () => {
      assert.ok(refusedAddress(address) !== null);
    });
  }
  for (const address of allowed) {
    it(`allows ${address}`, () => {
      assert.equal(refusedAddress(address), null);
    });
  }
});

describe("fetch/GuardUrl relay", () => {
  const safeGuard = createGuard({ lookup: async () => ["93.184.216.34"] });
  const localGuard = createGuard({ lookup: async () => ["127.0.0.1"] });
  const darkGuard = createGuard({
    lookup: async () => {
      throw new Error("ENOTFOUND");
    },
  });

  /**
   * @param {ReturnType<typeof createGuard>} guard
   * @param {string} url
   * @returns {Promise<TestMsg>}
   */
  async function relay(guard, url) {
    /** @type {TestMsg} */
    let result = { errors: [] };
    await guard.relay(
      { errors: [], url },
      {
        /** @param {TestMsg} map */
        sendDone(map) {
          result = map ?? { errors: [] };
        },
      },
    );
    return result;
  }

  it("marks a public URL safe and relays the message", async () => {
    const msg = await relay(safeGuard, "https://example.com/a");
    assert.equal(msg.url_safe, true);
    assert.deepEqual(msg.errors, []);
  });

  it("accumulates url-unsafe for refused addresses", async () => {
    const msg = await relay(localGuard, "https://example.com/a");
    assert.equal(msg.url_safe, false);
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /url-unsafe/);
  });

  it("accumulates url-unsafe for refused schemes", async () => {
    const msg = await relay(safeGuard, "ftp://example.com/file");
    assert.match(msg.errors[0].message, /scheme ftp: refused/);
  });

  it("accumulates url-unsafe for unresolvable hosts", async () => {
    const msg = await relay(darkGuard, "https://example.com/a");
    assert.match(msg.errors[0].message, /cannot resolve/);
  });

  it("accumulates url-unsafe for unparseable URLs", async () => {
    const msg = await relay(safeGuard, "not a url");
    assert.match(msg.errors[0].message, /does not parse/);
  });
});

describe("store/PoolLookup", () => {
  const urlHash = "1a2b3c4d5e6f7a8b";

  it("returns the meta record for a pooled object", () => {
    const fs = new MemoryFs();
    fs.write(
      `web/${urlHash}/meta.ndb`,
      encoder.encode("url_hash=1a2b3c4d5e6f7a8b\nrev=3\nkind=article\n"),
    );
    const lookup = createPoolLookup({ fs });
    /** @type {TestMsg} */
    const msg = { errors: [], url_hash: urlHash };
    lookup.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.deepEqual(msg.pooled, {
      url_hash: "1a2b3c4d5e6f7a8b",
      rev: "3",
      kind: "article",
    });
    assert.deepEqual(msg.errors, []);
  });

  it("returns null for an unpooled object", () => {
    const lookup = createPoolLookup({ fs: new MemoryFs() });
    /** @type {TestMsg} */
    const msg = { errors: [], url_hash: urlHash };
    lookup.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.pooled, null);
    assert.deepEqual(msg.errors, []);
  });

  it("accumulates an error for a corrupt meta record", () => {
    const fs = new MemoryFs();
    fs.write(`web/${urlHash}/meta.ndb`, encoder.encode("not ndb at all\n"));
    const lookup = createPoolLookup({ fs });
    /** @type {TestMsg} */
    const msg = { errors: [], url_hash: urlHash };
    lookup.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.pooled, null);
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /pool meta corrupt/);
  });
});
