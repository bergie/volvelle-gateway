#!/usr/bin/env node

// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// Gateway entry point: boots the fetch-intake graph (graphs/
// fetch-intake.fbp) and the feed poller (graphs/feed-poll.fbp) over a
// working root. The intake line drains spool/out/fetch on the interval;
// the poller reads notes/feeds.opml on its own (slower) cadence.
// Conditional fetch with BonBon negotiation, quality gate, pool
// registration, and completions in spool/in/fetch.
//
// Usage: node bin/gateway.js [working-root] [--interval-ms <ms>]
//        [--poll-interval-ms <ms>]

import { mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createNodeModulesRegistry, loadGraphFile } from "@noflo/loader-node";
import * as noflo from "@noflo/noflo";
import { createComponent as createBookFetch } from "../components/fetch/BookFetch.js";
import { createComponent as createCompletion } from "../components/fetch/Completion.js";
import { createComponent as createExtractBook } from "../components/fetch/ExtractBook.js";
import { createComponent as createImageFetch } from "../components/fetch/ImageFetch.js";
import { createComponent as createOpdsSearch } from "../components/fetch/OpdsSearch.js";
import { createComponent as createPoll } from "../components/fetch/PollFeed.js";
import { createComponent as createOpml } from "../components/fetch/ReadOpml.js";
import { getComponent as createRouteKind } from "../components/fetch/RouteKind.js";
import { createComponent as createWallabag } from "../components/fetch/WallabagPoll.js";
import { createComponent as createPublish } from "../components/mailbox/Publish.js";
import { createComponent as createWatch } from "../components/mailbox/Watch.js";
import { createComponent as createPoolLookup } from "../components/store/PoolLookup.js";
import { createComponent as createPoolRegister } from "../components/store/PoolRegister.js";
import { createComponent as createRefs } from "../components/store/RebuildRefs.js";
import { createComponent as createUrlMark } from "../components/store/UrlMark.js";
import { createComponent as createBuild } from "../components/sync/BuildBatch.js";
import { createComponent as createDeliver } from "../components/sync/DeliverBatch.js";
import { readConfig } from "../lib/config.js";
import { NodeFs } from "../lib/node-fs.js";
import {
  rrcpFsModule,
  syncEngineModule,
  syncIndexModule,
} from "../lib/rrcp-sync.js";

const moduleDir = fileURLToPath(new URL("..", import.meta.url));

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let root = join(process.cwd(), "var");
  let intervalMs = 2000;
  let pollIntervalMs = 7200000;
  let gcIntervalMs = 3600000;
  let wallabagIntervalMs = 7200000;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--interval-ms") {
      intervalMs = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
        console.error("gateway: --interval-ms needs a positive integer");
        process.exit(2);
      }
    } else if (arg === "--poll-interval-ms") {
      pollIntervalMs = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs <= 0) {
        console.error("gateway: --poll-interval-ms needs a positive integer");
        process.exit(2);
      }
    } else if (arg === "--gc-interval-ms") {
      gcIntervalMs = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isSafeInteger(gcIntervalMs) || gcIntervalMs <= 0) {
        console.error("gateway: --gc-interval-ms needs a positive integer");
        process.exit(2);
      }
    } else if (arg === "--wallabag-interval-ms") {
      wallabagIntervalMs = Number.parseInt(argv[++i] ?? "", 10);
      if (
        !Number.isSafeInteger(wallabagIntervalMs) ||
        wallabagIntervalMs <= 0
      ) {
        console.error(
          "gateway: --wallabag-interval-ms needs a positive integer",
        );
        process.exit(2);
      }
    } else if (!arg.startsWith("-")) {
      root = resolve(arg);
    } else {
      console.error(`gateway: unknown option ${arg}`);
      process.exit(2);
    }
  }
  return { root, intervalMs, pollIntervalMs, gcIntervalMs, wallabagIntervalMs };
}

const { root, intervalMs, pollIntervalMs, gcIntervalMs, wallabagIntervalMs } =
  parseArgs(process.argv.slice(2));
