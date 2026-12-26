# AGENTS.md — volvelle-gateway

Portable NoFlo implementation of the Volvelle reader-bundle content gateway: the multi-stage fetch pipeline, the RSS/Atom poller, ingest, and the gateway content store of `docs/reader.md` §8–§9 in the volvelle repository. Runs headless on Raspberry Pi (arm64) and macOS. A device that is its own gateway runs the same pipeline.

## NoFlo component rules

- Always check existing NoFlo components (the libraries under https://github.com/noflo) before writing a custom component. Reuse over rewrite.
- If an existing component does the right thing but is not yet on NoFlo 2.x, modernize the library following `../noflo/documents/component-library-migration.md` instead of writing a replacement. NoFlo 2.x conversions live under the `@noflo` npm namespace (`noflo-strings` → `@noflo/strings`). Component libraries version independently of the NoFlo monorepo, and current 2.x releases are published under the `next` dist-tag.
- Build pipeline components on the `@noflo/assembly` Assembly Line conventions (message envelope `msg.errors`, `relay`/`processMessage` hooks). Wrap regular library components with `asAssembly` instead of rewriting them.
- Follow the component discovery layout rules in the migration document §1.1: `components/` for components, `graphs/` for `.fbp` graphs, `spec/` for fbp-spec `.rec` datasheets, `test/` for node:test suites. Plain ESM `.js`, never `.mjs`. No build step.

## Dependencies

- [`@reticulum/rrcp`](https://www.npmjs.com/package/@reticulum/rrcp) — the envelope codec and crash-safe spool for content-sync delivery (EUPL-1.2, the project's own protocol implementation). Never hand-roll RRCP wire formats.
- Everything else is in-repo (`lib/`): spool message codec, MsgPack, ndb, HTML-to-Markdown, feed XML, batch stream. Ask before adding a dependency; licenses must be EUPL-1.2-compatible.

## Spec ownership

- The spool message grammar is owned by `docs/components.md` §4 of the volvelle repository. The Content Sync profile, custody lifecycle, and gateway store semantics are owned by the rrcp repository. This repository implements those contracts and never redefines them.
- Cross-referenced section numbers are load-bearing. When the owning spec moves, update the references here in the same commit.

## Provenance & parity

- `lib/` files are ports from the volvelle web platform (`platform/web/noflo/lib/`), kept verbatim except a minimal annotation-only delta where this repository's strict `checkJs` demands it (three casts in `msgfile.js`). Keep the delta minimal; behavior fixes land in the platform first, then port here.
- `mailbox/Watch` and `mailbox/Publish` implement docs/components.md §4 and are modernizations of the platform's `components/mailbox/*` onto the `@noflo/assembly` Component base. No filesystem, watch, or poll library exists in the noflo org (checked 2026-12), so the spool bridge is in-repo code; test vectors stay in parity with the platform's `platform/web/test/mailbox.test.mjs`.

## Development

- Node.js >= 22. `npm test` runs type checks, Biome lint, fbp-spec datasheets, and node:test suites.
- Run `npm run format` after source changes.
- Dependency licenses must be EUPL-1.2-compatible. Ask before adding a dependency.
- Do not publish releases or bump versions on your own initiative.
- Do not commit the `fbp.json` manifest cache.

## Graph conventions

- Spool **route** and **schema** are different names: route `fetch` drains `spool/out/fetch/` while the job schema is `reader/fetch` (docs/reader.md §9.1). Never latch one into the other.
- Graph files follow `docs/file_formats.md` §4.4 (FBP DSL): `#` comments, single-quoted IIP literals, `INPORT=Node.PORT:PUBLIC` exports, no layout coordinates.
- Drive graphs in tests the way `@noflo/fbp-spec-runner` drives fixtures: `noflo.createNetwork(graph, { componentLoader, delay: true })`, then `connect()`, `start()`, and sockets attached to the inner component ports resolved through `graph.exports()`. Do not load a graph as a subgraph component and post to its exported ports — delivery through that wrapper is not reliable.
- Components that touch the filesystem, DNS, or HTTP take their port via `createComponent({ fs | lookup | transport })`; `getComponent()` binds the real default. Tests inject `MemoryFs` and stub transports.
- `lib/htmlmd.js` is a content-free HTML emitter with bounded, balanced scans. Any new stripping or structural rule comes with a test fixture, and every loop over the source must advance a cursor — the figcaption pass hung its first version by re-matching the same `<figure>`.
- Regex literals get single backslashes; `new RegExp` string arguments get doubled ones. Files written through templating tools have doubled literal backslashes twice now — always run the test suite immediately after writing a regex-heavy file.
- Line-record ndb (`lib/ndb.js` `parseNdbLines`/`serializeNdbLines`) escapes spaces and equals signs as %XX, so titles, URLs, and HTTP validators survive round trips. Single-record ndb keeps raw values; the two parsers are not interchangeable — the slot header is a line-record.
- FBP DSL IIPs are JSON (numbers, quoted strings, objects, arrays parse in `@noflo/fbp` alpha), but bare `true`/`false` tokens do NOT — validation rejects them as node names. Use `1`/`0` or quoted strings, and coerce truthily in the component.
- Ports deliver the packet, not a message envelope: a component emitting `sendDone({ payload: string })` puts the bare string on the wire. The receiving component must accept the value shape, not assume a field wrapper — DeliverBatch consumed strings after BuildBatch's payload port.
- A `processMessage` that awaits anything must be `async` all the way — returning before the promise resolves fires `sendDone` after the caller's assertions (and NoFlo's activation bookkeeping) have moved on.
- Regex literals need flags preserved when patches are applied by script — an `/m` anchor lost in a patch silently broke payload-header parsing (the fallback latch then masked it). After scripted edits, re-run the suite AND check the diff.
- `git checkout <file>` on uncommitted work destroys it. Debug probes patching components must be reverted by re-edit, not checkout.
- The `@reticulum/rrcp` sync engine is imported through `lib/rrcp-sync.js` (path resolution, because the published package blocks deep imports). When an upstream release re-exports `SyncEngine`/`SyncIndex`, delete the shim and import normally — that upstream change is a user decision.
- `buildPushDelta(entries)` is async and stages the SERVER's own entries; the client's version vectors decide what `applyDelta` accepts. Forgetting the `await` yields `undefined`, not a delta.
- Env-injectable components must be **registered explicitly in every graph runner and graph test** (`loader.registerComponent(..., { getComponent: () => createComponent({ fs }) })`). A discovered component binds its default port — `NodeFs(process.cwd())` — and silently reads and writes the wrong tree. Found the hard way: an unbound RebuildRefs wrote `state/refs.tsv` into the repository root during the live demo.
- The `@noflo/assembly` base **skips `relay()` for messages that already carry errors** (the validation gate). A component that must act on error-carrying messages — a terminal reducer like `fetch/Completion` — uses `processMessage` instead.

## Commits

In this repository coding agents _are_ allowed to make commits. Each commit must be atomic, keep the build green, and the commit message must be a short clear single-liner.
