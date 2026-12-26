// Tests for the OPDS leg: lib/opds.js translation and the
// fetch/OpdsSearch component.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createComponent as createOpds } from "../components/fetch/OpdsSearch.js";
import { opdsToMarkdown, parseOpds } from "../lib/opds.js";
import { MemoryFs } from "./helpers.js";

const FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
  <title>Project Gutenberg</title>
  <entry>
    <title>The Odyssey</title>
    <author><name>Homer</name></author>
    <link rel="alternate" href="/ebooks/1727"/>
    <link rel="http://opds-spec.org/acquisition" href="/ebooks/1727.epub.noimages" type="application/epub+zip"/>
  </entry>
  <entry>
    <title>Moby Dick</title>
    <author><name>Herman Melville</name></author>
    <link rel="http://opds-spec.org/acquisition" href="/ebooks/2701.epub" type="application/epub+zip"/>
  </entry>
  <link rel="next" href="/ebooks.opds?page=2"/>
</feed>`;

describe("lib/opds.js", () => {
  it("parses entries with authors and acquisition links", () => {
    const page = parseOpds(FEED);
    assert.equal(page.entries.length, 2);
    assert.equal(page.entries[0].title, "The Odyssey");
    assert.equal(page.entries[0].author, "Homer");
    assert.equal(page.entries[0].acquisitionUrl, "/ebooks/1727.epub.noimages");
    assert.equal(page.nextUrl, "/ebooks.opds?page=2");
  });

  it("renders the read.rom page with opds-acq links and Next Page", () => {
    const md = opdsToMarkdown(FEED, "Project Gutenberg");
    assert.equal(
      md,
      "# Project Gutenberg\n" +
        "- [The Odyssey — Homer](opds-acq:///ebooks/1727.epub.noimages)\n" +
        "- [Moby Dick — Herman Melville](opds-acq:///ebooks/2701.epub)\n" +
        "— [Next Page](/ebooks.opds?page=2)\n",
    );
  });

  it("renders a page title for unnamed catalogs", () => {
    assert.match(opdsToMarkdown("<feed></feed>"), /^# Catalog\n/);
  });
});

describe("fetch/OpdsSearch", () => {
  /**
   * @param {{ body?: string, status?: number }} [options]
   * @returns {{ opds: ReturnType<typeof createOpds>, fs: MemoryFs }}
   */
  function make(options = {}) {
    const fs = new MemoryFs();
    const opds = createOpds({
      fs,
      transport: async () => ({
        status: options.status ?? 200,
        headers: { "content-type": "application/atom+xml" },
        body: options.body ?? FEED,
      }),
    });
    return { opds, fs };
  }

  /**
   * @param {Record<string, any>} msg
   * @param {ReturnType<typeof createOpds>} component
   * @returns {Promise<Record<string, any>>}
   */
  async function relay(msg, component) {
    await component.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    return msg;
  }

  it("renders and stores the page keyed by the search URL hash", async () => {
    const { opds, fs } = make();
    const msg = await relay(
      {
        errors: [],
        kind: "catalog-search",
        url: "https://m.gutenberg.org/ebooks.opds?query=odyssey",
        title: "Project Gutenberg",
      },
      opds,
    );
    assert.equal(msg.gate, "pass");
    assert.match(msg.stored_path, /^opds\/[0-9a-f]{16}\/page\.md$/);
    const page = new TextDecoder().decode(
      /** @type {Uint8Array} */ (
        fs.read(/** @type {string} */ (msg.stored_path))
      ),
    );
    assert.match(page, /\[The Odyssey — Homer\]\(opds-acq:\/\/\/ebooks\/1727/);
    assert.match(page, /Next Page/);
  });

  it("reports a failed catalog fetch", async () => {
    const { opds } = make({ status: 404, body: "" });
    const msg = await relay(
      { errors: [], kind: "catalog-search", url: "https://example.com/x.opds" },
      opds,
    );
    assert.equal(msg.gate, "failed");
    assert.equal(msg.gate_reason, "HTTP 404");
  });
});
