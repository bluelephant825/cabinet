import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type {
  AgentApprovalRequest,
  AgentResumeResponse,
  AgentRunsResponse,
  AgentTakeoverResponse,
} from "../src/lib/browser/automation-types";

const REPO_ROOT = process.cwd();
const SEED_CABINET = path.join(REPO_ROOT, "test/support/fixtures/seed-cabinet");

function resolveCabinetdBin(): string {
  const candidates = [
    process.env.CABINET_DESKTOP_DAEMON_BIN,
    path.join(REPO_ROOT, "target/release/cabinetd"),
    path.join(REPO_ROOT, "target/debug/cabinetd"),
  ].filter((p): p is string => Boolean(p && p.trim()));
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(`cabinetd binary not found (checked ${candidates.join(", ")})`);
  }
  return found;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForOk(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "not started";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 75));
  }
  throw new Error(`Timed out waiting for ${url} (${last})`);
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (child.exitCode === null) {
    child.kill("SIGKILL");
  }
}

async function startIsolatedDaemon(opts: {
  dataDir: string;
  userDataDir: string;
  homeDir: string;
  alohajetPath: string;
  token: string;
}) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: opts.homeDir,
    CABINET_DATA_DIR: opts.dataDir,
    CABINET_DATA_PARENT_DIR: opts.dataDir,
    CABINET_USER_DATA: opts.userDataDir,
    CABINET_ALOHAJET_PATH: opts.alohajetPath,
    CABINET_CORE_HOST: "127.0.0.1",
    CABINET_CORE_PORT: String(port),
    CABINET_DAEMON_TOKEN: opts.token,
    CABINET_CORE_DISABLE_WATCHER: "1",
    KB_PASSWORD: "",
  };
  delete env.CABINET_CHROMIUM_PATH;
  delete env.CABINET_BROWSER_DEBUG_PORT;

  const proc = spawn(resolveCabinetdBin(), [], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitForOk(`${baseUrl}/health`);
    return { proc, baseUrl };
  } catch (err) {
    await stopChild(proc);
    throw err;
  }
}

