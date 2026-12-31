# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Moved `@noflo/loader-node` from `devDependencies` to `dependencies`: `bin/gateway.js` imports it at runtime, so production-only installs failed to start
- `fetch/ReadOpml` emits the Assembly envelope (`errors: []`) on every subscription message: downstream `fail()` calls crashed with `Message.errors is not an array` on the live poller because the emitted records carried no envelope (the tests masked this by sending pre-enveloped messages)
- `fetch/PollFeed` omits empty `url_hash` and `title` keys from slot item rows per the line-record grammar: guid-only feeds (items without a link, for example still-drinking.org) rejected the whole slot with `url_hash is not a non-empty string`. `RebuildRefs` already skips rows without `url_hash`, so absent keys are safe downstream

### Added

- `fetch/WallabagPoll` and `graphs/wallabag-poll.fbp`: one-way wallabag account sync (reader.md §9, gateway-proactive ingest) — OAuth2 password grant with the token cached in `state/wallabag-<slug>.ndb` until shortly before expiry (re-authenticated once on a 401), `updatedSince` listing against the slot cursor with the first poll bounded to the newest `initial` (default 50) entries, and content-first ingest: the wallabag-stored HTML (captured through the instance's own browser plugin, often behind walls the gateway could never fetch mechanically) converts through the §8.2 rules and lands in the pool directly — no URL fetch, and no §9.3.1 quality gate on this path. Entries without stored content defer to the fetch-intake line through its new INJECT export (normalized, guarded, conditionally fetched, gated) carrying `origin_node: gateway`, which Completion excludes from completion notifications (§9.2). Dedup identity is `fnv1a64(id + sha256(content))`, so an entry whose content appears only later (saved empty, refetched by the plugin afterwards) re-ingests with a pool revision bump. Store shapes mirror the feed poller: `slots/wallabag-<slug>.ndb` (replace-class), `items/wallabag-<slug>/` (append-class), `state/dedup/wallabag-<slug>.ndb`; no catch-up horizon prunes the log (an archive, not a stream). `lib/config.js` reads `wallabag.<name>.url/client_id/client_secret/username/password` from gateway.conf with `WALLABAG_<NAME>_*` environment overrides, dropping incomplete accounts; `bin/gateway.js` boots the line on `--wallabag-interval-ms` (default 2 h), bridges deferrals into intake, and delivers the slot after productive polls; `store/RebuildRefs` counts `wallabag-*` slot rows alongside `feed-*`, so janitor GC keeps wallabag-pooled objects
- Hazard and meteorological event line (reader.md §9.5, content-sync §4.1/§5): `fetch/PollEvents` drains `notes/events.opml` and reduces GDACS-style RSS items into ttl-class event records in `events-<slug>` slots — identity from the gdacs event type + id, severity red/orange/green with a description fallback, `expires_at` from `gdacs:todate` capped at 7 days, expired events pruned, unchanged rebuilds keep the revision. `sync/BuildBatch` emits `event` blocks and `sync/DeliverBatch` rides the grade ladder: flash (0) on red/orange, priority (A) on green, envelope TTL matching `expires_at`
