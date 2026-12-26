/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * RouteKind — splits the settled fetch messages by job kind: `book`
 * jobs take the book leg (binary download to the book library), every
 * other kind takes the article leg (conversion and pool store). The
 * job kind rides the record from the spool (docs/reader.md §9.1).
 *
 * A router must route error-carrying messages too (a url-unsafe job
 * still takes its leg to a FAILED completion), so this component uses
 * the full Process API hook: the Assembly base skips `relay` for
 * messages that already carry errors.
 */

// @ts-check
import { Component } from "@noflo/assembly";

export class RouteKind extends Component {
  constructor() {
    super({
      description: "Split fetch messages by job kind: book or article",
      icon: "code-fork",
      inPorts: {
        in: {
          datatype: "object",
          description: "Settled fetch message",
          required: true,
        },
      },
      outPorts: {
        article: {
          datatype: "object",
          description: "Messages of kind article (the conversion leg)",
        },
        book: {
          datatype: "object",
          description: "Messages of kind book (the library leg)",
        },
        opds: {
          datatype: "object",
          description: "Messages of kind catalog-search (the OPDS leg)",
        },
        image: {
          datatype: "object",
          description: "Messages of kind image (the raster leg)",
        },
      },
    });
  }

  /**
   * @param {{ hasData(port: string): boolean, getData(port: string): any }} input
   * @param {{ done(): void, sendDone(map?: Record<string, unknown>): void }} output
   */
  processMessage(input, output) {
    if (!input.hasData("in")) return;
    const msg = input.getData("in");
    if (msg.kind === "book") {
      output.sendDone({ book: msg });
      return;
    }
    if (msg.kind === "catalog-search") {
      output.sendDone({ opds: msg });
      return;
    }
    if (msg.kind === "image") {
      output.sendDone({ image: msg });
      return;
    }
    output.sendDone({ article: msg });
  }
}

/**
 * @returns {RouteKind}
 */
export function getComponent() {
  return new RouteKind();
}
