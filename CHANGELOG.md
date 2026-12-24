# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Bootstrap: NoFlo 2.x Assembly Line skeleton with `@noflo/loader-node` discovery, fbp-spec `.rec` datasheets, node:test suites, and Biome/TypeScript tooling
- `volvelle-gateway/NormalizeUrl` component: canonical URL normalization and 64-bit FNV-1a `url_hash` per reader.md §4
- `mailbox/Watch` and `mailbox/Publish` spool-bridge components (docs/components.md §4): drain `spool/out/<route>/` one `<seq>.msg` per poll with delete-on-parse-failure (code 5) and schema-mismatch rejection (code 2); publish to `spool/in/<route>/` with per-route `.seq` counters wrapping after 99999999, the 32-pending limit (code 4), schema latch fill, and the `retain` header. Both accept wire-shaped MsgPack `Uint8Array` records per §1, so records produced on one variant are consumable on the other
- `lib/` ported verbatim from the volvelle web platform (`platform/web/noflo/lib/`): spool message codec (`msgfile.js`), MsgPack codec (`msgpack.js`), error envelope helpers (`err.js`), record coercion (`bytes.js`), and the injectable filesystem port with in-memory backend (`fs-port.js`)
- `lib/node-fs.js`: Node.js filesystem adapter over `node:fs` implementing the FsPort contract with working-root escape rejection
- `fetch/GuardUrl` SSRF guard component (profiles/content-sync.md §6): only `http`/`https`/`gemini` schemes pass, and loopback, link-local, RFC 1918, ULA, multicast, unspecified, and broadcast addresses refuse — including IPv6 and `::ffff:`-mapped forms — so a mesh peer cannot turn the gateway into a port scanner. The DNS resolver is injectable; refusals accumulate into `msg.errors` with `url-unsafe:` reasons
- `store/PoolLookup` component: reads `web/<url_hash>/meta.ndb` (profiles/content-sync.md §3.3) into `msg.pooled` (null when unpooled, error accumulated when corrupt), so intake routing can branch "already pooled → revision check" from "new → fetch"
- `mailbox/RecordToMsg` adapter: lifts a spool record map into an Assembly Line message
- `lib/ndb.js`: `key=value` record codec for the canonical content store (duplicate keys first-wins, `#` comments)
- `fetch/HttpFetch`: the conditional Stage 1 fetch (content-sync §3.2, reader.md §9.3 Stage 1) — pooled ETag/Last-Modified replayed as If-None-Match/If-Modified-Since (a 304 re-verifies without transferring a byte), BonBon `Accept: text/markdown, text/x-opml` negotiation with lossless Markdown storage (§3.3), alternate-Markdown-copy detection in HTML responses, SSRF-guarded bounded redirect chains with the final URL re-canonicalized and re-hashed. The HTTP transport is injectable; the fingerprint-matched production transport (curl-impersonate) swaps in behind the same port
- `fetch/QualityGate`: the direct-fetch quality gate (reader.md §9.3.1) — transport signals (401/403 login, 429 rate-limit), challenge fingerprints (Cloudflare, Anubis, captcha bootstraps), metered-paywall and consent-only shells, and script-dominated content under the 250-word prose floor escalate to `NEEDS_BROWSER` with a machine-readable reason; `text/markdown` bodies skip the HTML checks
- `store/PoolRegister`: lands gated bodies in the content-addressed pool (content-sync §3.2) — `web/<url_hash>/meta.ndb` + `body.md`, revision bumped in place on genuine changes, SHA-256 payload digest, ETag/Last-Modified persisted for the next conditional fetch, corrupt meta records never silently overwritten
- `fetch/Completion`: reduces a settled fetch into a `reader/fetch-status` record — `DONE` (with revision), `REVERIFY` (304), `NEEDS_BROWSER` (with gate reason), `FAILED` (with the first error) — published to `spool/in/fetch/` via mailbox/Publish
- `graphs/fetch-intake.fbp`: the fetch pipeline — Watch(route `fetch`, schema `reader/fetch`) → RecordToMsg → NormalizeUrl → GuardUrl → PoolLookup → HttpFetch → QualityGate → PoolRegister → Completion → Publish, with completions landing in `spool/in/fetch/` and the settled message exposed on the graph OUTPORT. Driven in tests through `noflo.createNetwork` on the graph's export map with stubbed transports
- `bin/gateway.js`: runnable entry point (`npm start -- <working-root> [--interval-ms <ms>]`): boots the fetch pipeline over a working root, drains `spool/out/fetch` on an interval, fetches with real DNS-guarded HTTP, stores pooled articles with their ETag/Last-Modified, and writes completions to `spool/in/fetch/`. The RSS poller and HTML-to-Markdown conversion are the next slices
