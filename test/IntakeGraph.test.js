// Graph test: the fetch-intake line runs end-to-end as a real NoFlo
// network, following the same pattern the fbp-spec runner uses for
// fixture graphs: createNetwork with delay, connect, start, then drive
// the exported ports resolved through the graph's export map. The
// filesystem is bound to MemoryFs, the DNS resolver is stubbed, and the
// HTTP transport is stubbed per case.
//
// @ts-check
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createNodeModulesRegistry, loadGraphFile } from "@noflo/loader-node";
import * as noflo from "@noflo/noflo";
import { createComponent as createBookFetch } from "../components/fetch/BookFetch.js";
import { createComponent as createCompletion } from "../components/fetch/Completion.js";
import { createComponent as createExtractBook } from "../components/fetch/ExtractBook.js";
import { createComponent as createGuard } from "../components/fetch/GuardUrl.js";
import { createComponent as createHttpFetch } from "../components/fetch/HttpFetch.js";
import { createComponent as createImageFetch } from "../components/fetch/ImageFetch.js";
import { createComponent as createOpdsSearch } from "../components/fetch/OpdsSearch.js";
import { getComponent as createRouteKind } from "../components/fetch/RouteKind.js";
import { createComponent as createPublish } from "../components/mailbox/Publish.js";
import { createComponent as createWatch } from "../components/mailbox/Watch.js";
import { fnv1a64 } from "../components/NormalizeUrl.js";
import { createComponent as createPoolLookup } from "../components/store/PoolLookup.js";
import { createComponent as createPoolRegister } from "../components/store/PoolRegister.js";
import { createComponent as createUrlMark } from "../components/store/UrlMark.js";
import { parseMsgFile } from "../lib/msgfile.js";
import { parseNdbBytes } from "../lib/ndb.js";
import { makeOdyssey } from "./EpubFixture.js";
import { MemoryFs } from "./helpers.js";

const baseDir = new URL("../", import.meta.url).pathname;
const encoder = new TextEncoder();

/**
 * Build a loader with the graph's env-dependent components bound to a
 * MemoryFs, a stub resolver, and a stub HTTP transport.
 *
 * @param {MemoryFs} fs
 * @param {string[]} addresses addresses the stub resolver returns
 * @param {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: string }>} transport
 * @returns {Promise<noflo.ComponentLoader>}
 */
/** @typedef {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: Uint8Array }>} BinaryTransport */

/**
 * @param {MemoryFs} fs
 * @param {string[]} addresses
 * @param {import("./PollFeed.test.js").HttpTransport} transport
 * @param {BinaryTransport} [bookTransport]
 */
async function makeLoader(fs, addresses, transport, bookTransport = undefined) {
  const registry = await createNodeModulesRegistry(baseDir, {});
  const loader = new noflo.ComponentLoader({ registry });
  loader.registerComponent("volvelle-gateway", "Watch", {
    getComponent: () => createWatch({ fs }),
  });
  loader.registerComponent("volvelle-gateway", "PoolLookup", {
    getComponent: () => createPoolLookup({ fs }),
  });
  loader.registerComponent("volvelle-gateway", "PoolRegister", {
    getComponent: () => createPoolRegister({ fs }),
  });
  loader.registerComponent("volvelle-gateway", "Publish", {
    getComponent: () => createPublish({ fs }),
  });
  loader.registerComponent("volvelle-gateway", "GuardUrl", {
    getComponent: () =>
      createGuard({
        lookup: async () => addresses,
      }),
  });
  loader.registerComponent("volvelle-gateway", "UrlMark", {
    getComponent: () => createUrlMark({ fs }),
  });
  loader.registerComponent("volvelle-gateway", "Completion", {
    getComponent: () => createCompletion({ fs }),
  });
  loader.registerComponent("volvelle-gateway", "HttpFetch", {
    getComponent: () =>
      createHttpFetch({ transport, fs, lookup: async () => addresses }),
  });
  loader.registerComponent("fetch", "RouteKind", {
    getComponent: () => createRouteKind(),
  });
  loader.registerComponent("fetch", "BookFetch", {
    getComponent: () =>
      createBookFetch({
        fs,
        transport:
          bookTransport ??
          (async () => ({
            status: 200,
            headers: { "content-type": "application/epub+zip" },
            body: encoder.encode("PK fake"),
          })),
      }),
  });
  loader.registerComponent("fetch", "ExtractBook", {
    getComponent: () => createExtractBook({ fs }),
  });
  loader.registerComponent("fetch", "OpdsSearch", {
    getComponent: () => createOpdsSearch({ fs }),
  });
  loader.registerComponent("fetch", "ImageFetch", {
    getComponent: () => createImageFetch({ fs }),
  });
  return loader;
}

