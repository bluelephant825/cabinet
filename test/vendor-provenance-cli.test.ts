import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

test("provenance --check is read-only with both default and explicit vendor selection", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-provenance-cli-"));
  try {
    const scripts = path.join(root, "scripts");
    const vendor = path.join(root, "vendor");
    await fs.mkdir(scripts);
    await fs.mkdir(vendor);
    await fs.copyFile("scripts/vendor-provenance.mjs", path.join(scripts, "vendor-provenance.mjs"));
    await fs.writeFile(path.join(scripts, "vendor-provenance.config.mjs"),
      'export const VENDORS={genoffice:{dir:"vendor",commit:"fixture",upstream:"fixture",cabinetOwned:new Set(),adapted:{}}};\n');
    const content = "Fixture bytes\n";
    await fs.writeFile(path.join(vendor, "fixture.txt"), content);
    const manifest = `${JSON.stringify({
      commit: "fixture",
      preservedMetadata: "must not regenerate",
      files: [{
        path: "fixture.txt", upstreamPath: "fixture.txt", adapted: false,
        sha256: crypto.createHash("sha256").update(content).digest("hex"),
        upstreamSha256: "b".repeat(64),
      }],
    }, null, 2)}\n`;
    const file = path.join(vendor, "PROVENANCE.json");
    await fs.writeFile(file, manifest);
    for (const args of [["--check"], ["--vendor", "genoffice", "--check"]]) {
      const result = await run(process.execPath, [path.join(scripts, "vendor-provenance.mjs"), ...args], { cwd: root });
      assert.match(result.stdout, /provenance ok/);
      assert.equal(await fs.readFile(file, "utf8"), manifest);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
