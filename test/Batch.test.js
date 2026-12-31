// Unit tests for the content-sync batch codec (lib/batch.js) and the
// sync/BuildBatch component (profiles/content-sync.md §4.1).
//
// @ts-check
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { createComponent as buildComponent } from "../components/sync/BuildBatch.js";
import { parseBatch, serializeBatch } from "../lib/batch.js";
import { MemoryFs } from "./helpers.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** @param {string} text */
const sha = (text) =>
  createHash("sha256").update(encoder.encode(text)).digest("hex");

describe("lib/batch.js", () => {
  it("round trips a batch with the digest and length verified", () => {
    const slot = "slot=feed-x rev=1\n";
    const item = "cursor=1 guid_hash=aa url_hash=bb\n";
    /** @type {import("../lib/batch.js").Batch} */
    const batch = {
      blocks: [
        {
          kind: "slot",
          args: { name: "feed-x", rev: "1" },
          bytes: encoder.encode(slot),
        },
        {
          kind: "item",
          args: {
            slot: "feed-x",
            cursor: "1",
            guid_hash: "aa",
            url_hash: "bb",
          },
          bytes: encoder.encode(item),
        },
      ],
      refs: [["feed-x", "bb"]],
    };
    const serialized = serializeBatch(batch, "test");
    assert.ok(serialized.ok);
    const lines = serialized.value.split("\n");
    assert.equal(
      lines[0],
      `#! slot ${slot.length} name=feed-x rev=1 sha256=${sha(slot)}`,
    );
    assert.equal(
      lines[3],
      `#! item ${item.length} slot=feed-x cursor=1 guid_hash=aa url_hash=bb sha256=${sha(item)}`,
    );
    assert.equal(lines[6], "refs=feed-x:bb");
    const parsed = parseBatch(serialized.value, "test");
    assert.ok(parsed.ok);
    assert.deepEqual(
      parsed.value.blocks.map((block) => ({
        kind: block.kind,
        args: block.args,
        text: decoder.decode(block.bytes),
      })),
      [
        { kind: "slot", args: { name: "feed-x", rev: "1" }, text: slot },
        {
          kind: "item",
          args: {
            slot: "feed-x",
            cursor: "1",
            guid_hash: "aa",
            url_hash: "bb",
          },
          text: item,
        },
      ],
    );
    assert.deepEqual(parsed.value.refs, [["feed-x", "bb"]]);
  });

  it("newline-continues multiple ref pairs", () => {
    /** @type {import("../lib/batch.js").Batch} */
    const batch = {
      blocks: [],
      refs: [
        ["feed-a", "1111111111111111"],
        ["feed-b", "2222222222222222"],
      ],
    };
    const serialized = serializeBatch(batch, "test");
    assert.ok(serialized.ok);
    assert.equal(
      serialized.value,
      "refs=feed-a:1111111111111111\n feed-b:2222222222222222\n",
    );
    const parsed = parseBatch(serialized.value, "test");
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.refs, batch.refs);
  });

  it("rejects a length mismatch and a digest mismatch", () => {
    const corrupt = `#! slot 99 name=x sha256=${"0".repeat(64)}\nshort\n`;
    const parsed = parseBatch(corrupt, "test");
    assert.ok(!parsed.ok);
    assert.match(parsed.reason, /payload is/);
    const lying = `#! slot ${"abc\n".length} name=x sha256=${"0".repeat(64)}\nabc\n`;
    const parsed2 = parseBatch(lying, "test");
    assert.ok(!parsed2.ok);
    assert.match(parsed2.reason, /digest mismatch/);
  });

  it("rejects unknown block kinds at serialize time", () => {
    const result = serializeBatch(
      {
        blocks: [{ kind: "junk", args: {}, bytes: new Uint8Array() }],
        refs: [],
      },
      "test",
    );
    assert.ok(!result.ok);
  });
});

