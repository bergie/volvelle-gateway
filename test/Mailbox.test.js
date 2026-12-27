// Node tests for the mailbox/* spool-bridge components against the
// in-memory filesystem port: drain/empty/malformed/schema-mismatch flows
// for Watch, publish/limit/counter flows for Publish, and a Watch→Publish
// round trip. Vector parity with platform/web/test/mailbox.test.mjs in
// the volvelle repository.
//
// @ts-check
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { createComponent as createPublish } from "../components/mailbox/Publish.js";
import { createComponent as createWatch } from "../components/mailbox/Watch.js";
import {
  MSG_MAX_PENDING,
  parseMsgFile,
  serializeMsgFile,
} from "../lib/msgfile.js";
import { msgpackEncode } from "../lib/msgpack.js";
import { NodeFs } from "../lib/node-fs.js";
import { assertEnvelope, drive, MemoryFs } from "./helpers.js";

const encoder = new TextEncoder();

describe("mailbox/Watch", () => {
  it("drains a valid message and deletes the file", async () => {
    const fs = new MemoryFs();
    fs.write(
      "spool/out/mail/imap/00000001.msg",
      encoder.encode("schema: mail/imap\n\naction: fetch\nn: 5\n--end--\n"),
    );
    const watch = createWatch({ fs });
    const received = await drive(watch, { port: "mail/imap", poll: null });
    assert.deepEqual(received.record[0].data, {
      seq: "00000001",
      schema: "mail/imap",
      action: "fetch",
      n: "5",
    });
    assert.equal(received.empty.length, 0);
    assert.equal(received.error.length, 0);
    assert.equal(fs.listFiles("spool/out/mail/imap").length, 0);
  });

  it("emits empty when the route has no files", async () => {
    const watch = createWatch({ fs: new MemoryFs() });
    const received = await drive(watch, { port: "mail/imap", poll: null });
    assert.equal(received.empty[0].data, true);
    assert.equal(received.record.length, 0);
    assert.equal(received.error.length, 0);
  });

  it("drains in filename order, one per poll", async () => {
    const fs = new MemoryFs();
    fs.write(
      "spool/out/mail/imap/00000002.msg",
      encoder.encode("schema: mail/imap\n\naction: b\n--end--\n"),
    );
    fs.write(
      "spool/out/mail/imap/00000001.msg",
      encoder.encode("schema: mail/imap\n\naction: a\n--end--\n"),
    );
    const watch = createWatch({ fs });
    const first = await drive(watch, { port: "mail/imap", poll: null });
    assert.equal(first.record[0].data.action, "a");
    const second = await drive(watch, { port: "mail/imap", poll: null });
    assert.equal(second.record[0].data.action, "b");
    const third = await drive(watch, { port: "mail/imap", poll: null });
    assert.equal(third.empty[0].data, true);
  });

  it("drops malformed files with an error envelope", async () => {
    const fs = new MemoryFs();
    fs.write(
      "spool/out/mail/imap/00000001.msg",
      encoder.encode("garbage without terminator"),
    );
    const watch = createWatch({ fs });
    const received = await drive(watch, { port: "mail/imap", poll: null });
    assertEnvelope(received.error[0], 5, "mailbox/Watch");
    assert.equal(received.record.length, 0);
    assert.equal(received.empty.length, 0);
    // The malformed file was consumed, the next poll is empty
    const next = await drive(watch, { port: "mail/imap", poll: null });
    assert.equal(next.empty[0].data, true);
  });

  it("rejects schema mismatches without emitting a record", async () => {
    const fs = new MemoryFs();
    fs.write(
      "spool/out/mail/imap/00000001.msg",
      encoder.encode("schema: other/route\n\naction: x\n--end--\n"),
    );
    const watch = createWatch({ fs });
    const received = await drive(watch, {
      port: "mail/imap",
      schema: "mail/imap",
      poll: null,
    });
    assertEnvelope(received.error[0], 2, "mailbox/Watch");
    assert.equal(received.record.length, 0);
    assert.equal(fs.listFiles("spool/out/mail/imap").length, 0);
  });

  it("parses tab-delimited body rows", async () => {
    const fs = new MemoryFs();
    fs.write(
      "spool/out/mail/imap/00000001.msg",
      encoder.encode(
        "schema: mail/imap\n\nrows:\ta\tb\nrows:\tc\td\n--end--\n",
      ),
    );
    const watch = createWatch({ fs });
    const received = await drive(watch, { port: "mail/imap", poll: null });
    assert.deepEqual(received.record[0].data, {
      seq: "00000001",
      schema: "mail/imap",
      rows: [
        ["a", "b"],
        ["c", "d"],
      ],
    });
  });

  it("refuses an invalid route name with ERR_BAD_INPUT", async () => {
    const watch = createWatch({ fs: new MemoryFs() });
    const received = await drive(watch, { port: "../escape", poll: null });
    assertEnvelope(received.error[0], 2, "mailbox/Watch");
    assert.equal(received.record.length, 0);
  });
});

