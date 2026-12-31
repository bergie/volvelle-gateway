/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * ReadOpml — reads the subscription list (notes/feeds.opml, OPML 2.0
 * per docs/reader.md §3.2) and emits one message per RSS feed outline:
 * `{ feed, slug, title }`. The slug is the cleaned outline title (or
 * the XML URL's path when untitled); category folders prefix it as
 * `<category>/<slug>`. OPDS outlines (`type="opds"`) are skipped: book
 * catalogs are on-demand directories, never polled (§3.2).
 *
 * The filesystem port is injectable for tests; defaults to real files
 * under the gateway working root. The OPML path is overridable via the
 * `path` latch for tests.
 */

// @ts-check
import { Component } from "@noflo/assembly";

import { NodeFs } from "../../lib/node-fs.js";

/**
 * Derive a feed slug from the outline title, falling back to the URL
 * path. Lowercase, non-alphanumerics folded to dashes.
 *
 * @param {string} title
 * @param {string} xmlUrl
 * @returns {string}
 */
export function feedSlug(title, xmlUrl) {
  const fromTitle = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (fromTitle) return fromTitle;
  try {
    const path = new URL(xmlUrl).pathname;
    const stem = (path.replace(/\/$/, "").split("/").pop() ?? "").replace(
      /\.(xml|rss|atom|rdf)(\.gz)?$/i,
      "",
    );
    return (
      stem
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "feed"
    );
  } catch {
    return "feed";
  }
}

/**
 * Extract RSS feed outlines from OPML text. Per-feed retention rides
 * the `volvelle:` namespace (reader.md §3.2): `volvelle:retention` is
 * `read` (default) or `latest`, and `volvelle:keep` emits as a safe
 * integer with `latest` — the rolling-window size PollFeed checks.
 *
 * @param {string} opml
 * @returns {{ feed: string, slug: string, title: string, retention?: "read" | "latest", keep?: number }[]}
 */
export function parseOpmlFeeds(opml) {
  /** @type {{ feed: string, slug: string, title: string, retention?: "read" | "latest", keep?: number }[]} */
  const feeds = [];
  for (const match of opml.matchAll(/<outline\b[^>]*>/gi)) {
    const tag = match[0];
    const type = /\btype\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
    const xmlUrl = /\bxmlUrl\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
    if (!xmlUrl || (type && type.toLowerCase() !== "rss")) continue;
    const title = /\btext\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
    const retention =
      /\bvolvelle:retention\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
    const keepAttr =
      /\bvolvelle:keep\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
    const keep = Number.parseInt(keepAttr, 10);
    feeds.push({
      feed: xmlUrl,
      slug: feedSlug(title, xmlUrl),
      title,
      ...(retention === "latest" || retention === "read" ? { retention } : {}),
      ...(retention === "latest" && Number.isSafeInteger(keep) ? { keep } : {}),
    });
  }
  return feeds;
}

/**
 * @param {{ fs?: import("../../lib/fs-port.js").FsPort, path?: string }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  /** @type {import("../../lib/fs-port.js").FsPort} */
  const fs = env.fs ?? new NodeFs();
  const opmlPath = env.path ?? "notes/feeds.opml";

  class ReadOpml extends Component {
    constructor() {
      super({
        description:
          "Read notes/feeds.opml and emit one message per RSS subscription",
        icon: "list",
        inPorts: {
          poll: { datatype: "bang", description: "Read the subscription list" },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "One message per feed: feed, slug, title",
          },
          error: {
            datatype: "array",
            description: "Standard error envelope [code, source, message]",
          },
        },
      });
    }

    /**
     * @param {{ hasData(port: string): boolean, getData(port: string): any }} input
     * @param {{ done(): void, send(map?: Record<string, unknown>): void, sendDone(map?: Record<string, unknown>): void }} output
     */
    processMessage(input, output) {
      if (!input.hasData("poll")) return;
      input.getData("poll");
      const bytes = fs.read(opmlPath);
      if (bytes === null) {
        output.sendDone({
          error: [3, "fetch/ReadOpml", `${opmlPath} not found`],
        });
        return;
      }
      const opml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      for (const entry of parseOpmlFeeds(opml)) {
        // Assembly envelope: every message on the wire carries the
        // errors array, so downstream fail() appends work (RecordToMsg
        // convention)
        output.send({ out: { errors: [], ...entry } });
      }
      output.done();
    }
  }

  return new ReadOpml();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
