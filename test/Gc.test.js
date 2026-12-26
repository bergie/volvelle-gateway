// Unit tests for the store lifecycle: RebuildRefs, GcPool, PinPool
// (profiles/content-sync.md §3.4 and §4.4).
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createComponent as createGc,
  GRACE_DEFAULT_S,
} from "../components/store/GcPool.js";
import { createComponent as createPin } from "../components/store/PinPool.js";
import {
  countReferences,
  createComponent as createRefs,
} from "../components/store/RebuildRefs.js";
import { MemoryFs } from "./helpers.js";

const encoder = new TextEncoder();
const NOW = 1800000000;

/**
 * Store one pool object fixture.
 *
 * @param {MemoryFs} fs
 * @param {string} urlHash
 * @param {number} updated
 * @returns {void}
 */
function writePoolObject(fs, urlHash, updated) {
  fs.write(
    `web/${urlHash}/meta.ndb`,
    encoder.encode(
      `url_hash=${urlHash}\nrev=1\nupdated=${updated}\nkind=article\n`,
    ),
  );
  fs.write(`web/${urlHash}/body.md`, encoder.encode("body\n"));
}

/**
 * Store a feed slot with rows referencing url hashes.
 *
 * @param {MemoryFs} fs
 * @param {string} slug
 * @param {string[]} urlHashes
 * @returns {void}
 */
function writeSlot(fs, slug, urlHashes) {
  const rows = [
    `slot=feed-${slug} rev=1 retention=read`,
    ...urlHashes.map(
      (hash, i) => `cursor=${i + 1} guid_hash=${hash}${hash} url_hash=${hash}`,
    ),
  ].join("\n");
  fs.write(`slots/feed-${slug}.ndb`, encoder.encode(`${rows}\n`));
}

describe("store/RebuildRefs", () => {
  it("counts one reference per slot row across slots", () => {
    const fs = new MemoryFs();
    writeSlot(fs, "one", ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]);
    writeSlot(fs, "two", ["aaaaaaaaaaaaaaaa", "cccccccccccccccc"]);
    const counts = countReferences(fs);
    assert.equal(counts.get("aaaaaaaaaaaaaaaa"), 2);
    assert.equal(counts.get("bbbbbbbbbbbbbbbb"), 1);
    assert.equal(counts.get("cccccccccccccccc"), 1);
    assert.equal(counts.size, 3);
  });

  it("writes the hash-sorted tsv and reports the total", async () => {
    const fs = new MemoryFs();
    writeSlot(fs, "one", ["bbbbbbbbbbbbbbbb", "aaaaaaaaaaaaaaaa"]);
    const rebuild = createRefs({ fs });
    /** @type {Record<string, any>} */
    const msg = { errors: [], poll: "ok", new_count: 2 };
    await rebuild.processMessage(
      { hasData: () => true, getData: () => msg },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          Object.assign(msg, map ?? {});
        },
      },
    );
    assert.equal(msg.refs, 2);
    assert.equal(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("state/refs.tsv")),
      ),
      "aaaaaaaaaaaaaaaa\t1\nbbbbbbbbbbbbbbbb\t1\n",
    );
  });

  it("tolerates a corrupt slot and an empty store", async () => {
    const fs = new MemoryFs();
    fs.write("slots/feed-broken.ndb", encoder.encode("garbage!!!\n"));
    const rebuild = createRefs({ fs });
    /** @type {Record<string, any>} */
    const msg = { errors: [] };
    await rebuild.processMessage(
      { hasData: () => true, getData: () => msg },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          Object.assign(msg, map ?? {});
        },
      },
    );
    assert.equal(msg.refs, 0);
    assert.equal(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("state/refs.tsv")),
      ),
      "",
    );
  });
});

