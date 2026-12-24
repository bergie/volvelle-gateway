# AGENTS.md — volvelle-gateway

Portable NoFlo implementation of the Volvelle reader-bundle content gateway: the multi-stage fetch pipeline, the RSS/Atom poller, ingest, and the gateway content store of `docs/reader.md` §8–§9 in the volvelle repository. Runs headless on Raspberry Pi (arm64) and macOS. A device that is its own gateway runs the same pipeline.

## NoFlo component rules

- Always check existing NoFlo components (the libraries under https://github.com/noflo) before writing a custom component. Reuse over rewrite.
- If an existing component does the right thing but is not yet on NoFlo 2.x, modernize the library following `../noflo/documents/component-library-migration.md` instead of writing a replacement. NoFlo 2.x conversions live under the `@noflo` npm namespace (`noflo-strings` → `@noflo/strings`). Component libraries version independently of the NoFlo monorepo, and current 2.x releases are published under the `next` dist-tag.
- Build pipeline components on the `@noflo/assembly` Assembly Line conventions (message envelope `msg.errors`, `relay`/`processMessage` hooks). Wrap regular library components with `asAssembly` instead of rewriting them.
- Follow the component discovery layout rules in the migration document §1.1: `components/` for components, `graphs/` for `.fbp` graphs, `spec/` for fbp-spec `.rec` datasheets, `test/` for node:test suites. Plain ESM `.js`, never `.mjs`. No build step.

## Spec ownership

- The spool message grammar is owned by `docs/components.md` §4 of the volvelle repository. The Content Sync profile, custody lifecycle, and gateway store semantics are owned by the rrcp repository. This repository implements those contracts and never redefines them.
- Cross-referenced section numbers are load-bearing. When the owning spec moves, update the references here in the same commit.

## Development

- Node.js >= 22. `npm test` runs type checks, Biome lint, fbp-spec datasheets, and node:test suites.
- Run `npm run format` after source changes.
- Dependency licenses must be EUPL-1.2-compatible. Ask before adding a dependency.
- Do not publish releases or bump versions on your own initiative.
- Do not commit the `fbp.json` manifest cache.

## Commits

In this repository coding agents _are_ allowed to make commits. Each commit must be atomic, keep the build green, and the commit message must be a short clear single-liner.
