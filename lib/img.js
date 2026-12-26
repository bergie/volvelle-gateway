// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// Image pipeline for the `kind: image` leg (docs/reader.md §8.2): PNG
// decode (8-bit grayscale/RGB/RGBA, non-interlaced), Atkinson-diffusion
// dithering to 1 bit, and the Netpbm P4 cached raster — the format the
// device blits directly (§8.2: self-describing, row-packed, MSB first,
// rows padded to a byte boundary).
//
// JPEG and WebP decode are out of scope for the dependency-free
// decoder; such images fail with reason `unsupported-image` and wait
// for a decoder decision.

// @ts-check

import { inflateSync } from "node:zlib";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Luminance weights (ITU-R 601). */
const LUMA = [0.299, 0.587, 0.114];

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number}
 */
function u32(bytes, offset) {
  return (
    (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]
  ) >>> 0;
}

/**
 * Decode a PNG image into 8-bit grayscale rows.
 *
 * @param {Uint8Array} bytes
 * @returns {{ ok: true, width: number, height: number, gray: Uint8Array } | { ok: false, reason: string }}
 */
export function decodePng(bytes) {
  for (const [index, byte] of PNG_SIGNATURE.entries()) {
    if (bytes[index] !== byte) {
      return { ok: false, reason: "not a PNG image" };
    }
  }
  let offset = 8;
  /** @type {number[]} */
  const idat = [];
  let width = 0;
  let height = 0;
  let colorType = -1;
  let bitDepth = -1;
  let interlace = -1;
  /** @type {number[] | null} */
  let palette = null;
  while (offset + 8 <= bytes.length) {
    const length = u32(bytes, offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const dataStart = offset + 8;
    if (type === "IHDR") {
      width = u32(bytes, dataStart);
      height = u32(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === "PLTE") {
      palette = [];
      for (let i = 0; i < length; i += 3) {
        palette.push(bytes[dataStart + i], bytes[dataStart + i + 1], bytes[dataStart + i + 2]);
      }
    } else if (type === "IDAT") {
      for (let i = 0; i < length; i++) {
        idat.push(bytes[dataStart + i]);
      }
    } else if (type === "IEND") {
      break;
    }
    offset = dataStart + length + 4;
  }
  if (!width || !height) {
    return { ok: false, reason: "PNG header missing" };
  }
  if (bitDepth !== 8) {
    return { ok: false, reason: `unsupported bit depth ${bitDepth}` };
  }
  if (interlace !== 0) {
    return { ok: false, reason: "interlaced PNG is not supported" };
  }
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 3 ? 1 : -1;
  if (channels === -1) {
    return { ok: false, reason: `unsupported color type ${colorType}` };
  }
  if (colorType === 3 && palette === null) {
    return { ok: false, reason: "palette image without a PLTE chunk" };
  }
  /** @type {Uint8Array} */
  let raw;
  try {
    raw = inflateSync(new Uint8Array(idat));
  } catch {
    return { ok: false, reason: "corrupt image data" };
  }
  const stride = width * channels;
  /** @type {Uint8Array} */
  const unfiltered = new Uint8Array(height * stride);
  /** Reconstructed prior row for the filters. */
  /** @type {Uint8Array<ArrayBufferLike>} */
  let prior = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = unfiltered.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? row[x - channels] : 0;
      const b = prior[x];
      const c = x >= channels ? prior[x - channels] : 0;
      switch (filter) {
        case 0:
          row[x] = rowIn[x];
          break;
        case 1:
          row[x] = (rowIn[x] + a) & 0xff;
          break;
        case 2:
          row[x] = (rowIn[x] + b) & 0xff;
          break;
        case 3:
          row[x] = (rowIn[x] + ((a + b) >> 1)) & 0xff;
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          row[x] = (rowIn[x] + predictor) & 0xff;
          break;
        }
        default:
          return { ok: false, reason: `unknown filter ${filter}` };
      }
    }
    prior = row;
  }
  // To grayscale
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    if (channels === 1 && colorType === 0) {
      gray[i] = unfiltered[i];
    } else if (colorType === 3) {
      const index = unfiltered[i] * 3;
      const pal = /** @type {number[]} */ (palette);
      gray[i] = Math.round(
        LUMA[0] * pal[index] + LUMA[1] * pal[index + 1] + LUMA[2] * pal[index + 2],
      );
    } else {
      const o = i * channels;
      gray[i] = Math.round(LUMA[0] * unfiltered[o] + LUMA[1] * unfiltered[o + 1] + LUMA[2] * unfiltered[o + 2]);
    }
  }
  return { ok: true, width, height, gray };
}

/**
 * Atkinson dither: 6/8 error diffusion (each of the six neighbors
 * receives 1/8 of the quantization error), the classic e-ink look.
 *
 * @param {Uint8Array} gray
 * @param {number} width
 * @param {number} height
 * @returns {Uint8Array} 1 byte per pixel: 0 (black) or 1 (white)
 */
export function atkinsonDither(gray, width, height) {
  /** Copy: the error diffusion mutates in place. */
  const buf = Float32Array.from(gray);
  /** @type {Uint8Array} */
  const out = new Uint8Array(width * height);
  const spread = [
    [1, 0, 1 / 8],
    [2, 0, 1 / 8],
    [-1, 1, 1 / 8],
    [0, 1, 1 / 8],
    [1, 1, 1 / 8],
    [2, 1, 1 / 8],
  ];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const old = buf[index];
      const value = old < 128 ? 0 : 255;
      out[index] = value === 0 ? 0 : 1;
      const error = old - value;
      for (const [dx, dy, factor] of spread) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= width || ny >= height) continue;
        buf[ny * width + nx] += error * factor;
      }
    }
  }
  return out;
}

/**
 * Pack a 1-bit bitmap into Netpbm P4 (rows MSB-first, padded to a byte
 * boundary, self-describing header).
 *
 * @param {Uint8Array} bits 1 byte per pixel: 0 black, 1 white
 * @param {number} width
 * @param {number} height
 * @returns {Uint8Array}
 */
export function packP4(bits, width, height) {
  const rowBytes = Math.ceil(width / 8);
  /** @type {number[]} */
  const out = [];
  const header = `P4\n${width} ${height}\n`;
  for (const byte of new TextEncoder().encode(header)) {
    out.push(byte);
  }
  for (let y = 0; y < height; y++) {
    /** @type {number[]} */
    const row = new Array(rowBytes).fill(0);
    for (let x = 0; x < width; x++) {
      if (bits[y * width + x] === 1) {
        row[x >> 3] |= 0x80 >> (x & 7);
      }
    }
    out.push(...row);
  }
  return new Uint8Array(out);
}

/**
 * The full §8.2 image conversion: PNG bytes → dithered 1-bit P4.
 *
 * @param {Uint8Array} bytes
 * @returns {{ ok: true, value: Uint8Array, width: number, height: number } | { ok: false, reason: string }}
 */
export function imageToP4(bytes) {
  const decoded = decodePng(bytes);
  if (!decoded.ok) return { ok: false, reason: decoded.reason };
  const bits = atkinsonDither(decoded.gray, decoded.width, decoded.height);
  return {
    ok: true,
    value: packP4(bits, decoded.width, decoded.height),
    width: decoded.width,
    height: decoded.height,
  };
}
