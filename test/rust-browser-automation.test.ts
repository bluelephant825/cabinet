import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CabinetCoreClient,
  CabinetCoreClientError,
  type BrowserAutomationStatus,
  type BrowserAutomationToolsResponse,
  type UpdateBrowserAutomationSettingsResponse,
} from "../src/lib/core/client";

const REPO_ROOT = process.cwd();
const SEED_CABINET = path.join(REPO_ROOT, "test/support/fixtures/seed-cabinet");

function resolveCabinetdBin(): string {
  const candidates = [
    path.join(REPO_ROOT, "target/release/cabinetd"),
    path.join(REPO_ROOT, "target/debug/cabinetd"),
  ];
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

test("cabinetd enforces browser automation defaults, loopback checks, persistence, and SSRF guards", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-auto-int-"));
  const dataDir = path.join(tmpRoot, "cabinet");
  const userDataDir = path.join(tmpRoot, "user-data");
  const homeDir = path.join(tmpRoot, "home");
  const alohajetPath = path.join(tmpRoot, "mock-alohajet");
  const token = "automation-integration-secret";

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
    const client = new CabinetCoreClient({ baseUrl, token });

    // Default-deny status across /api, /browser, and /v1
    for (const route of ["/api/browser/automation/status", "/browser/automation/status"]) {
      const res = await fetch(`${baseUrl}${route}`, { headers });
      assert.equal(res.status, 200);
      const st = (await res.json()) as BrowserAutomationStatus;
      assert.equal(st.enabled, false);
      assert.equal(st.installed, true);
      assert.equal(st.source, "override");
      assert.equal(st.maxObservationTokens, 8000);
      assert.equal(st.compactTools, false);
    }
    const v1Status = await client.browserAutomationStatus();
    assert.equal(v1Status.enabled, false);
    assert.equal(v1Status.source, "override");

    // Remote origin rejected with 403 across all automation route prefixes
    for (const route of [
      "/api/browser/automation/status",
      "/browser/automation/status",
      "/v1/browser/automation/status",
    ]) {
      const res = await fetch(`${baseUrl}${route}`, {
        headers: { ...headers, Origin: "https://evil.example" },
      });
      assert.equal(res.status, 403, `expected 403 for ${route}`);
    }

    // Enable automation and customize observation/tool settings via /api
    const enableRes = await fetch(`${baseUrl}/api/browser/automation/settings`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        enabled: true,
        maxObservationTokens: 16000,
        compactTools: true,
      }),
    });
    assert.equal(enableRes.status, 200);
    const updated = (await enableRes.json()) as UpdateBrowserAutomationSettingsResponse;
    assert.equal(updated.settings.enabled, true);
    assert.equal(updated.settings.maxObservationTokens, 16000);
    assert.equal(updated.settings.compactTools, true);
    assert.equal(updated.status.enabled, true);

    // 12 portable tools listed on /api and /v1
    const apiToolsRes = await fetch(`${baseUrl}/api/browser/automation/tools`, { headers });
    assert.equal(apiToolsRes.status, 200);
    const apiTools = (await apiToolsRes.json()) as BrowserAutomationToolsResponse;
    assert.equal(apiTools.tools.length, 12);
    const v1Tools = await client.listBrowserAutomationTools();
    assert.equal(v1Tools.tools.length, 12);

    // Register run, confirm SSRF & traversal rejections on browser_download, release run
    const runId = "int-run-1";
    const ctxRes = await client.registerBrowserAutomationContext({
      runId,
      agentSlug: "researcher",
      cabinetPath: "research",
    });
    assert.equal(ctxRes.ok, true);

    await assert.rejects(
      () =>
        client.callBrowserAutomationTool({
          runId,
          name: "browser_download",
          arguments: {
            url: "http://127.0.0.1:8080/secret.pdf",
            destinationDir: "clips",
          },
        }),
      (err: unknown) => err instanceof CabinetCoreClientError && err.status === 403,
    );

    await assert.rejects(
      () =>
        client.callBrowserAutomationTool({
          runId,
          name: "browser_download",
          arguments: {
            url: "https://example.com/report.pdf",
            destinationDir: "../outside",
          },
        }),
      (err: unknown) => err instanceof CabinetCoreClientError && err.status === 400,
    );

    const relRes = await client.releaseBrowserAutomationRun(runId);
    assert.equal(relRes.ok, true);

    // Released run cannot invoke tools afterward
    await assert.rejects(
      () =>
        client.callBrowserAutomationTool({
          runId,
          name: "browser_tabs",
          arguments: { action: "list" },
        }),
      (err: unknown) => err instanceof CabinetCoreClientError && err.status === 400,
    );

    // Restart cabinetd against the same directories and verify persisted settings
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
    const client2 = new CabinetCoreClient({ baseUrl: second.baseUrl, token });

    const persisted = await client2.browserAutomationStatus();
    assert.equal(persisted.enabled, true);
    assert.equal(persisted.maxObservationTokens, 16000);
    assert.equal(persisted.compactTools, true);

    // Disable via /v1 and confirm subsequent tool call fails
    const disabled = await client2.updateBrowserAutomationSettings({ enabled: false });
    assert.equal(disabled.settings.enabled, false);

    await client2.registerBrowserAutomationContext({ runId: "int-run-2" });
    await assert.rejects(
      () =>
        client2.callBrowserAutomationTool({
          runId: "int-run-2",
          name: "browser_tabs",
          arguments: { action: "list" },
        }),
      (err: unknown) => err instanceof CabinetCoreClientError && err.status === 400,
    );
    await client2.releaseBrowserAutomationRun("int-run-2");
  } finally {
    await stopChild(proc);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
