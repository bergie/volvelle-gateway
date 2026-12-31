/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * DeliverBatch — enqueues a content-sync batch into the gateway's RRCP
 * spool (profiles/content-sync.md §4.1 and §5, rrcp repository) using
 * the @reticulum/rrcp envelope codec and crash-safe spool: the batch
 * payload (the #! stream string coming down the wire from BuildBatch's
 * payload port) becomes a `cmd=content-sync` envelope, grade `G` — or
 * `W` (bulk, custody-flagged) above the 64 KiB bearer comfort — with
 * the profile's 30-day TTL.
 *
 * The `slot` and `rev` latches name the batch in the envelope args;
 * `src`/`dst`/`cap` are the Dacar-provisioned deployment configuration
 * (§6). The spool root is an absolute path (the @reticulum/rrcp Spool
 * manages its own tree under it); the gateway default nests it inside
 * the working root.
 */

// @ts-check
import { Component } from "@noflo/assembly";
import { Envelope, nodeFs as rrcpNodeFs, Spool } from "@reticulum/rrcp";

/** Bulk grade threshold in bytes (content-sync §5: default 64 KiB). */
export const BULK_THRESHOLD_BYTES = 64 * 1024;

/** content-sync TTL in seconds (content-sync §5: 30 days). */
export const CONTENT_SYNC_TTL_S = 30 * 24 * 3600;

/** The event envelope TTL cap (content-sync §5: expires_at capped at 7 days). */
export const EVENT_TTL_CAP_S = 7 * 24 * 3600;

/**
 * @param {{
 *   spoolRoot?: string,
 *   slot?: string,
 *   rev?: string,
 *   src?: string,
 *   dst?: string,
 *   cap?: string,
 *   now?: () => number,
 *   randomId?: () => string,
 * }} [env]
 * @returns {Component}
 */
