import assert from "node:assert/strict";
import noflo from "@noflo/noflo";

import { MemoryFs } from "../lib/fs-port.js";

export { MemoryFs };

/**
 * A test-side assembly message: free-form fields with the error
 * accumulator.
 *
 * @typedef {{ errors: Error[], [key: string]: any }} TestMsg
 */

/**
 * Attach sockets to every inport and outport, collecting outgoing data
 * IPs per outport name.
 *
 * @param {import("@noflo/noflo").Component} instance
 * @returns {{ received: Record<string, import("@noflo/noflo").IP[]>, inSockets: Record<string, import("@noflo/noflo").internalSocket.InternalSocket> }}
 */
export function monitor(instance) {
  /** @type {Record<string, import("@noflo/noflo").IP[]>} */
  const received = {};
  /** @type {Record<string, import("@noflo/noflo").internalSocket.InternalSocket>} */
  const inSockets = {};
  for (const [name, port] of Object.entries(instance.inPorts.ports)) {
    const socket = noflo.internalSocket.createSocket();
    port.attach(socket);
    inSockets[name] = socket;
  }
  for (const [name, port] of Object.entries(instance.outPorts.ports)) {
    received[name] = [];
    const socket = noflo.internalSocket.createSocket();
    port.attach(socket);
    socket.addEventListener(
      "ip",
      /** @param {CustomEvent} event */ (event) => {
        const ip = /** @type {import("@noflo/noflo").IP} */ (event.detail);
        if (ip.type === "data") {
          received[name].push(ip);
        }
      },
    );
  }
  return { received, inSockets };
}

/**
 * Wait for the current activation to settle, mirroring the vendored
 * runner: one macrotask, then the deactivation, then one more macrotask
 * for async delivery stragglers.
 *
 * @param {import("@noflo/noflo").Component} instance
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
export async function settle(instance, timeoutMs = 2000) {
  /** @type {Promise<void>} */
  const tick = new Promise((resolve) => setImmediate(() => resolve()));
  await tick;
  if (instance.load > 0) {
    /** @type {Promise<void>} */
    const deactivated = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        instance.removeEventListener("deactivate", onDeactivate);
        reject(
          new Error(`case stalled: no deactivation within ${timeoutMs}ms`),
        );
      }, timeoutMs);
      const onDeactivate = () => {
        clearTimeout(timer);
        resolve();
      };
      instance.addEventListener("deactivate", onDeactivate);
    });
    await deactivated;
  }
  /** @type {Promise<void>} */
  const stragglers = new Promise((resolve) => setImmediate(() => resolve()));
  await stragglers;
}

/**
 * Drive one activation: post all inputs as one step (null is a Bang),
 * settle, and return the data IPs received per outport.
 *
 * @param {import("@noflo/noflo").Component} instance
 * @param {Record<string, unknown>} inputs
 * @returns {Promise<Record<string, import("@noflo/noflo").IP[]>>}
 */
export async function drive(instance, inputs) {
  const { received, inSockets } = monitor(instance);
  for (const [name, value] of Object.entries(inputs)) {
    inSockets[name].post(new noflo.IP("data", value));
  }
  await settle(instance);
  return received;
}

/**
 * Assert a received error IP is the standard 3-element envelope with the
 * given code and source.
 *
 * @param {import("@noflo/noflo").IP} ip
 * @param {number} code
 * @param {string} source
 * @returns {void}
 */
export function assertEnvelope(ip, code, source) {
  assert.ok(
    Array.isArray(ip.data),
    `expected an error envelope, got ${JSON.stringify(ip.data)}`,
  );
  assert.equal(ip.data[0], code);
  assert.equal(ip.data[1], source);
  assert.equal(typeof ip.data[2], "string");
}
