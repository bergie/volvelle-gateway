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

describe("lib/config.js route table", () => {
  it("parses route.<name> lines into routes", () => {
    const fs = new MemoryFs();
    fs.write(
      "gateway.conf",
      encoder.encode(
        "src=aabbaabbaabbaabbaabbaabbaabbaabb\ncap=tok\nroute.laptop=00110011001100110011001100110011\nroute.phone=00220022002200220022002200220022\n",
      ),
    );
    const config = readConfig(fs, {});
    assert.equal(config.deliverEnabled, true);
    assert.equal(config.routes.length, 2);
    assert.deepEqual(config.routes[0], {
      name: "laptop",
      dst: "00110011001100110011001100110011",
      cap: "",
    });
    assert.equal(config.routes[1].name, "phone");
    assert.equal(config.routes[1].dst, "00220022002200220022002200220022");
  });

  it("legacy dst becomes the default route", () => {
    const fs = new MemoryFs();
    fs.write(
      "gateway.conf",
      encoder.encode(
        "src=aabbaabbaabbaabbaabbaabbaabbaabb\ndst=00110011001100110011001100110011\ncap=tok\n",
      ),
    );
    const config = readConfig(fs, {});
    assert.equal(config.routes.length, 1);
    assert.equal(config.routes[0].name, "default");
    assert.equal(config.routes[0].dst, "00110011001100110011001100110011");
    assert.equal(config.dst, "00110011001100110011001100110011");
  });

  it("cap.<name> overrides the global cap per route", () => {
    const fs = new MemoryFs();
    fs.write(
      "gateway.conf",
      encoder.encode(
        "src=aabbaabbaabbaabbaabbaabbaabbaabb\ncap=tok\ncap.phone=phonetok\nroute.laptop=00110011001100110011001100110011\nroute.phone=00220022002200220022002200220022\n",
      ),
    );
    const config = readConfig(fs, {});
    assert.equal(config.routes[0].cap, "");
    assert.equal(config.routes[1].cap, "phonetok");
  });

  it("stays disabled with routes but no cap", () => {
    const fs = new MemoryFs();
    fs.write(
      "gateway.conf",
      encoder.encode("src=a\nroute.laptop=00110011001100110011001100110011\n"),
    );
    assert.equal(readConfig(fs, {}).deliverEnabled, false);
  });
});

describe("lib/config.js wallabag accounts", () => {
  it("parses wallabag.<name> fields into complete accounts", () => {
    const fs = new MemoryFs();
    fs.write(
      "gateway.conf",
      encoder.encode(
        "wallabag.main.url=https://wallabag.example.org\nwallabag.main.client_id=cid\nwallabag.main.client_secret=sec\nwallabag.main.username=reader\nwallabag.main.password=pass\n",
      ),
    );
    const config = readConfig(fs, {});
    assert.deepEqual(config.wallabag, [
      {
        name: "main",
        url: "https://wallabag.example.org",
        client_id: "cid",
        client_secret: "sec",
        username: "reader",
        password: "pass",
      },
    ]);
  });

  it("overrides wallabag fields from the environment", () => {
    const fs = new MemoryFs();
    fs.write(
      "gateway.conf",
      encoder.encode(
        "wallabag.main.url=https://wallabag.example.org\nwallabag.main.client_id=cid\nwallabag.main.client_secret=sec\nwallabag.main.username=reader\nwallabag.main.password=filepass\n",
      ),
    );
    const config = readConfig(fs, { WALLABAG_MAIN_PASSWORD: "envpass" });
    assert.equal(config.wallabag.length, 1);
    assert.equal(config.wallabag[0].password, "envpass");
  });

  it("drops incomplete accounts", () => {
    const fs = new MemoryFs();
    fs.write(
      "gateway.conf",
      encoder.encode(
        "wallabag.main.url=https://wallabag.example.org\nwallabag.main.client_id=cid\nwallabag.main.username=reader\n",
      ),
    );
    assert.deepEqual(readConfig(fs, {}).wallabag, []);
  });
});
