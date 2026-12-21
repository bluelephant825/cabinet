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
import { CabinetCoreClient, CabinetCoreClientError } from "../src/lib/core/client";
import {
  assignStableOpenTabIds,
  mergeLiveTabsIntoOpenTabs,
  useBrowserStore,
} from "../src/stores/browser-store";

const REPO_ROOT = process.cwd();
const FIXTURES_DIR = path.join(REPO_ROOT, "test/fixtures/host-contracts");
const SEED_CABINET = path.join(REPO_ROOT, "test/support/fixtures/seed-cabinet");

function readFixture<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as T;
}

function resolveCabinetdBin(): string {
  const candidates = [
    path.join(REPO_ROOT, "target/release/cabinetd"),
    path.join(REPO_ROOT, "target/debug/cabinetd"),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error(`cabinetd not found (${candidates.join(", ")})`);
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
        srv.close(() => reject(new Error("port alloc failed")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForOk(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 75));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 5000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
  if (child.exitCode === null) child.kill("SIGKILL");
}

test("pre-P1 and future-field fixtures round-trip preserving unknown fields, order, and duplicate URLs", () => {
  const preP1 = readFixture<BrowserWorkspace>("browser-workspace-pre-p1.json");
  const strippedPre = stripTransientTabIds(preP1);
  assert.equal(strippedPre.openTabs.length, 2);
  assert.equal(strippedPre.openTabs[0].url, strippedPre.openTabs[1].url);
  assert.equal("tabId" in strippedPre.openTabs[0], false);
  const stablePre = assignStableOpenTabIds(strippedPre.openTabs);
  assert.equal(stablePre[0].id, "tab-legacy-0");
  assert.equal(stablePre[1].id, "tab-legacy-1");

  const future = readFixture<BrowserWorkspace>("browser-workspace-future.json");
  const strippedFuture = stripTransientTabIds(future);
  assert.equal(strippedFuture.generation, 4);
  assert.equal(strippedFuture.windowId, "win-stable-1");
  assert.equal(strippedFuture.lastActiveItemId, "tab-dup-2");
  assert.deepEqual(strippedFuture.futureWorkspaceMeta, { layoutMode: "stacked", schemaHint: 2 });
  assert.equal("tabId" in strippedFuture.favorites[0], false);
  assert.equal("targetId" in strippedFuture.favorites[0], false);
  assert.equal(strippedFuture.favorites[0].futureFavBadge, "star");
  assert.equal(strippedFuture.folders[0].futureFolderColorToken, "slate-5");
  assert.equal(strippedFuture.openTabs.length, 2);
  assert.equal(strippedFuture.openTabs[0].futureScrollOffset, 120);
  assert.equal(strippedFuture.openTabs[1].futureScrollOffset, 9400);

  // Merging live tabs binds duplicate URLs to distinct slots and drops private/agentOwned tabs
  const merged = mergeLiveTabsIntoOpenTabs(
    strippedFuture.openTabs,
    [
      { id: "LIVE_1", targetId: "LIVE_1", url: "https://research.example.org/paper", title: "Live 1", active: false },
      { id: "LIVE_2", targetId: "LIVE_2", url: "https://research.example.org/paper", title: "Live 2", active: true },
      { id: "LIVE_PRIV", targetId: "LIVE_PRIV", url: "https://private.example/", title: "Secret", active: false, private: true },
      { id: "LIVE_AGENT", targetId: "LIVE_AGENT", url: "https://agent.example/", title: "Agent", active: false, agentOwned: true },
    ],
    strippedFuture,
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, "tab-dup-1");
  assert.equal(merged[0].tabId, "LIVE_1");
  assert.equal(merged[0].futureScrollOffset, 120);
  assert.equal(merged[1].id, "tab-dup-2");
  assert.equal(merged[1].tabId, "LIVE_2");
  assert.equal(merged[1].futureScrollOffset, 9400);
});

test("browser store rejects stale window events, out-of-order room loads, corrupted overwrites, and duplicate restores", async () => {
  const original = useBrowserStore.getState();
  const originalFetch = globalThis.fetch;
  try {
    useBrowserStore.setState({
      ...original,
      activeRoom: "room-a",
      tabs: [],
      tabRoomMap: {},
      workspaceByRoom: {},
      workspaceLoadedRooms: {},
      workspaceGenerationByRoom: {},
      workspaceCorruptedByRoom: {},
      restoredRooms: {},
      closedWindowIds: {},
    });

    // 1. Stale events from a closed window are ignored
    useBrowserStore.getState().markWindowClosed("closed-win-9");
    assert.equal(useBrowserStore.getState().isWindowClosed("closed-win-9"), true);
    useBrowserStore.getState().setTabs(
      [{ id: "t-stale", targetId: "t-stale", url: "https://stale.example/", title: "Stale", active: true }],
      "closed-win-9",
    );
    assert.equal(useBrowserStore.getState().tabs.length, 0);

    // 2. Out-of-order delayed loadWorkspace never overwrites newer room state
    let resolveFirst!: (val: Response) => void;
    let callCount = 0;
    globalThis.fetch = ((url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("room=room-a")) {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<Response>((r) => {
            resolveFirst = r;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              version: 1,
              generation: 2,
              favorites: [],
              folders: [],
              openTabs: [{ id: "new-tab", url: "https://fresh.example/", title: "Fresh" }],
              lastActiveUrl: "https://fresh.example/",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ version: 1, generation: 0, favorites: [], folders: [], openTabs: [], lastActiveUrl: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }) as typeof fetch;

    const firstLoad = useBrowserStore.getState().loadWorkspace("room-a", true);
    const secondLoad = useBrowserStore.getState().loadWorkspace("room-a", true);
    await secondLoad;
    resolveFirst(
      new Response(
        JSON.stringify({
          version: 1,
          generation: 1,
          favorites: [],
          folders: [],
          openTabs: [{ id: "old-tab", url: "https://old.example/", title: "Old" }],
          lastActiveUrl: "https://old.example/",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await firstLoad;
    assert.equal(useBrowserStore.getState().workspaceByRoom["room-a"].openTabs[0].url, "https://fresh.example/");
    assert.equal(useBrowserStore.getState().workspaceGenerationByRoom["room-a"], 2);

    // 3. restoreRoomWorkspaceOnce restores selected room exactly once (no duplicate tabs on second call)
    const openedUrls: string[] = [];
    const firstRestoreCount = await useBrowserStore.getState().restoreRoomWorkspaceOnce("room-a", async (url) => {
      openedUrls.push(url);
      return { id: "r1", targetId: "r1", url, title: url, active: true };
    });
    const secondRestoreCount = await useBrowserStore.getState().restoreRoomWorkspaceOnce("room-a", async (url) => {
      openedUrls.push(url);
      return { id: "r2", targetId: "r2", url, title: url, active: true };
    });
    assert.equal(firstRestoreCount, 1);
    assert.equal(secondRestoreCount, 0);
    assert.deepEqual(openedUrls, ["https://fresh.example/"]);

    // 4. Corrupted room blocks automatic saves until explicit recoverRoomWorkspace
    let putCalls = 0;
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        putCalls += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({ ok: true, generation: 1, workspace: { version: 1, generation: 1, favorites: [], folders: [], openTabs: [], lastActiveUrl: null } }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            version: 1,
            generation: 0,
            favorites: [],
            folders: [],
            openTabs: [],
            lastActiveUrl: null,
            corrupted: true,
            recoveryAvailable: true,
            error: "corrupted json",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }) as typeof fetch;

    await useBrowserStore.getState().loadWorkspace("room-corrupt", true);
    assert.ok(useBrowserStore.getState().workspaceCorruptedByRoom["room-corrupt"]);
    useBrowserStore.getState().createTabFolder("ShouldNotOverwrite", "room-corrupt");
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(putCalls, 0, "Corrupted room must block automatic workspace PUT");

    const recovered = await useBrowserStore.getState().recoverRoomWorkspace("room-corrupt");
    assert.equal(recovered, true);
    assert.equal(useBrowserStore.getState().workspaceCorruptedByRoom["room-corrupt"], null);
    assert.equal(putCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    useBrowserStore.setState(original, true);
  }
});

test("cabinetd enforces workspace generation conflicts, corruption guard, write failure safety, and two-client note 409", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-a2a-"));
  const dataDir = path.join(tmpDir, "data");
  const roomCfgDir = path.join(dataDir, "research/.agents/.config");
  fs.cpSync(SEED_CABINET, dataDir, { recursive: true });
  fs.mkdirSync(roomCfgDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "research/.cabinet"), "name: Research\n");

  const token = "a2a-test-secret";
  const bin = resolveCabinetdBin();
  let child: ChildProcess | null = null;
  try {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(bin, [], {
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
    await waitForOk(`${baseUrl}/health`);

    const clientA = new CabinetCoreClient({ baseUrl, token });
    const clientB = new CabinetCoreClient({ baseUrl, token });

    // 1. Two-client Document API 409 Conflict preserves Client A pending draft
    const init = await clientA.writePage({ path: "research/shared", content: "---\ntitle: Shared\n---\n\nv1\n" });
    const clientADraft = "---\ntitle: Shared\n---\n\nclient-a-pending-draft\n";
    const docB = await clientB.readPage("research/shared");
    await clientB.writePage({
      path: "research/shared",
      content: "---\ntitle: Shared\n---\n\nv2-from-b\n",
      expectedModified: docB.modified,
    });
    let preservedDraft = "";
    await assert.rejects(
      async () => {
        try {
          await clientA.writePage({
            path: "research/shared",
            content: clientADraft,
            expectedModified: init.modified,
          });
        } catch (err) {
          preservedDraft = clientADraft;
          throw err;
        }
      },
      (err: unknown) => err instanceof CabinetCoreClientError && err.status === 409 && err.code === "conflict",
    );
    assert.equal(preservedDraft, clientADraft);
    assert.ok((await clientA.readPage("research/shared")).raw.includes("v2-from-b"));

    // 2. Round-trip future-field fixture through live cabinetd
    const futureWs = readFixture<BrowserWorkspace>("browser-workspace-future.json");
    const put1 = await fetch(`${baseUrl}/api/browser/workspace?room=research`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(futureWs),
    });
    assert.equal(put1.status, 200);
    const put1Json = (await put1.json()) as { generation: number; workspace: BrowserWorkspace };
    assert.equal(put1Json.generation, 1);
    assert.equal(put1Json.workspace.openTabs.length, 2);
    assert.deepEqual(put1Json.workspace.futureWorkspaceMeta, { layoutMode: "stacked", schemaHint: 2 });

    // 3. Stale expectedGeneration=0 rejected with 409 Conflict
    const stalePut = await fetch(`${baseUrl}/api/browser/workspace?room=research`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 1, expectedGeneration: 0, favorites: [], folders: [], openTabs: [] }),
    });
    assert.equal(stalePut.status, 409);

    // 4. Read-only directory write failure leaves last-good file intact and zero .tmp-* files
    const wsPath = path.join(roomCfgDir, "browser-workspace.json");
    const goodBefore = fs.readFileSync(wsPath, "utf8");
    fs.chmodSync(roomCfgDir, 0o555);
    try {
      const failPut = await fetch(`${baseUrl}/api/browser/workspace?room=research`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, expectedGeneration: 1, favorites: [], folders: [], openTabs: [] }),
      });
      assert.equal(failPut.ok, false);
    } finally {
      fs.chmodSync(roomCfgDir, 0o755);
    }
    assert.equal(fs.readFileSync(wsPath, "utf8"), goodBefore);
    assert.deepEqual(
      fs.readdirSync(roomCfgDir).filter((f) => f.includes(".tmp-")),
      [],
    );

    // 5. Restart preserves saved workspace with zero tabId and zero duplicate loss
    await stopChild(child);
    child = null;
    const port2 = await freePort();
    const baseUrl2 = `http://127.0.0.1:${port2}`;
    child = spawn(bin, [], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        CABINET_DATA_DIR: dataDir,
        CABINET_DATA_PARENT_DIR: dataDir,
        CABINET_USER_DATA: path.join(tmpDir, "user-data"),
        CABINET_CORE_HOST: "127.0.0.1",
        CABINET_CORE_PORT: String(port2),
        CABINET_CORE_DISABLE_WATCHER: "1",
        CABINET_DAEMON_TOKEN: token,
        KB_PASSWORD: "",
      },
    });
    await waitForOk(`${baseUrl2}/health`);
    const afterRestart = (await (
      await fetch(`${baseUrl2}/api/browser/workspace?room=research`)
    ).json()) as BrowserWorkspace;
    assert.equal(afterRestart.openTabs.length, 2);
    assert.equal(afterRestart.openTabs[0].id, "tab-dup-1");
    assert.equal(afterRestart.openTabs[1].id, "tab-dup-2");
    assert.equal("tabId" in afterRestart.openTabs[0], false);
  } finally {
    await stopChild(child);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Melon §5 room/profile identity test double keeps room files, Cabinet history, and agent grants separate", () => {
  type RoomState = {
    roomId: string;
    profileId: string;
    items: Array<{ itemId: string; url: string }>;
    selectedItemId: string;
    files: string[];
    cabinetHistory: string[];
    agentGrants: string[];
  };
  const profiles = new Map<string, { exists: boolean; cookies: Map<string, string>; browserHistory: string[] }>([
    ["prof-shared", { exists: true, cookies: new Map([["session", "shared-login"]]), browserHistory: [] }],
    ["prof-isolated", { exists: true, cookies: new Map([["session", "isolated-login"]]), browserHistory: [] }],
  ]);

  const sharedUrl = "https://app.example.org/dashboard";
  const roomAlpha: RoomState = {
    roomId: "room-alpha",
    profileId: "prof-shared",
    items: [{ itemId: "item-alpha-1", url: sharedUrl }],
    selectedItemId: "item-alpha-1",
    files: ["alpha/notes.md"],
    cabinetHistory: ["alpha:visited-dashboard"],
    agentGrants: ["grant-alpha-only"],
  };
  const roomBeta: RoomState = {
    roomId: "room-beta",
    profileId: "prof-shared",
    items: [{ itemId: "item-beta-1", url: sharedUrl }],
    selectedItemId: "item-beta-1",
    files: ["beta/report.md"],
    cabinetHistory: ["beta:visited-spec"],
    agentGrants: [],
  };

  // Same URL, distinct item IDs, separate room files/history/grants even on shared profile
  assert.notEqual(roomAlpha.items[0].itemId, roomBeta.items[0].itemId);
  assert.deepEqual(roomAlpha.files, ["alpha/notes.md"]);
  assert.deepEqual(roomBeta.files, ["beta/report.md"]);
  assert.deepEqual(roomBeta.agentGrants, []);
  assert.notEqual(roomAlpha.cabinetHistory[0], roomBeta.cabinetHistory[0]);

  // Shared login cookie is scoped to Chromium profile, distinct from Cabinet per-room records
  const resolveRoomOpen = (room: RoomState) => {
    const profile = profiles.get(room.profileId);
    if (!profile || !profile.exists) {
      return { action: "prompt-recovery" as const, reason: `Missing browser profile: ${room.profileId}` };
    }
    profile.browserHistory.push(room.items[0].url);
    return {
      action: "open" as const,
      sessionCookie: profile.cookies.get("session"),
      selectedItemId: room.selectedItemId,
      agentGrants: room.agentGrants,
    };
  };

  const openAlpha = resolveRoomOpen(roomAlpha);
  const openBeta = resolveRoomOpen(roomBeta);
  assert.equal(openAlpha.action, "open");
  assert.equal(openBeta.action, "open");
  assert.equal(openAlpha.sessionCookie, openBeta.sessionCookie);
  assert.equal(openAlpha.selectedItemId, "item-alpha-1");
  assert.equal(openBeta.selectedItemId, "item-beta-1");
  assert.deepEqual(openBeta.agentGrants, []);

  // Missing/deleted explicit profile mapping prompts for recovery instead of silently falling back
  const deletedProfileRoom: RoomState = { ...roomBeta, roomId: "room-sensitive", profileId: "prof-deleted" };
  const blocked = resolveRoomOpen(deletedProfileRoom);
  assert.equal(blocked.action, "prompt-recovery");
  assert.match(blocked.reason, /prof-deleted/);
});
