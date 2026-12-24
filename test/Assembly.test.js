import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asAssembly } from "@noflo/assembly";
import { createNodeModulesRegistry } from "@noflo/loader-node";
import noflo from "@noflo/noflo";

const baseDir = new URL("../", import.meta.url).pathname;

describe("gateway assembly wiring", () => {
  it("discovers the local component through loader-node", async () => {
    const registry = await createNodeModulesRegistry(baseDir, {});
    const loader = new noflo.ComponentLoader({ registry });
    const instance = await loader.load("volvelle-gateway/NormalizeUrl");
    assert.ok(instance, "local component loads");
    assert.ok(instance.inPorts.ports.in);
    assert.ok(instance.outPorts.ports.out);
  });

  it("discovers @noflo/core and @noflo/assembly-utils from node_modules", async () => {
    const registry = await createNodeModulesRegistry(baseDir, {});
    const loader = new noflo.ComponentLoader({ registry });
    const repeat = await loader.load("core/Repeat");
    assert.ok(repeat, "core/Repeat loads");
    const fork = await loader.load("assembly-utils/Fork");
    assert.ok(fork, "assembly-utils/Fork loads");
  });

  it("wraps a @noflo/core component with asAssembly and runs a message through", async () => {
    const registry = await createNodeModulesRegistry(baseDir, {});
    const loader = new noflo.ComponentLoader({ registry });
    const inner = await loader.load("core/Repeat");
    const graph = asAssembly(inner, {
      target: "core/Repeat",
      mapping: { in: { in: "url" }, out: { out: "url" } },
    });
    loader.registerComponent("gateway", "WrappedRepeat", graph);
    const wrapped = await loader.load("gateway/WrappedRepeat");
    assert.equal(wrapped.isSubgraph(), true);

    const out = new noflo.internalSocket.InternalSocket();
    wrapped.outPorts.ports.out.attach(out);
    const msg = new noflo.internalSocket.InternalSocket();
    wrapped.inPorts.ports.msg.attach(msg);

    /** @type {Promise<import("@noflo/noflo").IP>} */
    const received = new Promise((resolve) => {
      out.addEventListener(
        "ip",
        /** @param {CustomEvent} event */ (event) =>
          resolve(/** @type {import("@noflo/noflo").IP} */ (event.detail)),
      );
    });
    await wrapped.start();
    msg.post(
      new noflo.IP("data", { errors: [], url: "https://example.com/Path" }),
    );
    const ip = await received;
    assert.deepEqual(ip.data.errors, []);
    assert.equal(ip.data.url, "https://example.com/Path");
  });
});
