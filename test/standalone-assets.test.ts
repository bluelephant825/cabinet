import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";

import { relocateStandaloneLinks } from "../scripts/relocate-standalone-links.mjs";

const run = promisify(execFile);
const script = path.resolve("scripts/copy-standalone-assets.mjs");

test("traced module aliases resolve from the relocated bundle rather than the build machine", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-module-relocate-"));
  try {
    const original = path.join(root, "original");
    const copied = path.join(root, "copied");
    const modules = path.join(original, "node_modules");
    const trace = path.join(original, ".next", "node_modules");
    await fs.mkdir(path.join(modules, "fixture-module"), { recursive: true });
    await fs.mkdir(trace, { recursive: true });
    await fs.writeFile(path.join(modules, "fixture-module", "index.js"), "module.exports = 'relocated';");
    await fs.symlink(path.join(modules, "fixture-module"), path.join(trace, "fixture-module-0123456789abcdef"));
    await fs.symlink(path.join(modules, "removed-module"), path.join(trace, "removed-module-0123456789abcdef"));
    await relocateStandaloneLinks(original);
    await fs.cp(original, copied, { recursive: true, verbatimSymlinks: true });
    await fs.rm(original, { recursive: true });
    const require = createRequire(path.join(copied, ".next", "server.js"));
    assert.equal(require("fixture-module-0123456789abcdef"), "relocated");
    assert.equal(path.isAbsolute(await fs.readlink(path.join(copied, ".next", "node_modules", "fixture-module-0123456789abcdef"))), false);
    await assert.rejects(fs.lstat(path.join(copied, ".next", "node_modules", "removed-module-0123456789abcdef")));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

for (const nestedEntry of [false, true]) {
  test(`standalone assets follow the flat entry point, not a stale nested directory (${nestedEntry})`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-static-stage-"));
    try {
      const standalone = path.join(root, ".next", "standalone");
      const nested = path.join(standalone, path.basename(root));
      await fs.mkdir(nested, { recursive: true });
      await fs.mkdir(path.join(root, ".next", "static"), { recursive: true });
      await fs.writeFile(path.join(root, "package.json"), "{}");
      await fs.writeFile(path.join(standalone, "server.js"), "");
      if (nestedEntry) await fs.writeFile(path.join(nested, "server.js"), "");
      await fs.writeFile(path.join(root, ".next", "static", "current.js"), "current build");
      await run(process.execPath, [script], { cwd: root });
      assert.equal(
        await fs.readFile(path.join(standalone, ".next", "static", "current.js"), "utf8"),
        "current build",
      );
      await assert.rejects(fs.stat(path.join(nested, ".next", "static", "current.js")));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}
