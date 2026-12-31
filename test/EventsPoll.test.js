// Unit tests for the events poller line (docs/reader.md §9.5): the
// PollEvents component, the events-<slug> batch blocks, and the
// delivery grade ladder (content-sync §4.1 event blocks, §5 grades).
//
// @ts-check
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse as parseEnvelope } from "@reticulum/rrcp";
import { createComponent as createPollEvents } from "../components/fetch/PollEvents.js";
import { createComponent as createBuildBatch } from "../components/sync/BuildBatch.js";
import { createComponent as createDeliver } from "../components/sync/DeliverBatch.js";
import { serializeBatch } from "../lib/batch.js";
import { parseNdbLines } from "../lib/ndb.js";
import { MemoryFs } from "./helpers.js";

const NOW = Math.floor(Date.parse("2026-12-31T00:00:00Z") / 1000);

const GDACS_RSS = `<rss version="2.0" xmlns:gdacs="http://www.gdacs.org">
<channel><title>GDACS</title>
<item>
  <title>Red alert for earthquake X</title>
  <link>https://www.gdacs.org/report.aspx?eq=12345</link>
  <guid>GDACS/EQ/1234567/1</guid>
  <pubDate>Tue, 30 Dec 2026 10:00:00 GMT</pubDate>
  <gdacs:eventtype>EQ</gdacs:eventtype>
  <gdacs:eventid>1234567</gdacs:eventid>
  <gdacs:alertlevel>Red</gdacs:alertlevel>
  <gdacs:todate>Tue, 06 Jan 2027 10:00:00 GMT</gdacs:todate>
  <description><![CDATA[alert level: Red, magnitude 6.4]]></description>
</item>
<item>
  <title>Orange flood watch</title>
  <link>https://www.gdacs.org/report.aspx?fl=99</link>
  <guid>gdacs-fl-99</guid>
  <pubDate>Mon, 29 Dec 2026 08:00:00 GMT</pubDate>
  <description><![CDATA[Alert level: Orange flooding expected]]></description>
</item>
</channel></rss>`;

/**
 * Relay a message through a relay-hook component.
 *
 * @param {any} component
 * @param {Record<string, any>} msg
 * @returns {Promise<Record<string, any>>}
 */
async function relay(component, msg) {
  await component.relay(msg, {
    /** @param {Record<string, unknown>} map */
    sendDone(map) {
      Object.assign(msg, map ?? {});
    },
  });
  return msg;
}

describe("fetch/PollEvents", () => {
  it("reduces GDACS items into an events slot with severity and expiry caps", async () => {
    const fs = new MemoryFs();
    const poll = createPollEvents({
      fs,
      transport: async () => ({ status: 200, headers: {}, body: GDACS_RSS }),
      lookup: async () => ["93.184.216.34"],
      now: () => NOW,
    });
    const msg = await relay(poll, {
      errors: [],
      feed: "https://www.gdacs.org/xml/rss.xml",
      slug: "gdacs",
      title: "GDACS",
    });
    assert.equal(msg.poll, "ok");
    assert.equal(msg.event_count, 2);
    assert.equal(msg.severity, "red");
    const slot = parseNdbLines(
      new TextDecoder().decode(
        /** @type {Uint8Array} */ (fs.read("slots/events-gdacs.ndb")),
      ),
      "test",
    );
    assert.ok(slot.ok);
    assert.equal(slot.value[0].slot, "events-gdacs");
    assert.equal(slot.value[0].severity, "red");
    assert.equal(slot.value[0].rev, "1");
    // identity from the gdacs event type + id
    assert.equal(slot.value[1].event_id, "eq-1234567");
    assert.equal(slot.value[1].severity, "red");
    // expires_at follows gdacs:todate, capped at 7 days
    const toDate = Math.floor(Date.parse("2027-01-06T10:00:00Z") / 1000);
    assert.equal(
      slot.value[1].expires_at,
      String(Math.min(toDate, NOW + 7 * 24 * 3600)),
    );
    // the orange item falls back to the description alert level
    assert.equal(slot.value[2].event_id, "gdacs-fl-99");
    assert.equal(slot.value[2].severity, "orange");
    const pub = Math.floor(Date.parse("2026-12-29T08:00:00Z") / 1000);
    assert.equal(
      slot.value[2].expires_at,
      String(Math.min(pub + 7 * 24 * 3600, NOW + 7 * 24 * 3600)),
    );
  });

  it("keeps the revision when the rebuild changes nothing", async () => {
    const fs = new MemoryFs();
    const transport = async () => ({
      status: 200,
      headers: {},
      body: GDACS_RSS,
    });
    const poll = createPollEvents({
      fs,
      transport,
      lookup: async () => ["93.184.216.34"],
      now: () => NOW,
    });
    const first = await relay(poll, {
      errors: [],
      feed: "https://www.gdacs.org/xml/rss.xml",
      slug: "gdacs",
    });
    assert.equal(first.poll, "ok");
    const second = await relay(poll, {
      errors: [],
      feed: "https://www.gdacs.org/xml/rss.xml",
      slug: "gdacs",
    });
    assert.equal(second.poll, "unchanged");
    assert.equal(second.rev, 1);
  });

  it("refuses a source that resolves into a private range", async () => {
    const fs = new MemoryFs();
    const poll = createPollEvents({
      fs,
      transport: async () => ({ status: 200, headers: {}, body: GDACS_RSS }),
      lookup: async () => ["127.0.0.1"],
      now: () => NOW,
    });
    const msg = await relay(poll, {
      errors: [],
      feed: "https://internal.example/rss.xml",
      slug: "internal",
    });
    assert.equal(msg.errors.length, 1);
    assert.match(msg.errors[0].message, /url-unsafe/);
    assert.equal(fs.read("slots/events-internal.ndb"), null);
  });
});

