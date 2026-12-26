/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * ExtractBook — the gateway-side EPUB pre-extraction (docs/reader.md
 * §8, the big-host acceleration of the sys/book/ adapter): reads a
 * stored `books/<slug>.epub`, converts the spine's XHTML chapters to
 * Markdown through lib/epub.js, and writes the converted cache:
 *
 *   doc/<url_hash>/index.md      # the ToC, one [title](chNN.md) per chapter
 *   doc/<url_hash>/chNN.md       # the chapters in reading order
 *
 * A book that fails to extract (corrupt container, empty spine) marks
 * the message gate-failed with reason `bad-epub`; the stored file
 * stays (the device adapter may still read it).
 */

// @ts-check
import { Component, fail } from "@noflo/assembly";

import { extractEpub } from "../../lib/epub.js";
import { NodeFs } from "../../lib/node-fs.js";

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();

  class ExtractBook extends Component {
    constructor() {
      super({
        description:
          "Pre-extract a stored EPUB into the converted Markdown cache doc/<url_hash>/ (reader.md §8)",
        icon: "file-archive",
        inPorts: {
          in: {
            datatype: "object",
            description: "Settled book message with stored_path and url_hash",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "Message with `chapters` (count) set",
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
        typeof msg.stored_path !== "string" ||
        typeof msg.url_hash !== "string"
      ) {
        output.sendDone(msg);
        return;
      }
      const bytes = fs.read(msg.stored_path);
      if (bytes === null) {
        fail(msg, new Error(`stored book missing: ${msg.stored_path}`));
        msg.gate = "failed";
        msg.gate_reason = "bad-epub";
        output.sendDone(msg);
        return;
      }
      const extracted = extractEpub(bytes);
      if (!extracted.ok) {
        fail(msg, new Error(`bad-epub: ${extracted.reason}`));
        msg.gate = "failed";
        msg.gate_reason = "bad-epub";
        output.sendDone(msg);
        return;
      }
      const { title, creator, chapters } = extracted.value;
      const docDir = `doc/${msg.url_hash}`;
      /** @type {string[]} */
      const tocLines = [`# ${title}`];
      if (creator) tocLines.push(`*${creator}*`);
      for (const [index, chapter] of chapters.entries()) {
        const name = `ch${String(index + 1).padStart(2, "0")}.md`;
        fs.write(
          `${docDir}/${name}`,
          new TextEncoder().encode(`# ${chapter.title}\n\n${chapter.markdown}`),
        );
        tocLines.push(`[${chapter.title}](${name})`);
      }
      fs.write(
        `${docDir}/index.md`,
        new TextEncoder().encode(`${tocLines.join("\n")}\n`),
      );
      msg.chapters = chapters.length;
      msg.book_title = title;
      output.sendDone(msg);
    }
  }

  return new ExtractBook();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
