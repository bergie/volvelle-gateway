// Tests for the image leg: lib/img.js (PNG decode, Atkinson dither,
// P4 pack) and the fetch/ImageFetch component.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";

import { createComponent as createImageFetch } from "../components/fetch/ImageFetch.js";
import { atkinsonDither, decodePng, imageToP4, packP4 } from "../lib/img.js";
import { MemoryFs } from "./helpers.js";

const encoder = new TextEncoder();

/**
 * Build a minimal 8-bit grayscale PNG (filter 0 rows).
 *
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} gray
 * @returns {Uint8Array}
 */
function makeGrayPng(width, height, gray) {
  /** @type {number[]} */
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  /**
   * @param {Uint8Array} bytes
   * @returns {number}
   */
  const crc32 = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  /**
   * @param {string} type
   * @param {number[]} data
   * @returns {number[]}
   */
  const chunk = (type, data) => {
    const typeBytes = [...encoder.encode(type)];
    const body = [...data];
    const length = [...u32(body.length)];
    const crc = [...u32(crc32(new Uint8Array([...typeBytes, ...body])))];
    return [...length, ...typeBytes, ...body, ...crc];
  };
  const ihdr = [...u32(width), ...u32(height), 8, 0, 0, 0, 0];
  /** @type {number[]} */
  const raw = [];
  for (let y = 0; y < height; y++) {
    raw.push(0);
    for (let x = 0; x < width; x++) raw.push(gray[y * width + x]);
  }
  const compressed = deflateSync(new Uint8Array(raw));
  return new Uint8Array([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...chunk("IHDR", ihdr),
    ...chunk("IDAT", [...compressed]),
    ...chunk("IEND", []),
  ]);
}

/**
 * @param {number} value
 * @returns {number[]}
 */
function u32(value) {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ];
}

describe("lib/img.js", () => {
  it("decodes a grayscale PNG", () => {
    const gray = new Uint8Array([0, 64, 192, 255]);
    const decoded = decodePng(makeGrayPng(2, 2, gray));
    assert.ok(decoded.ok);
    assert.equal(decoded.width, 2);
    assert.deepEqual(decoded.gray, gray);
  });

  it("dithers with the Atkinson 6/8 pattern", () => {
    const gray = new Uint8Array([255, 0, 0, 0]);
    const bits = atkinsonDither(gray, 2, 2);
    assert.deepEqual([...bits], [1, 0, 0, 0]);
  });

  it("packs P4 with a self-describing header and byte-aligned rows", () => {
    const bits = new Uint8Array([1, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0]);
    const p4 = packP4(bits, 12, 2);
    const text = new TextDecoder().decode(p4.subarray(0, 8));
    assert.equal(text, "P4\n12 2\n");
    // 12 pixels = 2 row bytes; row 0: bit pattern 10100000 (0xa0)
    assert.equal(p4[8], 0xa0);
    assert.equal(p4[9], 0x40);
    assert.equal(p4.length, 8 + 2 * 2);
  });

  it("runs the full conversion", () => {
    const result = imageToP4(
      makeGrayPng(4, 1, new Uint8Array([255, 128, 127, 0])),
    );
    assert.ok(result.ok);
    assert.equal(result.width, 4);
    const text = new TextDecoder().decode(result.value.subarray(0, 7));
    assert.equal(text, "P4\n4 1\n");
  });

  it("rejects non-PNG bytes with a clear reason", () => {
    const result = imageToP4(encoder.encode("JPEGDATA"));
    assert.ok(!result.ok);
    assert.match(result.reason, /not a PNG/);
  });
});

describe("fetch/ImageFetch", () => {
  it("stores the dithered raster keyed by the URL hash", async () => {
    const fs = new MemoryFs();
    const fetcher = createImageFetch({
      fs,
      transport: async () => ({
        status: 200,
        headers: { "content-type": "image/png" },
        body: makeGrayPng(2, 2, new Uint8Array([0, 64, 192, 255])),
      }),
    });
    /** @type {Record<string, any>} */
    const msg = {
      errors: [],
      kind: "image",
      url: "https://example.com/chart.png",
    };
    await fetcher.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.gate, "pass");
    assert.match(msg.stored_path, /^img\/[0-9a-f]{16}\.pbm$/);
    const stored = /** @type {Uint8Array} */ (fs.read(msg.stored_path));
    assert.equal(new TextDecoder().decode(stored.subarray(0, 2)), "P4");
  });

  it("fails unsupported formats with unsupported-image", async () => {
    const fetcher = createImageFetch({
      fs: new MemoryFs(),
      transport: async () => ({
        status: 200,
        headers: { "content-type": "image/jpeg" },
        body: encoder.encode("JPEGDATA"),
      }),
    });
    /** @type {Record<string, any>} */
    const msg = { errors: [], kind: "image", url: "https://example.com/x.jpg" };
    await fetcher.relay(msg, {
      /** @param {Record<string, unknown>} map */
      sendDone(map) {
        Object.assign(msg, map ?? {});
      },
    });
    assert.equal(msg.gate, "failed");
    assert.equal(msg.gate_reason, "unsupported-image");
  });
});
