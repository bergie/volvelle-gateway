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