const fs = new NodeFs(root);
const config = readConfig(fs, process.env, join(root, "rrcp-spool"));
// the gateway owns its working-root layout: create the store areas and
// the spool/state directories on boot so a fresh root just works
for (const dir of [
  "notes",
  "spool/out/fetch",
  "spool/in/fetch",
  "state/dedup",
  ...["books", "doc", "img", "opds"],
  "rrcp-spool",
]) {
  mkdirSync(join(root, dir), { recursive: true });
}
console.log(`gateway: working root ${root}`);
console.log(`gateway: polling spool/out/fetch every ${intervalMs}ms`);
console.log(`gateway: polling feeds every ${pollIntervalMs}ms`);
console.log(`gateway: running the pool janitor every ${gcIntervalMs}ms`);
const registry = await createNodeModulesRegistry(moduleDir, {});
const loader = new noflo.ComponentLoader({ registry });
loader.registerComponent("volvelle-gateway", "Watch", {
  getComponent: () => createWatch({ fs }),
});
loader.registerComponent("fetch", "BookFetch", {
  getComponent: () => createBookFetch({ fs }),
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
loader.registerComponent("fetch", "PollFeed", {
  getComponent: () => createPoll({ fs }),
});
loader.registerComponent("fetch", "WallabagPoll", {
  getComponent: () => createWallabag({ fs }),
});
loader.registerComponent("fetch", "ReadOpml", {
  getComponent: () => createOpml({ fs }),
});
loader.registerComponent("fetch", "RouteKind", {
  getComponent: () => createRouteKind({ fs }),
});
loader.registerComponent("volvelle-gateway", "UrlMark", {
  getComponent: () => createUrlMark({ fs }),
});
loader.registerComponent("volvelle-gateway", "Completion", {
  getComponent: () => createCompletion({ fs }),
});
loader.registerComponent("volvelle-gateway", "HttpFetch", {
  getComponent: () =>
    createHttpFetch({ fs, curlBin: config.curlBin || undefined }),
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
// GuardUrl uses real DNS; HttpFetch uses the platform fetch with
// SSRF-guarded redirect hops. QualityGate, Completion, NormalizeUrl,
// and RecordToMsg need no environment.

const graph = await loadGraphFile(join(moduleDir, "graphs/fetch-intake.fbp"));

/**
 * Boot one graph and return its exported in/out sockets.
 *
 * @param {import("@noflo/graph").GraphModel} graphModel
 * @param {string} inPort
 * @param {string} outPort
 * @param {(msg: Record<string, any>) => void} onMessage
 * @param {string} [extraInPort] additional exported inport to attach
 * @param {string} [extraOutPort] additional exported outport to attach
 * @returns {Promise<{ poll: import("@noflo/noflo").internalSocket.InternalSocket, inject?: import("@noflo/noflo").internalSocket.InternalSocket, defer?: import("@noflo/noflo").internalSocket.InternalSocket, network: any }>}
 */
async function bootGraph(
  graphModel,
  inPort,
  outPort,
  onMessage,
  extraInPort = "",
  extraOutPort = "",
) {
  const network_ = await noflo.createNetwork(graphModel, {
    componentLoader: loader,
    delay: true,
  });
  /** @type {Map<string, { node: string, port: string }>} */
  const inExports = new Map();
  /** @type {Map<string, { node: string, port: string }>} */
  const outExports = new Map();
  for (const exp of graphModel.exports()) {
    if (exp.direction === "inport") inExports.set(exp.public, exp.internal);
    if (exp.direction === "outport") outExports.set(exp.public, exp.internal);
  }
  await network_.connect();
  await network_.start();
  /**
   * @param {Map<string, { node: string, port: string }>} exports
   * @param {"in"|"out"} direction
   * @param {string} publicName
   * @returns {import("@noflo/noflo").internalSocket.InternalSocket}
   */
  const attach = (exports, direction, publicName) => {
    const internal = /** @type {{ node: string, port: string }} */ (
      exports.get(publicName)
    );
    const process = /** @type {any} */ (network_.getNode(internal.node));
    const ports =
      direction === "in"
        ? process.component.inPorts
        : process.component.outPorts;
    const socket = noflo.internalSocket.createSocket();
    ports.ports[internal.port].attach(socket);
    return socket;
  };
  const out = attach(outExports, "out", outPort);
  out.addEventListener(
    "ip",
    /** @param {CustomEvent} event */ (event) => {
      const ip = /** @type {import("@noflo/noflo").IP} */ (event.detail);
      if (ip.type === "data") onMessage(ip.data);
    },
  );
  const result = {
    poll: attach(inExports, "in", inPort),
    network: network_,
  };
  if (extraInPort) {
    result.inject = attach(inExports, "in", extraInPort);
  }
  if (extraOutPort) {
    result.defer = attach(outExports, "out", extraOutPort);
  }
  return result;
}

// The fetch-intake line; INJECT accepts gateway-proactive entries
// (wallabag sync) into the pipeline without a spool job
const intake = await bootGraph(
  graph,
  "poll",
  "out",
  (msg) => {
    const failures = /** @type {Error[]} */ (msg.errors ?? []);
    if (failures.length > 0) {
      for (const error of failures) {
        console.log(
          `gateway: job ${msg.seq ?? msg.wallabag_id ?? "?"} rejected: ${error.message}`,
        );
      }
      return;
    }
    const pooled = msg.pooled ? `rev ${msg.pooled.rev}` : "new";
    console.log(
      `gateway: job ${msg.seq ?? msg.wallabag_id ?? "?"} ${msg.kind ?? "article"} ${msg.url} url_hash=${msg.url_hash} gate=${msg.gate} pool=${pooled} rev=${msg.revision ?? "-"}`,
    );
  },
  "inject",
);

// Deployment configuration: delivery latches (content-sync §6) and
// the transport latch from gateway.conf in the working root, overridden
// by environment. The RRCP spool defaults inside the working root.
if (!config.deliverEnabled) {
  console.log(
    "gateway: delivery disabled (missing src/cap/routes in gateway.conf or environment)",
  );
} else {
  console.log(
    `gateway: delivering to ${config.routes.length} route(s) via spool ${config.spoolRoot}`,
  );
  for (const route of config.routes) {
    console.log(`gateway:   route ${route.name} → ${route.dst.slice(0, 8)}…`);
  }
}

// The content-sync delivery line, wired only when configured. One
// delivery runs at a time: the bootGraph handler resolves whichever
// slot is pending.
/** @type {{ slot: string, resolve: (msg: Record<string, any>) => void } | null} */
let pendingDelivery = null;
/** @type {{ poll: import("@noflo/noflo").internalSocket.InternalSocket, network: any } | null} */
let sync = null;
if (config.deliverEnabled) {
  const syncGraph = await loadGraphFile(
    join(moduleDir, "graphs/sync-deliver.fbp"),
  );
  loader.registerComponent("volvelle-gateway", "BuildBatch", {
    getComponent: () => createBuild({ fs }),
  });
  loader.registerComponent("volvelle-gateway", "DeliverBatch", {
    getComponent: () =>
      createDeliver({
        spoolRoot: config.spoolRoot,
        src: config.src,
        dst: config.dst,
        cap: config.cap,
      }),
  });
  sync = await bootGraph(syncGraph, "build", "out", (msg) => {
    const pending = pendingDelivery;
    pendingDelivery = null;
    if (!pending) return;
    if (msg?.error) {
      console.log(
        `gateway: delivery of ${pending.slot} failed: ${msg.error[2]}`,
      );
      pending.resolve(msg);
      return;
    }
    console.log(
      `gateway: delivered ${msg.slot} rev ${msg.rev} (${msg.payload_bytes} bytes) as ${msg.grade} job`,
    );
    pending.resolve(msg);
  });
  // Deliver the store's existing slots once at startup: content fetched
  // while delivery was disabled (or before the latches existed) still
  // reaches the receiver, whose rev comparison dedups the re-delivery.
  const deliverExisting = async () => {
    let entries;
    try {
      entries = readdirSync(join(root, "slots"));
    } catch {
      return;
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".ndb")) continue;
      await deliverSlot(entry.slice(0, -4));
    }
  };
  deliverExisting().catch(() => {});
}

/**
 * Deliver one slot through the sync line to every route: latch the
 * slot, fire build once per route with that route's dst, await each
 * delivery result. Sequential by design (one pending slot).
 *
 * @param {string} slot
 * @returns {Promise<void>}
 */
async function deliverSlot(slot) {
  if (!sync) return;
  if (pendingDelivery) return; // one delivery at a time; the next poll re-offers
  for (const route of config.routes) {
    const done = new Promise(
      (/** @type {(msg: Record<string, any>) => void} */ resolve) => {
        pendingDelivery = { slot, resolve };
      },
    );
    const buildNode = /** @type {any} */ (sync.network.getNode("Build"))
      .component;
    const slotSocket = noflo.internalSocket.createSocket();
    buildNode.inPorts.ports.slot.attach(slotSocket);
    slotSocket.post(new noflo.IP("data", slot));
    const deliverNode = /** @type {any} */ (sync.network.getNode("Deliver"))
      .component;
    const dstSocket = noflo.internalSocket.createSocket();
    deliverNode.inPorts.ports.dst.attach(dstSocket);
    dstSocket.post(new noflo.IP("data", route.dst));
    const capSocket = noflo.internalSocket.createSocket();
    deliverNode.inPorts.ports.cap.attach(capSocket);
    capSocket.post(new noflo.IP("data", route.cap || config.cap));
    sync.poll.post(new noflo.IP("data", null));
    await Promise.race([
      done,
      new Promise((resolve) => setTimeout(resolve, 60000)),
    ]);
    slotSocket.detach();
    dstSocket.detach();
    capSocket.detach();
  }
}

// The feed-poll line
const pollGraph = await loadGraphFile(join(moduleDir, "graphs/feed-poll.fbp"));
loader.registerComponent("fetch", "ReadOpml", {
  getComponent: () => createOpml({ fs }),
});
loader.registerComponent("fetch", "PollFeed", {
  getComponent: () => createPoll({ fs }),
});
loader.registerComponent("volvelle-gateway", "RebuildRefs", {
  getComponent: () => createRefs({ fs }),
});
const feeds = await bootGraph(pollGraph, "poll", "out", (msg) => {
  const failures = /** @type {Error[]} */ (msg.errors ?? []);
  if (failures.length > 0) {
    console.log(`gateway: feed ${msg.slug} failed: ${failures[0].message}`);
    return;
  }
  if (msg.poll === "unchanged") return;
  console.log(
    `gateway: feed ${msg.slug} polled: ${msg.new_count} new, head ${msg.head}, rev ${msg.rev}`,
  );
  if (msg.slug) {
    deliverSlot(`feed-${msg.slug}`).catch(() => {});
  }
});

// The wallabag line: one-way account sync (content-first ingest);
// contentless entries inject into the intake line's INJECT export
/** @type {{ poll: import("@noflo/noflo").internalSocket.InternalSocket, defer?: import("@noflo/noflo").internalSocket.InternalSocket, network: any } | null} */
let wallabag = null;
if (config.wallabag.length > 0) {
  const wallabagGraph = await loadGraphFile(
    join(moduleDir, "graphs/wallabag-poll.fbp"),
  );
  wallabag = await bootGraph(
    wallabagGraph,
    "poll",
    "out",
    (msg) => {
      const failures = /** @type {Error[]} */ (msg.errors ?? []);
      if (failures.length > 0) {
        console.log(
          `gateway: wallabag ${msg.slug} failed: ${failures[0].message}`,
        );
        return;
      }
      console.log(
        `gateway: wallabag ${msg.slug} polled: ${msg.new_count} new, ${msg.deferred_count} deferred, head ${msg.head}, rev ${msg.rev}`,
      );
      if (msg.new_count > 0) {
        deliverSlot(`wallabag-${msg.slug}`).catch(() => {});
      }
    },
    "",
    "defer",
  );
  if (wallabag.defer && intake.inject) {
    wallabag.defer.addEventListener(
      "ip",
      /** @param {CustomEvent} event */ (event) => {
        const ip = /** @type {import("@noflo/noflo").IP} */ (event.detail);
        if (ip.type === "data") {
          intake.inject?.post(new noflo.IP("data", ip.data));
        }
      },
    );
  }
  console.log(
    `gateway: syncing wallabag: ${config.wallabag.map((account) => account.name).join(", ")} every ${wallabagIntervalMs}ms`,
  );
} else {
  console.log(
    "gateway: no wallabag accounts configured (wallabag.<name>.* in gateway.conf)",
  );
}

// The maintenance line: the pool janitor sweep
const gcGraph = await loadGraphFile(join(moduleDir, "graphs/maintenance.fbp"));
const maintenance = await bootGraph(gcGraph, "janitor", "out", (msg) => {
  const deleted = /** @type {string[]} */ (msg.deleted ?? []);
  if (deleted.length > 0) {
    console.log(
      `gateway: gc collected ${deleted.length} object(s), ${msg.kept} kept`,
    );
  }
});

// The file-share engines: books, doc, img, and opds deliver as files
// over the file-sync profile (operator decision: binaries ride
// file-sync, not batch streams). The engines maintain the §6.1 share
// indexes; a share-scanning rrcpd picks the deltas up from the spool.
const { SyncEngine } = await syncEngineModule();
const { SyncIndex } = await syncIndexModule();
const { nodeFs: rrcpFs } = await rrcpFsModule();
/** @type {{ share: string, engine: any }[]} */
const shares = [];
for (const area of ["books", "doc", "img", "opds"]) {
  const share = `gateway-${area}`;
  const index = new SyncIndex(share, join(root, area), "gateway");
  const engine = new SyncEngine(
    index,
    join(root, area),
    rrcpFs,
    () => Math.floor(Date.now() / 1000),
    {
      persistPath: join(root, `state/sync-${share}.ndb`),
    },
  );
  shares.push({ share, engine });
}
const scanShares = async () => {
  for (const { engine } of shares) {
    await engine.scan();
    await engine.persist();
  }
};
await scanShares();

// The events line: hazard/meteo sources (reader.md §9.5). The events
// ReadOpml registration binds notes/events.opml — a distinct component
// name from the feed subscription reader, so both lists coexist.
const eventsGraph = await loadGraphFile(
  join(moduleDir, "graphs/events-poll.fbp"),
);
loader.registerComponent("events", "ReadOpml", {
  getComponent: () => createOpml({ fs, path: "notes/events.opml" }),
});
const events = await bootGraph(eventsGraph, "poll", "out", (msg) => {
  const failures = /** @type {Error[]} */ (msg.errors ?? []);
  if (failures.length > 0) {
    console.log(
      `gateway: event source ${msg.slug} failed: ${failures[0].message}`,
    );
    return;
  }
  if (msg.poll === "unchanged") return;
  console.log(
    `gateway: events ${msg.slug} polled: ${msg.event_count} events, severity ${msg.severity}, rev ${msg.rev}`,
  );
  if (msg.slug) {
    deliverSlot(`events-${msg.slug}`).catch(() => {});
  }
});

const timer = setInterval(() => {
  intake.poll.post(new noflo.IP("data", null));
  scanShares().catch(() => {});
}, intervalMs);
const feedTimer = setInterval(() => {
  feeds.poll.post(new noflo.IP("data", null));
}, pollIntervalMs);
/** Poll every configured wallabag account once. */
const pollWallabag = () => {
  if (!wallabag) return;
  for (const account of config.wallabag) {
    wallabag.poll.post(
      new noflo.IP("data", {
        // Assembly envelope: fail() appends work on the wire, so the
        // producer carries the accumulator (RecordToMsg convention)
        errors: [],
        slug: account.name,
        base: account.url,
        client_id: account.client_id,
        client_secret: account.client_secret,
        username: account.username,
        password: account.password,
      }),
    );
  }
};
const wallabagTimer = setInterval(pollWallabag, wallabagIntervalMs);
// poll once at startup so a fresh subscription list is served without
// waiting a full interval
feeds.poll.post(new noflo.IP("data", null));
const eventsTimer = setInterval(() => {
  events.poll.post(new noflo.IP("data", null));
}, pollIntervalMs);
// poll once at startup so a fresh events list is served without
// waiting a full interval
events.poll.post(new noflo.IP("data", null));
const gcTimer = setInterval(() => {
  maintenance.poll.post(new noflo.IP("data", null));
}, gcIntervalMs);
// poll once at startup so a fresh wallabag archive front page is
// stored without waiting a full interval
pollWallabag();

const shutdown = () => {
  clearInterval(timer);
  clearInterval(feedTimer);
  clearInterval(wallabagTimer);
  clearInterval(eventsTimer);
  clearInterval(gcTimer);
  Promise.allSettled([
    intake.network.stop(),
    feeds.network.stop(),
    ...(wallabag ? [wallabag.network.stop()] : []),
    events.network.stop(),
    maintenance.network.stop(),
  ]).finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
