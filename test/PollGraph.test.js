// Graph test: the feed-poll line runs end-to-end as a real NoFlo
// network: OPML list read, per-feed polls against a stub transport,
// and the store side effects verified in MemoryFs.
//
// @ts-check
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createNodeModulesRegistry, loadGraphFile } from "@noflo/loader-node";
import * as noflo from "@noflo/noflo";
import { createComponent as createPoll } from "../components/fetch/PollFeed.js";
import { createComponent as createOpml } from "../components/fetch/ReadOpml.js";
import { fnv1a64 } from "../components/NormalizeUrl.js";
import { createComponent as createRefs } from "../components/store/RebuildRefs.js";
import { parseNdbLines } from "../lib/ndb.js";
import { MemoryFs } from "./helpers.js";

const baseDir = new URL("../", import.meta.url).pathname;
const encoder = new TextEncoder();

const OPML =
  '<?xml version="1.0"?><opml version="2.0"><head><title>subs</title></head><body>' +
  '<outline type="rss" text="Test Feed" xmlUrl="https://example.com/feed.xml"/>' +
  "</body></opml>";

const RSS =
  '<rss version="2.0" xmlns:source="https://source.scripting.com/"><channel><title>Test Feed</title>' +
  "<item><title>Entry</title><link>https://example.com/entry</link><guid>e1</guid>" +
  "<source:markdown># Entry body</source:markdown></item>" +
  "</channel></rss>";

// A guid-only, untitled item: no link means no url_hash, no title means
// no title key — both keys stay absent from the slot row
const RSS_GUID_ONLY =
  '<rss version="2.0" xmlns:source="https://source.scripting.com/"><channel><title>Test Feed</title>' +
  "<item><guid>no-link-1</guid><description>Body text only.</description></item>" +
  "</channel></rss>";

