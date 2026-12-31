// Unit and graph tests for the wallabag one-way sync: OAuth2 token
// caching, content-first ingest of plugin-captured HTML, the deferral
// of contentless entries to the fetch pipeline, and re-ingest when
// content appears later.
//
// @ts-check
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createNodeModulesRegistry, loadGraphFile } from "@noflo/loader-node";
import * as noflo from "@noflo/noflo";
import { createComponent as createWallabag } from "../components/fetch/WallabagPoll.js";
import { fnv1a64 } from "../components/NormalizeUrl.js";
import { parseNdbBytes, parseNdbLines } from "../lib/ndb.js";
import { MemoryFs, monitor, settle } from "./helpers.js";

const baseDir = new URL("../", import.meta.url).pathname;
const decoder = new TextDecoder();

const BASE = "https://wallabag.example.org";

/**
 * Two fixture entries: one with plugin-captured content, one the
 * instance stored empty (saved before the plugin ran).
 */
const ENTRIES = [
  {
    id: 1,
    url: "https://Example.com/cooling?utm_source=x",
    title: "Cooling System Overhaul",
    content:
      "<h1>Cooling System Overhaul</h1><p>Proper raw-water flow depends on impeller condition.</p>",
    created_at: "2026-01-02T03:04:05Z",
    updated_at: "2026-01-02T03:04:05Z",
    published_at: "2026-01-01T00:00:00Z",
    archived: false,
  },
  {
    id: 2,
    url: "https://example.com/empty",
    title: "Empty Capture",
    content: "",
    created_at: "2026-01-03T03:04:05Z",
    updated_at: "2026-01-03T03:04:05Z",
    published_at: null,
    archived: false,
  },
];

/**
 * A stub transport speaking the two wallabag endpoints, with call
 * recording for token-reuse and 401-retry assertions.
 *
 * @param {{ entries?: Record<string, any>[], tokenStatus?: number, entriesStatus?: number }} [options]
 * @returns {{ transport: (url: string, options: any) => Promise<{ status: number, headers: Record<string, string>, body: string }>, calls: string[], entries: Record<string, any>[] }}
 */
function makeTransport(options = {}) {
  /** @type {Record<string, any>[]} */
  const entries = (options.entries ?? ENTRIES).map((entry) => ({ ...entry }));
  /** @type {string[]} */
  const calls = [];
  return {
    calls,
    transport: async (url, opts) => {
      calls.push(`${opts.method ?? "GET"} ${url}`);
      const tokenStatus = options.tokenStatus ?? 200;
      if (url.endsWith("/oauth/v2/token")) {
        return {
          status: tokenStatus,
          headers: {},
          body:
            tokenStatus === 200
              ? JSON.stringify({ access_token: "tok", expires_in: 3600 })
              : "",
        };
      }
      if (url.includes("/api/entries.json")) {
        if (options.entriesStatus === 401 && calls.length < 4) {
          // the first entries call (per token grant) answers 401
          return { status: 401, headers: {}, body: "" };
        }
        const params = new URL(url).searchParams;
        const since = params.get("updatedSince") ?? "";
        const filtered = since
          ? entries.filter((entry) => entry.updated_at > since)
          : [...entries].reverse(); // desc: newest first on backfill
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            page: Number(params.get("page") ?? "1"),
            pages: 1,
            total: filtered.length,
            _embedded: { items: filtered },
          }),
        };
      }
      return { status: 404, headers: {}, body: "" };
    },
    entries,
  };
}

/**
 * @param {MemoryFs} fs
 * @param {string} slug
 * @returns {Record<string, string>} the slot header row
 */
function slotHeader(fs, slug) {
  const parsed = parseNdbLines(
    decoder.decode(
      /** @type {Uint8Array} */ (fs.read(`slots/wallabag-${slug}.ndb`)),
    ),
    "test",
  );
  assert.ok(parsed.ok);
  return parsed.value[0];
}

/**
 * @param {MemoryFs} fs
 * @param {string} slug
 * @returns {Record<string, string>[]} the item rows
 */
function slotItems(fs, slug) {
  const parsed = parseNdbLines(
    decoder.decode(
      /** @type {Uint8Array} */ (fs.read(`slots/wallabag-${slug}.ndb`)),
    ),
    "test",
  );
  assert.ok(parsed.ok);
  return parsed.value.slice(1);
}

/**
 * Run one poll against a component and return all output.
 *
 * @param {(options?: Parameters<typeof makeTransport>[0]) => ReturnType<typeof makeTransport>} transportFactory
 * @param {Record<string, unknown>} message
 * @returns {Promise<{ received: Record<string, import("@noflo/noflo").IP[]>, fs: MemoryFs, stub: ReturnType<typeof makeTransport> }>}
 */
async function runPoll(transportFactory, message) {
  const fs = new MemoryFs();
  const stub = transportFactory();
  const instance = createWallabag({ fs, transport: stub.transport });
  const { received, inSockets } = monitor(instance);
  await settle(instance);
  inSockets.in.post(new noflo.IP("data", { errors: [], ...message }));
  await settle(instance, 5000);
  return { received, fs, stub };
}

