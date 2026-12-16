import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  stripTransientTabIds,
  type BrowserWorkspace,
} from "../src/lib/browser/sidecar-client";
import {
  CabinetCoreClient,
  CabinetCoreClientError,
  type AgentRunInfo,
  type ApiErrorBody,
  type AutomationRunInfo,
  type BrowserTabsResponse,
  type CoreEvent,
  type PageDocument,
  type RoomsListResponse,
} from "../src/lib/core/client";
import { createChromiumHost } from "../src/lib/host/chromium-host";
import { createWebHost } from "../src/lib/host/web-host";
import { mergeLiveTabsIntoOpenTabs } from "../src/stores/browser-store";

const REPO_ROOT = process.cwd();
const FIXTURES_DIR = path.join(REPO_ROOT, "test/fixtures/host-contracts");
const SEED_CABINET = path.join(REPO_ROOT, "test/support/fixtures/seed-cabinet");

function readJsonFixture<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as T;
}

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

function dedupeCoreEvents(events: CoreEvent[]): CoreEvent[] {
  const seen = new Set<string>();
  const out: CoreEvent[] = [];
  for (const evt of events) {
    const key = `${evt.channel}|${evt.eventType}|${evt.path ?? ""}|${evt.timestamp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(evt);
  }
  return out;
}

test("shared JSON contract fixtures match generated TS types and tolerate unknown fields", () => {
  const rooms = readJsonFixture<RoomsListResponse>("rooms-list.json");
  assert.equal(rooms.defaultRoom, "research");
  assert.equal(rooms.rooms.length, 2);

  const page = readJsonFixture<PageDocument>("page-document.json");
  assert.equal(page.path, "research/notes/overview");
  assert.equal(page.modified, "2026-12-16T12:00:00Z");

  const tabs = readJsonFixture<BrowserTabsResponse>("browser-tabs.json");
  assert.equal(tabs.tabs.length, 2);
  assert.equal(tabs.tabs[0].active, true);

  const runs = readJsonFixture<{ agentRun: AgentRunInfo; automationRun: AutomationRunInfo }>(
    "agent-run.json",
  );
  assert.equal(runs.agentRun.status, "cancelled");
  assert.deepEqual(runs.automationRun.ownedTargets, ["TARGET_ALPHA"]);

  const events = readJsonFixture<CoreEvent[]>("core-events.json");
  assert.equal(events.length, 5);
  const deduped = dedupeCoreEvents(events);
  assert.equal(deduped.length, 4);
  assert.deepEqual(
    deduped.map((e) => e.eventType),
    ["file:written", "tree:invalidated", "browser:tab", "run:cancelled"],
  );

  const conflict = readJsonFixture<ApiErrorBody>("error-conflict.json");
  assert.equal(conflict.code, "conflict");
});

test("stripTransientTabIds removes ephemeral CDP targetIds while preserving workspace durability", () => {
  const legacy = readJsonFixture<BrowserWorkspace>("browser-workspace-legacy.json");
  const stripped = stripTransientTabIds(legacy) as BrowserWorkspace & {
    _futureWorkspaceField?: string;
  };

  assert.equal(stripped._futureWorkspaceField, "keep-me");
  assert.equal("tabId" in stripped.favorites[0], false);
  assert.equal("tabId" in stripped.folders[0].items[0], false);
  assert.equal("tabId" in stripped.openTabs[0], false);
  assert.equal(stripped.openTabs[0].url, "https://doc.rust-lang.org/book/");
  assert.equal(stripped.lastActiveUrl, "https://doc.rust-lang.org/book/");

  // Reconciling live Chromium tabs in memory continues working after durable load
  const merged = mergeLiveTabsIntoOpenTabs(
    stripped.openTabs,
    [
      {
        id: "NEW_RUNTIME_TARGET",
        targetId: "NEW_RUNTIME_TARGET",
        url: "https://doc.rust-lang.org/book/",
        title: "The Rust Programming Language",
        active: true,
      },
    ],
    stripped,
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].tabId, "NEW_RUNTIME_TARGET");
  assert.equal("tabId" in stripTransientTabIds({ ...stripped, openTabs: merged }).openTabs[0], false);
});

test("CabinetHost adapters degrade cleanly when capabilities or members are missing", async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  try {
    (globalThis as { window?: unknown }).window = { cabinetHost: {} };
    const partialHost = createChromiumHost();
    assert.equal(partialHost.kind, "chromium");
    assert.equal(partialHost.capabilities.layout, false);
    assert.equal(partialHost.capabilities.pdf, false);
    assert.equal(partialHost.capabilities.deepLinks, false);
    assert.deepEqual(await partialHost.layout.setContentBounds(null), { ok: false });
    assert.deepEqual(await partialHost.extensions.triggerAction("ext-1", { x: 0, y: 0, width: 10, height: 10 }), {
      ok: false,
      error: "unsupported",
    });
    assert.deepEqual(await partialHost.system.openPath("/tmp/x"), {
      ok: false,
      error: "unsupported",
    });

    const webHost = createWebHost();
    assert.equal(webHost.kind, "web");
    assert.equal(webHost.capabilities.layout, false);
    assert.equal(webHost.capabilities.files, false);
    assert.deepEqual(await webHost.layout.setContentBounds({ x: 0, y: 0, width: 100, height: 100 }), {
      ok: false,
    });
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});

test("cabinetd enforces auth, rejects malformed/disallowed inputs, catches stale saves, strips workspace tabId, and reconnects after restart", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-p1-parity-"));
  const dataDir = path.join(tmpDir, "data");
  fs.cpSync(SEED_CABINET, dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, "research"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "research/.cabinet"), "name: Research\n", "utf8");

  const bin = resolveCabinetdBin();
  const token = "p1-parity-secret-token";
  let child: ChildProcess | null = null;

  const startDaemon = async (port: number) => {
    const proc = spawn(bin, [], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        CABINET_DATA_DIR: dataDir,
        CABINET_DATA_PARENT_DIR: dataDir,
        CABINET_USER_DATA: path.join(tmpDir, "user-data"),
        CABINET_CORE_HOST: "127.0.0.1",
        CABINET_CORE_PORT: String(port),
        CABINET_CORE_DISABLE_WATCHER: "1",
        CABINET_DAEMON_TOKEN: token,
        KB_PASSWORD: "",
      },
    });
    try {
      await waitForOk(`http://127.0.0.1:${port}/health`);
      return proc;
    } catch (err) {
      await stopChild(proc);
      throw err;
    }
  };

  try {
    const port1 = await freePort();
    child = await startDaemon(port1);
    const baseUrl1 = `http://127.0.0.1:${port1}`;
    const unauthClient = new CabinetCoreClient({ baseUrl: baseUrl1 });
    const client1 = new CabinetCoreClient({ baseUrl: baseUrl1, token });

    // Permission denial (401 without bearer token)
    for (const op of [
      () => unauthClient.listRooms(),
      () => unauthClient.listBrowserTabs(),
      () => unauthClient.listAgentRuns(),
      () => unauthClient.readPage("research/missing"),
    ]) {
      await assert.rejects(
        op,
        (err: unknown) => err instanceof CabinetCoreClientError && err.status === 401,
      );
    }

    // Malformed JSON rejected
    const malformedRes = await fetch(`${baseUrl1}/v1/browser/tabs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{not-json",
    });
    assert.equal(malformedRes.status >= 400 && malformedRes.status < 500, true);

    // Disallowed tab URL rejected with 400
    await assert.rejects(
      () => client1.openBrowserTab({ url: "javascript:alert(1)" }),
      (err: unknown) => err instanceof CabinetCoreClientError && err.status === 400,
    );

    // Stopped browser returns empty typed tabs list
    const initialTabs = await client1.listBrowserTabs();
    assert.deepEqual(initialTabs, { tabs: [] });

    // Stale save conflict detection (409) vs matching expectedModified (200)
    const firstWrite = await client1.writePage({
      path: "research/contract-note",
      content: "---\ntitle: Contract\n---\n\nv1\n",
    });
    assert.equal(firstWrite.ok, true);
    assert.ok(firstWrite.modified);

    await assert.rejects(
      () =>
        client1.writePage({
          path: "research/contract-note",
          content: "---\ntitle: Contract\n---\n\nstale\n",
          expectedModified: "1999-01-01T00:00:00Z",
        }),
      (err: unknown) =>
        err instanceof CabinetCoreClientError &&
        err.status === 409 &&
        err.code === "conflict",
    );

    const docAfterConflict = await client1.readPage("research/contract-note");
    assert.equal(docAfterConflict.raw.includes("v1"), true);
    assert.equal(docAfterConflict.raw.includes("stale"), false);

    const secondWrite = await client1.writePage({
      path: "research/contract-note",
      content: "---\ntitle: Contract\n---\n\nv2\n",
      expectedModified: docAfterConflict.modified,
    });
    assert.equal(secondWrite.ok, true);

    // Durable workspace persistence strips legacy tabId on disk & response
    const legacyWs = readJsonFixture<BrowserWorkspace>("browser-workspace-legacy.json");
    const putWsRes = await fetch(`${baseUrl1}/api/browser/workspace?room=research`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(legacyWs),
    });
    assert.equal(putWsRes.status, 200);
    const putWsBody = (await putWsRes.json()) as { workspace: BrowserWorkspace };
    assert.equal("tabId" in putWsBody.workspace.favorites[0], false);
    assert.equal("tabId" in putWsBody.workspace.folders[0].items[0], false);
    assert.equal("tabId" in putWsBody.workspace.openTabs[0], false);

    const onDiskWs = JSON.parse(
      fs.readFileSync(path.join(dataDir, "research/.agents/.config/browser-workspace.json"), "utf8"),
    ) as BrowserWorkspace & { _futureWorkspaceField?: string };
    assert.equal(onDiskWs._futureWorkspaceField, "keep-me");
    assert.equal("tabId" in onDiskWs.favorites[0], false);
    assert.equal("tabId" in onDiskWs.openTabs[0], false);

    // Reconnect after daemon restart on a fresh port with the same dataDir
    await stopChild(child);
    child = null;

    const port2 = await freePort();
    child = await startDaemon(port2);
    const client2 = new CabinetCoreClient({ baseUrl: `http://127.0.0.1:${port2}`, token });

    const roomsAfterRestart = await client2.listRooms();
    assert.equal(roomsAfterRestart.rooms.some((r) => r.path === "research"), true);
    const noteAfterRestart = await client2.readPage("research/contract-note");
    assert.equal(noteAfterRestart.raw.includes("v2"), true);
  } finally {
    await stopChild(child);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
