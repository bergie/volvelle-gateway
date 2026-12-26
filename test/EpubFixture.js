// Shared minimal EPUB fixture: a two-chapter test book built with
// deflateRaw entries, a central directory, and an EOCD.
//
// @ts-check
import { deflateRawSync } from "node:zlib";

const encoder = new TextEncoder();

/**
 * @param {number} value
 * @returns {number[]}
 */
function u32(value) {
  return [
    value & 0xff,
    (value >> 8) & 0xff,
    (value >> 16) & 0xff,
    (value >> 24) & 0xff,
  ];
}

/**
 * @param {number} value
 * @returns {number[]}
 */
function u16(value) {
  return [value & 0xff, (value >> 8) & 0xff];
}

/**
 * Build a ZIP archive in memory.
 *
 * @param {{ name: string, data: Uint8Array, store?: boolean }[]} entries
 * @returns {Uint8Array}
 */
export function makeZip(entries) {
  /** @type {number[]} */
  const localParts = [];
  /** @type {number[]} */
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const compressed = entry.store ? entry.data : deflateRawSync(entry.data);
    const name = encoder.encode(entry.name);
    const method = entry.store ? 0 : 8;
    const local = [
      0x50,
      0x4b,
      0x03,
      0x04,
      20,
      0,
      0,
      0,
      method,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ...u32(compressed.length),
      ...u32(entry.data.length),
      ...u16(name.length),
      ...u16(0),
      ...name,
      ...compressed,
    ];
    localParts.push(...local);
    centralParts.push(
      0x50,
      0x4b,
      0x01,
      0x02,
      20,
      0,
      20,
      0,
      0,
      0,
      method,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ...u32(compressed.length),
      ...u32(entry.data.length),
      ...u16(name.length),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      0,
      0,
      0,
      0,
      ...u32(offset),
      ...name,
    );
    offset += local.length;
  }
  const centralStart = offset;
  const central = [...centralParts];
  const eocd = [
    0x50,
    0x4b,
    0x05,
    0x06,
    0,
    0,
    0,
    0,
    ...u16(entries.length),
    ...u16(entries.length),
    ...u32(central.length),
    ...u32(centralStart),
    ...u16(0),
  ];
  return new Uint8Array([...localParts, ...central, ...eocd]);
}

const CONTAINER = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;

const OPF = `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>The Odyssey</dc:title>
    <dc:creator>Homer</dc:creator>
  </metadata>
  <manifest>
    <item id="ch1" href="c1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="c2.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="s.css" media-type="text/css"/>
  </manifest>
  <spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
</package>`;

export const CH1 = `<html><head><title>Telemachus</title></head>
<body><h1>Telemachus</h1><p>Tell me, O muse, of that ingenious hero.</p>
<script>tracker()</script></body></html>`;
const CH2 = `<html><head><title>Suitors</title></head>
<body><h1>Suitors</h1><blockquote>He saw the townlands.</blockquote></body></html>`;

/**
 * A minimal, structurally real two-chapter EPUB.
 *
 * @returns {Uint8Array}
 */
export function makeOdyssey() {
  return makeZip([
    {
      name: "mimetype",
      data: encoder.encode("application/epub+zip"),
      store: true,
    },
    { name: "META-INF/container.xml", data: encoder.encode(CONTAINER) },
    { name: "OEBPS/content.opf", data: encoder.encode(OPF) },
    { name: "OEBPS/c1.xhtml", data: encoder.encode(CH1) },
    { name: "OEBPS/c2.xhtml", data: encoder.encode(CH2) },
    { name: "OEBPS/s.css", data: encoder.encode("body{}") },
  ]);
}