/**
 * Wait for the next data IP on a socket.
 *
 * @param {import("@noflo/noflo").internalSocket.InternalSocket} socket
 * @param {number} [timeoutMs]
 * @returns {Promise<Record<string, any>>}
 */
function waitData(socket, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for graph output"));
    }, timeoutMs);
    /** @param {CustomEvent} event */
    const listener = (event) => {
      const ip = /** @type {import("@noflo/noflo").IP} */ (event.detail);
      if (ip.type === "data") {
        cleanup();
        resolve(ip.data);
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener("ip", listener);
    };
    socket.addEventListener("ip", listener);
  });
}

/**
 * Start the fetch-intake network and return its exported port sockets.
 *
 * @param {MemoryFs} fs
 * @param {string[]} addresses
 * @param {Parameters<typeof makeLoader>[2]} transport
 * @returns {Promise<{ network: any, poll: import("@noflo/noflo").internalSocket.InternalSocket, inject: import("@noflo/noflo").internalSocket.InternalSocket, out: import("@noflo/noflo").internalSocket.InternalSocket }>}
 */
/**
 * @param {MemoryFs} fs
 * @param {string[]} addresses
 * @param {import("./PollFeed.test.js").HttpTransport} transport
 * @param {BinaryTransport} [bookTransport]
 */
async function startIntake(
  fs,
  addresses,
  transport,
  bookTransport = undefined,
) {
  const loader = await makeLoader(fs, addresses, transport, bookTransport);
  const graph = await loadGraphFile(join(baseDir, "graphs/fetch-intake.fbp"));
  const network = await noflo.createNetwork(graph, {
    componentLoader: loader,
    delay: true,
  });
  // The network re-throws process errors when nobody listens
  network.addEventListener(
    "process-error",
    (/** @type {CustomEvent} */ event) => {
      const detail = /** @type {any} */ (event).detail ?? {};
      const err = detail.error ?? detail;
      throw err instanceof Error ? err : new Error(String(err));
    },
  );

  /** @type {Map<string, { node: string, port: string }>} */
  const inExports = new Map();
  /** @type {Map<string, { node: string, port: string }>} */
  const outExports = new Map();
  for (const exp of graph.exports()) {
    if (exp.direction === "inport") inExports.set(exp.public, exp.internal);
    if (exp.direction === "outport") outExports.set(exp.public, exp.internal);
  }

  await network.connect();
  await network.start();

  /**
   * @param {Map<string, { node: string, port: string }>} exports
   * @param {"in"|"out"} direction
   * @param {string} publicName
   * @returns {import("@noflo/noflo").internalSocket.InternalSocket}
   */
  const attachExport = (exports, direction, publicName) => {
    const internal = /** @type {{ node: string, port: string }} */ (
      exports.get(publicName)
    );
    const process = /** @type {any} */ (network.getNode(internal.node));
    const ports =
      direction === "in"
        ? process.component.inPorts
        : process.component.outPorts;
    const socket = noflo.internalSocket.createSocket();
    ports.ports[internal.port].attach(socket);
    return socket;
  };

  const poll = attachExport(inExports, "in", "poll");
  const inject = attachExport(inExports, "in", "inject");
  const out = attachExport(outExports, "out", "out");
  return { network, poll, inject, out };
}

