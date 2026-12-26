// Unit tests for the RRCP delivery path: sync/DeliverBatch enqueueing
// content-sync envelopes into a real RRCP spool, and the sync-deliver
// graph end-to-end.
//
// @ts-check
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createNodeModulesRegistry, loadGraphFile } from "@noflo/loader-node";
import * as noflo from "@noflo/noflo";
import { parse as parseEnvelope } from "@reticulum/rrcp";
import { createComponent as createBuild } from "../components/sync/BuildBatch.js";
import {
  BULK_THRESHOLD_BYTES,
  createComponent as createDeliver,
} from "../components/sync/DeliverBatch.js";
import { MemoryFs } from "./helpers.js";

const SRC = "a".repeat(32);
const DST = "b".repeat(32);
const CAP = "test-cap-token";
const SLOT = "feed-x";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** @type {MemoryFs} */
const store = new MemoryFs();
store.write(
  "slots/feed-x.ndb",
  encoder.encode(
    "slot=feed-x rev=2 retention=read\ncursor=1 guid_hash=aa url_hash=1111111111111111\n",
  ),
);
store.write(
  "items/x/00000001.ndb",
  encoder.encode(
    "cursor=1 guid_hash=aa url_hash=1111111111111111 title=Hi published=1\n",
  ),
);
store.write(
  "web/1111111111111111/meta.ndb",
  encoder.encode("url_hash=1111111111111111\nrev=5\n"),
);
store.write("web/1111111111111111/body.md", encoder.encode("# Body\n"));

describe("sync/DeliverBatch", () => {
  /** @type {string} */
  let spoolRoot;

  before(() => {
    spoolRoot = mkdtempSync(join(tmpdir(), "gateway-spool-"));
  });

  after(() => {
    rmSync(spoolRoot, { recursive: true, force: true });
  });

  /**
   * @param {string | { payload: string }} payload
   * @param {Partial<{ spoolRoot: string, src: string, dst: string, cap: string, slot: string, rev: string, latchSlot: string }>} [overrides]
   * @returns {Promise<Record<string, any>>}
   */
  async function deliver(payload, overrides = {}) {
    const component = createDeliver({
      spoolRoot: overrides.spoolRoot ?? spoolRoot,
      src: overrides.src ?? SRC,
      dst: overrides.dst ?? DST,
      cap: overrides.cap ?? CAP,
      slot: overrides.latchSlot,
      rev: overrides.rev,
    });
    /** @type {Record<string, any>} */
    let sent = {};
    await component.processMessage(
      {
        hasData: (/** @type {string} */ port) =>
          port === "in" || (port === "slot" && overrides.slot !== undefined),
        getData: (/** @type {string} */ port) =>
          port === "in" ? payload : overrides.slot,
      },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = map ?? {};
        },
      },
    );
    return sent;
  }

  it("enqueues a cmd=content-sync envelope with the batch payload", async () => {
    const payload = "#! slot 22 name=feed-x rev=2 sha256=x\n\nrefs=feed-x:1\n";
    const sent = await deliver(payload, { latchSlot: SLOT, rev: "2" });
    assert.equal(sent.error, undefined);
    assert.match(String(sent.out?.job), /tx/);
    assert.equal(sent.out?.grade, "G");
    const envelope = parseEnvelope(readFileSync(String(sent.out.job)));
    assert.equal(envelope.cmd, "content-sync");
    assert.equal(envelope.grade, "G");
    assert.equal(envelope.fields.src, SRC);
    assert.equal(envelope.fields.dst, DST);
    assert.equal(envelope.fields.cap, CAP);
    assert.equal(envelope.fields.args, `slot=${SLOT} rev=2`);
    assert.equal(envelope.fields.ttl, String(30 * 24 * 3600));
    assert.equal(decoder.decode(envelope.payload), payload);
  });

  it("escalates to grade W with custody above the bulk threshold", async () => {
    const payload = "x".repeat(BULK_THRESHOLD_BYTES + 1);
    const sent = await deliver(payload);
    assert.equal(sent.out?.grade, "W");
    const envelope = parseEnvelope(readFileSync(String(sent.out.job)));
    assert.equal(envelope.grade, "W");
    assert.ok(envelope.hasFlag("custody"));
  });

  it("reads slot and rev from the payload header when unlatched", async () => {
    // Real BuildBatch output: the batch is self-describing
    const store = new MemoryFs();
    store.write(
      "slots/feed-live.ndb",
      encoder.encode(
        "slot=feed-live rev=7\ncursor=1 guid_hash=aa url_hash=1111111111111111\n",
      ),
    );
    const build = createBuild({ fs: store });
    /** @type {any} */
    let payload = "";
    await build.processMessage(
      {
        hasData: (/** @type {string} */ p) =>
          p === "build" || p === "slot" || p === "bodies",
        getData: (/** @type {string} */ p) =>
          p === "slot" ? "feed-live" : p === "bodies" ? 1 : null,
      },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          payload = map?.payload;
        },
      },
    );
    const sent = await deliver(payload);
    assert.equal(sent.out?.slot, "feed-live");
    assert.equal(sent.out?.rev, "7");
    const envelope = parseEnvelope(readFileSync(String(sent.out.job)));
    assert.equal(envelope.fields.args, "slot=feed-live rev=7");
  });

  it("refuses to run unconfigured", async () => {
    const bare = createDeliver({});
    /** @type {Record<string, any>} */
    let sent = {};
    await bare.processMessage(
      { hasData: () => true, getData: () => "payload" },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = map ?? {};
        },
      },
    );
    assert.deepEqual(sent.error?.[0], 2);
    assert.match(sent.error?.[2], /spoolRoot must be configured/);
  });
});