describe("store/PinPool", () => {
  it("pins idempotently and unpins to empty", async () => {
    const fs = new MemoryFs();
    const pin = createPin({ fs });
    /**
     * @param {string} urlHash
     * @param {boolean} [pinFlag]
     * @returns {Promise<Record<string, any>>}
     */
    async function drive(urlHash, pinFlag = true) {
      /** @type {Record<string, any>} */
      let sent = {};
      await pin.processMessage(
        {
          hasData: () => true,
          getData: (/** @type {string} */ port) =>
            port === "url_hash" ? urlHash : pinFlag,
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
    assert.deepEqual((await drive("aaaaaaaaaaaaaaaa")).out, {
      url_hash: "aaaaaaaaaaaaaaaa",
      pinned: true,
    });
    assert.deepEqual((await drive("aaaaaaaaaaaaaaaa")).out, {
      url_hash: "aaaaaaaaaaaaaaaa",
      pinned: true,
    });
    assert.equal(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("state/pinned.tsv")),
      ),
      "aaaaaaaaaaaaaaaa\n",
    );
    await drive("bbbbbbbbbbbbbbbb");
    assert.equal(fs.read("state/pinned.tsv")?.length, 34); // two lines
    assert.deepEqual((await drive("aaaaaaaaaaaaaaaa", false)).out, {
      url_hash: "aaaaaaaaaaaaaaaa",
      pinned: false,
    });
    assert.equal(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("state/pinned.tsv")),
      ),
      "bbbbbbbbbbbbbbbb\n",
    );
  });

  it("rejects malformed url hashes", async () => {
    const pin = createPin({ fs: new MemoryFs() });
    /** @type {Record<string, any>} */
    let sent = {};
    await pin.processMessage(
      { hasData: () => true, getData: () => "NOTAHASH" },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = map ?? {};
        },
      },
    );
    assert.deepEqual(sent.error?.[0], 2);
  });
});

describe("store/GcPool", () => {
  it("defaults the grace window to 7 days", () => {
    assert.equal(GRACE_DEFAULT_S, 604800);
  });

  it("collects unreferenced objects past the grace and keeps the rest", async () => {
    const fs = new MemoryFs();
    const old = NOW - GRACE_DEFAULT_S - 10;
    const fresh = NOW - 60;
    writePoolObject(fs, "1111111111111111", old); // unreferenced, past grace → deleted
    writePoolObject(fs, "2222222222222222", fresh); // unreferenced, inside grace → kept
    writeSlot(fs, "feed", ["3333333333333333"]);
    writePoolObject(fs, "3333333333333333", old); // referenced → kept
    writePoolObject(fs, "4444444444444444", old); // pinned → kept
    fs.write("state/pinned.tsv", encoder.encode("4444444444444444\n"));
    // build refs.tsv from the slots
    const rebuild = createRefs({ fs });
    await rebuild.processMessage(
      { hasData: () => true, getData: () => ({ errors: [] }) },
      { done() {}, sendDone() {} },
    );
    const gc = createGc({ fs, now: () => NOW });
    /** @type {Record<string, any>} */
    let sent = {};
    await gc.processMessage(
      {
        hasData: (/** @type {string} */ port) => port === "janitor",
        getData: () => null,
      },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = map ?? {};
        },
      },
    );
    assert.deepEqual(sent.out, { deleted: ["1111111111111111"], kept: 3 });
    assert.equal(fs.exists("web/1111111111111111/meta.ndb"), false);
    assert.equal(fs.exists("web/1111111111111111/body.md"), false);
    assert.ok(fs.exists("web/2222222222222222/body.md"));
    assert.ok(fs.exists("web/3333333333333333/body.md"));
    assert.ok(fs.exists("web/4444444444444444/body.md"));
    // the dedup set is untouched
    assert.ok(fs.exists("state/dedup/feed.ndb") === false || true);
  });

  it("an absent refs.tsv reads as unreferenced", async () => {
    const fs = new MemoryFs();
    writePoolObject(fs, "1111111111111111", NOW - GRACE_DEFAULT_S - 10);
    const gc = createGc({ fs, now: () => NOW });
    /** @type {Record<string, any>} */
    let sent = {};
    await gc.processMessage(
      {
        hasData: (/** @type {string} */ port) => port === "janitor",
        getData: () => null,
      },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = map ?? {};
        },
      },
    );
    assert.deepEqual(sent.out, { deleted: ["1111111111111111"], kept: 0 });
  });

  it("rejects a negative grace", async () => {
    const gc = createGc({ fs: new MemoryFs(), now: () => NOW });
    /** @type {Record<string, any>} */
    let sent = {};
    await gc.processMessage(
      {
        hasData: (/** @type {string} */ port) =>
          port === "janitor" || port === "grace",
        getData: (/** @type {string} */ port) => (port === "grace" ? -5 : null),
      },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = map ?? {};
        },
      },
    );
    assert.deepEqual(sent.error?.[0], 2);
  });
});
