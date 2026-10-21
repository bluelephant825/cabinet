import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runDocumentCommand, findExecutable } from "../server/documents/command-runner";
import { DocumentError } from "../src/lib/documents/errors";

const NODE = process.execPath;

test("captures stdout and stderr without a shell", async () => {
  const res = await runDocumentCommand(NODE, [
    "-e",
    "process.stdout.write('out');process.stderr.write('err')",
  ]);
  assert.equal(res.stdout, "out");
  assert.equal(res.stderr, "err");
});

test("arguments are not interpreted by a shell", async () => {
  const marker = path.join(os.tmpdir(), `cabinet-cr-${process.pid}.touch`);
  try { fs.rmSync(marker, { force: true }); } catch { /* absent */ }
  await assert.rejects(
    runDocumentCommand(NODE, ["-e", `console.log('x') && touch ${JSON.stringify(marker)}`]),
    DocumentError,
  );
  assert.equal(fs.existsSync(marker), false, "shell metachars must not execute");
});

test("timeout SIGKILLs the child and rejects without waiting for close", async () => {
  const started = Date.now();
  await assert.rejects(
    runDocumentCommand(NODE, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 200 }),
    /timed out/,
  );
  assert.ok(Date.now() - started < 5000, "timeout must not wait for grandchildren");
});

test("a grandchild holding the pipes open does not delay the timeout rejection", async () => {
  const pidFile = path.join(os.tmpdir(), `cabinet-cr-${process.pid}.pid`);
  fs.rmSync(pidFile, { force: true });
  const script = [
    `const fs=require('fs');const c=require('child_process').spawn(`,
    `process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});`,
    `fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));`,
    "setInterval(()=>{},1000)",
  ].join("");
  try {
    const started = Date.now();
    await assert.rejects(runDocumentCommand(NODE, ["-e", script], { timeoutMs: 300 }));
    assert.ok(Date.now() - started < 5000, "held-open stdio must not block the rejection");
  } finally {
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (pid > 0) process.kill(pid, "SIGKILL");
    } catch {
      /* grandchild may already be gone */
    }
    fs.rmSync(pidFile, { force: true });
  }
});

test("output beyond the cap SIGKILLs the child and rejects", async () => {
  await assert.rejects(
    runDocumentCommand(
      NODE,
      ["-e", "process.stdout.write('x'.repeat(4 * 1024 * 1024))"],
      { maxOutputBytes: 64 * 1024 },
    ),
    /output exceeded the limit/,
  );
});

test("abort signal kills the child and rejects as cancelled", async () => {
  const controller = new AbortController();
  const pending = runDocumentCommand(NODE, ["-e", "setInterval(() => {}, 1000)"], {
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending, /Cancelled/);
});

test("errors are sanitized and do not leak host paths", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-cr-"));
  try {
    await assert.rejects(
      runDocumentCommand(NODE, ["-e", `process.stderr.write(${JSON.stringify(cwd)});process.exit(2)`], { cwd }),
      (err: unknown) => {
        assert.ok(err instanceof DocumentError);
        assert.doesNotMatch(err.message, new RegExp(cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        assert.match(err.message, /<path>/);
        return true;
      },
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("nonexistent executable rejects with a generic error", async () => {
  await assert.rejects(
    runDocumentCommand("/nonexistent/cabinet-missing-bin", []),
    /Could not start/,
  );
});

test("findExecutable searches PATH only", () => {
  assert.equal(findExecutable("cabinet-definitely-missing-bin-9f3"), null);
  const found = findExecutable(path.basename(process.execPath));
  if (found !== null) {
    assert.equal(path.isAbsolute(found), true);
  }
});