describe("graphs/sync-deliver.fbp", () => {
  /** @type {string} */
  let spoolRoot;

  before(() => {
    spoolRoot = mkdtempSync(join(tmpdir(), "gateway-spool-graph-"));
  });

  after(() => {
    rmSync(spoolRoot, { recursive: true, force: true });
  });

  it("builds a batch from the store and lands it in the spool", async () => {
    const baseDir = fileURLToPath(new URL("../", import.meta.url));
    const loader = new noflo.ComponentLoader({
      registry: await createNodeModulesRegistry(baseDir, {}),
    });
    // Env-bound: the discovered default would target process.cwd()
    loader.registerComponent("volvelle-gateway", "BuildBatch", {
      getComponent: () => createBuild({ fs: store }),
    });
    loader.registerComponent("volvelle-gateway", "DeliverBatch", {
      getComponent: () =>
        createDeliver({
          spoolRoot,
          slot: SLOT,
          rev: "2",
          src: SRC,
          dst: DST,
          cap: CAP,
        }),
    });

    const graph = await loadGraphFile(join(baseDir, "graphs/sync-deliver.fbp"));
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

    /** @type {Map<string, { node: string, port: string }>} */
    const inExports = new Map();
    for (const exp of graph.exports()) {
      if (exp.direction === "inport") inExports.set(exp.public, exp.internal);
    }

    /**
     * @param {string} publicName
     * @returns {import("@noflo/noflo").internalSocket.InternalSocket}
     */
    const attachIn = (publicName) => {
      const internal = /** @type {{ node: string, port: string }} */ (
        inExports.get(publicName)
      );
      const process = /** @type {any} */ (network.getNode(internal.node));
      const socket = noflo.internalSocket.createSocket();
      process.component.inPorts.ports[internal.port].attach(socket);
      return socket;
    };

    const slotSocket = attachIn("slot");
    const buildSocket = attachIn("build");
    const deliver = /** @type {any} */ (network.getNode("Deliver")).component;
    const out = noflo.internalSocket.createSocket();
    deliver.outPorts.ports.out.attach(out);
    const err = noflo.internalSocket.createSocket();
    deliver.outPorts.ports.error.attach(err);
    err.addEventListener(
      "ip",
      /** @param {CustomEvent} e */ (e) =>
        console.log("DELIVER ERR:", JSON.stringify(e.detail.data)),
    );

    /** @type {Promise<Record<string, any>>} */
    const received = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("timed out waiting for delivery"));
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

    slotSocket.post(new noflo.IP("data", SLOT));
    buildSocket.post(new noflo.IP("data", null));
    const msg = await received;
    await network.stop();

    assert.equal(msg.grade, "G");
    assert.equal(msg.slot, SLOT);
    const files = readdirSync(join(spoolRoot, "tx"));
    assert.equal(files.length, 1);
    const envelope = parseEnvelope(
      readFileSync(join(spoolRoot, "tx", files[0])),
    );
    assert.equal(envelope.cmd, "content-sync");
    assert.ok(
      decoder.decode(envelope.payload).includes("refs=feed-x:1111111111111111"),
    );
  });
});
