// volvelle-gateway - Volvelle content gateway pipeline
// SPDX-License-Identifier: EUPL-1.2
//
// BonBon-native Markdown web support (docs/reader.md §3.3): the site
// outline cache (var/cache/toc/<host_hash>.opml), the site descriptor
// cache (var/cache/site/<host_hash>.json), and the /.well-known/*
// first-contact discovery. Outline includes resolve recursively at
// cache-fill time, bounded in depth and in total fetch attempts. This
// module stays guard-free and transport-agnostic: the caller wraps the
// transport with the SSRF address guard.

// @ts-check

/** Include resolution depth (reader.md §3.3: bounded depth 4). */
export const TOC_INCLUDE_DEPTH = 4;

/** The total include-fetch attempt cap per outline. */
export const TOC_INCLUDE_MAX_FETCHES = 64;

/**
 * The outline cache path for one host.
 *
 * @param {string} hostHash the 16-hex FNV-1a hash of the host
 * @returns {string} path relative to the working root
 */
export function outlinePath(hostHash) {
  return `toc/${hostHash}.opml`;
}

/**
 * The site descriptor cache path for one host.
 *
 * @param {string} hostHash the 16-hex FNV-1a hash of the host
 * @returns {string} path relative to the working root
 */
export function sitePath(hostHash) {
  return `site/${hostHash}.json`;
}

/**
 * Cache one site outline body under the host's toc path.
 *
 * @param {import("./fs-port.js").FsPort} fs
 * @param {string} hostHash
 * @param {string} opml
 * @returns {void}
 */
export function cacheSiteOutline(fs, hostHash, opml) {
  fs.write(`var/cache/${outlinePath(hostHash)}`, new TextEncoder().encode(opml));
}

/**
 * Resolve `<outline type="include" url="...">` nodes by fetching the
 * referenced outlines and splicing their bodies in place. Depth bounds
 * the recursion; the fetch-attempt cap bounds a hostile fan-out. An
 * unreachable include keeps its node.
 *
 * @param {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: string }>} transport
 * @param {string} opml the outline text
 * @param {string} baseUrl the base for resolving relative include URLs
 * @param {number} [depth] remaining recursion depth (default 4)
 * @returns {Promise<string>}
 */
export async function resolveIncludes(transport, opml, baseUrl, depth = TOC_INCLUDE_DEPTH) {
  if (depth <= 0) return opml;
  /** @type {{ tag: string, url: string }[]} */
  const includes = [];
  for (const match of opml.matchAll(/<outline\b[^>]*type\s*=\s*["']include["'][^>]*>/gi)) {
    const url = /\burl\s*=\s*["']([^"']*)["']/i.exec(match[0])?.[1] ?? "";
    includes.push({ tag: match[0], url });
  }
  if (includes.length === 0) return opml;
  let result = opml;
  let fetches = 0;
  for (const include of includes) {
    const index = result.indexOf(include.tag);
    if (index < 0) continue;
    if (fetches >= TOC_INCLUDE_MAX_FETCHES) continue;
    fetches += 1;
    let replacement = include.tag;
    try {
      const target = new URL(include.url, baseUrl);
      if (!["http:", "https:"].includes(target.protocol)) {
        throw new Error(`scheme ${target.protocol} refused`);
      }
      const response = await transport(target.toString(), { headers: {} });
      if (response.status !== 200) {
        throw new Error(`HTTP ${response.status}`);
      }
      const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(response.body);
      const inner = bodyMatch ? bodyMatch[1] : response.body;
      replacement = await resolveIncludes(
        transport,
        inner,
        target.toString(),
        depth - 1,
      );
    } catch {
      // Keep the include node when the reference is unreachable
    }
    result = `${result.slice(0, index)}${replacement}${result.slice(index + include.tag.length)}`;
  }
  return result;
}

/**
 * The first-contact discovery (reader.md §3.3): fetch
 * `/.well-known/toc.opml` and `/.well-known/bonbon.json` once per host,
 * cache them, and record misses so a host without BonBon support is
 * asked only once. Every failure is swallowed — discovery never fails
 * the page fetch that triggered it.
 *
 * @param {import("./fs-port.js").FsPort} fs
 * @param {(url: string, options: { headers: Record<string, string> }) => Promise<{ status: number, headers: Record<string, string>, body: string }>} transport
 * @param {string} pageUrl the URL whose host is being discovered
 * @param {string} hostHash the 16-hex hash of the host
 * @returns {Promise<void>}
 */
export async function discoverWellKnown(fs, transport, pageUrl, hostHash) {
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(pageUrl);
  } catch {
    return;
  }
  if (!["http:", "https:"].includes(parsed.protocol)) return;
  const origin = `${parsed.protocol}//${parsed.host}`;
  const tocPath = outlinePath(hostHash);
  const siteCachePath = sitePath(hostHash);
  const encoder = new TextEncoder();
  if (
    fs.read(`var/cache/${tocPath}`) === null &&
    fs.read(`var/cache/${tocPath}.miss`) === null
  ) {
    try {
      const response = await transport(`${origin}/.well-known/toc.opml`, {
        headers: {},
      });
      if (response.status === 200) {
        const resolved = await resolveIncludes(
          transport,
          response.body,
          `${origin}/`,
        );
        fs.write(`var/cache/${tocPath}`, encoder.encode(resolved));
      } else {
        fs.write(`var/cache/${tocPath}.miss`, encoder.encode("miss"));
      }
    } catch {
      // Opportunistic discovery never fails the fetch
    }
  }
  if (
    fs.read(`var/cache/${siteCachePath}`) === null &&
    fs.read(`var/cache/${siteCachePath}.miss`) === null
  ) {
    try {
      const response = await transport(`${origin}/.well-known/bonbon.json`, {
        headers: {},
      });
      const body = response.status === 200 ? response.body : "";
      if (body.trimStart().startsWith("{")) {
        fs.write(`var/cache/${siteCachePath}`, encoder.encode(body));
      } else {
        fs.write(`var/cache/${siteCachePath}.miss`, encoder.encode("miss"));
      }
    } catch {
      // Opportunistic discovery never fails the fetch
    }
  }
}
