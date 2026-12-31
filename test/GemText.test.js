// Unit tests for the Gemtext-to-Markdown converter (docs/reader.md
// §9.3 Stage 1 Gemini leg, §8.2 output rules).
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { gemtextToMarkdown } from "../lib/gemtext.js";

describe("lib/gemtext.js", () => {
  it("converts headings, links, lists, quotes, and paragraphs", () => {
    const md = gemtextToMarkdown(
      [
        "# Capsule",
        "## Log",
        "First wrapped",
        "second line of one paragraph.",
        "",
        "* anchor windlass",
        "* watermaker",
        "",
        "> slow sailing",
        "> is sailing",
        "=>gemini://example.org/next Next page",
        "=>gemini://example.org/",
      ].join("\n"),
    );
    assert.equal(
      md,
      [
        "# Capsule",
        "",
        "## Log",
        "",
        "First wrapped second line of one paragraph.",
        "",
        "- anchor windlass",
        "- watermaker",
        "",
        "> slow sailing",
        "> is sailing",
        "",
        "[Next page](gemini://example.org/next)",
        "",
        "[gemini://example.org/](gemini://example.org/)",
        "",
      ].join("\n"),
    );
  });

  it("converts preformatted blocks with the alt text as the info string", () => {
    const md = gemtextToMarkdown(
      "Before\n```survival data\n#!/bin/sh\necho hi\n```\nAfter",
    );
    assert.equal(
      md,
      "Before\n\n``` survival data\n#!/bin/sh\necho hi\n```\n\nAfter\n",
    );
  });

  it("closes an unterminated preformatted block", () => {
    const md = gemtextToMarkdown("```\nraw\nlines");
    assert.equal(md, "```\nraw\nlines\n```\n");
  });

  it("drops a preformatted alt text that contains a fence break", () => {
    const md = gemtextToMarkdown("```bad`alt\nx\n```");
    assert.equal(md, "```\nx\n```\n");
  });

  it("tolerates CRLF line endings", () => {
    const md = gemtextToMarkdown("# Heading\r\n\r\nBody line\r\n");
    assert.equal(md, "# Heading\n\nBody line\n");
  });

  it("emits nothing for an empty document", () => {
    assert.equal(gemtextToMarkdown(""), "");
  });
});
