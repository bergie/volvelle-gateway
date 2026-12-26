// Tests for the EPUB pre-extraction: lib/epub.js (ZIP walk, OPF spine,
// XHTML→Markdown chapters) and the fetch/ExtractBook component, plus
// the book leg through the intake graph.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createComponent as createExtract } from "../components/fetch/ExtractBook.js";
import { extractEpub, findEocd, readZip } from "../lib/epub.js";
import { CH1, makeOdyssey } from "./EpubFixture.js";
import { MemoryFs } from "./helpers.js";

const encoder = new TextEncoder();

describe("lib/epub.js", () => {
  it("locates the EOCD", () => {
    assert.equal(findEocd(makeOdyssey()), makeOdyssey().length - 22);
    assert.equal(findEocd(encoder.encode("not a zip")), -1);
  });

  it("extracts entries with store and deflate methods", () => {
    const zip = readZip(makeOdyssey());
    assert.ok(zip.ok);
    const names = zip.entries.map((entry) => entry.name);
    assert.ok(names.includes("OEBPS/c1.xhtml"));
    const c1 = /** @type {{ name: string, bytes: Uint8Array }} */ (
      zip.entries.find((entry) => entry.name === "OEBPS/c1.xhtml")
    );
    assert.equal(new TextDecoder().decode(c1.bytes), CH1);
  });

  it("extracts the book in spine order with converted chapters", () => {
    const book = extractEpub(makeOdyssey());
    assert.ok(book.ok);
    assert.equal(book.value.title, "The Odyssey");
    assert.equal(book.value.creator, "Homer");
    assert.equal(book.value.chapters.length, 2);
    assert.equal(book.value.chapters[0].title, "Telemachus");
    assert.equal(
      book.value.chapters[0].markdown,
      "# Telemachus\nTell me, O muse, of that ingenious hero.\n",
    );
    assert.equal(
      book.value.chapters[1].markdown,
      "# Suitors\n> He saw the townlands.\n",
    );
  });

  it("rejects a non-ZIP file", () => {
    const book = extractEpub(encoder.encode("plain text"));
    assert.ok(!book.ok);
    assert.match(book.reason, /not a ZIP/);
  });
});

describe("fetch/ExtractBook", () => {
  it("writes the converted cache and reports the chapter count", async () => {
    const fs = new MemoryFs();
    fs.write("books/odyssey.epub", makeOdyssey());
    const extract = createExtract({ fs });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      stored_path: "books/odyssey.epub",
      url_hash: "aaaaaaaaaaaaaaaa",
    };
    await extract.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.chapters, 2);
    assert.equal(msg.book_title, "The Odyssey");
    assert.equal(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("doc/aaaaaaaaaaaaaaaa/index.md")),
      ),
      "# The Odyssey\n*Homer*\n[Telemachus](ch01.md)\n[Suitors](ch02.md)\n",
    );
    assert.match(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("doc/aaaaaaaaaaaaaaaa/ch01.md")),
      ),
      /^# Telemachus\n/,
    );
  });

  it("marks a corrupt EPUB gate-failed and keeps the file", async () => {
    const fs = new MemoryFs();
    fs.write("books/bad.epub", encoder.encode("junk"));
    const extract = createExtract({ fs });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      stored_path: "books/bad.epub",
      url_hash: "aaaaaaaaaaaaaaaa",
    };
    await extract.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.gate, "failed");
    assert.equal(msg.gate_reason, "bad-epub");
    assert.ok(
      fs.read("books/bad.epub"),
      "the stored file stays for the device adapter",
    );
  });
});
