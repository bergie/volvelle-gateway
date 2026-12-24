// Graph test: the fetch-intake line runs end-to-end as a real NoFlo
// network, following the same pattern the fbp-spec runner uses for
// fixture graphs: createNetwork with delay, connect, start, then drive
// the exported ports resolved through the graph's export map. The
// filesystem is bound to MemoryFs and the DNS resolver is stubbed.
//
// @ts-check
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createNodeModulesRegistry, loadGraphFile } from "@noflo/loader-node";
import * as noflo from "@noflo/noflo";

import { createComponent as createGuard } from "../components/fetch/GuardUrl.js";
import { createComponent as createWatch } from "../components/mailbox/Watch.js";
import { fnv1a64 } from "../components/NormalizeUrl.js";
import { createComponent as createPoolLookup } from "../components/store/PoolLookup.js";
import { MemoryFs } from "./helpers.js";

const baseDir = new URL("../", import.meta.url).pathname;
const encoder = new TextEncoder();

/**
 * Build a loader with the graph's env-dependent components bound to a
 * MemoryFs and a stub resolver.
 *
 * @param {MemoryFs} fs
 * @param {string[]} addresses addresses the stub resolver returns
 * @returns {Promise<noflo.ComponentLoader>}
 */
async function makeLoader(fs, addresses) {
  const registry = await createNodeModulesRegistry(baseDir, {});
  const loader = new noflo.ComponentLoader({ registry });
  loader.registerComponent("volvelle-gateway", "Watch", {
    getComponent: () => createWatch({ fs }),
  });
  loader.registerComponent("volvelle-gateway", "PoolLookup", {
    getComponent: () => createPoolLookup({ fs }),
  });
  loader.registerComponent("volvelle-gateway", "GuardUrl", {
    getComponent: () =>
      createGuard({
        lookup: async () => addresses,
      }),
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
 * @returns {Promise<{ network: any, poll: import("@noflo/noflo").internalSocket.InternalSocket, out: import("@noflo/noflo").internalSocket.InternalSocket }>}
 */
async function startIntake(fs, addresses) {
  const loader = await makeLoader(fs, addresses);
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
  const out = attachExport(outExports, "out", "out");
  return { network, poll, out };
}

/**
 * Drive one poll of the fetch-intake graph.
 *
 * @param {MemoryFs} fs
 * @param {string[]} addresses
 * @returns {Promise<import("./helpers.js").TestMsg>} the OUT message
 */
async function driveIntake(fs, addresses) {
  const { network, poll, out } = await startIntake(fs, addresses);
  try {
    const done = waitData(out);
    poll.post(new noflo.IP("data", null));
    return /** @type {import("./helpers.js").TestMsg} */ (await done);
  } finally {
    await network.stop();
  }
}

describe("graphs/fetch-intake.fbp", () => {
  it("drains a new fetch job to a canonical, safe, unpooled message", async () => {
    const fs = new MemoryFs();
    fs.write(
      "spool/out/fetch/00000001.msg",
      encoder.encode(
        "schema: reader/fetch\nid: abc123\n\nurl: https://Example.com/a?utm_source=x\nkind: article\n--end--\n",
      ),
    );
    const msg = await driveIntake(fs, ["93.184.216.34"]);
    assert.deepEqual(msg.errors, []);
    assert.equal(msg.seq, "00000001");
    assert.equal(msg.schema, "reader/fetch");
    assert.equal(msg.url, "https://example.com/a");
    assert.equal(msg.url_hash, fnv1a64("https://example.com/a"));
    assert.equal(msg.url_safe, true);
    assert.equal(msg.pooled, null);
    // the job file was consumed
    assert.equal(fs.listFiles("spool/out/fetch").length, 0);
  });

  it("marks an already-pooled URL with its meta record", async () => {
    const fs = new MemoryFs();
    const hash = fnv1a64("https://example.com/pooled");
    fs.write(
      `web/${hash}/meta.ndb`,
      encoder.encode(
        `url_hash=${hash}\ncanonical_url=https://example.com/pooled\nrev=2\nkind=article\n`,
      ),
    );
    fs.write(
      "spool/out/fetch/00000001.msg",
      encoder.encode(
        "schema: reader/fetch\nid: def456\n\nurl: https://example.com/pooled\nkind: article\n--end--\n",
      ),
    );
    const msg = await driveIntake(fs, ["93.184.216.34"]);
    assert.deepEqual(msg.errors, []);
    assert.equal(msg.url_hash, hash);
    assert.deepEqual(msg.pooled, {
      url_hash: hash,
      canonical_url: "https://example.com/pooled",
      rev: "2",
      kind: "article",
    });
  });

  it("accumulates url-unsafe when the host resolves into a refused range", async () => {
    const fs = new MemoryFs();
    fs.write(
      "spool/out/fetch/00000001.msg",
      encoder.encode(
        "schema: reader/fetch\nid: bad111\n\nurl: https://example.com/secret\nkind: article\n--end--\n",
      ),
    );
    const msg = await driveIntake(fs, ["127.0.0.1"]);
    assert.equal(msg.url_safe, false);
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /url-unsafe/);
  });
});
