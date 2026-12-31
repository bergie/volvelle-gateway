// Unit tests for the BonBon well-known discovery and the site outline
// cache (docs/reader.md §3.3): first-contact toc.opml + bonbon.json
// caching, miss markers, and the bounded include resolution.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fnv1a64 } from "../components/NormalizeUrl.js";
import {
  discoverWellKnown,
  outlinePath,
  resolveIncludes,
  sitePath,
} from "../lib/toc.js";
import { MemoryFs } from "./helpers.js";

const hash = fnv1a64("example.org");

/**
 * A hermetic transport stub typed against the lib/toc.js contract.
 *
 * @typedef {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: string }>} TestTransport
 */

/**
 * Serve one response per URL prefix.
 *
 * @param {[string, { status?: number, headers?: Record<string, string>, body: string }][]} routes
 * @returns {TestTransport}
 */
function routeTransport(routes) {
  return async (url) => {
    for (const [prefix, response] of routes) {
      if (url.endsWith(prefix) || url.includes(prefix)) {
        return {
          status: response.status ?? 200,
          headers: response.headers ?? {},
          body: response.body,
        };
      }
    }
    throw new Error(`unexpected ${url}`);
  };
}

describe("lib/toc.js", () => {
  it("names the toc and site cache paths from the host hash", () => {
    assert.equal(outlinePath(hash), `toc/${hash}.opml`);
    assert.equal(sitePath(hash), `site/${hash}.json`);
  });

  it("caches toc.opml and bonbon.json on first contact", async () => {
    const fs = new MemoryFs();
    /** @type {string[]} */
    const calls = [];
    const transport = routeTransport([
      [
        "/.well-known/toc.opml",
        {
          body: '<opml><body><outline text="Home" url="https://example.org/"/><outline type="include" url="/more.opml"/></body></opml>',
        },
      ],
      [
        "more.opml",
        {
          body: "<opml><body><outline text='Deep' url='https://example.org/deep'/></body></opml>",
        },
      ],
      [
        "/.well-known/bonbon.json",
        { body: '{"urlSearch":"https://example.org/search?q="}' },
      ],
    ]);
    const recording = /** @type {TestTransport} */ (
      async (url, options) => {
        calls.push(url);
        return transport(url, options);
      }
    );
    await discoverWellKnown(fs, recording, "https://example.org/page", hash);
    const toc = new TextDecoder().decode(
      /** @type {Uint8Array} */ (fs.read(`var/cache/${outlinePath(hash)}`)),
    );
    assert.match(toc, /Home/);
    // the include resolved inline at cache-fill time (§3.3, depth 4)
    assert.match(toc, /Deep/);
    assert.doesNotMatch(toc, /type="include"/);
    const site = new TextDecoder().decode(
      /** @type {Uint8Array} */ (fs.read(`var/cache/${sitePath(hash)}`)),
    );
    assert.match(site, /urlSearch/);
    // second contact does not refetch: the caches short-circuit
    calls.length = 0;
    await discoverWellKnown(fs, recording, "https://example.org/other", hash);
    assert.deepEqual(calls, []);
  });

  it("records a miss marker when the host has no well-known files", async () => {
    const fs = new MemoryFs();
    let calls = 0;
    const transport = /** @type {TestTransport} */ (
      async () => {
        calls += 1;
        return { status: 404, headers: {}, body: "nope" };
      }
    );
    await discoverWellKnown(fs, transport, "https://example.org/page", hash);
    assert.equal(fs.read(`var/cache/${outlinePath(hash)}`), null);
    assert.ok(fs.read(`var/cache/${outlinePath(hash)}.miss`));
    assert.ok(fs.read(`var/cache/${sitePath(hash)}.miss`));
    // a missed host is asked only once
    await discoverWellKnown(fs, transport, "https://example.org/page", hash);
    assert.equal(calls, 2);
  });

  it("resolves nested includes up to the depth bound", async () => {
    const transport = routeTransport([
      [
        "a.opml",
        {
          body: '<opml><body><outline text="A"/><outline type="include" url="b.opml"/></body></opml>',
        },
      ],
      [
        "b.opml",
        {
          body: '<opml><body><outline text="B"/><outline type="include" url="c.opml"/></body></opml>',
        },
      ],
      [
        "c.opml",
        {
          body: '<opml><body><outline text="C"/><outline type="include" url="d.opml"/></body></opml>',
        },
      ],
      [
        "d.opml",
        {
          body: '<opml><body><outline text="D"/><outline type="include" url="e.opml"/></body></opml>',
        },
      ],
      ["e.opml", { body: '<opml><body><outline text="E"/></body></opml>' }],
    ]);
    const resolved = await resolveIncludes(
      transport,
      '<opml><body><outline type="include" url="a.opml"/></body></opml>',
      "https://example.org/",
    );
    assert.match(resolved, /A/);
    assert.match(resolved, /B/);
    assert.match(resolved, /C/);
    assert.match(resolved, /D/);
    // depth 4 exhausted: E stays out
    assert.doesNotMatch(resolved, /E/);
  });

  it("keeps an include node that cannot be fetched", async () => {
    const transport = /** @type {TestTransport} */ (
      async () => {
        throw new Error("fetch-failed: ENOTFOUND");
      }
    );
    const source =
      '<opml><body><outline type="include" url="https://example.org/lost.opml"/></body></opml>';
    const resolved = await resolveIncludes(
      transport,
      source,
      "https://example.org/",
    );
    assert.match(resolved, /type="include"/);
  });
});
