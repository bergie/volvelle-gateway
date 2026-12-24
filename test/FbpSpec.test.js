import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileSpecFiles } from "@noflo/fbp-spec-runner/compiler";

// Run the fbp-spec `.rec` datasheets in-process so they join this same
// `node --test` TAP run. The compiler module is used directly: the CLI
// entry cannot be imported (its registration branch is gated on being
// invoked as a script, which never holds inside the test runner).
const baseDir = fileURLToPath(new URL("../", import.meta.url));
const specDir = join(baseDir, "spec");
const files = (await readdir(specDir))
  .filter((name) => /\.(rec|json)$/.test(name))
  .map((name) => join(specDir, name));

if (files.length > 0) {
  await compileSpecFiles(files, { baseDir });
}
