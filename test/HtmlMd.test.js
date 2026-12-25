// Unit tests for the HTML-to-Markdown emitter (lib/htmlmd.js, reader.md
// §8.2) and the fetch/HtmlToMarkdown component.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HtmlToMarkdown } from "../components/fetch/HtmlToMarkdown.js";
import { decodeEntities, htmlToMarkdown, imageAlt } from "../lib/htmlmd.js";

describe("lib/htmlmd.js", () => {
  it("renders ATX headings, paragraphs, and emphasis", () => {
    const md = htmlToMarkdown(
      "<h1>Title</h1><p>Some <strong>bold</strong> and <em>italic</em> text.</p>",
    );
    assert.equal(md, "# Title\nSome **bold** and *italic* text.\n");
  });

  it("renders links and inline code", () => {
    const md = htmlToMarkdown(
      '<p>See <a href="https://example.com/a">the page</a> and <code>code</code>.</p>',
    );
    assert.equal(md, "See [the page](https://example.com/a) and `code`.\n");
  });

  it("renders bullet and numbered lists with nesting", () => {
    const md = htmlToMarkdown(
      "<ul><li>first</li><li>second<ul><li>nested</li></ul></li></ul>" +
        "<ol><li>one</li><li>two</li></ol>",
    );
    assert.equal(md, "- first\n- second\n  - nested\n1. one\n2. two\n");
  });

  it("renders blockquotes with the > prefix", () => {
    const md = htmlToMarkdown("<blockquote><p>quoted line</p></blockquote>");
    assert.equal(md, "> quoted line\n");
  });

  it("renders fenced code blocks with tags stripped and entities decoded", () => {
    const md = htmlToMarkdown(
      "<pre><code>if (a &lt; b) {\n  return &quot;x&quot;;\n}</code></pre>",
    );
    assert.equal(md, '```\nif (a < b) {\n  return "x";\n}\n```\n');
  });

  it("renders horizontal rules and flattens table rows", () => {
    const md = htmlToMarkdown(
      "<hr><table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>",
    );
    assert.equal(md, "---\na | b\nc | d\n");
  });

  it("strips script, style, nav, aside, and form content", () => {
    const md = htmlToMarkdown(
      "<nav>menu</nav><script>evil()</script><style>.x{}</style>" +
        "<p>kept</p><aside>sidebar</aside><form><input>signup</form>",
    );
    assert.equal(md, "kept\n");
  });

  it("strips comments and tracking pixels but keeps real images", () => {
    const md = htmlToMarkdown(
      "<!-- comment -->" +
        '<img src="https://example.com/pixel.gif" width="1" height="1">' +
        '<p><img src="https://example.com/chart.png" alt="Chart"></p>',
    );
    assert.equal(md, "![Chart](https://example.com/chart.png)\n");
  });

  it("strips cookie and paywall modal containers with balanced nesting", () => {
    const md = htmlToMarkdown(
      '<div class="outer"><div id="cookie-consent"><div>deep</div>accept?</div>' +
        "<p>kept</p></div>" +
        '<div class="paywall-modal">subscribe now</div>',
    );
    assert.equal(md, "kept\n");
  });

  it("uses the figcaption alt when img[alt] is absent", () => {
    const md = htmlToMarkdown(
      '<figure><img src="https://example.com/f.png">' +
        "<figcaption>The harbour</figcaption></figure>",
    );
    assert.equal(md, "![The harbour](https://example.com/f.png)\n");
  });

  it("falls back to title, aria-label, then the cleaned filename stem", () => {
    assert.equal(
      imageAlt('<img src="https://example.com/x.png" title="T">', null),
      "T",
    );
    assert.equal(
      imageAlt('<img src="https://example.com/x.png" aria-label="L">', null),
      "L",
    );
    assert.equal(
      imageAlt('<img src="https://example.com/cool-engine.png">', null),
      "cool engine",
    );
  });

  it("drops generic and UUID filename stems", () => {
    assert.equal(
      imageAlt('<img src="https://example.com/img_001.png">', null),
      "",
    );
    assert.equal(
      imageAlt(
        '<img src="https://example.com/3f2b1c99-1a2b-4c3d-8e4f-aabbccddeeff.jpg">',
        null,
      ),
      "",
    );
    assert.equal(
      imageAlt(
        '<img src="https://example.com/d41d8cd98f00b204e9800998ecf8427e.png">',
        null,
      ),
      "",
    );
  });

  it("decodes named and numeric entities", () => {
    assert.equal(
      decodeEntities("&amp; &lt; &#39; &#x263A; &unknown;"),
      "& < ' ☺ &unknown;",
    );
    assert.equal(htmlToMarkdown("<p>Fish &amp; chips</p>"), "Fish & chips\n");
  });

  it("returns empty output for content-free pages", () => {
    assert.equal(htmlToMarkdown("<div></div>"), "");
    assert.equal(htmlToMarkdown(""), "");
  });

  it("skips doctype and CDATA declarations as markup", () => {
    const md = htmlToMarkdown(
      "<!doctype html><p>kept</p><![CDATA[raw]]><?php echo 1; ?>",
    );
    assert.equal(md, "kept\n");
  });
});

describe("fetch/HtmlToMarkdown", () => {
  const component = new HtmlToMarkdown();

  /**
   * @param {Record<string, any>} msg
   * @returns {Promise<Record<string, any>>}
   */
  async function relay(msg) {
    await component.relay(/** @type {any} */ (msg), {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    return msg;
  }

  it("converts gated HTML to Markdown", async () => {
    const msg = await relay({
      errors: [],
      gate: "pass",
      body_kind: "html",
      body: "<h1>Yanmar</h1><p>Cooling <strong>loop</strong>.</p>",
    });
    assert.equal(msg.body_kind, "markdown");
    assert.equal(msg.body, "# Yanmar\nCooling **loop**.\n");
  });

  it("passes through markdown, other kinds, and re-verifications", async () => {
    const md = await relay({
      errors: [],
      gate: "pass",
      body_kind: "markdown",
      body: "# x",
    });
    assert.equal(md.body, "# x");
    const reverify = await relay({
      errors: [],
      gate: "pass",
      body_kind: "html",
      not_modified: true,
      body: "",
    });
    assert.equal(reverify.gate, "pass");
  });

  it("marks content-free conversions as gate failures", async () => {
    const msg = await relay({
      errors: [],
      gate: "pass",
      body_kind: "html",
      body: '<div class="cookie-consent">cookies</div>',
    });
    assert.equal(msg.gate, "failed");
    assert.equal(msg.gate_reason, "empty-content");
    assert.equal(msg.errors.length, 1);
  });
});
