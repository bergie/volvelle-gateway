/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * HtmlToMarkdown — converts a gate-passed body into the read.rom
 * Markdown subset (docs/reader.md §8.2 rules, §5.2 target subset):
 * HTML via lib/htmlmd.js and Gemtext via lib/gemtext.js (the Gemini
 * leg, §9.3), and re-checks the conversion sanity: a body whose
 * conversion produces no text and no images marks the message
 * gate-failed with reason "empty-content" instead of storing a blank
 * article. Markdown and re-verified bodies pass through.
 */

// @ts-check
import { Component, fail } from "@noflo/assembly";

import { gemtextToMarkdown } from "../../lib/gemtext.js";
import { htmlToMarkdown } from "../../lib/htmlmd.js";

export class HtmlToMarkdown extends Component {
  constructor() {
    super({
      description:
        "Convert a gate-passed HTML body into the read.rom Markdown subset (reader.md §8.2)",
      icon: "file-code",
      inPorts: {
        in: {
          datatype: "object",
          description: "Assembly message carrying the gated fetch response",
          required: true,
        },
      },
      outPorts: {
        out: {
          datatype: "object",
          description: "Message with the body converted to Markdown",
        },
      },
    });
  }

  /**
   * @param {import("@noflo/assembly").AssemblyMessage} msg
   * @param {{ sendDone(map?: Record<string, unknown>): void }} output
   */
  relay(msg, output) {
    if (
      (msg.body_kind !== "html" && msg.body_kind !== "gemtext") ||
      typeof msg.body !== "string" ||
      msg.not_modified
    ) {
      output.sendDone(msg);
      return;
    }
    const markdown =
      msg.body_kind === "gemtext"
        ? gemtextToMarkdown(msg.body)
        : htmlToMarkdown(msg.body);
    if (markdown.trim() === "") {
      // A body that converts to nothing is not an article; sending a
      // blank body to the pool would be a broken result (§9.3.1)
      fail(msg, new Error("conversion produced no content"));
      msg.gate = "failed";
      msg.gate_reason = "empty-content";
      output.sendDone(msg);
      return;
    }
    msg.body = markdown;
    msg.body_kind = "markdown";
    output.sendDone(msg);
  }
}

/**
 * @returns {HtmlToMarkdown}
 */
export function getComponent() {
  return new HtmlToMarkdown();
}
