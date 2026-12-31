// Unit tests for the feed poller: feedxml parsing (RSS, Atom, the
// Source namespace), OPML reading, and the PollFeed store behavior.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createComponent as createPoll } from "../components/fetch/PollFeed.js";
import {
  createComponent as createOpml,
  parseOpmlFeeds,
} from "../components/fetch/ReadOpml.js";
import { fnv1a64 } from "../components/NormalizeUrl.js";
import { parseFeed } from "../lib/feedxml.js";
import { parseNdbBytes, parseNdbLines } from "../lib/ndb.js";
import { MemoryFs } from "./helpers.js";

const _encoder = new TextEncoder();

describe("lib/feedxml.js", () => {
  it("parses RSS 2.0 with CDATA and the Source namespace", () => {
    const feed = parseFeed(
      `<rss version="2.0" xmlns:source="https://source.scripting.com/"><channel>` +
        `<title>Example Marine</title>` +
        `<item><title>Yanmar &amp; cooling</title>` +
        `<link>https://example.com/short/abc</link>` +
        `<source:linkFull>https://example.com/post?utm_source=x</source:linkFull>` +
        `<guid>post-42</guid><pubDate>Mon, 30 Nov 2026 09:15:00 GMT</pubDate>` +
        `<author>ed@example.com (Ed Byline)</author>` +
        `<source:markdown># Yanmar</source:markdown>` +
        `<description><![CDATA[<p>html body</p>]]></description></item>` +
        `</channel></rss>`,
    );
    assert.equal(feed.kind, "rss");
    assert.equal(feed.title, "Example Marine");
    assert.equal(feed.items.length, 1);
    const item = feed.items[0];
    assert.equal(item.title, "Yanmar & cooling");
    assert.equal(item.link, "https://example.com/short/abc");
    assert.equal(item.linkFull, "https://example.com/post?utm_source=x");
    assert.equal(item.guid, "post-42");
    assert.equal(item.author, "Ed Byline");
    assert.ok(item.published > 0);
    assert.equal(item.markdownBody, "# Yanmar");
    assert.equal(item.descriptionHtml, "<p>html body</p>");
  });

  it("falls back to dc:creator and the channel source:account for authors", () => {
    const feed = parseFeed(
      `<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
        `xmlns:source="https://source.scripting.com/"><channel>` +
        `<title>Channel</title><source:account service="mastodon">@bergie@merveilles.town</source:account>` +
        `<item><title>Creator item</title><dc:creator>Jane Creator</dc:creator></item>` +
        `<item><title>Account item</title></item>` +
        `</channel></rss>`,
    );
    assert.equal(feed.items[0].author, "Jane Creator");
    assert.equal(feed.items[1].author, "@bergie@merveilles.town");
  });

  it("unwraps the Atom author person record to its name", () => {
    const feed = parseFeed(
      `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title>` +
        `<entry><title>Entry</title>` +
        `<author><name>Ada Lovelace</name><email>ada@example.com</email></author>` +
        `<id>u1</id></entry></feed>`,
    );
    assert.equal(feed.items[0].author, "Ada Lovelace");
  });

  it("parses a JSON Feed document", () => {
    const feed = parseFeed(
      JSON.stringify({
        version: "https://jsonfeed.org/version/1.1",
        title: "Json Feed",
        feed_url: "https://example.com/feed.json",
        authors: [{ name: "Feed Author" }],
        items: [
          {
            id: 42,
            url: "https://example.com/one",
            title: "One",
            content_html: "<p>html body</p>",
            date_published: "2026-12-01T10:00:00Z",
          },
          {
            id: "two",
            title: "Two",
            authors: [{ name: "Item Author" }],
            content_text: "plain body",
            date_modified: "2026-12-02T10:00:00Z",
          },
        ],
      }),
    );
    assert.equal(feed.kind, "json");
    assert.equal(feed.title, "Json Feed");
    assert.equal(feed.selfUrl, "https://example.com/feed.json");
    assert.equal(feed.items.length, 2);
    assert.equal(feed.items[0].guid, "42");
    assert.equal(feed.items[0].link, "https://example.com/one");
    assert.equal(feed.items[0].author, "Feed Author");
    assert.ok(feed.items[0].published > 0);
    assert.equal(feed.items[0].descriptionHtml, "<p>html body</p>");
    // content_text is plain text: the body stores verbatim, the §8.2
    // conversion never runs (reader.md §9.4 fallback path)
    assert.equal(feed.items[1].markdownBody, "plain body");
    assert.equal(feed.items[1].author, "Item Author");
    assert.ok(feed.items[1].published > 0);
  });

  it("returns an empty feed for a broken JSON body", () => {
    const feed = parseFeed("{ not json");
    assert.equal(feed.kind, "json");
    assert.equal(feed.items.length, 0);
  });

  it("parses Atom entries with link href and content", () => {
    const feed = parseFeed(
      `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Feed</title>` +
        `<entry><title>Entry</title>` +
        `<link rel="alternate" href="https://example.com/entry"/>` +
        `<id>urn:uuid:1234</id><updated>2026-12-01T10:00:00Z</updated>` +
        `<content type="html">&lt;p&gt;body&lt;/p&gt;</content></entry></feed>`,
    );
    assert.equal(feed.kind, "atom");
    assert.equal(feed.items[0].link, "https://example.com/entry");
    assert.equal(feed.items[0].guid, "urn:uuid:1234");
    assert.ok(feed.items[0].published > 0);
    assert.equal(feed.items[0].descriptionHtml, "<p>body</p>");
  });

  it("prefers content:encoded over description when both exist", () => {
    const feed = parseFeed(
      `<rss><channel><item><description>short</description>` +
        `<content:encoded><![CDATA[<p>full</p>]]></content:encoded></item></channel></rss>`,
    );
    assert.equal(feed.items[0].descriptionHtml, "<p>full</p>");
  });
});

describe("fetch/ReadOpml", () => {
  it("extracts RSS outlines and skips OPDS and non-url outlines", () => {
    const feeds = parseOpmlFeeds(
      `<opml><body>` +
        `<outline text="News"><outline type="rss" text="Hacker News" xmlUrl="https://hnrss.org/frontage" htmlUrl="https://news.ycombinator.com"/></outline>` +
        `<outline type="opds" text="Gutenberg" xmlUrl="https://m.gutenberg.org/ebooks.opds/"/>` +
        `<outline text="no url"/></body></opml>`,
    );
    assert.equal(feeds.length, 1);
    assert.equal(feeds[0].feed, "https://hnrss.org/frontage");
    assert.equal(feeds[0].slug, "hacker-news");
  });

  it("derives the slug from the URL path when untitled", () => {
    const feeds = parseOpmlFeeds(
      `<opml><body><outline type="rss" xmlUrl="https://example.com/feeds/marine.xml"/></body></opml>`,
    );
    assert.equal(feeds[0].slug, "marine");
  });

  it("parses the volvelle retention attributes per feed (reader.md §3.2)", () => {
    const feeds = parseOpmlFeeds(
      `<opml><body>` +
        `<outline type="rss" text="Headlines" xmlUrl="https://example.com/news.xml" volvelle:retention="latest" volvelle:keep="8"/>` +
        `<outline type="rss" text="Essays" xmlUrl="https://example.com/essays.xml" volvelle:retention="read"/>` +
        `<outline type="rss" text="Plain" xmlUrl="https://example.com/plain.xml"/>` +
        `</body></opml>`,
    );
    assert.equal(feeds[0].retention, "latest");
    assert.equal(feeds[0].keep, 8);
    assert.equal(feeds[1].retention, "read");
    assert.ok(!("keep" in feeds[1]));
    assert.ok(!("retention" in feeds[2]));
    assert.ok(!("keep" in feeds[2]));
  });

  it("reports a missing subscription list with ERR_MISSING", async () => {
    const opml = createOpml({ fs: new MemoryFs() });
    /** @type {unknown[]} */
    const sent = [];
    await opml.processMessage(
      { hasData: () => true, getData: () => null },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        send(map) {
          sent.push(map?.out);
        },
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent.push(map?.error);
        },
      },
    );
    assert.deepEqual(sent[0], [
      3,
      "fetch/ReadOpml",
      "notes/feeds.opml not found",
    ]);
  });
});

/** @typedef {import("../components/fetch/PollFeed.js").HttpTransport} HttpTransport */

describe("fetch/PollFeed", () => {
  /**
   * A stub transport serving one feed document with a fixed ETag.
   *
   * @param {string} body
   * @param {Record<string, string>} [headers]
   * @returns {{ transport: HttpTransport, seen: { headers: Record<string, string> }[] }}
   */
  function feedTransport(body, headers = {}) {
    /** @type {{ headers: Record<string, string> }[]} */
    const seen = [];
    /** @type {HttpTransport} */
    const transport = async (
      /** @type {string} */ _url,
      /** @type {{ headers: Record<string, string> }} */ options,
    ) => {
      seen.push({ headers: options.headers });
      return {
        status: 200,
        headers: /** @type {Record<string, string>} */ (headers),
        body,
      };
    };
    return {
      seen,
      transport,
    };
  }

  const rss = (/** @type {string} */ items) =>
    `<rss version="2.0" xmlns:source="https://source.scripting.com/"><channel><title>T</title>${items}</channel></rss>`;

  it("registers new items with lossless Markdown bodies and an index slot", async () => {
    const fs = new MemoryFs();
    const { transport } = feedTransport(
      rss(
        "<item><title>First</title><link>https://example.com/a</link><guid>a1</guid>" +
          "<author>jane@example.com (Jane Doe)</author>" +
          "<source:markdown># A body</source:markdown></item>",
      ),
      { etag: '"f1"', "last-modified": "Wed, 01 Dec 2026 00:00:00 GMT" },
    );
    const poll = createPoll({
      fs,
      transport,
      lookup: async () => ["93.184.216.34"],
    });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      feed: "https://example.com/feed.xml",
      slug: "test",
      title: "Test",
    };
    await poll.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.poll, "ok");
    assert.equal(msg.new_count, 1);
    assert.equal(msg.head, 1);
    assert.equal(msg.rev, 1);
    // pool object with the markdown body
    const urlHash = fnv1a64("https://example.com/a");
    const meta = parseNdbBytes(
      /** @type {Uint8Array} */ (fs.read(`web/${urlHash}/meta.ndb`)),
      "test",
    );
    assert.ok(meta.ok);
    assert.equal(meta.value.rev, "1");
    assert.equal(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read(`web/${urlHash}/body.md`)),
      ),
      "# A body",
    );
    // index slot: header row + item row
    const slot = parseNdbLines(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("slots/feed-test.ndb")),
      ),
      "test",
    );
    assert.ok(slot.ok);
    assert.equal(slot.value[0].rev, "1");
    assert.equal(slot.value[0].etag, '"f1"');
    assert.equal(slot.value[1].guid_hash, fnv1a64("a1"));
    assert.equal(slot.value[1].url_hash, urlHash);
    // item record + dedup set
    const item = parseNdbBytes(
      /** @type {Uint8Array} */ (fs.read("items/test/00000001.ndb")),
      "test",
    );
    assert.ok(item.ok);
    assert.equal(item.value.cursor, "1");
    const dedup = parseNdbLines(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("state/dedup/test.ndb")),
      ),
      "test",
    );
    assert.ok(dedup.ok);
    assert.equal(dedup.value.length, 1);
  });

  it("deduplicates identities across polls and bumps the slot revision", async () => {
    const fs = new MemoryFs();
    const { transport } = feedTransport(
      rss(
        "<item><title>First</title><link>https://example.com/a</link><guid>a1</guid>" +
          "<source:markdown># A body</source:markdown></item>",
      ),
    );
    const poll = createPoll({
      fs,
      transport,
      lookup: async () => ["93.184.216.34"],
    });
    /** @type {Record<string, any>} */
    const first = {
      errors: [],
      feed: "https://example.com/feed.xml",
      slug: "test",
    };
    await poll.relay(first, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(first, map ?? {});
      },
    });
    assert.equal(first.new_count, 1);
    /** @type {Record<string, any>} */
    const second = {
      errors: [],
      feed: "https://example.com/feed.xml",
      slug: "test",
    };
    await poll.relay(second, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(second, map ?? {});
      },
    });
    // Same item again: nothing new, revision bumped, no second object
    assert.equal(second.new_count, 0);
    assert.equal(second.rev, 2);
    const meta = parseNdbBytes(
      /** @type {Uint8Array} */ (
        fs.read(`web/${fnv1a64("https://example.com/a")}/meta.ndb`)
      ),
      "test",
    );
    assert.ok(meta.ok);
    assert.equal(meta.value.rev, "1");
  });

  it("replays conditional headers and reports unchanged on a 304", async () => {
    const fs = new MemoryFs();
    /** @type {{ headers: Record<string, string> }[]} */
    const seen = [];
    /** @type {HttpTransport} */
    const transport = async (
      /** @type {string} */ _url,
      /** @type {{ headers: Record<string, string> }} */ options,
    ) => {
      seen.push({ headers: options.headers });
      // An upstream honoring validators answers 304 on the replay
      if (options.headers["If-None-Match"]) {
        return {
          status: 304,
          headers: /** @type {Record<string, string>} */ ({}),
          body: "",
        };
      }
      return {
        status: 200,
        headers: /** @type {Record<string, string>} */ ({ etag: '"f1"' }),
        body: rss(""),
      };
    };
    const poll = createPoll({
      fs,
      transport,
      lookup: async () => ["93.184.216.34"],
    });
    /** @type {Record<string, any>} */
    const first = {
      errors: [],
      feed: "https://example.com/feed.xml",
      slug: "test",
    };
    await poll.relay(first, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(first, map ?? {});
      },
    });
    /** @type {Record<string, any>} */
    const second = {
      errors: [],
      feed: "https://example.com/feed.xml",
      slug: "test",
    };
    await poll.relay(second, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(second, map ?? {});
      },
    });
    assert.equal(seen[1].headers["If-None-Match"], '"f1"');
    assert.equal(second.poll, "unchanged");
  });

  it("converts HTML descriptions through the §8.2 fallback", async () => {
    const fs = new MemoryFs();
    const { transport } = feedTransport(
      rss(
        "<item><title>Html</title><link>https://example.com/b</link><guid>b1</guid>" +
          "<description><![CDATA[<h2>Fresh</h2><p>plain <em>words</em>.</p>]]></description></item>",
      ),
    );
    const poll = createPoll({
      fs,
      transport,
      lookup: async () => ["93.184.216.34"],
    });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      feed: "https://example.com/feed.xml",
      slug: "test",
    };
    await poll.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    const body = new TextDecoder().decode(
      /** @type {Uint8Array} */ (
        fs.read(`web/${fnv1a64("https://example.com/b")}/body.md`)
      ),
    );
    assert.equal(body, "## Fresh\nplain *words*.\n");
  });

  it("uses the unshortened linkFull for identity and hashing", async () => {
    const fs = new MemoryFs();
    const { transport } = feedTransport(
      rss(
        "<item><title>Short</title><link>https://s.example/abc</link>" +
          "<source:linkFull>https://example.com/full?utm_source=x</source:linkFull>" +
          "<guid>ignored-when-linkfull</guid>" +
          "<source:markdown>body</source:markdown></item>",
      ),
    );
    const poll = createPoll({
      fs,
      transport,
      lookup: async () => ["93.184.216.34"],
    });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      feed: "https://example.com/feed.xml",
      slug: "test",
    };
    await poll.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    // Identity from the GUID... the §9.4 order is guid first, linkFull
    // before the link-hash fallback; here guid exists so identity is
    // the guid, but the canonical URL comes from linkFull
    const slot = parseNdbLines(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("slots/feed-test.ndb")),
      ),
      "test",
    );
    assert.ok(slot.ok);
    assert.equal(slot.value[1].url_hash, fnv1a64("https://example.com/full"));
    const body = fs.read(`web/${fnv1a64("https://example.com/full")}/body.md`);
    assert.ok(body);
  });

  it("prunes a latest-keep slot to the rolling window", async () => {
    const fs = new MemoryFs();
    const items = [1, 2, 3, 4, 5]
      .map(
        (n) =>
          `<item><title>I${n}</title><link>https://example.com/i${n}</link><guid>g${n}</guid>` +
          `<source:markdown>body ${n}</source:markdown></item>`,
      )
      .join("");
    const { transport } = feedTransport(rss(items));
    const poll = createPoll({
      fs,
      transport,
      lookup: async () => ["93.184.216.34"],
    });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      feed: "https://example.com/feed.xml",
      slug: "test",
      retention: "latest",
      keep: 2,
    };
    await poll.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.new_count, 2);
    const slot = parseNdbLines(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("slots/feed-test.ndb")),
      ),
      "test",
    );
    assert.ok(slot.ok);
    assert.equal(slot.value[0].retention, "latest");
    assert.equal(slot.value.length, 3);
    // all five identities stay in the dedup set
    const dedup = parseNdbLines(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("state/dedup/test.ndb")),
      ),
      "test",
    );
    assert.ok(dedup.ok);
    assert.equal(dedup.value.length, 5);
  });

  it("refuses SSRF-guarded feed hosts", async () => {
    const fs = new MemoryFs();
    const { transport } = feedTransport(rss(""));
    const poll = createPoll({
      fs,
      transport,
      lookup: async () => ["127.0.0.1"],
    });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      feed: "https://internal.example/feed.xml",
      slug: "test",
    };
    await poll.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /url-unsafe/);
    assert.equal(fs.listFiles("slots").length, 0);
  });
});
