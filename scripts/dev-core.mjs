#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PROJECT_ROOT = process.cwd();
const BIN_PATH = path.join(
  PROJECT_ROOT,
  "target",
  "debug",
  process.platform === "win32" ? "cabinetd.exe" : "cabinetd",
);

const dataDir = process.env.CABINET_DATA_DIR?.trim()
  ? path.resolve(process.env.CABINET_DATA_DIR.trim())
  : path.join(PROJECT_ROOT, "data");
const port = process.env.CABINET_CORE_PORT?.trim() || "3002";

if (!fs.existsSync(BIN_PATH) || process.argv.includes("--rebuild")) {
  console.log("[core] Building cabinetd...");
  execFileSync("cargo", ["build", "-p", "cabinetd"], {
    cwd: PROJECT_ROOT,
    stdio: "inherit",
  });
}

console.log(`[core] Starting cabinetd on http://127.0.0.1:${port} (data: ${dataDir})`);
const child = spawn(BIN_PATH, [], {
  cwd: PROJECT_ROOT,
  env: {
    ...process.env,
    CABINET_DATA_DIR: dataDir,
    CABINET_CORE_PORT: port,
  },
  stdio: "inherit",
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (child.exitCode === null) child.kill(sig);
  });
}

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