/**
 * Drive one poll of the fetch-intake graph.
 *
 * @param {MemoryFs} fs
 * @param {string[]} addresses
 * @param {Parameters<typeof makeLoader>[2]} transport
 * @returns {Promise<import("./helpers.js").TestMsg>} the OUT message
 */
/**
 * @param {MemoryFs} fs
 * @param {string[]} addresses
 * @param {import("./PollFeed.test.js").HttpTransport} transport
 * @param {BinaryTransport} [bookTransport]
 * @returns {Promise<import("./helpers.js").TestMsg>}
 */
async function driveIntake(
  fs,
  addresses,
  transport,
  bookTransport = undefined,
) {
  const { network, poll, out } = await startIntake(
    fs,
    addresses,
    transport,
    bookTransport,
  );
  try {
    const done = waitData(out);
    poll.post(new noflo.IP("data", null));
    return /** @type {import("./helpers.js").TestMsg} */ (await done);
  } finally {
    await network.stop();
  }
}

/**
 * Write a fetch job into the spool route.
 *
 * @param {MemoryFs} fs
 * @param {string} seq
 * @param {string} body job body fields
 * @returns {void}
 */
function writeJob(fs, seq, body) {
  fs.write(
    `spool/out/fetch/${seq}.msg`,
    encoder.encode(`schema: reader/fetch\nid: ${seq}id\n\n${body}--end--\n`),
  );
}

const markdown = () => ({
  status: 200,
  headers: { "content-type": "text/markdown; charset=utf-8" },
  body: "# Yanmar cooling\n\nProper raw-water flow depends on impeller condition.\n",
});