test("A1 agent tab controls enforce takeover, stale grant rejection, resume, stop, sanitized approvals, and fail-closed restart", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-a1-int-"));
  const dataDir = path.join(tmpRoot, "cabinet");
  const userDataDir = path.join(tmpRoot, "user-data");
  const homeDir = path.join(tmpRoot, "home");
  const alohajetPath = path.join(tmpRoot, "mock-alohajet");
  const token = "a1-controls-integration-secret";

  fs.cpSync(SEED_CABINET, dataDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(alohajetPath, '#!/bin/sh\necho "alohajet 0.4.4"\n', { mode: 0o755 });

  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  let proc: ChildProcess | null = null;
  try {
    const first = await startIsolatedDaemon({
      dataDir,
      userDataDir,
      homeDir,
      alohajetPath,
      token,
    });
    proc = first.proc;
    const baseUrl = first.baseUrl;

    // 1. Default-off normal browsing: automation disabled and no runs or approvals exist.
    const statusRes = await fetch(`${baseUrl}/api/browser/automation/status`, { headers });
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as { enabled: boolean };
    assert.equal(status.enabled, false);

    const emptyRunsRes = await fetch(`${baseUrl}/api/browser/automation/runs`, { headers });
    assert.equal(emptyRunsRes.status, 200);
    const emptyRuns = (await emptyRunsRes.json()) as AgentRunsResponse;
    assert.deepEqual(emptyRuns.runs, []);
    assert.deepEqual(emptyRuns.approvals, []);

    // 2. Enable automation and register a scoped run.
    const enableRes = await fetch(`${baseUrl}/api/browser/automation/settings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableRes.status, 200);

    const runId = "a1-run-1";
    const ctxRes = await fetch(`${baseUrl}/api/browser/automation/context`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        runId,
        agentSlug: "research-agent",
        cabinetPath: "notes",
        allowedOrigins: ["https://Example.COM/some/path?token=ignored"],
      }),
    });
    assert.equal(ctxRes.status, 200);

    const runsRes = await fetch(`${baseUrl}/api/browser/automation/runs`, { headers });
    assert.equal(runsRes.status, 200);
    const runsBody = (await runsRes.json()) as AgentRunsResponse;
    assert.equal(runsBody.runs.length, 1);
    assert.equal(runsBody.runs[0].runId, runId);
    assert.equal(runsBody.runs[0].agentSlug, "research-agent");
    assert.equal(runsBody.runs[0].state, "active");
    assert.equal(runsBody.runs[0].grantGeneration, 1);
    assert.deepEqual(runsBody.runs[0].allowedOrigins, ["https://example.com"]);

    // 3. Takeover pauses immediately, marks freshGrantRequired, and blocks calls.
    const takeoverRes = await fetch(`${baseUrl}/api/browser/automation/runs/${runId}/takeover`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "user_takeover" }),
    });
    assert.equal(takeoverRes.status, 200);
    const takeover = (await takeoverRes.json()) as AgentTakeoverResponse;
    assert.equal(takeover.ok, true);
    assert.equal(takeover.revokedImmediately, true);
    assert.equal(takeover.freshGrantRequired, true);
    assert.equal(takeover.run.state, "paused");

    const pausedCallRes = await fetch(`${baseUrl}/api/browser/automation/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        runId,
        name: "browser_tabs",
        arguments: { action: "list" },
        grantGeneration: 1,
      }),
    });
    assert.ok(pausedCallRes.status >= 400, `expected paused call rejection, got ${pausedCallRes.status}`);

    // 4. Explicit resume advances grantGeneration past takeover's invalidation generation; stale generations stay rejected.
    const resumeRes = await fetch(`${baseUrl}/api/browser/automation/runs/${runId}/resume`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(resumeRes.status, 200);
    const resumed = (await resumeRes.json()) as AgentResumeResponse;
    assert.equal(resumed.ok, true);
    assert.equal(resumed.run.state, "active");
    assert.ok(
      resumed.grantGeneration > takeover.run.grantGeneration,
      `expected resume grantGeneration (${resumed.grantGeneration}) > takeover generation (${takeover.run.grantGeneration})`,
    );
    assert.equal(resumed.grantGeneration, 3);

    const staleGenRes = await fetch(`${baseUrl}/api/browser/automation/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        runId,
        name: "browser_tabs",
        arguments: { action: "list" },
        grantGeneration: 1,
      }),
    });
    assert.ok(staleGenRes.status >= 400, `expected stale grant rejection, got ${staleGenRes.status}`);

    // 5. Stop revokes permanently and subsequent resume fails.
    const stopRes = await fetch(`${baseUrl}/api/browser/automation/runs/${runId}/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "user_stop" }),
    });
    assert.equal(stopRes.status, 200);
    const stopped = (await stopRes.json()) as AgentTakeoverResponse;
    assert.equal(stopped.ok, true);
    assert.equal(stopped.revokedImmediately, true);
    assert.equal(stopped.run.state, "revoked");

    const resumeAfterStop = await fetch(`${baseUrl}/api/browser/automation/runs/${runId}/resume`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.ok(
      resumeAfterStop.status >= 400 && resumeAfterStop.status < 500,
      `expected 4xx when resuming revoked run, got ${resumeAfterStop.status}`,
    );

    // 6. Pending approval sanitizes URLs, supports decision, and rejects re-decision.
    const run2 = "a1-run-2";
    const ctx2Res = await fetch(`${baseUrl}/api/browser/automation/context`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        runId: run2,
        agentSlug: "approval-agent",
        cabinetPath: "notes",
        allowedOrigins: ["https://example.com"],
      }),
    });
    assert.equal(ctx2Res.status, 200);

    const createApprovalRes = await fetch(`${baseUrl}/api/browser/automation/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        runId: run2,
        action: "click_submit",
        url: "https://example.com/checkout?token=secret123#frag",
      }),
    });
    assert.equal(createApprovalRes.status, 200);
    const createdApproval = (await createApprovalRes.json()) as AgentApprovalRequest;
    assert.equal(createdApproval.status, "pending");
    assert.equal(createdApproval.destinationOrigin, "https://example.com");
    assert.equal(createdApproval.sanitizedUrl, "https://example.com/checkout");
    assert.equal(createdApproval.sanitizedUrl.includes("secret123"), false);
    assert.equal(createdApproval.sanitizedUrl.includes("#frag"), false);

    const decideRes = await fetch(
      `${baseUrl}/api/browser/automation/approvals/${createdApproval.requestId}/decide`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ approve: false, reason: "user_denied" }),
      },
    );
    assert.equal(decideRes.status, 200);
    const decided = (await decideRes.json()) as AgentApprovalRequest;
    assert.equal(decided.status, "denied");

    const decideAgainRes = await fetch(
      `${baseUrl}/api/browser/automation/approvals/${createdApproval.requestId}/decide`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ approve: true }),
      },
    );
    assert.ok(
      decideAgainRes.status >= 400 && decideAgainRes.status < 500,
      `expected 4xx on re-deciding approval, got ${decideAgainRes.status}`,
    );

    // 7. Daemon restart clears all in-memory runs and approvals (fail-closed).
    await stopChild(proc);
    proc = null;

    const second = await startIsolatedDaemon({
      dataDir,
      userDataDir,
      homeDir,
      alohajetPath,
      token,
    });
    proc = second.proc;

    const afterRestartRes = await fetch(`${second.baseUrl}/api/browser/automation/runs`, { headers });
    assert.equal(afterRestartRes.status, 200);
    const afterRestart = (await afterRestartRes.json()) as AgentRunsResponse;
    assert.deepEqual(afterRestart.runs, []);
    assert.deepEqual(afterRestart.approvals, []);
  } finally {
    await stopChild(proc);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
