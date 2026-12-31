# volvelle-gateway

The Volvelle content gateway. The gateway fetches web pages and feeds, downloads wallabag entries one way, converts them to Markdown, and enqueues the results for delivery to Volvelle devices. The gateway implements the fetch pipeline and the content store. See `docs/reader.md` §8 and §9 in the volvelle repository. The delivery profile is `profiles/content-sync.md` in the rrcp repository.

The pipeline is a set of NoFlo assemblies. It runs on Node.js 22 or later, on Raspberry Pi and macOS. A device that is its own gateway runs the same pipeline locally.

This document gives the function of the gateway, the store layout, and the run procedures. Read it before you operate a gateway.

## Technical names

- **Content gateway**: a host that fetches external material and stores it before any device asks.
- **Working root**: the directory that holds the store, the spool, and the subscriptions of one gateway.
- **Content store**: the plain-text store under `web/`, `slots/`, `items/`, and `state/` in the working root.
- **Pool object**: one stored article: `web/<url_hash>/meta.ndb` plus `web/<url_hash>/body.md`.
- **Slot**: one replace-class record set, for example the index of one feed: `slots/feed-<slug>.ndb`.
- **Spool route**: one `spool/out/<route>/` directory that holds `<seq>.msg` job files.
- **Envelope**: one RRCP job file in the RRCP spool.
- **Batch stream**: one `content-sync` payload. The stream carries blocks. Each block starts with a `#!` header. The stream ends with a reference manifest.
- **Janitor**: the store cleaner. It deletes pool objects past the grace window. A pool object is a candidate when no slot references it and no client pins it.
- **Capability token**: the signed token that authorizes delivery. The profile calls it a Dacar cap. The `cap` envelope field carries it.
- **Latch**: a configuration value that arrives on a control input port.
- **Wallabag sync**: a one-way download of the entries in a wallabag account. The gateway reads the entries and stores them. It never writes to the account.
- **Conditional GET**: an HTTP request that carries the stored ETag or Last-Modified value. An upstream 304 response ends the fetch without a body.
- **Replace class**: retention by overwrite. The newest revision replaces the old one.
- **Append class**: retention by a log that only grows.
- **Grade**: the priority class of an envelope: `0`, `A`, `G`, or `W`.

## What the gateway does

The gateway runs five lines over one working root:

- **Fetch line.** Drains device fetch jobs from `spool/out/fetch/`. It normalizes the URL, applies the security guard, and fetches with conditional HTTP. It gates the result, converts HTML to Markdown, and stores a pool object. It writes a completion record to `spool/in/fetch/`. The line also fulfills entries that the wallabag line defers.
- **Poll line.** Reads the subscription list `notes/feeds.opml`. It polls each feed with a conditional GET. It skips items that the gateway saw before. It stores article bodies in the pool and writes the slot index and item records. It rebuilds the reference table after every poll.
- **Wallabag line.** Downloads the entries of the configured wallabag accounts one way. It authenticates with OAuth 2 and reads the entries changed since the last poll. It converts the stored entry content to Markdown and stores a pool object. An entry without stored content enters the fetch line. It writes the slot index and item records.
- **Delivery line.** Builds a `content-sync` batch for a slot and enqueues it in the RRCP spool. It runs only when the delivery latches are configured.
- **Maintenance line.** Runs the janitor on a slow interval.

The gateway does not connect to devices. It enqueues envelopes. The RRCP transport daemon carries them to devices.

## Requirements

- Node.js 22 or later.
- A working root directory on local storage.
- Outbound internet access for the fetch, poll, and wallabag lines.

## Install

    npm install

## Test

    npm test

The command runs type checks, the linter, and the test suite. The suite uses no network.

## Run

    npm start -- [<working-root>] [options]

If you give no path, the daemon uses the `var` directory under the current directory.

Options:

- `--interval-ms <ms>`: the fetch drain interval. The default is 2000.
- `--poll-interval-ms <ms>`: the feed poll interval. The default is 7200000 (two hours).
- `--wallabag-interval-ms <ms>`: the wallabag poll interval. The default is 7200000 (two hours).
- `--gc-interval-ms <ms>`: the janitor interval. The default is 3600000 (one hour).

Example:

    npm start -- /srv/gateway --poll-interval-ms 7200000

The daemon logs one line for each job, poll, delivery, and janitor sweep.

## Configure delivery

Delivery sends each slot as a `content-sync` envelope to one destination node. Delivery stays disabled until all latches are present. Put the configuration in `gateway.conf` in the working root:

    src=<32 hex characters, the gateway node hash>
    dst=<32 hex characters, the destination node hash>
    cap=<capability token>

The RRCP spool defaults to `<working-root>/rrcp-spool`. Set `spool_root` to use another location. Environment variables override the file: `GATEWAY_SRC`, `GATEWAY_DST`, `GATEWAY_CAP`, `GATEWAY_SPOOL_ROOT`.

A real deployment uses the `rrcp-provision` tool from the rrcp package. Use it to set the node hashes and the capability token. Do not invent values in production.