describe("sync/BuildBatch event blocks", () => {
  it("builds an events batch with severity and event blocks", async () => {
    const fs = new MemoryFs();
    fs.write(
      "slots/events-gdacs.ndb",
      new TextEncoder().encode(
        "slot=events-gdacs rev=4 severity=red updated=1798680000\n" +
          "event_id=eq-1234567 severity=red title=Red%20alert published=1798680000 expires_at=1799284800\n",
      ),
    );
    const build = createBuildBatch({ fs });
    /** @type {Record<string, any>} */
    let sent = {};
    await build.processMessage(
      {
        hasData: (/** @type {string} */ port) =>
          port === "build" || port === "slot",
        getData: (/** @type {string} */ port) =>
          port === "slot" ? "events-gdacs" : null,
      },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = map ?? {};
        },
      },
    );
    const payload = /** @type {string} */ (sent.payload);
    assert.match(
      payload,
      /name=events-gdacs rev=4 severity=red sha256=[0-9a-f]{64}/,
    );
    assert.match(
      payload,
      /#! event \d+ id=eq-1234567 expires_at=1799284800 sha256=[0-9a-f]{64}/,
    );
    assert.match(payload, /event_id=eq-1234567/);
  });
});

describe("sync/DeliverBatch event grades", () => {
  const decoder = new TextDecoder();

  /**
   * Deliver one events batch and return { sent, envelope }.
   *
   * @param {string} severity
   * @param {number} expiresAt
   * @returns {Promise<{ sent: Record<string, any>, envelope: any }>}
   */
  async function deliverEvents(severity, expiresAt) {
    const spoolRoot = mkdtempSync(join(tmpdir(), "gateway-events-"));
    const slotRow = `slot=events-gdacs rev=7 severity=${severity}`;
    const eventRow = `event_id=eq-1 severity=${severity} expires_at=${expiresAt}`;
    const batch = serializeBatch(
      {
        blocks: [
          {
            kind: "slot",
            args: { name: "events-gdacs", rev: "7", severity },
            bytes: new TextEncoder().encode(`${slotRow}\n`),
          },
          {
            kind: "event",
            args: { id: "eq-1", expires_at: String(expiresAt) },
            bytes: new TextEncoder().encode(`${eventRow}\n`),
          },
        ],
        refs: [],
      },
      "test",
    );
    assert.ok(batch.ok);
    const component = createDeliver({
      spoolRoot,
      src: "a".repeat(32),
      dst: "b".repeat(32),
      cap: "test-cap-token",
      now: () => NOW,
    });
    /** @type {Record<string, any>} */
    let sent = {};
    await component.processMessage(
      {
        hasData: (/** @type {string} */ port) => port === "in",
        getData: (/** @type {string} */ port) =>
          port === "in" ? batch.value : undefined,
      },
      {
        done() {},
        /** @param {Record<string, unknown>} map */
        sendDone(map) {
          sent = map ?? {};
        },
      },
    );
    const { readFileSync } = await import("node:fs");
    const envelope = parseEnvelope(
      readFileSync(/** @type {string} */ (sent.out?.job)),
    );
    rmSync(spoolRoot, { recursive: true, force: true });
    return { sent, envelope };
  }

  it("rides the flash grade on red severity with the expires-capped ttl", async () => {
    const { sent, envelope } = await deliverEvents("red", NOW + 2 * 24 * 3600);
    assert.equal(sent.out?.grade, "0");
    assert.equal(envelope.grade, "0");
    assert.equal(envelope.fields.ttl, String(2 * 24 * 3600));
    assert.match(decoder.decode(envelope.payload), /event_id=eq-1/);
  });

  it("rides the priority grade on green severity and caps the ttl", async () => {
    const { sent, envelope } = await deliverEvents(
      "green",
      NOW + 30 * 24 * 3600,
    );
    assert.equal(sent.out?.grade, "A");
    assert.equal(envelope.grade, "A");
    // expires_at 30 days out caps at the 7-day event ttl (content-sync §5)
    assert.equal(envelope.fields.ttl, String(7 * 24 * 3600));
  });
});