describe("mailbox/Publish", () => {
  it("writes a plaintext message and advances the counter", async () => {
    const fs = new MemoryFs();
    const publish = createPublish({ fs });
    const received = await drive(publish, {
      port: "lxmf/send",
      record: { schema: "lxmf/send", dest: "abc", text: "hello" },
    });
    assert.equal(received.sent[0].data, "00000001");
    assert.equal(received.error.length, 0);
    const bytes = fs.read("spool/in/lxmf/send/00000001.msg");
    assert.ok(bytes);
    const parsed = parseMsgFile(bytes, "test");
    assert.ok(parsed.ok);
    assert.equal(parsed.value.headers.schema, "lxmf/send");
    assert.equal(parsed.value.body.dest, "abc");
    assert.equal(parsed.value.body.text, "hello");
    const seq = fs.read("spool/in/lxmf/send/.seq");
    assert.ok(seq);
    assert.equal(new TextDecoder().decode(seq).trim(), "00000001");
  });

  it("numbers messages sequentially", async () => {
    const publish = createPublish({ fs: new MemoryFs() });
    const first = await drive(publish, {
      port: "lxmf/send",
      record: { schema: "lxmf/send" },
    });
    assert.equal(first.sent[0].data, "00000001");
    const second = await drive(publish, {
      port: "lxmf/send",
      record: { schema: "lxmf/send" },
    });
    assert.equal(second.sent[0].data, "00000002");
  });

  it("fills the schema header from the latch when the record lacks one", async () => {
    const fs = new MemoryFs();
    const publish = createPublish({ fs });
    const received = await drive(publish, {
      port: "reader/fetch",
      schema: "reader/fetch",
      record: { url: "https://example.com/a" },
    });
    assert.equal(received.sent[0].data, "00000001");
    const parsed = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/reader/fetch/00000001.msg")),
      "test",
    );
    assert.ok(parsed.ok);
    assert.equal(parsed.value.headers.schema, "reader/fetch");
    assert.equal(parsed.value.body.url, "https://example.com/a");
  });

  it("accepts a wire-shaped MsgPack record", async () => {
    const fs = new MemoryFs();
    const publish = createPublish({ fs });
    const wire = msgpackEncode({ schema: "status", ok: true });
    const received = await drive(publish, {
      port: "status",
      record: wire,
    });
    assert.equal(received.sent[0].data, "00000001");
    assert.equal(received.error.length, 0);
    const parsed = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/status/00000001.msg")),
      "test",
    );
    assert.ok(parsed.ok);
    assert.equal(parsed.value.body.ok, "1");
  });

  it("rejects oversized records with an error", async () => {
    const fs = new MemoryFs();
    const publish = createPublish({ fs });
    const received = await drive(publish, {
      port: "lxmf/send",
      record: { schema: "lxmf/send", text: "x".repeat(3000) },
    });
    assertEnvelope(received.error[0], 2, "mailbox/Publish");
    assert.equal(received.sent.length, 0);
    assert.equal(fs.listFiles("spool/in/lxmf/send").length, 0);
  });

  it("enforces the pending-file limit", async () => {
    const fs = new MemoryFs();
    for (let i = 1; i <= MSG_MAX_PENDING; i++) {
      fs.write(
        `spool/in/lxmf/send/${String(i).padStart(8, "0")}.msg`,
        encoder.encode("schema: x\n\n--end--\n"),
      );
    }
    const publish = createPublish({ fs });
    const received = await drive(publish, {
      port: "lxmf/send",
      record: { schema: "lxmf/send" },
    });
    assertEnvelope(received.error[0], 4, "mailbox/Publish");
    assert.equal(received.sent.length, 0);
  });

  it("serializes row arrays as tab-delimited rows", async () => {
    const fs = new MemoryFs();
    const publish = createPublish({ fs });
    const received = await drive(publish, {
      port: "status",
      record: {
        schema: "status",
        rows: [
          ["a", "b"],
          ["c", "d"],
        ],
      },
    });
    assert.equal(received.sent[0].data, "00000001");
    const parsed = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/status/00000001.msg")),
      "test",
    );
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.body.rows, [
      ["a", "b"],
      ["c", "d"],
    ]);
  });
});