describe("graphs/feed-poll.fbp", () => {
  it("polls the OPML subscriptions and lands the slot, items, and pool", async () => {
    const fs = new MemoryFs();
    fs.write("notes/feeds.opml", encoder.encode(OPML));
    const registry = await createNodeModulesRegistry(baseDir, {});
    const loader = new noflo.ComponentLoader({ registry });
    loader.registerComponent("fetch", "ReadOpml", {
      getComponent: () => createOpml({ fs }),
    });
    loader.registerComponent("fetch", "PollFeed", {
      getComponent: () =>
        createPoll({
          fs,
          lookup: async () => ["93.184.216.34"],
          transport: async () => ({
            status: 200,
            headers: { etag: '"e1"' },
            body: RSS,
          }),
        }),
    });
    // Env-bound: the discovered default would target process.cwd()
    loader.registerComponent("volvelle-gateway", "RebuildRefs", {
      getComponent: () => createRefs({ fs }),
    });

    const graph = await loadGraphFile(join(baseDir, "graphs/feed-poll.fbp"));
    const network = await noflo.createNetwork(graph, {
      componentLoader: loader,
      delay: true,
    });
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

    const pollSocket = attachExport(inExports, "in", "poll");
    const out = attachExport(outExports, "out", "out");

    /** @type {Promise<Record<string, any>>} */
    const received = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("timed out waiting for poll status"));
      }, 5000);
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
        out.removeEventListener("ip", listener);
      };
      out.addEventListener("ip", listener);
    });

    pollSocket.post(new noflo.IP("data", null));
    const status = await received;
    await network.stop();

    assert.equal(status.slug, "test-feed");
    assert.equal(status.poll, "ok");
    assert.equal(status.new_count, 1);
    assert.equal(status.rev, 1);
    // store side effects
    const slot = parseNdbLines(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("slots/feed-test-feed.ndb")),
      ),
      "test",
    );
    assert.ok(slot.ok);
    assert.equal(slot.value[0].title, "Test Feed");
    assert.equal(slot.value[0].etag, '"e1"');
    assert.equal(slot.value[1].guid_hash, fnv1a64("e1"));
    assert.ok(
      fs.read(`web/${fnv1a64("https://example.com/entry")}/body.md`),
      "the lossless markdown body landed in the pool",
    );
  });

  it("keeps guid-only items in the slot without url_hash or title", async () => {
    // still-drinking-style feeds: items carry a guid but no link, and
    // no title. The line-record grammar omits the empty keys; the poll
    // must complete instead of rejecting the slot (and the error path
    // must not crash on a missing envelope)
    const fs = new MemoryFs();
    fs.write("notes/feeds.opml", encoder.encode(OPML));
    const registry = await createNodeModulesRegistry(baseDir, {});
    const loader = new noflo.ComponentLoader({ registry });
    loader.registerComponent("fetch", "ReadOpml", {
      getComponent: () => createOpml({ fs }),
    });
    loader.registerComponent("fetch", "PollFeed", {
      getComponent: () =>
        createPoll({
          fs,
          lookup: async () => ["93.184.216.34"],
          transport: async () => ({
            status: 200,
            headers: {},
            body: RSS_GUID_ONLY,
          }),
        }),
    });
    loader.registerComponent("volvelle-gateway", "RebuildRefs", {
      getComponent: () => createRefs({ fs }),
    });

    const graph = await loadGraphFile(join(baseDir, "graphs/feed-poll.fbp"));
    const network = await noflo.createNetwork(graph, {
      componentLoader: loader,
      delay: true,
    });
    network.addEventListener(
      "process-error",
      (/** @type {CustomEvent} */ event) => {
        const detail = /** @type {any} */ (event).detail ?? {};
        const err = detail.error ?? detail;
        throw err instanceof Error ? err : new Error(String(err));
      },
    );
    await network.connect();
    await network.start();

    const outExports = new Map();
    for (const exp of graph.exports()) {
      if (exp.direction === "outport") outExports.set(exp.public, exp.internal);
    }
    const internal = /** @type {{ node: string, port: string }} */ (
      outExports.get("out")
    );
    const process = /** @type {any} */ (network.getNode(internal.node));
    const socket = noflo.internalSocket.createSocket();
    process.component.outPorts.ports[internal.port].attach(socket);

    /** @type {Promise<Record<string, any>>} */
    const received = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out")), 5000);
      const listener = (/** @type {CustomEvent} */ event) => {
        const ip = /** @type {import("@noflo/noflo").IP} */ (event.detail);
        if (ip.type === "data") {
          clearTimeout(timer);
          socket.removeEventListener("ip", listener);
          resolve(ip.data);
        }
      };
      socket.addEventListener("ip", listener);
    });
    // the ReadOpml POLL export drives the line
    const inExports = new Map();
    for (const exp of graph.exports()) {
      if (exp.direction === "inport") inExports.set(exp.public, exp.internal);
    }
    const pollInternal = /** @type {{ node: string, port: string }} */ (
      inExports.get("poll")
    );
    const pollProcess = /** @type {any} */ (network.getNode(pollInternal.node));
    const pollSocket = noflo.internalSocket.createSocket();
    pollProcess.component.inPorts.ports[pollInternal.port].attach(pollSocket);

    pollSocket.post(new noflo.IP("data", null));
    await received;
    await network.stop();

    // the slot row omits the absent url_hash and title, and the poll
    // completed (RebuildRefs consumed the message without error)
    const slot = parseNdbLines(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("slots/feed-test-feed.ndb")),
      ),
      "test",
    );
    assert.ok(slot.ok);
    assert.equal(slot.value[1].guid_hash, fnv1a64("no-link-1"));
    assert.ok(!("url_hash" in slot.value[1]));
    assert.ok(!("title" in slot.value[1]));
    assert.equal(slot.value[1].published, "0");
    // index-only item: no pool body without a URL
    assert.equal(fs.read(`web/${fnv1a64("https://example.com/entry")}`), null);
  });

  it("emits the assembly envelope (errors array) from ReadOpml", async () => {
    // Downstream fail() appends to msg.errors; a message without the
    // envelope crashes the relay path (found on the live local run)
    const fs = new MemoryFs();
    fs.write("notes/feeds.opml", encoder.encode(OPML));
    const opml = createOpml({ fs });
    /** @type {Record<string, any>} */
    let sent = {};
    opml.processMessage(
      {
        hasData: (/** @type {string} */ port) => port === "poll",
        getData: (/** @type {string} */ port) =>
          port === "poll" ? null : undefined,
      },
      {
        /** @param {Record<string, unknown>} map */
        send(map) {
          sent = /** @type {Record<string, any>} */ (map?.out ?? {});
        },
        done() {},
      },
    );
    assert.deepEqual(sent.errors, []);
    assert.equal(sent.feed, "https://example.com/feed.xml");
    assert.equal(sent.slug, "test-feed");
    assert.equal(sent.title, "Test Feed");
  });
});