describe("sync/BuildBatch", () => {
  /**
   * @param {MemoryFs} fs
   * @param {{ slot?: string, bodies?: boolean }} [options]
   * @returns {Promise<Record<string, any>>}
   */
  async function build(fs, options = {}) {
    const component = buildComponent({ fs });
    /** @type {Record<string, any>} */
    let sent = {};
    await component.processMessage(
      {
        hasData: (/** @type {string} */ port) =>
          port === "build" || port === "slot" || port === "bodies",
        getData: (/** @type {string} */ port) =>
          port === "slot"
            ? (options.slot ?? "feed-x")
            : port === "bodies"
              ? options.bodies === true
              : null,
      },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = map ?? {};
        },
      },
    );
    return sent;
  }

  it("builds slot + item blocks with the refs manifest", async () => {
    const fs = new MemoryFs();
    fs.write(
      "slots/feed-x.ndb",
      encoder.encode(
        "slot=feed-x rev=3 retention=read\ncursor=1 guid_hash=aa url_hash=1111111111111111\n",
      ),
    );
    fs.write(
      "items/x/00000001.ndb",
      encoder.encode(
        "cursor=1 guid_hash=aa url_hash=1111111111111111 title=Hi published=1\n",
      ),
    );
    const sent = await build(fs);
    assert.equal(sent.error, undefined);
    const parsed = parseBatch(sent.payload, "test");
    assert.ok(parsed.ok);
    assert.deepEqual(
      parsed.value.blocks.map((block) => block.kind),
      ["slot", "item"],
    );
    assert.equal(parsed.value.blocks[0].args.rev, "3");
    assert.deepEqual(parsed.value.refs, [["feed-x", "1111111111111111"]]);
    // bodies=0: no article blocks
    assert.ok(!sent.payload.includes("#! article"));
  });

  it("includes article blocks when bodies=1", async () => {
    const fs = new MemoryFs();
    fs.write(
      "slots/feed-x.ndb",
      encoder.encode(
        "slot=feed-x rev=1\ncursor=1 guid_hash=aa url_hash=1111111111111111\n",
      ),
    );
    fs.write("items/x/00000001.ndb", encoder.encode("cursor=1 guid_hash=aa\n"));
    fs.write(
      "web/1111111111111111/meta.ndb",
      encoder.encode("url_hash=1111111111111111\nrev=5\n"),
    );
    fs.write("web/1111111111111111/body.md", encoder.encode("# Body\n"));
    const sent = await build(fs, { bodies: true });
    const parsed = parseBatch(sent.payload, "test");
    assert.ok(parsed.ok);
    const article = parsed.value.blocks.find(
      (block) => block.kind === "article",
    );
    assert.ok(article);
    assert.equal(article.args.rev, "5");
    assert.equal(decoder.decode(article.bytes), "# Body\n");
  });

  it("reports a missing slot with ERR_MISSING", async () => {
    const sent = await build(new MemoryFs());
    assert.deepEqual(sent.error?.[0], 3);
    assert.match(sent.error?.[2], /not found/);
  });

  it("builds a wallabag slot with its item blocks", async () => {
    const fs = new MemoryFs();
    fs.write(
      "slots/wallabag-main.ndb",
      encoder.encode(
        "slot=wallabag-main rev=1 base=https://wallabag.example.org\ncursor=1 guid_hash=bb url_hash=2222222222222222 title=Captured published=1\n",
      ),
    );
    fs.write(
      "items/wallabag-main/00000001.ndb",
      encoder.encode(
        "cursor=1 guid_hash=bb url_hash=2222222222222222 title=Captured published=1\n",
      ),
    );
    const sent = await build(fs, { slot: "wallabag-main" });
    assert.equal(sent.error, undefined);
    const parsed = parseBatch(sent.payload, "test");
    assert.ok(parsed.ok);
    assert.deepEqual(
      parsed.value.blocks.map((block) => block.kind),
      ["slot", "item"],
    );
    assert.deepEqual(parsed.value.refs, [
      ["wallabag-main", "2222222222222222"],
    ]);
  });

  it("rejects a non-index slot name", async () => {
    const sent = await build(new MemoryFs(), { slot: "weather" });
    assert.deepEqual(sent.error?.[0], 2);
  });
});
