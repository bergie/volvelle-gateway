import assert from "node:assert/strict";
import { describe, it } from "node:test";
import noflo from "@noflo/noflo";

import {
  canonicalizeUrl,
  fnv1a64,
  getComponent,
} from "../components/NormalizeUrl.js";

/**
 * Waits for the next IP on a socket matching the predicate.
 *
 * @param {import("@noflo/noflo").internalSocket.InternalSocket} socket
 * @param {(ip: import("@noflo/noflo").IP) => boolean} predicate
 * @returns {Promise<import("@noflo/noflo").IP>}
 */
const waitUntil = (socket, predicate) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for IP"));
    }, 2000);
    /** @param {CustomEvent} event */
    const listener = (event) => {
      const ip = event.detail;
      if (predicate(ip)) {
        cleanup();
        resolve(ip);
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener("ip", listener);
    };
    socket.addEventListener("ip", listener);
  });

describe("fnv1a64", () => {
  it("matches the standard 64-bit FNV-1a test vectors", () => {
    assert.equal(fnv1a64(""), "cbf29ce484222325");
    assert.equal(fnv1a64("a"), "af63dc4c8601ec8c");
    assert.equal(fnv1a64("foobar"), "85944171f73967e8");
  });

  it("renders 16 lowercase hex characters", () => {
    assert.match(fnv1a64("https://example.com/"), /^[0-9a-f]{16}$/);
  });
});

describe("canonicalizeUrl", () => {
  it("lowercases scheme and host and strips the trailing slash", () => {
    assert.equal(
      canonicalizeUrl("HTTPS://Example.COM/Path/"),
      "https://example.com/Path",
    );
  });

  it("strips the fragment", () => {
    assert.equal(
      canonicalizeUrl("https://example.com/wiki/A#cite_note-1"),
      "https://example.com/wiki/A",
    );
  });

  it("strips tracking parameters and keeps the rest in order", () => {
    assert.equal(
      canonicalizeUrl(
        "https://example.com/post?utm_source=hn&id=42&fbclid=abc",
      ),
      "https://example.com/post?id=42",
    );
  });

  it("keeps the root path slash", () => {
    assert.equal(
      canonicalizeUrl("https://example.com/"),
      "https://example.com/",
    );
  });

  it("lowercases gemini hosts so spellings converge on one hash", () => {
    assert.equal(
      canonicalizeUrl("gemini://Example.COM/docs/guide.gmi"),
      "gemini://example.com/docs/guide.gmi",
    );
    assert.equal(
      fnv1a64(canonicalizeUrl("gemini://Example.COM/docs/guide.gmi")),
      fnv1a64(canonicalizeUrl("gemini://example.com/docs/guide.gmi")),
    );
  });
});

describe("NormalizeUrl component", () => {
  it("relays the message with url canonicalized and url_hash set", async () => {
    const c = getComponent();
    const inSocket = noflo.internalSocket.createSocket();
    const outSocket = noflo.internalSocket.createSocket();
    c.inPorts.in.attach(inSocket);
    c.outPorts.out.attach(outSocket);
    try {
      const done = waitUntil(outSocket, (ip) => ip.type === "data");
      inSocket.post(
        new noflo.IP("data", { errors: [], url: "HTTPS://Example.COM/Path/" }),
      );
      const ip = await done;
      assert.equal(ip.data.url, "https://example.com/Path");
      assert.equal(ip.data.url_hash, "950238c768c0d043");
      assert.deepEqual(ip.data.errors, []);
    } finally {
      await c.shutdown();
    }
  });

  it("appends the validation failure to msg.errors and relays", async () => {
    const c = getComponent();
    const inSocket = noflo.internalSocket.createSocket();
    const outSocket = noflo.internalSocket.createSocket();
    c.inPorts.in.attach(inSocket);
    c.outPorts.out.attach(outSocket);
    try {
      const done = waitUntil(outSocket, (ip) => ip.type === "data");
      inSocket.post(new noflo.IP("data", { errors: [], url: 42 }));
      const ip = await done;
      assert.equal(ip.data.errors.length, 1);
      assert.match(ip.data.errors[0].message, /url is not a string/);
    } finally {
      await c.shutdown();
    }
  });
});