const ACCOUNT = {
  slug: "main",
  base: BASE,
  client_id: "cid",
  client_secret: "sec",
  username: "reader",
  password: "pass",
};

describe("fetch/WallabagPoll", () => {
  it("ingests plugin-captured content without fetching the entry URL", async () => {
    const { received, fs, stub } = await runPoll(
      () => makeTransport(),
      ACCOUNT,
    );
    const status = received.out[0].data;
    assert.deepEqual(status.errors, []);
    assert.equal(status.poll, "ok");
    assert.equal(status.new_count, 2);
    assert.equal(status.deferred_count, 1);
    assert.equal(status.rev, 1);
    // Only the two API endpoints were contacted — never the article URL
    assert.deepEqual(
      stub.calls.filter((call) => !call.includes("wallabag.example.org")),
      [],
    );
    // The content entry landed in the pool, converted to Markdown,
    // with provenance pointing at the wallabag API
    const hash = fnv1a64("https://example.com/cooling");
    const body = decoder.decode(
      /** @type {Uint8Array} */ (fs.read(`web/${hash}/body.md`)),
    );
    assert.match(body, /Cooling System Overhaul/);
    assert.match(body, /raw-water flow/);
    const meta = parseNdbBytes(
      /** @type {Uint8Array} */ (fs.read(`web/${hash}/meta.ndb`)),
      "test",
    );
    assert.ok(meta.ok);
    assert.equal(
      meta.value.source_url,
      "https://Example.com/cooling?utm_source=x",
    );
    assert.equal(meta.value.fetched_url, `${BASE}/api/entries/1`);
    assert.equal(meta.value.rev, "1");
    // Store shapes: slot with header + two rows, dedup set
    const header = slotHeader(fs, "main");
    assert.equal(header.slot, "wallabag-main");
    assert.equal(header.rev, "1");
    assert.equal(header.cursor, "2026-01-03T03:04:05.000Z");
    assert.equal(slotItems(fs, "main").length, 2);
    const dedup = parseNdbLines(
      decoder.decode(
        /** @type {Uint8Array} */ (fs.read("state/dedup/wallabag-main.ndb")),
      ),
      "test",
    );
    assert.ok(dedup.ok);
    assert.equal(dedup.value.length, 2);
  });

  it("caches the OAuth2 token and reports unchanged polls without store churn", async () => {
    const stub = makeTransport();
    const fs = new MemoryFs();
    const instance = createWallabag({ fs, transport: stub.transport });
    const { received, inSockets } = monitor(instance);
    await settle(instance);
    inSockets.in.post(new noflo.IP("data", { errors: [], ...ACCOUNT }));
    await settle(instance, 5000);
    assert.equal(received.out[0].data.poll, "ok");
    const slotRev1 = slotHeader(fs, "main").rev;
    const tokenCalls = stub.calls.filter((call) =>
      call.includes("/oauth/v2/token"),
    ).length;
    assert.equal(tokenCalls, 1);
    inSockets.in.post(new noflo.IP("data", { errors: [], ...ACCOUNT }));
    await settle(instance, 5000);
    const status = received.out[1].data;
    assert.equal(status.poll, "unchanged");
    assert.equal(status.new_count, 0);
    // Token reused, no re-grant; slot revision untouched
    assert.equal(
      stub.calls.filter((call) => call.includes("/oauth/v2/token")).length,
      tokenCalls,
    );
    assert.equal(slotHeader(fs, "main").rev, slotRev1);
    assert.equal(slotItems(fs, "main").length, 2);
  });

  it("defers contentless entries to the fetch pipeline as gateway-proactive", async () => {
    const { received, fs } = await runPoll(() => makeTransport(), ACCOUNT);
    const deferred = received.defer.map((ip) => ip.data);
    assert.equal(deferred.length, 1);
    assert.equal(deferred[0].url, "https://example.com/empty");
    assert.equal(deferred[0].kind, "article");
    assert.equal(deferred[0].origin_node, "gateway");
    assert.equal(deferred[0].wallabag_id, "2");
    assert.deepEqual(deferred[0].errors, []);
    // No pool object for the deferred URL: intake fulfills it
    const hash = fnv1a64("https://example.com/empty");
    assert.equal(fs.read(`web/${hash}/meta.ndb`), null);
    // The item row still lands (the index references the object once
    // intake fetches it) and the deferral arrived before the status.
    // Desc backfill order: the empty entry is processed first
    const rows = slotItems(fs, "main");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].url_hash, hash);
    assert.equal(rows[0].cursor, "1");
    assert.equal(received.out.length, 1);
  });

  it("re-ingests an entry when its content appears only later", async () => {
    const fs = new MemoryFs();
    const stub = makeTransport();
    const instance = createWallabag({ fs, transport: stub.transport });
    const { received, inSockets } = monitor(instance);
    await settle(instance);
    // First poll: the entry is stored empty
    inSockets.in.post(new noflo.IP("data", { errors: [], ...ACCOUNT }));
    await settle(instance, 5000);
    assert.equal(received.out[0].data.poll, "ok");
    // The plugin later refetched: content now present, updated_at bumped
    stub.entries[1].content =
      "<h1>Empty Capture</h1><p>Captured through the plugin at last.</p>";
    stub.entries[1].updated_at = "2026-01-05T06:07:08Z";
    inSockets.in.post(new noflo.IP("data", { errors: [], ...ACCOUNT }));
    await settle(instance, 5000);
    const status = received.out[1].data;
    assert.equal(status.poll, "ok");
    assert.equal(status.new_count, 1);
    assert.equal(status.rev, 2);
    // The pool object now exists with a revision bump
    const hash = fnv1a64("https://example.com/empty");
    const meta = parseNdbBytes(
      /** @type {Uint8Array} */ (fs.read(`web/${hash}/meta.ndb`)),
      "test",
    );
    assert.ok(meta.ok);
    assert.equal(meta.value.rev, "1");
    assert.match(
      decoder.decode(
        /** @type {Uint8Array} */ (fs.read(`web/${hash}/body.md`)),
      ),
      /plugin at last/,
    );
    // Three item rows: two from the first poll, one re-ingest
    assert.equal(slotItems(fs, "main").length, 3);
    assert.equal(slotHeader(fs, "main").cursor, "2026-01-05T06:07:08.000Z");
  });

  it("bounds the first poll to the newest initial entries", async () => {
    /** @type {Record<string, any>[]} */
    const archive = [];
    for (let i = 1; i <= 8; i++) {
      archive.push({
        id: i,
        url: `https://example.com/item-${i}`,
        title: `Item ${i}`,
        content: `<p>Body ${i}.</p>`,
        updated_at: `2026-02-0${i}T00:00:00Z`,
        created_at: `2026-02-0${i}T00:00:00Z`,
      });
    }
    const { received, fs } = await runPoll(
      () => makeTransport({ entries: archive }),
      { ...ACCOUNT, initial: 3 },
    );
    const status = received.out[0].data;
    assert.equal(status.new_count, 3);
    // Desc order: the newest three survived the bound
    const rows = slotItems(fs, "main");
    assert.deepEqual(
      rows.map((row) => row.title),
      ["Item 8", "Item 7", "Item 6"],
    );
    assert.equal(slotHeader(fs, "main").cursor, "2026-02-08T00:00:00.000Z");
  });

  it("surfaces an authentication failure as an error envelope", async () => {
    const { received } = await runPoll(
      () => makeTransport({ tokenStatus: 403 }),
      ACCOUNT,
    );
    const status = received.out[0].data;
    assert.ok(status.errors.length > 0);
    assert.match(status.errors[0].message, /wallabag-auth/);
    assert.equal(status.poll, undefined);
  });

  it("re-authenticates once when the token goes stale mid-list", async () => {
    const { received, stub } = await runPoll(
      () => makeTransport({ entriesStatus: 401 }),
      ACCOUNT,
    );
    const status = received.out[0].data;
    assert.deepEqual(status.errors, []);
    assert.equal(status.poll, "ok");
    // Token grant happened twice: the initial one and the retry
    assert.equal(
      stub.calls.filter((call) => call.includes("/oauth/v2/token")).length,
      2,
    );
  });
});

