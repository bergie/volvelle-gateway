// Unit tests for the book leg: RouteKind splitting and BookFetch
// storing kind: book jobs under books/.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bookSlug,
  createComponent as createBookFetch,
} from "../components/fetch/BookFetch.js";
import { RouteKind } from "../components/fetch/RouteKind.js";
import { MemoryFs } from "./helpers.js";

describe("fetch/RouteKind", () => {
  /**
   * @param {Record<string, any>} msg
   * @returns {Promise<Record<string, unknown>>}
   */
  async function route(msg) {
    const router = new RouteKind();
    /** @type {Record<string, unknown>} */
    let sent = {};
    await router.processMessage(
      { hasData: () => true, getData: () => msg },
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

  it("routes book jobs to the book leg", async () => {
    const sent = await route({
      errors: [],
      kind: "book",
      url: "https://example.com/a.epub",
    });
    assert.ok(sent.book);
    assert.equal(sent.article, undefined);
  });

  it("routes every other kind to the article leg", async () => {
    const sent = await route({
      errors: [],
      kind: "article",
      url: "https://example.com/a",
    });
    assert.ok(sent.article);
    assert.equal(sent.book, undefined);
  });

  it("routes error-carrying messages too", async () => {
    const sent = await route({
      errors: [new Error("url-unsafe: x")],
      kind: "article",
    });
    assert.ok(sent.article);
  });
});

describe("fetch/BookFetch", () => {
  const epubBytes = new TextEncoder().encode("PK\x03\x04 fake epub");

  it("derives the slug from the URL basename", () => {
    assert.equal(
      bookSlug("https://example.com/books/The_Odyssey.epub"),
      "the-odyssey",
    );
    assert.equal(bookSlug("https://example.com/plain-name"), "plain-name");
    assert.equal(bookSlug("https://example.com/"), "book");
  });

  it("stores an EPUB download under books/<slug>.epub", async () => {
    const fs = new MemoryFs();
    const fetcher = createBookFetch({
      fs,
      transport: async () => ({
        status: 200,
        headers: { "content-type": "application/epub+zip" },
        body: epubBytes,
      }),
    });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      kind: "book",
      url: "https://example.com/The_Odyssey.epub",
    };
    await fetcher.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.gate, "pass");
    assert.equal(msg.stored_path, "books/the-odyssey.epub");
    assert.equal(msg.bytes, epubBytes.length);
    assert.deepEqual(fs.read("books/the-odyssey.epub"), epubBytes);
  });

  it("accepts a .epub path even without the epub content type", async () => {
    const fs = new MemoryFs();
    const fetcher = createBookFetch({
      fs,
      transport: async () => ({
        status: 200,
        headers: { "content-type": "application/octet-stream" },
        body: epubBytes,
      }),
    });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      kind: "book",
      url: "https://example.com/book.epub",
    };
    await fetcher.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.gate, "pass");
    assert.ok(fs.read("books/book.epub"));
  });

  it("fails a download that is not an EPUB", async () => {
    const fetcher = createBookFetch({
      fs: new MemoryFs(),
      transport: async () => ({
        status: 200,
        headers: { "content-type": "text/html" },
        body: new TextEncoder().encode("<html>not a book</html>"),
      }),
    });
    /** @type {Record<string, any>} */
    const msg = { errors: [], kind: "book", url: "https://example.com/page" };
    await fetcher.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.gate, "failed");
    assert.equal(msg.gate_reason, "not-an-ebook");
  });

  it("maps transport failures to FAILED", async () => {
    const fetcher = createBookFetch({
      fs: new MemoryFs(),
      transport: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    /** @type {Record<string, any>} */
    const msg = { errors: [], kind: "book", url: "https://example.com/a.epub" };
    await fetcher.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.gate, "failed");
    assert.match(msg.errors[0].message, /fetch-failed/);
  });
});