The transport latch `curl_bin` points at a curl-impersonate binary (for example `curl-impersonate-chrome`). When set, Stage 1 fetches drive through it hop by hop with the BonBon headers. The binary supplies the browser TLS fingerprint. The environment variable is `GATEWAY_CURL_BIN`.

The delivery line grades the envelope `G`. A batch payload above 64 KiB rides grade `W` with the custody flag. The envelope TTL is 30 days.

## Configure Wallabag sync

Wallabag sync is a one-way download of the entries in a wallabag account. The gateway reads the entries from the wallabag API. It never writes to the account.

An entry with stored content goes directly into the content store. The wallabag instance captured that content with its own browser plugin. The gateway does not fetch the source URL and does not run the quality gate on this path. An entry without stored content goes through the fetch line. The fetch line applies the security guard, the conditional fetch, and the quality gate.

Create one API client in the wallabag instance. The web UI lists the clients under API clients management. Note the client id and the client secret. Then put one account in `gateway.conf` in the working root:

    wallabag.main.url=https://wallabag.example.org
    wallabag.main.client_id=<client id>
    wallabag.main.client_secret=<client secret>
    wallabag.main.username=<account username>
    wallabag.main.password=<account password>

The account name (`main` above) becomes the store slug: `wallabag-<name>`. Use letters, digits, hyphens, and underscores in the name. The gateway drops an account with a missing field. Environment variables override each field: `WALLABAG_<NAME>_URL`, `WALLABAG_<NAME>_CLIENT_ID`, `WALLABAG_<NAME>_CLIENT_SECRET`, `WALLABAG_<NAME>_USERNAME`, and `WALLABAG_<NAME>_PASSWORD`.

The access token cache lives in `state/wallabag-<name>.ndb`. Delete the cache file after you revoke the token in wallabag. The next poll authenticates again.

The first poll stores the newest 50 entries. Later polls store the entries that changed since the last poll. The poller does not prune old items, because a wallabag account is an archive, not a stream. When wallabag captures content for an entry later, the next poll stores the content again with a revision bump.

## Deploy the gateway as a service

The repository ships a launchd template under `deployment/launchd/` and a systemd template under `deployment/systemd/`. Both templates run the daemon over a working root and restart it on failure.

Provision the identities first. The `rrcp-provision` command ships with the rrcp package:

    rrcp-provision identity <working-root>/identity.key
    rrcp-provision owner <working-root>/owner.identity

The identity command prints the node identity hash and the destination hash. The identity hash is the `src` value of `gateway.conf`. The destination hash is the value that clients configure as their peer. The owner identity is the Dacar trust anchor; mint the capability grant with the dacar CLI and put the grant hex into `cap`:

    dacar grant <client-hash> write rrcp:sync:<share> --no-apply -o grant.hex

Write `gateway.conf` in the working root with the delivery latches (`src`, `dst` or `route.<name>`, and `cap`), and set `curl_bin` when the host runs a curl-impersonate binary.

## Run a backup gateway

A backup gateway is a gateway instance that runs while the primary gateway node is offline. The backup polls the feed subscriptions and drains the fetch spool. The working root has no `gateway.conf`, so the gateway fetches and stores. It does not deliver.

1. Start the daemon over the working root, for example `npm start -- ~/Vault`.
2. Wait for the first feed poll to finish. The first poll of all feeds takes a few minutes.
3. Send SIGINT (Ctrl-C) to stop the daemon. The shutdown is graceful.

### Recover an interrupted feed poll

A crash can stop the poller between the dedup write and the slot write. The next poll then reports `0 new` for the feed and writes no items.

1. Stop the daemon.
2. Delete the state of the feed:

        rm <working-root>/state/dedup/<slug>.ndb <working-root>/slots/feed-<slug>.ndb
        rm -r <working-root>/items/<slug>

3. Start the daemon again. The startup poll refetches the feed and lands all items.

## Give the gateway work

The poller drains subscriptions from `notes/feeds.opml`. Write one RSS outline per feed:

    <?xml version="1.0"?>
    <opml version="2.0">
      <head/><body>
        <outline type="rss" text="Bergius Blog" xmlUrl="https://bergie.iki.fi/blog/rss.xml"/>
      </body>
    </opml>

The fetch line drains jobs from `spool/out/fetch/`. Write one job file per fetch. The file name is an eight-digit sequence number with the `.msg` suffix:

    schema: reader/fetch
    id: 19b4e02a77c1d804

    url: https://bergie.iki.fi/blog/noflo-20-prep/
    kind: article
    --end--

A job file must stay under 2048 bytes. The gateway deletes the job file when it processes it. It writes the outcome to `spool/in/fetch/00000001.msg` with a `state` of `DONE`, `REVERIFY`, `NEEDS_BROWSER`, or `TOMBSTONE`. A `TOMBSTONE` state closes custody on a dead link and carries the reason (reader.md §9.2). Entries that the wallabag line defers enter this line through the graph injection input. They carry no completion notification, because no device waits for them.

