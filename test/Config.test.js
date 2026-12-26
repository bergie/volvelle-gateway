// Unit tests for the gateway deployment configuration loader.
//
// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readConfig } from "../lib/config.js";
import { MemoryFs } from "./helpers.js";

const encoder = new TextEncoder();

describe("lib/config.js", () => {
  it("reads gateway.conf from the working root", () => {
    const fs = new MemoryFs();
    fs.write(
      "gateway.conf",
      encoder.encode(
        "src=aabbaabbaabbaabbaabbaabbaabbaabb\ndst=00110011001100110011001100110011\ncap=tok\nspool_root=/srv/spool\n",
      ),
    );
    const config = readConfig(fs, {});
    assert.equal(config.src, "aabbaabbaabbaabbaabbaabbaabbaabb");
    assert.equal(config.dst, "00110011001100110011001100110011");
    assert.equal(config.cap, "tok");
    assert.equal(config.spoolRoot, "/srv/spool");
    assert.equal(config.deliverEnabled, true);
  });

  it("environment variables override the file", () => {
    const fs = new MemoryFs();
    fs.write(
      "gateway.conf",
      encoder.encode(
        "src=filesrc\ndst=filedst\ncap=filecap\nspool_root=/file\n",
      ),
    );
    const config = readConfig(fs, {
      GATEWAY_SRC: "envsrc",
      GATEWAY_SPOOL_ROOT: "/env",
    });
    assert.equal(config.src, "envsrc");
    assert.equal(config.dst, "filedst");
    assert.equal(config.cap, "filecap");
    assert.equal(config.spoolRoot, "/env");
    assert.equal(config.deliverEnabled, true);
  });

  it("stays disabled with missing latches", () => {
    assert.equal(readConfig(new MemoryFs(), {}).deliverEnabled, false);
    const fs = new MemoryFs();
    fs.write("gateway.conf", encoder.encode("src=a\ndst=b\n"));
    assert.equal(readConfig(fs, {}).deliverEnabled, false);
  });

  it("defaults the spool root from the caller's working root", () => {
    const fs = new MemoryFs();
    fs.write("gateway.conf", encoder.encode("src=a\ndst=b\ncap=c\n"));
    const config = readConfig(fs, {}, "/working/root/rrcp-spool");
    assert.equal(config.spoolRoot, "/working/root/rrcp-spool");
    assert.equal(config.deliverEnabled, true);
  });
});
