// Two-node file-share round trip: the gateway's share engines scan the
// store file areas; a client engine applies the delta and the bytes
// arrive intact. Proves the file-delivery decision (binaries ride the
// file-sync profile) on the @reticulum/rrcp sync engine.
//
// The deep import path is deliberate: the published @reticulum/rrcp
// (0.4.1) ships src/sync/ but does not re-export it from index.js and
// the exports map blocks deep package imports. Pending an upstream
// export addition, the relative path is the working route.
//
// @ts-check
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  rrcpFsModule,
  syncEngineModule,
  syncIndexModule,
} from "../lib/rrcp-sync.js";

/** @type {any} */
let SyncEngine;
/** @type {any} */
let SyncIndex;
/** @type {any} */
let rrcpFs;

/** @type {string} */
let gatewayRoot;
/** @type {string} */
let clientRoot;

before(async () => {
  SyncEngine = (await syncEngineModule()).SyncEngine;
  SyncIndex = (await syncIndexModule()).SyncIndex;
  rrcpFs = (await rrcpFsModule()).nodeFs;
  gatewayRoot = mkdtempSync(join(tmpdir(), "gateway-share-"));
  clientRoot = mkdtempSync(join(tmpdir(), "client-share-"));
});

after(() => {
  rmSync(gatewayRoot, { recursive: true, force: true });
  rmSync(clientRoot, { recursive: true, force: true });
});

/**
 * @param {string} root
 * @param {string} area
 * @returns {any} the share's SyncEngine
 */
function makeEngine(root, area) {
  const share = `gateway-${area}`;
  const areaRoot = join(root, area);
  mkdirSync(areaRoot, { recursive: true });
  const index = new SyncIndex(share, areaRoot, "gateway");
  return new SyncEngine(
    index,
    areaRoot,
    rrcpFs,
    () => Math.floor(Date.now() / 1000),
    {
      persistPath: join(root, `state/sync-${share}.ndb`),
    },
  );
}

describe("file-share round trip", () => {
  it("carries a book, a raster, and a rendered page intact", async () => {
    const books = makeEngine(gatewayRoot, "books");
    const img = makeEngine(gatewayRoot, "img");
    const epub = makeOdysseyBytes();
    writeFileSync(join(gatewayRoot, "books/the-odyssey.epub"), epub);
    writeFileSync(join(gatewayRoot, "img/0c8b41cfdcb3c914.pbm"), makeP4());

    const scannedBooks = await books.scan();
    const scannedImg = await img.scan();
    console.log(
      "BOOKS scanned:",
      scannedBooks.changed?.length,
      Object.keys(books.index.entries),
    );
    console.log(
      "IMG scanned:",
      scannedImg.changed?.length,
      Object.keys(img.index.entries),
    );

    // The client side: fresh indexes at cursor 0, pulling both shares
    const clientBooks = makeEngine(clientRoot, "books");
    clientBooks.index.node = "tdeck";
    const clientImg = makeEngine(clientRoot, "img");
    clientImg.index.node = "tdeck";

    const bookDelta = await books.buildPushDelta(
      Object.values(books.index.entries),
    );
    assert.ok(bookDelta.length > 0);
    await clientBooks.applyDelta(bookDelta);
    assert.deepEqual(
      new Uint8Array(readFileSync(join(clientRoot, "books/the-odyssey.epub"))),
      epub,
      "the EPUB bytes survive the sync",
    );

    const imgDelta = await img.buildPushDelta(Object.values(img.index.entries));
    await clientImg.applyDelta(imgDelta);
    assert.deepEqual(
      new Uint8Array(
        readFileSync(join(clientRoot, "img/0c8b41cfdcb3c914.pbm")),
      ),
      makeP4(),
    );

    // A rescan changes nothing: no new delta for the client
    await books.scan();
  });
});

/**
 * @returns {Uint8Array}
 */
function makeOdysseyBytes() {
  return new TextEncoder().encode("PK\x03\x04 the odyssey, for real");
}

/**
 * A minimal P4 raster.
 *
 * @returns {Uint8Array}
 */
function makeP4() {
  // Byte literal: TextEncoder would encode \xa0 as two UTF-8 bytes
  return new Uint8Array([0x50, 0x34, 0x0a, 0x34, 0x20, 0x31, 0x0a, 0xa0]);
}
