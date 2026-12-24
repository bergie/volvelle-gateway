# volvelle-gateway

The Volvelle content gateway. It fetches web pages and feeds, converts them to Markdown, and serves them to Volvelle devices over RRCP. It implements the gateway side of the reader specification: `docs/reader.md` §8–§9 in the volvelle repository.

The pipeline is a set of NoFlo assemblies. It runs on Node.js 22 or later, on Raspberry Pi and macOS. A device that is its own gateway runs the same pipeline locally.

## Install

    npm install

## Test

    npm test

## Layout

- `components/` — NoFlo assembly components
- `graphs/` — NoFlo graphs
- `spec/` — fbp-spec datasheets (`.rec`)
- `test/` — node:test suites

See `AGENTS.md` for the component reuse and modernization rules.
