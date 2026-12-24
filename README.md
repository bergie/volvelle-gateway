# volvelle-gateway

The Volvelle content gateway. It fetches web pages and feeds, converts them to Markdown, and serves them to Volvelle devices over RRCP. It implements the gateway side of the reader specification: `docs/reader.md` §8–§9 in the volvelle repository.

The pipeline is a set of NoFlo assemblies. It runs on Node.js 22 or later, on Raspberry Pi and macOS. A device that is its own gateway runs the same pipeline locally.

## Install

    npm install

## Test

    npm test

## Run

    npm start -- <working-root> [--interval-ms <ms>]

The gateway boots the fetch-intake graph over the working root and drains `spool/out/fetch` on an interval. Write reader.md §9.1 job files (schema `reader/fetch`) into `<root>/spool/out/fetch/` and watch the log.

## Layout

- `bin/` — runnable entry point
- `components/` — NoFlo assembly components
- `graphs/` — NoFlo graphs
- `lib/` — codecs and the filesystem port
- `spec/` — fbp-spec datasheets (`.rec`)
- `test/` — node:test suites

See `AGENTS.md` for the component reuse and modernization rules.