describe("graphs/wallabag-poll.fbp", () => {
  it("polls the account, lands the store, and emits the deferral", async () => {
    const fs = new MemoryFs();
    const stub = makeTransport();
    const registry = await createNodeModulesRegistry(baseDir, {});
    const loader = new noflo.ComponentLoader({ registry });
    loader.registerComponent("fetch", "WallabagPoll", {
      getComponent: () => createWallabag({ fs, transport: stub.transport }),
    });

    const graph = await loadGraphFile(
      join(baseDir, "graphs/wallabag-poll.fbp"),
    );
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

    const poll = attachExport(inExports, "in", "poll");
    const out = attachExport(outExports, "out", "out");
    const defer = attachExport(outExports, "out", "defer");

    /** @type {Promise<Record<string, any>>} */
    const statusPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("timed out waiting for wallabag status"));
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
    /** @type {Promise<Record<string, any>>} */
    const deferPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("timed out waiting for wallabag deferral"));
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
        defer.removeEventListener("ip", listener);
      };
      defer.addEventListener("ip", listener);
    });

    poll.post(new noflo.IP("data", { errors: [], ...ACCOUNT }));
    const [status, deferred] = await Promise.all([statusPromise, deferPromise]);
    await network.stop();

    assert.equal(status.poll, "ok");
    assert.equal(status.new_count, 2);
    assert.equal(deferred.origin_node, "gateway");
    assert.equal(deferred.url, "https://example.com/empty");
    // The content entry landed through the graph too
    const hash = fnv1a64("https://example.com/cooling");
    assert.ok(fs.read(`web/${hash}/body.md`));
    // The slot round-trips through the line-record store
    const slot = parseNdbLines(
      decoder.decode(
        /** @type {Uint8Array} */ (fs.read("slots/wallabag-main.ndb")),
      ),
      "test",
    );
    assert.ok(slot.ok);
    assert.equal(slot.value[0].slot, "wallabag-main");
  });
});