The wallabag line reads no work list. You configure its accounts in `gateway.conf`. See the section "Configure Wallabag sync".

The events poller drains `notes/events.opml` the same way. Write one RSS outline per hazard or meteorological source. The poller reduces the items into ttl-class event records and delivers them as `event` blocks. GDACS alert levels map onto the grade ladder: red and orange ride the flash grade, green rides the priority grade (content-sync §5). An item without an alert level counts as green.

## Store layout

    <working-root>/
    ├── gateway.conf           # delivery latches (optional)
    ├── notes/
    │   └── feeds.opml         # feed subscriptions
    ├── spool/
    │   ├── out/fetch/         # device fetch jobs (input)
    │   └── in/fetch/          # completion records (output)
    ├── web/<url_hash>/        # pool objects: meta.ndb + body.md
    ├── var/
    │   └── cache/
    │       ├── url.tsv        # the URL ledger (reader.md §4)
    │       ├── toc/<hash>.opml  # BonBon site outlines (§3.3)
    │       └── site/<hash>.json # BonBon site descriptors (§3.3)
    ├── books/<slug>.epub      # the book library (Class A)
    ├── doc/<url_hash>/        # pre-extracted book chapters: index.md + chNN.md
    ├── opds/<url_hash>/       # rendered catalog pages: page.md
    ├── img/<url_hash>.pbm     # dithered 1-bit rasters (Netpbm P4)
    ├── slots/feed-<slug>.ndb      # feed indexes (replace class)
    ├── slots/wallabag-<name>.ndb  # wallabag indexes (replace class)
    ├── slots/events-<slug>.ndb    # hazard/meteo event indexes (replace class)
    ├── items/<slug>/<n>.ndb       # item records (append class)
    ├── state/
    │   ├── refs.tsv               # reference counts
    │   ├── pinned.tsv             # janitor exemptions
    │   ├── wallabag-<name>.ndb    # wallabag access token cache
    │   └── dedup/<slug>.ndb       # seen item identities
    └── rrcp-spool/            # the RRCP spool (envelopes)

The janitor deletes a pool object when no slot references it and no client pins it. The object must also be older than the grace window. The grace window is seven days. The gateway keeps the dedup identities. It does not deliver the same feed item twice.

The URL ledger carries one row per known link: `<url_hash>⇥<prio>⇥<target_or_status>`, sorted by hash (reader.md §4). The intake marks an accepted job `PENDING` (priority 8). A settled fetch writes the pooled-object target (priority 4) or `TOMBSTONE:<reason>` (priority 9).

## Limits

- The quality gate marks pages with a paywall or a bot challenge as `NEEDS_BROWSER`. The gateway does not run a browser. Jobs in the `NEEDS_BROWSER` state wait with a machine-readable reason.
- The default HTTP transport uses the platform `fetch`. Set the `curl_bin` latch to drive Stage 1 through a curl-impersonate binary. The binary must not follow redirects itself, because the gateway owns the guarded hops.
- The gateway processes `kind: article`, `kind: book`, and `kind: catalog-search` jobs. A book download stores the EPUB file under `books/` and pre-extracts the chapters as Markdown under `doc/<url_hash>/`. A catalog search stores the rendered page under `opds/<url_hash>/`. An image download stores the dithered 1-bit Netpbm raster under `img/<url_hash>.pbm`. PNG images convert. JPEG and WebP fail with `unsupported-image` (no decoder yet).
- The Gemini fetch leg speaks `gemini://` over TLS with strict certificate verification. A self-signed capsule fails until TOFU trust storage lands. The Gemini protocol has no conditional fetch, so every capsule fetch transfers the body.
- The wallabag sync stores the content that the wallabag instance holds. It does not run the wallabag fetcher or the quality gate on that path. The sync deduplicates on the entry id and the content bytes, so a refetch that fills in content re-stores the entry.
- A GitHub `blob` URL stores the GitHub page with the article. Use the `raw.githubusercontent.com` URL to store only the article.
- Dead direct fetches (DNS/connection failure, HTTP 404/410) retry through the Wayback CDX API (reader.md §9.3 Stage 3). A snapshot miss closes the link as `TOMBSTONE`. The soft-404 redirect trigger is not detected yet.
- A successful page fetch opportunistically discovers `/.well-known/toc.opml` and `/.well-known/bonbon.json` once per host (reader.md §3.3). Outline includes resolve at cache-fill time, bounded at depth 4 and 64 fetch attempts. A host without the files gets a miss marker and is asked only once. The `urlSearch` and `urlMirrorOf` fields stay cached for the reader; the gateway does not register prefixes yet.
- The URL ledger is a prototype-grade whole-file rewrite per row. A production deployment can move it to an append-log with compaction.
- The batch codec and the delivery path are prototype grade. Set real capability tokens before you operate a mesh.

## Further reading

- `docs/reader.md` in the volvelle repository: the reader and fetch pipeline specification.
- `profiles/content-sync.md` in the rrcp repository: the delivery profile, retention classes, and the batch format.
- `AGENTS.md` in this repository: component rules and the provenance of the ported libraries.
