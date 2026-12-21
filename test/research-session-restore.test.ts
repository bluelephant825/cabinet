import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_SESSION_SETTINGS,
  buildSanitizedSnapshot,
  buildSnapshotPreview,
  pruneAndSanitizeSnapshots,
  sanitizeSnapshotUrl,
  writeAtomicJsonFile,
} from "../src/lib/browser/session-snapshots";
import { collectRoomSnapshotCandidates } from "../src/lib/browser/session-candidates";
import { useBrowserStore } from "../src/stores/browser-store";

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate free port"));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health`);
}

function findCabinetdBinary(): string {
  const repoRoot = process.cwd();
  const candidates = [
    process.env.CABINET_DESKTOP_DAEMON_BIN,
    path.join(repoRoot, "target", "release", "cabinetd"),
    path.join(repoRoot, "target", "debug", "cabinetd"),
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`No cabinetd binary found in ${candidates.join(", ")}`);
}

async function startCabinetd(dataDir: string): Promise<{ proc: ChildProcess; baseUrl: string }> {
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const bin = findCabinetdBinary();
  const proc = spawn(bin, [], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      CABINET_DATA_DIR: dataDir,
      CABINET_DATA_PARENT_DIR: dataDir,
      CABINET_USER_DATA: path.join(dataDir, ".user-data"),
      CABINET_CORE_HOST: "127.0.0.1",
      CABINET_CORE_PORT: String(port),
      CABINET_CORE_DISABLE_WATCHER: "1",
      KB_PASSWORD: "",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf-8");
  });
  try {
    await waitForHealth(baseUrl);
  } catch (err) {
    await stopCabinetd(proc);
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n${stderr}`);
  }
  return { proc, baseUrl };
}

async function stopCabinetd(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
    proc.kill("SIGTERM");
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      resolve();
    }, 3000);
  });
}

test("A2b TS helper sanitizes URLs, excludes private/agent items, and preserves duplicates", () => {
  assert.equal(DEFAULT_SESSION_SETTINGS.enabled, false);
  assert.equal(DEFAULT_SESSION_SETTINGS.autoSnapshotsEnabled, false);
  assert.equal(DEFAULT_SESSION_SETTINGS.graphIngestionEnabled, false);

  assert.equal(
    sanitizeSnapshotUrl(
      "HTTPS://Example.ORG/study?page=4&access_token=tok&jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig&q=a#frag",
    ),
    "https://example.org/study?page=4&q=a",
  );
  assert.equal(sanitizeSnapshotUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeSnapshotUrl("https://u:p@example.com/x"), null);
  assert.equal(sanitizeSnapshotUrl("file:///etc/hosts"), null);

  const built = buildSanitizedSnapshot(
    "research",
    {
      name: "Batch",
      activeItemId: "dup-2",
      items: [
        { id: "dup-1", url: "https://example.org/p?token=secret#h", title: "Paper 1" },
        { id: "priv", url: "https://priv.test", private: true },
        { id: "agent", url: "https://agent.test", agentOwned: true },
        { id: "dup-2", url: "https://example.org/p", title: "Paper 2" },
      ],
    },
    { ...DEFAULT_SESSION_SETTINGS, enabled: true },
    1_700_000_000_000,
  );
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.equal(built.excludedCount, 2);
  assert.equal(built.snapshot.items.length, 2);
  assert.equal(built.snapshot.activeItemId, "dup-2");

  const preview = buildSnapshotPreview(built.snapshot, ["https://example.org/p"]);
  assert.equal(preview.reactivatesAgents, false);
  assert.equal(preview.items[0].alreadyOpen, true);
  assert.equal(preview.items[1].duplicateInSnapshot, true);
  assert.equal(preview.items[1].isActive, true);
});

test("A2b expiry pruning and read-only write failure preserve last-good file", async () => {
  const now = Date.now();
  const pruned = pruneAndSanitizeSnapshots(
    [
      {
        version: 1,
        id: "exp",
        workspaceId: "r",
        name: "Expired",
        createdAt: new Date(now - 5000).toISOString(),
        expiresAt: new Date(now - 1000).toISOString(),
        items: [{ id: "1", url: "https://example.org/old", title: "Old", order: 0 }],
      },
      {
        version: 1,
        id: "live",
        workspaceId: "r",
        name: "Live",
        createdAt: new Date(now - 2000).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString(),
        items: [{ id: "1", url: "https://example.org/live", title: "Live", order: 0 }],
      },
    ],
    now,
    20,
  );
  assert.deepEqual(pruned.map((s) => s.id), ["live"]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-a2b-ro-"));
  try {
    const filePath = path.join(dir, "browser-sessions.json");
    await writeAtomicJsonFile(filePath, { version: 1, snapshots: [] });
    const before = fs.readFileSync(filePath, "utf-8");
    fs.chmodSync(dir, 0o555);
    await assert.rejects(
      () => writeAtomicJsonFile(filePath, { version: 1, snapshots: [{ tampered: true }] }),
    );
    fs.chmodSync(dir, 0o755);
    assert.equal(fs.readFileSync(filePath, "utf-8"), before);
    assert.equal(
      fs.readdirSync(dir).some((f) => f.includes(".tmp-")),
      false,
    );
  } finally {
    try {
      fs.chmodSync(dir, 0o755);
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A2b real cabinetd end-to-end: default-off, sanitize, private, crash restart, duplicates, delete, corruption, read-only, no agent reactivation", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-a2b-e2e-"));
  const roomCfg = path.join(dataDir, "research", ".agents", ".config");
  fs.mkdirSync(roomCfg, { recursive: true });
  const sessionsFile = path.join(roomCfg, "browser-sessions.json");
  let server = await startCabinetd(dataDir);
  const origFetch = globalThis.fetch;

  // Route relative /api/* requests from useBrowserStore to our ephemeral cabinetd
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === "string" && input.startsWith("/")) {
      return origFetch(`${server.baseUrl}${input}`, init);
    }
    return origFetch(input, init);
  }) as typeof fetch;

  try {
    // 1. Default-off gating
    const initSettings = await (await origFetch(`${server.baseUrl}/api/browser/sessions/settings`)).json();
    assert.equal(initSettings.enabled, false);
    assert.equal(initSettings.autoSnapshotsEnabled, false);
    assert.equal(initSettings.graphIngestionEnabled, false);

    const blockedSave = await origFetch(`${server.baseUrl}/api/browser/sessions?room=research`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Blocked", items: [{ url: "https://example.com" }] }),
    });
    assert.equal(blockedSave.status, 403);
    assert.equal(fs.existsSync(sessionsFile), false);

    // 2. Enable with maxSnapshotsPerRoom=2
    const upd = await origFetch(`${server.baseUrl}/api/browser/sessions/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, maxSnapshotsPerRoom: 2 }),
    });
    assert.equal(upd.status, 200);

    // 3. Private session leaves zero file on disk
    const privSave = await origFetch(`${server.baseUrl}/api/browser/sessions?room=research`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Private",
        privateSession: true,
        items: [{ url: "https://example.com/private" }],
      }),
    });
    assert.equal(privSave.status, 400);
    assert.equal(fs.existsSync(sessionsFile), false);

    // 4. Save snapshot with sensitive params, duplicate URLs, private & agent tabs
    const saveRes = await useBrowserStore.getState().saveRoomSessionSnapshot(
      {
        name: "Crash test session",
        activeItemId: "dup-b",
        items: [
          {
            id: "dup-a",
            url: "https://example.com/paper?api_key=secret&page=1#sec",
            title: "Paper",
          },
          { id: "priv-1", url: "https://private.test", private: true },
          { id: "agent-1", url: "https://agent.test", agentOwned: true },
          { id: "dup-b", url: "https://example.com/paper?page=1", title: "Paper copy" },
        ],
      },
      "research",
    );
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.excludedCount, 2);
    const snapId = saveRes.snapshot!.id;

    // Verify raw disk JSON contains zero secrets, fragments, tabIds, targetIds, or agent grants
    const rawDisk = fs.readFileSync(sessionsFile, "utf-8");
    assert.equal(rawDisk.includes("secret"), false);
    assert.equal(rawDisk.includes("#sec"), false);
    assert.equal(rawDisk.includes("tabId"), false);
    assert.equal(rawDisk.includes("targetId"), false);
    assert.equal(rawDisk.includes("private.test"), false);
    assert.equal(rawDisk.includes("agent.test"), false);

    // 5. Simulate crash: leave stale .tmp-* file and restart cabinetd
    fs.writeFileSync(`${sessionsFile}.tmp-crashed`, "{partial", "utf-8");
    await stopCabinetd(server.proc);
    server = await startCabinetd(dataDir);

    // Preview & restore with store: skipAlreadyOpen=true skips matching open tab
    useBrowserStore.setState({
      activeRoom: "research",
      tabs: [
        {
          id: "open-1",
          targetId: "tgt-open-1",
          url: "https://example.com/paper?page=1",
          title: "Already Open",
          active: true,
        },
      ],
      tabRoomMap: { "open-1": "research" },
    });
    const skippedRes = await useBrowserStore.getState().restoreResearchSessionSnapshot(
      "research",
      snapId,
      {
        skipAlreadyOpen: true,
        openTabFn: async () => {
          throw new Error("should not reopen already open tab when skipAlreadyOpen=true");
        },
      },
    );
    assert.equal(skippedRes.restoredCount, 0);

    // Restore with skipAlreadyOpen=false preserves duplicate URLs in order
    const opened: string[] = [];
    const activated: string[] = [];
    const restored = await useBrowserStore.getState().restoreResearchSessionSnapshot(
      "research",
      snapId,
      {
        skipAlreadyOpen: false,
        openTabFn: async (url) => {
          opened.push(url);
          return {
            id: `tab-${opened.length}`,
            targetId: `tgt-${opened.length}`,
            url,
            title: url,
            active: false,
          };
        },
        activateTabFn: async (id) => {
          activated.push(id);
          return null;
        },
      },
    );
    assert.equal(restored.restoredCount, 2);
    assert.deepEqual(opened, [
      "https://example.com/paper?page=1",
      "https://example.com/paper?page=1",
    ]);
    assert.deepEqual(activated, ["tab-2"]);

    // 6. Verify automation remains disabled with zero active runs
    const autoStatus = await (await origFetch(`${server.baseUrl}/api/browser/automation/status`)).json();
    assert.equal(autoStatus.enabled, false);

    // 7. Retention limit prunes oldest when saving 2 more (max=2)
    await useBrowserStore.getState().saveRoomSessionSnapshot(
      { name: "Second", items: [{ url: "https://example.com/2" }] },
      "research",
    );
    await useBrowserStore.getState().saveRoomSessionSnapshot(
      { name: "Third", items: [{ url: "https://example.com/3" }] },
      "research",
    );
    const afterPrune = await useBrowserStore.getState().loadRoomSessionSnapshots("research");
    assert.equal(afterPrune.length, 2);
    assert.deepEqual(
      afterPrune.map((s) => s.name),
      ["Third", "Second"],
    );

    // 8. Disabling capture blocks POST but leaves manual DELETE available
    await useBrowserStore.getState().updateSessionSettings({ enabled: false });
    const blockedAfterDisable = await useBrowserStore.getState().saveRoomSessionSnapshot(
      { name: "Nope", items: [{ url: "https://example.com/4" }] },
      "research",
    );
    assert.equal(blockedAfterDisable.ok, false);
    const deletedOk = await useBrowserStore.getState().deleteRoomSessionSnapshot(afterPrune[0].id, "research");
    assert.equal(deletedOk, true);

    // 9. Deleted file handled cleanly
    fs.unlinkSync(sessionsFile);
    const emptyList = await useBrowserStore.getState().loadRoomSessionSnapshots("research");
    assert.deepEqual(emptyList, []);

    // 10. Tampered unsafe URL in valid JSON is rejected on preview
    const futureExp = new Date(Date.now() + 86_400_000).toISOString();
    fs.writeFileSync(
      sessionsFile,
      JSON.stringify({
        version: 1,
        snapshots: [
          {
            version: 1,
            id: "tampered",
            workspaceId: "research",
            name: "Tampered",
            createdAt: new Date().toISOString(),
            expiresAt: futureExp,
            items: [
              { id: "ok", url: "https://example.com/safe", title: "Safe", order: 0 },
              { id: "bad", url: "javascript:alert(1)", title: "Bad", order: 1 },
            ],
          },
          {
            version: 1,
            id: "expired",
            workspaceId: "research",
            name: "Expired",
            createdAt: new Date(Date.now() - 86_400_000 * 10).toISOString(),
            expiresAt: new Date(Date.now() - 1000).toISOString(),
            items: [{ id: "old", url: "https://example.com/old", title: "Old", order: 0 }],
          },
        ],
      }),
    );
    const preview = await useBrowserStore.getState().previewRoomSessionSnapshot("tampered", "research");
    assert.ok(preview);
    assert.equal(preview.items.length, 1);
    assert.equal(preview.skippedUnsafeCount, 1);
    assert.equal(preview.reactivatesAgents, false);
    const expPreview = await origFetch(
      `${server.baseUrl}/api/browser/sessions/expired/preview?room=research`,
    );
    assert.equal(expPreview.status, 404);

    // 11. Corrupted JSON protected on GET/POST and recovered cleanly with .corrupt-* backup
    fs.writeFileSync(sessionsFile, "{corrupt-bytes", "utf-8");
    await useBrowserStore.getState().loadRoomSessionSnapshots("research");
    assert.ok(useBrowserStore.getState().sessionsCorruptedByRoom.research);
    await useBrowserStore.getState().updateSessionSettings({ enabled: true });
    const corruptSave = await useBrowserStore.getState().saveRoomSessionSnapshot(
      { name: "Blocked", items: [{ url: "https://example.com" }] },
      "research",
    );
    assert.equal(corruptSave.corrupted, true);
    assert.equal(fs.readFileSync(sessionsFile, "utf-8"), "{corrupt-bytes");
    const recovered = await useBrowserStore.getState().recoverRoomSessionSnapshots("research");
    assert.equal(recovered, true);
    assert.equal(
      fs.readdirSync(roomCfg).some((f) => f.startsWith("browser-sessions.json.corrupt-")),
      true,
    );

    // 12. Read-only directory write failure preserves previous valid file and leaves no new .tmp-*
    const lastGood = fs.readFileSync(sessionsFile, "utf-8");
    fs.chmodSync(roomCfg, 0o555);
    const roRes = await useBrowserStore.getState().saveRoomSessionSnapshot(
      { name: "RO fail", items: [{ url: "https://example.com/ro" }] },
      "research",
    );
    fs.chmodSync(roomCfg, 0o755);
    assert.equal(roRes.ok, false);
    assert.equal(fs.readFileSync(sessionsFile, "utf-8"), lastGood);
  } finally {
    globalThis.fetch = origFetch;
    try {
      fs.chmodSync(roomCfg, 0o755);
    } catch {
      // ignore
    }
    await stopCabinetd(server.proc);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("collectRoomSnapshotCandidates reconciles saved workspace tabs with live tabs without double counting", () => {
  // Cold start: lone placeholder about:blank live tab is ignored from excludedCount
  const cold = collectRoomSnapshotCandidates(
    [{ id: "blank-1", targetId: "tgt-1", url: "about:blank", title: "", active: true }],
    {
      version: 1,
      favorites: [{ id: "fav-1", url: "https://youtube.com", title: "YouTube" }],
      folders: [
        {
          id: "f-1",
          name: "Reading",
          collapsed: false,
          items: [{ id: "fi-1", url: "https://arxiv.org/abs/1234", title: "Paper" }],
        },
      ],
      openTabs: [
        { id: "dup-1", url: "https://example.com/a", title: "A first" },
        { id: "dup-2", url: "https://example.com/a", title: "A second" },
        { id: "priv", url: "https://secret.test", title: "Secret", private: true },
      ],
      lastActiveUrl: "https://arxiv.org/abs/1234",
    },
  );
  assert.equal(cold.excludedCount, 1); // only private saved item, not placeholder about:blank
  assert.equal(cold.candidates.length, 4);
  assert.deepEqual(
    cold.candidates.map((c) => [c.id, c.group ?? null]),
    [
      ["fav-1", "Favorites"],
      ["fi-1", "Reading"],
      ["dup-1", null],
      ["dup-2", null],
    ],
  );
  assert.equal(cold.activeItemId, "fi-1");

  // Live tab matching a saved entry binds without double counting; private/agent live tabs excluded
  const mixed = collectRoomSnapshotCandidates(
    [
      { id: "live-a", targetId: "t1", url: "https://example.com/a", title: "A live", active: true },
      { id: "live-new", targetId: "t2", url: "https://news.ycombinator.com", title: "HN", active: false },
      { id: "live-agent", targetId: "t3", url: "https://agent.test", title: "Agent", active: false, agentOwned: true },
    ],
    {
      version: 1,
      favorites: [],
      folders: [],
      openTabs: [
        { id: "dup-1", url: "https://example.com/a", title: "A first" },
        { id: "dup-2", url: "https://example.com/a", title: "A second" },
      ],
      lastActiveUrl: null,
    },
  );
  assert.equal(mixed.excludedCount, 1); // live-agent excluded
  assert.equal(mixed.candidates.length, 3); // dup-1 (bound to live-a), dup-2, live-new
  assert.equal(mixed.candidates[0].title, "A live");
  assert.equal(mixed.activeItemId, "dup-1");
});
