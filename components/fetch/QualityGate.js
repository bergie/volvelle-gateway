/**
 * volvelle-gateway - Volvelle content gateway pipeline
 * SPDX-License-Identifier: EUPL-1.2
 *
 * QualityGate — the direct-fetch quality gate (docs/reader.md §9.3.1):
 * never store a broken result. The gate is biased toward escalation —
 * escalating a readable page costs one redundant browser fetch, while
 * storing junk costs the user's trust.
 *
 * Checked in order, first match wins:
 * 1. Transport signals: HTTP 401/403 (login), 429 (rate-limit).
 * 2. Challenge fingerprints on raw bytes: Cloudflare interstitials,
 *    Anubis proof-of-work, bot-manager/captcha bootstraps (challenge).
 * 3. Metered paywall shells: paywall markers under the prose floor
 *    (paywall).
 * 4. Content sanity: prose under the 250-word floor while script bytes
 *    dominate (paywall).
 * 5. Consent-only shells: consent scaffolding under the prose floor
 *    (paywall — the reason vocabulary is challenge|paywall|login|
 *    rate-limit).
 *
 * A `text/markdown` body skips the HTML checks (lossless path, §3.3),
 * as does a 304 re-verification. Failures set `msg.gate` to
 * "needs-browser" with a `msg.gate_reason`; the message still relays.
 *
 * Checks 3-5 are the no-DOM approximation: prose words count from
 * tag-stripped text, without Readability extraction (reader.md §9.3
 * Stage 2's job).
 */

// @ts-check
import { Component } from "@noflo/assembly";

/** Challenge fingerprints, matched on lowercased raw bytes. */
const CHALLENGE_MARKERS = [
  "just a moment",
  "challenges.cloudflare.com",
  "cf-chl-",
  "anubis",
  "perimeterx",
  "datadome",
  "kasada",
  "geetest",
  "hcaptcha",
  "recaptcha",
];

/** Metered paywall markers (docs/reader.md §9.3.1 check 3). */
const PAYWALL_MARKERS = [
  "subscribe to continue",
  "create a free account to keep reading",
  "data-paywall",
  "amp-access",
  "metered",
];

/** Consent-only shell markers (docs/reader.md §9.3.1 check 5). */
const CONSENT_MARKERS = ["gdpr", "onetrust", "cookie consent"];

/** Prose floor in words (docs/reader.md §9.3.1). */
const PROSE_FLOOR = 250;

/**
 * Count prose words in an HTML body: scripts and styles stripped, then
 * tags stripped, then letter/number runs counted.
 *
 * @param {string} html
 * @returns {number}
 */
function proseWords(html) {
  const stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ");
  return (stripped.match(/[\p{L}\p{N}]+/gu) ?? []).length;
}

/**
 * Byte volume of inline and referenced script material.
 *
 * @param {string} html
 * @returns {number}
 */
function scriptBytes(html) {
  let total = 0;
  for (const match of html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi)) {
    total += match[0].length;
  }
  return total;
}

/**
 * @returns {Component}
 */
export function getComponent() {
  class QualityGate extends Component {
    constructor() {
      super({
        description:
          "Direct-fetch quality gate: challenge fingerprints, paywall shells, content sanity (reader.md §9.3.1)",
        icon: "check-circle",
        inPorts: {
          in: {
            datatype: "object",
            description: "Assembly message carrying the fetch response",
            required: true,
          },
        },
        outPorts: {
          out: {
            datatype: "object",
            description:
              "Message with `gate` set to pass|needs-browser|failed and `gate_reason`",
          },
        },
      });
    }

    /**
     * @param {import("@noflo/assembly").AssemblyMessage} msg
     * @param {{ sendDone(map?: Record<string, unknown>): void }} output
     */
    relay(msg, output) {
      // A 304 re-verification carries nothing to inspect
      if (msg.not_modified) {
        msg.gate = "pass";
        output.sendDone(msg);
        return;
      }
      const status = /** @type {number} */ (msg.status);
      if (status === 401 || status === 403) {
        msg.gate = "needs-browser";
        msg.gate_reason = "login";
        output.sendDone(msg);
        return;
      }
      if (status === 429) {
        msg.gate = "needs-browser";
        msg.gate_reason = "rate-limit";
        output.sendDone(msg);
        return;
      }
      if (status < 200 || status >= 300) {
        msg.gate = "failed";
        msg.gate_reason = `HTTP ${status}`;
        output.sendDone(msg);
        return;
      }
      // The lossless Markdown, Gemtext, and site-outline paths skip the
      // HTML checks (§3.3, §9.3)
      if (
        msg.body_kind === "markdown" ||
        msg.body_kind === "gemtext" ||
        msg.body_kind === "opml"
      ) {
        msg.gate = "pass";
        output.sendDone(msg);
        return;
      }
      const body = typeof msg.body === "string" ? msg.body : "";
      const lower = body.toLowerCase();
      if (CHALLENGE_MARKERS.some((marker) => lower.includes(marker))) {
        msg.gate = "needs-browser";
        msg.gate_reason = "challenge";
        output.sendDone(msg);
        return;
      }
      if (msg.body_kind === "html") {
        const words = proseWords(body);
        if (words < PROSE_FLOOR) {
          if (PAYWALL_MARKERS.some((marker) => lower.includes(marker))) {
            msg.gate = "needs-browser";
            msg.gate_reason = "paywall";
            output.sendDone(msg);
            return;
          }
          if (scriptBytes(body) > body.length / 2) {
            msg.gate = "needs-browser";
            msg.gate_reason = "paywall";
            output.sendDone(msg);
            return;
          }
          if (CONSENT_MARKERS.some((marker) => lower.includes(marker))) {
            msg.gate = "needs-browser";
            msg.gate_reason = "paywall";
            output.sendDone(msg);
            return;
          }
        }
      }
      msg.gate = "pass";
      output.sendDone(msg);
    }
  }

  return new QualityGate();
}

/**
 * Factory alias matching the env-injectable components' shape.
 *
 * @returns {Component}
 */
export function createComponent() {
  return getComponent();
}