describe("mailbox round trip", () => {
  it("Watch drains a ROM job, Publish answers in spool/in", async () => {
    const fs = new MemoryFs();
    // ROM-side job in spool/out (the ROM's File device wrote this)
    fs.write(
      "spool/out/mail/imap/00000001.msg",
      encoder.encode("schema: mail/imap\n\naction: fetch\ncount: 5\n--end--\n"),
    );
    const watch = createWatch({ fs });
    const drained = await drive(watch, { port: "mail/imap", poll: null });
    assert.deepEqual(drained.record[0].data, {
      seq: "00000001",
      schema: "mail/imap",
      action: "fetch",
      count: "5",
    });
    const publish = createPublish({ fs });
    const sent = await drive(publish, {
      port: "mail/imap",
      record: { schema: "mail/imap", status: "ok" },
    });
    assert.equal(sent.sent[0].data, "00000001");
    const answer = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/mail/imap/00000001.msg")),
      "test",
    );
    assert.ok(answer.ok);
    assert.equal(answer.value.headers.schema, "mail/imap");
    assert.equal(answer.value.body.status, "ok");
  });
});

describe("msgfile", () => {
  it("round trips continuation lines and rows", () => {
    const record = {
      schema: "test",
      text: "line one\nline two",
      rows: [["a", "b"]],
    };
    const serialized = serializeMsgFile(record, {});
    assert.ok(serialized.ok);
    const parsed = parseMsgFile(encoder.encode(serialized.value), "test");
    assert.ok(parsed.ok);
    assert.equal(parsed.value.body.text, "line one\nline two");
    assert.deepEqual(parsed.value.body.rows, [["a", "b"]]);
  });

  it("rejects field lines without the key: value space separator", () => {
    // a missing separator would otherwise be accepted with the value's
    // first character silently dropped (slice(sep + 2))
    for (const line of ["id:00000001", "id :00000001", "id:"]) {
      const parsed = parseMsgFile(
        encoder.encode(`schema: test\n\n${line}\n--end--\n`),
        "test",
      );
      assert.ok(!parsed.ok, line);
      assert.match(parsed.reason, /expected key: value/);
    }
    // an empty value rides the separator: `key: ` parses as ''
    const empty = parseMsgFile(
      encoder.encode("schema: test\n\nnote: \n--end--\n"),
      "test",
    );
    assert.ok(empty.ok);
    assert.equal(empty.value.body.note, "");
  });
});

describe("lib/node-fs.js", () => {
  const root = mkdtempSync(join(tmpdir(), "gateway-fs-"));
  const fs = new NodeFs(root);

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("writes with parent directories, reads, lists sorted without dotfiles", () => {
    fs.write("spool/in/route/00000002.msg", encoder.encode("b"));
    fs.write("spool/in/route/00000001.msg", encoder.encode("a"));
    fs.write("spool/in/route/.seq", encoder.encode("00000002\n"));
    assert.deepEqual(fs.listFiles("spool/in/route"), [
      "00000001.msg",
      "00000002.msg",
    ]);
    assert.deepEqual(fs.listEntries("spool/in/route"), [
      { name: "00000001.msg", dir: false },
      { name: "00000002.msg", dir: false },
    ]);
    const bytes = fs.read("spool/in/route/00000001.msg");
    assert.ok(bytes);
    assert.equal(new TextDecoder().decode(bytes), "a");
    fs.remove("spool/in/route/00000001.msg");
    assert.equal(fs.exists("spool/in/route/00000001.msg"), false);
    assert.equal(fs.read("spool/in/route/00000001.msg"), null);
    assert.deepEqual(fs.listFiles("missing/dir"), []);
  });

  it("rejects path escapes from the working root", () => {
    assert.throws(() => fs.absolute("../outside"), /escapes the working root/);
    assert.throws(() => fs.absolute("/etc/passwd"), /escapes the working root/);
  });

  it("rejects a non-map record with ERR_BAD_INPUT", async () => {
    const publish = createPublish({ fs: new MemoryFs() });
    const received = await drive(publish, {
      port: "status",
      record: [1, 2, 3],
    });
    assertEnvelope(received.error[0], 2, "mailbox/Publish");
    assert.equal(received.sent.length, 0);
  });
});