export function createComponent(env = {}) {
  const spoolRoot = env.spoolRoot ?? "";
  const slotLatch = env.slot ?? "";
  const revLatch = env.rev ?? "0";
  const src = env.src ?? "";
  const dst = env.dst ?? "";
  const cap = env.cap ?? "";
  const now = env.now ?? (() => Math.floor(Date.now() / 1000));
  const randomId =
    env.randomId ?? (() => crypto.randomUUID().replaceAll("-", "").slice(0, 8));

  class DeliverBatch extends Component {
    constructor() {
      super({
        description:
          "Enqueue a content-sync batch into the RRCP spool (content-sync §4.1, §5)",
        icon: "send",
        inPorts: {
          in: {
            datatype: "all",
            description:
              "The batch stream string from BuildBatch's payload port",
            required: true,
          },
          slot: {
            datatype: "string",
            control: true,
            description: "Slot name for the envelope args (latched)",
          },
          rev: {
            datatype: "string",
            control: true,
            description: "Slot revision for the envelope args (latched)",
          },
          dst: {
            datatype: "string",
            control: true,
            description:
              "Destination node hash for this delivery (overrides the latch; the route table)",
          },
          cap: {
            datatype: "string",
            control: true,
            description:
              "Capability token for this delivery (overrides the latch; per-route caps)",
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description: "Message with `job` (the spool path) and `grade` set",
          },
          error: {
            datatype: "array",
            description: "Standard error envelope [code, source, message]",
          },
        },
      });
    }

    /**
     * @param {{ hasData(port: string): boolean, getData(port: string): any }} input
     * @param {{ done(): void, sendDone(map?: Record<string, unknown>): void }} output
     */
    async processMessage(input, output) {
      if (!input.hasData("in")) return;
      const msg = input.getData("in");
      const payload =
        typeof msg === "string"
          ? msg
          : typeof msg?.payload === "string"
            ? msg.payload
            : "";
      if (!payload) {
        output.sendDone({
          error: [2, "sync/DeliverBatch", "message carries no payload"],
        });
        return;
      }
      if (!spoolRoot) {
        output.sendDone({
          error: [2, "sync/DeliverBatch", "spoolRoot must be configured"],
        });
        return;
      }
      // The route-table ports override the latches: the daemon attaches
      // per-route dst/cap sockets when delivering to N destinations
      const effectiveDst = input.hasData("dst")
        ? String(input.getData("dst")) || dst
        : dst;
      const effectiveCap = input.hasData("cap")
        ? String(input.getData("cap")) || cap
        : cap;
      for (const [name, value] of [
        ["src", src],
        ["dst", effectiveDst],
        ["cap", effectiveCap],
      ]) {
        if (!value) {
          output.sendDone({
            error: [
              2,
              "sync/DeliverBatch",
              `${name} must be configured (Dacar-provisioned per content-sync §6)`,
            ],
          });
          return;
        }
      }
      const slot = input.hasData("slot")
        ? String(input.getData("slot")) || slotLatch
        : slotLatch;
      const rev = input.hasData("rev")
        ? String(input.getData("rev")) || revLatch
        : revLatch;
      // The batch is self-describing: the first slot block header
      // carries name= and rev= (plus severity= on event slots). Latches
      // are the fallback. The /m flag anchors the header line, not the
      // whole payload.
      const header =
        /^#! slot \d+ name=(\S+) rev=(\d+)(?: severity=(\S+))? sha256=[0-9a-f]{64}$/m.exec(
          payload,
        );
      const batchSlot = header?.[1] || slot;
      const batchRev = header?.[2] || rev;
      const severity = header?.[3] ?? "";
      const bytes = new TextEncoder().encode(payload);
      // Grade ladder (content-sync §5): hazard events ride flash (0)
      // on orange/red severity and priority (A) otherwise; ordinary
      // batches ride G, crossing the bulk threshold with custody
      const isEvents = batchSlot.startsWith("events-");
      const grade = isEvents
        ? severity === "red" || severity === "orange"
          ? "0"
          : "A"
        : bytes.length > BULK_THRESHOLD_BYTES
          ? "W"
          : "G";
      // Event envelopes expire with their records (§5: ttl matches
      // expires_at, capped at 7 days); other batches ride 30 days
      let ttl = CONTENT_SYNC_TTL_S;
      if (isEvents) {
        const expires = [
          ...payload.matchAll(/^#! event \d+ id=\S+ expires_at=(\d+)/gm),
        ].map((match) => Number(match[1]));
        ttl =
          expires.length > 0
            ? Math.min(
                EVENT_TTL_CAP_S,
                Math.max(3600, Math.max(...expires) - now()),
              )
            : EVENT_TTL_CAP_S;
      }
      const envelope = new Envelope(
        {
          v: "1",
          id: randomId(),
          grade,
          src,
          dst: effectiveDst,
          created: String(now()),
          ttl: String(ttl),
          ...(grade === "W" ? { flags: "custody" } : {}),
          cmd: "content-sync",
          args: `slot=${batchSlot} rev=${batchRev}`,
          cap: effectiveCap,
        },
        bytes,
      );
      try {
        const spool = new Spool(spoolRoot, rrcpNodeFs);
        try {
          const path = await spool.enqueue(envelope);
          output.sendDone({
            out: {
              job: path,
              grade,
              slot: batchSlot,
              rev: batchRev,
              payload_bytes: bytes.length,
            },
          });
        } catch (err) {
          output.sendDone({
            error: [
              1,
              "sync/DeliverBatch",
              err instanceof Error ? err.message : String(err),
            ],
          });
        }
      } catch (err) {
        output.sendDone({
          error: [
            1,
            "sync/DeliverBatch",
            err instanceof Error ? err.message : String(err),
          ],
        });
      }
    }
  }

  return new DeliverBatch();
}

/**
 * @returns {Component}
 */
export function getComponent() {
  return createComponent();
}
