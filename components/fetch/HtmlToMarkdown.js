/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * HtmlToMarkdown — converts a gate-passed HTML body into the read.rom
 * Markdown subset (docs/reader.md §8.2 rules, §5.2 target subset) via
 * lib/htmlmd.js, and re-checks the conversion sanity: a page whose
 * conversion produces no text and no images marks the message
 * gate-failed with reason "empty-content" instead of storing a blank
 * article. Markdown, gemini, and re-verified bodies pass through.
 */

// @ts-check
import { Component, fail } from "@noflo/assembly";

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
      msg.body_kind !== "html" ||
      typeof msg.body !== "string" ||
      msg.not_modified
    ) {
      output.sendDone(msg);
      return;
    }
    const markdown = htmlToMarkdown(msg.body);
    if (markdown.trim() === "") {
      // A page that converts to nothing is not an article; sending a
      // blank body to the pool would be a broken result (§9.3.1)
      fail(msg, new Error("html conversion produced no content"));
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