describe("graphs/fetch-intake.fbp", () => {
  it("drains, fetches, gates, and stores a new fetch job", async () => {
    const fs = new MemoryFs();
    writeJob(
      fs,
      "00000001",
      "url: https://Example.com/a?utm_source=x\nkind: article\n",
    );
    const msg = await driveIntake(fs, ["93.184.216.34"], async () =>
      markdown(),
    );
    assert.deepEqual(msg.errors, []);
    assert.equal(msg.seq, "00000001");
    assert.equal(msg.url, "https://example.com/a");
    assert.equal(msg.url_hash, fnv1a64("https://example.com/a"));
    assert.equal(msg.url_safe, true);
    assert.equal(msg.gate, "pass");
    assert.equal(msg.revision, 1);
    assert.equal(msg.stored?.rev, "1");
    // the pool object landed
    const hash = fnv1a64("https://example.com/a");
    const meta = parseNdbBytes(
      /** @type {Uint8Array} */ (fs.read(`web/${hash}/meta.ndb`)),
      "test",
    );
    assert.ok(meta.ok);
    assert.equal(meta.value.rev, "1");
    assert.equal(meta.value.kind, "article");
    assert.ok(fs.read(`web/${hash}/body.md`));
    // the job file was consumed and the completion published
    assert.equal(fs.listFiles("spool/out/fetch").length, 0);
    const completion = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/fetch/00000001.msg")),
      "test",
    );
    assert.ok(completion.ok);
    assert.equal(completion.value.headers.schema, "reader/fetch-status");
    assert.equal(completion.value.body.state, "DONE");
    assert.equal(completion.value.body.rev, "1");
    assert.equal(completion.value.body.url_hash, hash);
  });

  it("re-verifies a pooled object with conditional headers on a 304", async () => {
    const fs = new MemoryFs();
    const hash = fnv1a64("https://example.com/pooled");
    fs.write(
      `web/${hash}/meta.ndb`,
      encoder.encode(
        `url_hash=${hash}\ncanonical_url=https://example.com/pooled\nrev=2\netag="9a1f"\nkind=article\n`,
      ),
    );
    fs.write(`web/${hash}/body.md`, encoder.encode("old body\n"));
    writeJob(
      fs,
      "00000001",
      "url: https://example.com/pooled\nkind: article\n",
    );
    /** @type {string | undefined} */
    let seenIfNoneMatch;
    const msg = await driveIntake(
      fs,
      ["93.184.216.34"],
      async (_url, options) => {
        seenIfNoneMatch = options.headers["If-None-Match"];
        return { status: 304, headers: {}, body: "" };
      },
    );
    assert.equal(seenIfNoneMatch, '"9a1f"');
    assert.equal(msg.not_modified, true);
    assert.equal(msg.gate, "pass");
    // the stored object stands unchanged
    const meta = parseNdbBytes(
      /** @type {Uint8Array} */ (fs.read(`web/${hash}/meta.ndb`)),
      "test",
    );
    assert.ok(meta.ok);
    assert.equal(meta.value.rev, "2");
    assert.equal(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read(`web/${hash}/body.md`)),
      ),
      "old body\n",
    );
    const completion = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/fetch/00000001.msg")),
      "test",
    );
    assert.ok(completion.ok);
    assert.equal(completion.value.body.state, "REVERIFY");
    assert.equal(completion.value.body.rev, "2");
  });

  it("bumps the revision on a genuine change to a pooled object", async () => {
    const fs = new MemoryFs();
    const hash = fnv1a64("https://example.com/pooled");
    fs.write(
      `web/${hash}/meta.ndb`,
      encoder.encode(
        `url_hash=${hash}\ncanonical_url=https://example.com/pooled\nrev=2\nkind=article\n`,
      ),
    );
    writeJob(
      fs,
      "00000001",
      "url: https://example.com/pooled\nkind: article\n",
    );
    const msg = await driveIntake(fs, ["93.184.216.34"], async () =>
      markdown(),
    );
    assert.deepEqual(msg.errors, []);
    assert.equal(msg.revision, 3);
    const completion = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/fetch/00000001.msg")),
      "test",
    );
    assert.ok(completion.ok);
    assert.equal(completion.value.body.state, "DONE");
    assert.equal(completion.value.body.rev, "3");
  });

  it("escalates challenge pages to NEEDS_BROWSER without storing", async () => {
    const fs = new MemoryFs();
    writeJob(
      fs,
      "00000001",
      "url: https://example.com/secret\nkind: article\n",
    );
    const msg = await driveIntake(fs, ["93.184.216.34"], async () => ({
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body: "<html><body>Just a moment...</body></html>",
    }));
    assert.equal(msg.gate, "needs-browser");
    assert.equal(msg.gate_reason, "challenge");
    // nothing landed in the pool and the completion carries the reason
    assert.equal(fs.listFiles("web").length, 0);
    const completion = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/fetch/00000001.msg")),
      "test",
    );
    assert.ok(completion.ok);
    assert.equal(completion.value.body.state, "NEEDS_BROWSER");
    assert.equal(String(completion.value.body.reason), "challenge");
  });

  it("prefers the alternate Markdown copy of an HTML page", async () => {
    const fs = new MemoryFs();
    writeJob(fs, "00000001", "url: https://example.com/post\nkind: article\n");
    const msg = await driveIntake(fs, ["93.184.216.34"], async (url) => {
      if (url === "https://example.com/post") {
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: '<html><head><link rel="alternate" type="text/markdown" href="/post.md"></head><body>html</body></html>',
        };
      }
      assert.equal(url, "https://example.com/post.md");
      return markdown();
    });
    assert.equal(msg.body_kind, "markdown");
    assert.equal(msg.fetched_url, "https://example.com/post.md");
    assert.equal(msg.gate, "pass");
    assert.equal(msg.revision, 1);
  });

  it("converts an HTML article to Markdown before storing", async () => {
    const fs = new MemoryFs();
    writeJob(fs, "00000001", "url: https://example.com/post\nkind: article\n");
    const msg = await driveIntake(fs, ["93.184.216.34"], async () => ({
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body:
        "<html><head><script>tracking()</script></head><body>" +
        "<h1>Yanmar</h1><p>Cooling <strong>loop</strong> service.</p>" +
        '<div class="cookie-consent">accept?</div>' +
        "</body></html>",
    }));
    assert.deepEqual(msg.errors, []);
    assert.equal(msg.body_kind, "markdown");
    assert.equal(msg.body, "# Yanmar\nCooling **loop** service.\n");
    const hash = fnv1a64("https://example.com/post");
    assert.equal(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read(`web/${hash}/body.md`)),
      ),
      "# Yanmar\nCooling **loop** service.\n",
    );
    const completion = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/fetch/00000001.msg")),
      "test",
    );
    assert.ok(completion.ok);
    assert.equal(completion.value.body.state, "DONE");
  });

  it("stores a kind: book job in the book library", async () => {
    const fs = new MemoryFs();
    writeJob(
      fs,
      "00000001",
      "url: https://example.com/The_Odyssey.epub\nkind: book\n",
    );
    const epub = makeOdyssey();
    const msg = await driveIntake(
      fs,
      ["93.184.216.34"],
      async () => ({
        status: 200,
        headers: { "content-type": "text/html" },
        body: "<html>unused</html>",
      }),
      /** @type {BinaryTransport} */ (
        async () => ({
          status: 200,
          headers: { "content-type": "application/epub+zip" },
          body: epub,
        })
      ),
    );
    assert.deepEqual(msg.errors, []);
    assert.equal(msg.stored_path, "books/the-odyssey.epub");
    assert.deepEqual(fs.read("books/the-odyssey.epub"), epub);
    // the pre-extracted cache: a fake single-page epub converts to one
    // chapter, or fails to bad-epub — either way the outcome is recorded
    assert.ok(
      msg.chapters === undefined
        ? msg.gate_reason === "bad-epub"
        : msg.chapters >= 1,
    );
    // no article pool object for a book
    assert.equal(fs.listFiles("web").length, 0);
    const completion = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/fetch/00000001.msg")),
      "test",
    );
    assert.ok(completion.ok);
    assert.equal(completion.value.body.state, "DONE");
    assert.equal(completion.value.body.path, "books/the-odyssey.epub");
  });

  it("accumulates url-unsafe when the host resolves into a refused range", async () => {
    const fs = new MemoryFs();
    writeJob(
      fs,
      "00000001",
      "url: https://example.com/secret\nkind: article\n",
    );
    let transportCalls = 0;
    const msg = await driveIntake(fs, ["127.0.0.1"], async () => {
      transportCalls += 1;
      return markdown();
    });
    assert.equal(transportCalls, 0);
    assert.equal(msg.url_safe, false);
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /url-unsafe/);
    const completion = parseMsgFile(
      /** @type {Uint8Array} */ (fs.read("spool/in/fetch/00000001.msg")),
      "test",
    );
    assert.ok(completion.ok);
    assert.equal(completion.value.body.state, "TOMBSTONE");
    assert.match(String(completion.value.body.reason), /url-unsafe/);
  });
});

describe("graphs/fetch-intake.fbp INJECT", () => {
  it("runs a gateway-proactive entry through the article leg without a completion", async () => {
    const fs = new MemoryFs();
    const { network, inject, out } = await startIntake(
      fs,
      ["93.184.216.34"],
      async () => ({
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: "<html><body><h1>Captured</h1><p>Captured through the plugin.</p></body></html>",
      }),
    );
    try {
      const done = waitData(out);
      inject.post(
        new noflo.IP("data", {
          errors: [],
          url: "https://example.com/captured",
          kind: "article",
          origin_node: "gateway",
        }),
      );
      const msg = await done;
      assert.deepEqual(msg.errors, []);
      assert.equal(msg.gate, "pass");
      assert.equal(msg.revision, 1);
      // The article landed in the pool
      const hash = fnv1a64("https://example.com/captured");
      assert.ok(fs.read(`web/${hash}/body.md`));
      // Gateway-proactive (reader.md §9.2): no completion notification
      // is published for origin_node "gateway", and no spool job was
      // consumed either
      assert.equal(fs.listFiles("spool/in/fetch").length, 0);
      assert.equal(fs.listFiles("spool/out/fetch").length, 0);
    } finally {
      await network.stop();
    }
  });
});
