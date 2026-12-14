import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CabinetCoreClient,
  CabinetCoreClientError,
} from "../src/lib/core/client";
import { deriveAuthToken } from "../src/lib/auth/kb-auth";

const PROJECT_ROOT = process.cwd();
const OPENAPI_SPEC_PATH = path.join(
  PROJECT_ROOT,
  "openapi",
  "cabinet-core.openapi.json",
);
const CABINETD_BIN = path.join(
  PROJECT_ROOT,
  "target",
  "debug",
  process.platform === "win32" ? "cabinetd.exe" : "cabinetd",
);
const SUPERVISOR_BIN = path.join(
  PROJECT_ROOT,
  "target",
  "debug",
  process.platform === "win32" ? "cabinet-supervisor.exe" : "cabinet-supervisor",
);

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("failed to allocate free port")));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(
  client: CabinetCoreClient,
  timeoutMs = 10_000,
): Promise<Awaited<ReturnType<CabinetCoreClient["health"]>>> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await client.health();
      if (res.status === "ok" && res.indexReady) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`cabinetd did not become healthy in time: ${String(lastErr)}`);
}

describe("Rust core (cabinetd) OpenAPI-first integration", () => {
  it("ships a valid OpenAPI 3.1 contract with core paths and schemas", () => {
    const raw = fs.readFileSync(OPENAPI_SPEC_PATH, "utf8");
    const spec = JSON.parse(raw) as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown> };
    };
    assert.match(spec.openapi, /^3\.1\./);
    assert.equal(spec.info.title, "Cabinet Application Core API");
    assert.ok(spec.paths["/health"]);
    assert.ok(spec.paths["/v1/system/info"]);
    assert.ok(spec.paths["/v1/db/status"]);
    assert.ok(spec.paths["/v1/search"]);
    assert.ok(spec.paths["/v1/search/reindex"]);
    assert.ok(spec.paths["/v1/tree"]);
    assert.ok(spec.paths["/v1/files/list"]);
    assert.ok(spec.paths["/v1/files/page"]);
    assert.ok(spec.paths["/v1/files/page/move"]);
    assert.ok(spec.paths["/v1/security/ssrf-check"]);
    assert.ok(spec.paths["/v1/pty/sessions"]);
    assert.ok(spec.paths["/v1/pty/sessions/{id}"]);
    assert.ok(spec.paths["/v1/pty/sessions/{id}/input"]);
    assert.ok(spec.paths["/v1/pty/sessions/{id}/resize"]);
    assert.ok(spec.paths["/v1/pty/sessions/{id}/output"]);
    assert.ok(spec.paths["/v1/scheduler/jobs"]);
    assert.ok(spec.paths["/v1/scheduler/jobs/{id}"]);
    assert.ok(spec.paths["/v1/scheduler/jobs/{id}/trigger"]);
    assert.ok(spec.paths["/v1/assets/{path}"]);
    assert.ok(spec.paths["/v1/git/status"]);
    assert.ok(spec.paths["/v1/git/log"]);
    assert.ok(spec.paths["/v1/git/diff"]);
    assert.ok(spec.paths["/v1/git/commit"]);
    assert.ok(spec.paths["/v1/auth/status"]);
    assert.ok(spec.paths["/v1/auth/verify"]);
    assert.ok(spec.paths["/v1/browser/policy/validate-url"]);
    assert.ok(spec.paths["/v1/browser/automation/runs"]);
    assert.ok(spec.paths["/v1/rooms"]);
    assert.ok(spec.paths["/v1/agents/personas"]);
    assert.ok(spec.paths["/v1/agents/personas/{slug}"]);
    assert.ok(spec.paths["/v1/agents/conversations"]);
    assert.ok(spec.paths["/v1/agents/conversations/{id}"]);
    assert.ok(spec.paths["/v1/agents/conversations/{id}/turns"]);
    assert.ok(spec.paths["/v1/agents/providers"]);
    assert.ok(spec.paths["/v1/agents/runs"]);
    assert.ok(spec.paths["/v1/agents/runs/{id}"]);
    assert.ok(spec.paths["/v1/agents/runs/{id}/cancel"]);
    assert.ok(spec.paths["/v1/documents/status"]);
    assert.ok(spec.paths["/v1/documents/ocr"]);
    assert.ok(spec.paths["/v1/documents/xlsx"]);
    assert.ok(spec.paths["/v1/browser/host/status"]);
    assert.ok(spec.paths["/v1/browser/host/launch"]);
    assert.ok(spec.components.schemas.SearchResponse);
    assert.ok(spec.components.schemas.HealthResponse);
    assert.ok(spec.components.schemas.DbStatus);
    assert.ok(spec.components.schemas.PtySessionInfo);
    assert.ok(spec.components.schemas.ScheduledJobInfo);
    assert.ok(spec.components.schemas.AssetWriteResponse);
    assert.ok(spec.components.schemas.TreeNode);
    assert.ok(spec.components.schemas.PageDocument);
    assert.ok(spec.components.schemas.CoreEvent);
    assert.ok(spec.components.schemas.SsrfCheckResult);
    assert.ok(spec.components.schemas.RoomsListResponse);
    assert.ok(spec.components.schemas.RoomMeta);
    assert.ok(spec.components.schemas.PersonaSummary);
    assert.ok(spec.components.schemas.PersonaDetail);
    assert.ok(spec.components.schemas.ConversationSummary);
    assert.ok(spec.components.schemas.ConversationDetail);
    assert.ok(spec.components.schemas.ConversationTurn);
    assert.ok(spec.components.schemas.ProviderInfo);
    assert.ok(spec.components.schemas.AgentRunInfo);
    assert.ok(spec.components.schemas.DocumentSidecarStatus);
    assert.ok(spec.components.schemas.ChromiumHostStatus);
  });

  it("runs health, auth, tree, search, page CRUD, SSRF, and live SSE/FSEvents end-to-end", async (t) => {
    if (!fs.existsSync(CABINETD_BIN)) {
      t.skip(`cabinetd binary not built at ${CABINETD_BIN}; run npm run core:build`);
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-rust-core-"));
    const dataDir = path.join(tmpDir, "data");
    const staticDir = path.join(tmpDir, "static-spa");
    fs.mkdirSync(path.join(staticDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(staticDir, "index.html"),
      "<!doctype html><div id='root'>Cabinet SPA</div>",
      "utf8",
    );
    fs.writeFileSync(
      path.join(staticDir, "assets", "app.js"),
      "console.log('cabinet-spa');",
      "utf8",
    );
    fs.mkdirSync(path.join(dataDir, "room-alpha", "guide"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "room-beta"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "room-alpha", ".cabinet"), "name: Alpha\n", "utf8");
    fs.writeFileSync(
      path.join(dataDir, "room-alpha", "welcome.md"),
      "---\ntitle: Alpha Welcome\norder: 1\ntags:\n  - onboarding\n---\n# Start\nInitial alpha content.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dataDir, "room-alpha", "guide.md"),
      "---\ntitle: Guide\norder: 2\n---\nTop-level guide.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dataDir, "room-alpha", "guide", "step1.md"),
      "---\ntitle: Step One\n---\nSibling child page.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dataDir, "room-beta", "secret.md"),
      "---\ntitle: Beta Secret\n---\nAlpha keyword inside beta room.\n",
      "utf8",
    );

    const token = "test-core-bearer-token";
    const port = await getFreePort();
    let child: ChildProcess | null = null;
    const sseAbort = new AbortController();

    try {
      child = spawn(CABINETD_BIN, [], {
        env: {
          ...process.env,
          CABINET_DATA_DIR: dataDir,
          CABINET_DATA_PARENT_DIR: tmpDir,
          CABINET_DAEMON_TOKEN: token,
          CABINET_CORE_HOST: "127.0.0.1",
          CABINET_CORE_PORT: String(port),
          CABINET_STATIC_DIR: staticDir,
          KB_PASSWORD: "cabinet-phase4-password",
          CABINET_AUTH_SALT: "phase4-parity-salt",
          CABINET_LOGIN_PBKDF2_ITERS: "2000",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      const client = new CabinetCoreClient({ baseUrl, token });
      const unauthClient = new CabinetCoreClient({ baseUrl });

      const health = await waitForHealth(client);
      assert.equal(health.status, "ok");
      assert.equal(health.indexReady, true);
      assert.equal(health.indexedPages, 4);
      assert.equal(health.dbSchemaVersion, 9);
      assert.equal(health.watcher.active, true);
      if (process.platform === "darwin") {
        assert.equal(health.watcher.backend, "fsevents");
      }

      // 0. Unified SQLite .cabinet.db status + system info
      const sysInfo = await client.systemInfo();
      assert.equal(sysInfo.staticSpaEnabled, true);
      assert.ok(sysInfo.pid > 0);
      assert.ok(sysInfo.os.length > 0);

      const dbStatus = await client.dbStatus();
      assert.equal(dbStatus.schemaVersion, 9);
      assert.deepEqual(dbStatus.appliedVersions, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
      assert.equal(dbStatus.journalMode.toLowerCase(), "wal");
      assert.ok(dbStatus.tableCount >= 6);

      // 1. Bearer auth enforced
      await assert.rejects(
        () => unauthClient.search({ q: "Alpha", cabinet: "room-alpha" }),
        (err: unknown) =>
          err instanceof CabinetCoreClientError && err.status === 401,
      );

      // 2. Tree builder (cabinet marker + Sibling Pattern + ordering)
      const tree = await client.tree();
      const alphaRoom = tree.find((n) => n.path === "room-alpha");
      assert.ok(alphaRoom);
      assert.equal(alphaRoom.type, "cabinet");
      const alphaChildren = alphaRoom.children ?? [];
      assert.equal(alphaChildren[0].path, "room-alpha/welcome");
      assert.equal(alphaChildren[1].path, "room-alpha/guide");
      assert.equal(alphaChildren[1].type, "directory");
      assert.equal(alphaChildren[1].frontmatter?.hasSiblingPage, true);
      assert.equal(alphaChildren[1].children?.length, 1);

      // 3. Fail-closed room isolation (omitting cabinet returns 0 hits)
      const closed = await client.search({ q: "Alpha" });
      assert.equal(closed.pages.length, 0);

      // 4. Room-scoped search only returns room-alpha
      const scoped = await client.search({ q: "Alpha", cabinet: "room-alpha" });
      assert.equal(scoped.pages.length, 1);
      assert.equal(scoped.pages[0].path, "room-alpha/welcome");

      // 5. Cross-room opt-in returns both rooms
      const cross = await client.search({
        q: "Alpha",
        cabinet: "room-alpha",
        includeOtherRooms: true,
      });
      assert.equal(cross.pages.length, 2);

      // 6. Path traversal rejected with 403
      await assert.rejects(
        () => client.readPage("../../etc/passwd"),
        (err: unknown) =>
          err instanceof CabinetCoreClientError &&
          err.status === 403 &&
          err.code === "path_traversal",
      );

      // 7. SSRF guard blocks metadata/loopback and allows public HTTPS
      const ssrfBlocked = await client.ssrfCheck("http://169.254.169.254/latest/meta-data/");
      assert.equal(ssrfBlocked.allowed, false);
      const ssrfAllowed = await client.ssrfCheck("https://example.com/paper.pdf");
      assert.equal(ssrfAllowed.allowed, true);

      // 8. Atomic write + read + move + delete + immediate search sync
      const written = await client.writePage({
        path: "room-alpha/rust-spec",
        content:
          "---\ntitle: Rust Spec\ntags:\n  - openapi\n---\n# Core\nQuasarToken99 lives here.\n",
      });
      assert.equal(written.ok, true);

      const readBack = await client.readPage("room-alpha/rust-spec");
      assert.equal(readBack.frontmatter.title, "Rust Spec");
      assert.equal(readBack.assetBase, "room-alpha");
      assert.match(readBack.content, /QuasarToken99/);

      const moved = await client.movePage({
        fromPath: "room-alpha/rust-spec",
        toPath: "room-alpha/rust-spec-v2",
      });
      assert.equal(moved.ok, true);

      const hitAfterMove = await client.search({
        q: "QuasarToken99",
        cabinet: "room-alpha",
      });
      assert.equal(hitAfterMove.pages.length, 1);
      assert.equal(hitAfterMove.pages[0].path, "room-alpha/rust-spec-v2");

      const deleted = await client.deletePage("room-alpha/rust-spec-v2");
      assert.equal(deleted.ok, true);

      const hitAfterDelete = await client.search({
        q: "QuasarToken99",
        cabinet: "room-alpha",
      });
      assert.equal(hitAfterDelete.pages.length, 0);

      // 9. Live SSE stream + native FSEvents watcher detects external disk write
      const sseRes = await client.openEventsStream("tree", sseAbort.signal);
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body?.getReader();
      assert.ok(reader, "SSE response should provide a readable body");

      const decoder = new TextDecoder();
      let receivedTreeInvalidation = false;
      const sseReadPromise = (async () => {
        let buf = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          if (buf.includes("tree:invalidated")) {
            receivedTreeInvalidation = true;
            sseAbort.abort();
            break;
          }
        }
      })().catch(() => {
        // Expected abort once event is observed
      });

      fs.writeFileSync(
        path.join(dataDir, "room-alpha", "watched.md"),
        "---\ntitle: Watched Note\n---\nNebulaWatcher42 detected by FSEvents.\n",
        "utf8",
      );

      let watchedFound = false;
      const watchDeadline = Date.now() + 5_000;
      while (Date.now() < watchDeadline) {
        const res = await client.search({
          q: "NebulaWatcher42",
          cabinet: "room-alpha",
        });
        if (
          res.pages.length === 1 &&
          res.pages[0].path === "room-alpha/watched" &&
          receivedTreeInvalidation
        ) {
          watchedFound = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      sseAbort.abort();
      await sseReadPromise;

      assert.equal(
        watchedFound,
        true,
        "native OS watcher should incrementally index externally created files and broadcast tree:invalidated over SSE",
      );

      // Verify tree cache was automatically invalidated without needing `fresh: true`
      const refreshedTree = await client.tree();
      const refreshedAlpha = refreshedTree.find((n) => n.path === "room-alpha");
      assert.ok(
        refreshedAlpha?.children?.some((c) => c.path === "room-alpha/watched"),
        "cached tree should immediately include externally created file after FSEvents invalidation",
      );

      // 10. Native PTY session: room-confined cwd, interactive input, resize, output, and kill
      await assert.rejects(
        () => client.spawnPty({ command: "/bin/sh", cwd: "../../etc" }),
        (err: unknown) =>
          err instanceof CabinetCoreClientError &&
          err.status === 403 &&
          err.code === "path_traversal",
      );

      const ptySession = await client.spawnPty({
        command: "/bin/sh",
        cwd: "room-alpha",
        cols: 100,
        rows: 30,
      });
      assert.ok(ptySession.id);
      assert.equal(ptySession.exited, false);

      const sessions = await client.listPtySessions();
      assert.ok(sessions.some((s) => s.id === ptySession.id));

      await client.resizePty(ptySession.id, 120, 40);
      await client.sendPtyInput(ptySession.id, "echo PHASE2_RUST_PTY_LIVE && exit 0\n");

      let ptySawOutput = false;
      const ptyDeadline = Date.now() + 5_000;
      while (Date.now() < ptyDeadline) {
        const out = await client.readPtyOutput(ptySession.id, 0);
        if (out.output.includes("PHASE2_RUST_PTY_LIVE") && out.exited) {
          assert.equal(out.exitCode, 0);
          ptySawOutput = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(ptySawOutput, true, "expected live PTY command output and exit code 0");

      const killed = await client.killPty(ptySession.id);
      assert.equal(killed.ok, true);

      // 10b. Live WebSocket PTY streaming (/api/daemon/pty drop-in WebTerminal protocol)
      const wsResult = await new Promise<{ output: string; exitCode: number | null }>(
        (resolve, reject) => {
          const wsUrl = client.daemonPtyWsUrl({
            id: "ws-pty-e2e",
            cwd: "room-alpha",
          });
          const ws = new WebSocket(wsUrl);
          ws.binaryType = "arraybuffer";
          const wsDecoder = new TextDecoder();
          let output = "";
          let exitCode: number | null = null;
          const timer = setTimeout(() => {
            ws.close();
            reject(new Error(`WebSocket PTY timed out; output so far: ${output}`));
          }, 5_000);

          ws.onopen = () => {
            ws.send(JSON.stringify({ type: "resize", cols: 110, rows: 32 }));
            ws.send("echo CABINET_WS_PTY_LIVE && exit 0\n");
          };
          ws.onmessage = (event) => {
            if (event.data instanceof ArrayBuffer) {
              output += wsDecoder.decode(new Uint8Array(event.data), { stream: true });
            } else if (typeof event.data === "string") {
              try {
                const parsed = JSON.parse(event.data) as {
                  type?: string;
                  exitCode?: number | null;
                };
                if (parsed.type === "exit") {
                  exitCode = parsed.exitCode ?? null;
                }
              } catch {
                output += event.data;
              }
            }
          };
          ws.onerror = (err) => {
            clearTimeout(timer);
            reject(new Error(`WebSocket PTY error: ${String(err)}`));
          };
          ws.onclose = () => {
            clearTimeout(timer);
            resolve({ output, exitCode });
          };
        },
      );
      assert.match(wsResult.output, /CABINET_WS_PTY_LIVE/);
      assert.equal(wsResult.exitCode, 0);
      await client.killPty("ws-pty-e2e");

      // 11. Native cron scheduler CRUD + autonomous AgentRunner trigger + persistence
      const job = await client.upsertScheduledJob({
        id: "morning-brief",
        cron: "0 8 * * 1-5",
        agent: "chief-of-staff",
        cabinet: "room-alpha",
        enabled: true,
        provider: "custom",
        prompt: "Prepare morning briefing",
        command: "/bin/sh",
        args: ["-c", "echo SCHEDULED_BRIEF_LIVE"],
        timeoutSecs: 10,
      });
      assert.equal(job.id, "morning-brief");
      assert.ok(job.nextRunAt);
      assert.equal(
        fs.existsSync(path.join(tmpDir, ".cabinet-state", "scheduled-jobs.json")),
        true,
      );

      const jobs = await client.listScheduledJobs();
      assert.equal(jobs.length, 1);

      const triggered = await client.triggerScheduledJob("morning-brief");
      assert.equal(triggered.triggerCount, 1);
      assert.ok(triggered.lastTriggeredAt);
      assert.ok(triggered.lastRunId, "triggered job should dispatch AgentRunner");

      let jobRun = await client.getAgentRun(triggered.lastRunId);
      const jobDeadline = Date.now() + 5_000;
      while (Date.now() < jobDeadline && jobRun.status === "running") {
        await new Promise((r) => setTimeout(r, 50));
        jobRun = await client.getAgentRun(triggered.lastRunId);
      }
      assert.equal(jobRun.status, "completed");
      assert.match(jobRun.stdout, /SCHEDULED_BRIEF_LIVE/);
      const jobConv = await client.getConversation(jobRun.conversationId, "room-alpha");
      assert.equal(jobConv.trigger, "job");
      assert.equal(jobConv.status, "completed");
      await client.deleteConversation(jobRun.conversationId, "room-alpha");

      const removed = await client.deleteScheduledJob("morning-brief");
      assert.equal(removed.ok, true);

      // 12. Asset API: atomic write, binary-doc 403 policy, ETag/304, Range 206, delete
      await assert.rejects(
        () => client.writeAsset("room-alpha/forbidden.docx", "PK"),
        (err: unknown) =>
          err instanceof CabinetCoreClientError && err.status === 403,
      );

      const assetWrite = await client.writeAsset(
        "room-alpha/metrics.csv",
        "col1,col2\n10,20\n",
        "text/plain",
      );
      assert.equal(assetWrite.ok, true);
      assert.equal(assetWrite.bytesWritten, 16);

      const assetFull = await client.readAssetResponse("room-alpha/metrics.csv");
      assert.equal(assetFull.status, 200);
      assert.equal(await assetFull.text(), "col1,col2\n10,20\n");
      const etag = assetFull.headers.get("etag");
      assert.ok(etag, "expected ETag header on asset GET");

      const assetNotMod = await client.readAssetResponse("room-alpha/metrics.csv", {
        ifNoneMatch: etag,
      });
      assert.equal(assetNotMod.status, 304);

      const assetRange = await client.readAssetResponse("room-alpha/metrics.csv", {
        range: "bytes=0-3",
      });
      assert.equal(assetRange.status, 206);
      assert.equal(assetRange.headers.get("content-range"), "bytes 0-3/16");
      assert.equal(await assetRange.text(), "col1");

      const assetDel = await client.deleteAsset("room-alpha/metrics.csv");
      assert.equal(assetDel.ok, true);

      // 13. Static SPA hosting (CABINET_STATIC_DIR): direct asset + client-route fallback
      const spaJs = await fetch(`${baseUrl}/assets/app.js`);
      assert.equal(spaJs.status, 200);
      assert.match(spaJs.headers.get("content-type") ?? "", /javascript/);
      assert.equal(await spaJs.text(), "console.log('cabinet-spa');");

      const spaRoute = await fetch(`${baseUrl}/room/room-alpha/welcome`);
      assert.equal(spaRoute.status, 200);
      assert.match(await spaRoute.text(), /Cabinet SPA/);

      const unknownApi = await fetch(`${baseUrl}/v1/does-not-exist`);
      assert.equal(unknownApi.status, 404);

      // 14. Git API: non-repo returns isRepo: false, then init/commit/log/diff work
      const nonRepo = await client.gitStatus();
      assert.equal(nonRepo.isRepo, false);

      execFileSync("git", ["-C", dataDir, "init"]);
      execFileSync("git", ["-C", dataDir, "config", "user.email", "test@cabinet.local"]);
      execFileSync("git", ["-C", dataDir, "config", "user.name", "Cabinet Test"]);

      const dirty = await client.gitStatus();
      assert.equal(dirty.isRepo, true);
      assert.ok(dirty.dirtyCount > 0);

      const committed = await client.gitCommit({
        message: "Initial cabinet snapshot",
        paths: ["room-alpha/welcome.md"],
      });
      assert.equal(committed.ok, true);
      assert.equal(committed.nothingToCommit, false);
      assert.ok(committed.hash);

      const commits = await client.gitLog({ path: "room-alpha/welcome.md", limit: 5 });
      assert.equal(commits.length, 1);
      assert.equal(commits[0].message, "Initial cabinet snapshot");

      const diff = await client.gitDiff(committed.hash, "room-alpha/welcome.md");
      assert.match(diff.diff, /\+Initial alpha content\./);

      // 15. Cross-runtime Node ↔ Rust PBKDF2-HMAC-SHA256 kb-auth parity
      const authStatus = await client.authStatus();
      assert.equal(authStatus.enabled, true);
      assert.equal(authStatus.pbkdf2Iterations, 2000);

      const nodeDerivedCookie = await deriveAuthToken(
        "cabinet-phase4-password",
        "phase4-parity-salt",
        2000,
      );
      const verifyGood = await client.authVerify({ token: nodeDerivedCookie });
      assert.equal(verifyGood.enabled, true);
      assert.equal(verifyGood.valid, true);

      const verifyBad = await client.authVerify({ token: "0".repeat(64) });
      assert.equal(verifyBad.valid, false);

      // 16. Browser tab URL allowlist + loopback eligibility + AlohaJet run ownership
      const okTab = await client.validateBrowserTabUrl({
        url: "https://example.com/docs",
        clientOrigin: "http://127.0.0.1:4000",
      });
      assert.equal(okTab.allowed, true);
      assert.equal(okTab.loopbackEligible, true);

      const badScheme = await client.validateBrowserTabUrl({
        url: "javascript:alert(1)",
        clientOrigin: "http://127.0.0.1:4000",
      });
      assert.equal(badScheme.allowed, false);

      const lanOrigin = await client.validateBrowserTabUrl({
        url: "https://example.com/docs",
        clientOrigin: "https://192.168.1.25:4000",
      });
      assert.equal(lanOrigin.allowed, false);
      assert.equal(lanOrigin.loopbackEligible, false);

      const run = await client.createBrowserRun({
        runId: "alohajet-run-1",
        hiddenOrigin: "http://127.0.0.1:4000",
      });
      assert.equal(run.capabilityId.length, 64);
      await client.registerBrowserRunTarget("alohajet-run-1", "tab-agent-1");
      assert.equal(
        (await client.canCloseBrowserRunTarget("alohajet-run-1", "tab-agent-1"))
          .canClose,
        true,
      );
      assert.equal(
        (await client.canCloseBrowserRunTarget("alohajet-run-1", "tab-user-0"))
          .canClose,
        false,
      );
      await client.releaseBrowserRun("alohajet-run-1");

      // 17. Rooms v3 CRUD: create, list, update (explicit null clear), soft-delete into .trash/
      const createdRoom = await client.createRoom({
        slug: "room-gamma",
        name: "Gamma Lab",
        icon: "flask",
        color: "#0ea5e9",
      });
      assert.equal(createdRoom.path, "room-gamma");
      assert.equal(createdRoom.name, "Gamma Lab");
      assert.equal(createdRoom.icon, "flask");
      assert.equal(createdRoom.color, "#0ea5e9");

      const roomsList = await client.listRooms();
      assert.ok(roomsList.rooms.some((r) => r.path === "room-alpha"));
      assert.ok(roomsList.rooms.some((r) => r.path === "room-gamma"));

      const updatedRoom = await client.updateRoom({
        path: "room-gamma",
        name: "Gamma Research",
        icon: null,
        theme: "paper",
      });
      assert.equal(updatedRoom.name, "Gamma Research");
      assert.equal(updatedRoom.icon, null);
      assert.equal(updatedRoom.theme, "paper");
      assert.equal(updatedRoom.color, "#0ea5e9");

      const deletedRoom = await client.deleteRoom("room-gamma");
      assert.equal(deletedRoom.ok, true);
      assert.match(deletedRoom.trashedTo, /^\.trash\/room-gamma-/);
      assert.equal(fs.existsSync(path.join(dataDir, deletedRoom.trashedTo)), true);
      const roomsAfterDelete = await client.listRooms();
      assert.equal(
        roomsAfterDelete.rooms.some((r) => r.path === "room-gamma"),
        false,
      );

      // 18. Fail-closed room-scoped agent persona and conversation listing
      fs.mkdirSync(path.join(dataDir, "room-alpha", ".agents", "analyst"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(dataDir, "room-alpha", ".agents", "analyst", "persona.md"),
        "---\nslug: analyst\ndisplayName: Alpha Analyst\nrole: Research\nprovider: claude\n---\nPrompt\n",
        "utf8",
      );
      fs.mkdirSync(path.join(dataDir, "room-beta", ".agents", "writer"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(dataDir, "room-beta", ".agents", "writer", "persona.md"),
        "---\nslug: writer\ndisplayName: Beta Writer\n---\nPrompt\n",
        "utf8",
      );
      fs.mkdirSync(
        path.join(dataDir, "room-alpha", ".agents", ".conversations", "conv-a", "turns"),
        { recursive: true },
      );
      fs.writeFileSync(
        path.join(dataDir, "room-alpha", ".agents", ".conversations", "conv-a", "meta.json"),
        JSON.stringify({
          id: "conv-a",
          title: "Alpha Briefing",
          agentSlug: "analyst",
          status: "completed",
          updatedAt: "2026-12-04T21:00:00Z",
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(
          dataDir,
          "room-alpha",
          ".agents",
          ".conversations",
          "conv-a",
          "turns",
          "001-user.md",
        ),
        "hello",
        "utf8",
      );

      assert.equal((await client.listPersonas()).length, 0);
      assert.equal((await client.listConversations()).length, 0);

      const alphaPersonas = await client.listPersonas({ cabinet: "room-alpha" });
      assert.equal(alphaPersonas.length, 1);
      assert.equal(alphaPersonas[0].slug, "analyst");
      assert.equal(alphaPersonas[0].title, "Alpha Analyst");

      const allPersonas = await client.listPersonas({ includeOtherRooms: true });
      assert.equal(allPersonas.length, 2);

      const alphaConvs = await client.listConversations({
        cabinet: "room-alpha",
        limit: 10,
      });
      assert.equal(alphaConvs.length, 1);
      assert.equal(alphaConvs[0].id, "conv-a");
      assert.equal(alphaConvs[0].turnCount, 1);

      // 19. Persona & multi-turn Conversation CRUD roundtrip
      const writtenPersona = await client.writePersona("architect", {
        cabinet: "room-alpha",
        content:
          "---\nslug: architect\ndisplayName: Rust Architect\nprovider: claude\n---\nSystem prompt.\n",
      });
      assert.equal(writtenPersona.title, "Rust Architect");
      assert.equal(writtenPersona.cabinet, "room-alpha");

      const readPersona = await client.readPersona("architect", "room-alpha");
      assert.equal(readPersona.slug, "architect");

      const createdConv = await client.createConversation({
        id: "conv-live-5a",
        cabinet: "room-alpha",
        agent: "architect",
        title: "Phase 5A Live Test",
        prompt: "Build native conversation persistence.",
      });
      assert.equal(createdConv.id, "conv-live-5a");
      assert.equal(createdConv.turns.length, 1);

      const turn1Agent = await client.appendConversationTurn("conv-live-5a", {
        cabinet: "room-alpha",
        role: "agent",
        content: "Turn 1 response written to transcript.txt.",
        exitCode: 0,
        awaitingInput: true,
      });
      assert.equal(turn1Agent.turn, 1);

      const turn2User = await client.appendConversationTurn("conv-live-5a", {
        cabinet: "room-alpha",
        role: "user",
        content: "Follow up on turn 2.",
      });
      assert.equal(turn2User.turn, 2);

      const turn2Agent = await client.appendConversationTurn("conv-live-5a", {
        cabinet: "room-alpha",
        role: "agent",
        content: "Turn 2 completed.",
        exitCode: 0,
        status: "completed",
        summary: "All turns persisted atomically",
      });
      assert.equal(turn2Agent.turn, 2);

      const convDetail = await client.getConversation("conv-live-5a");
      assert.equal(convDetail.turns.length, 4);
      assert.equal(convDetail.status, "completed");
      assert.equal(convDetail.summary, "All turns persisted atomically");

      const patchedConv = await client.updateConversation("conv-live-5a", {
        title: "Phase 5A Live Test (Verified)",
      });
      assert.equal(patchedConv.title, "Phase 5A Live Test (Verified)");

      assert.equal(
        (await client.deleteConversation("conv-live-5a", "room-alpha")).ok,
        true,
      );
      assert.equal(
        (await client.deletePersona("architect", "room-alpha")).ok,
        true,
      );

      // 20. Native AgentRunner: provider discovery, execution + auto-persist, error classification, cancellation
      const providers = await client.listAgentProviders();
      assert.ok(providers.length >= 8);
      assert.ok(providers.some((p) => p.id === "claude"));
      assert.ok(providers.some((p) => p.id === "codex"));

      const okRun = await client.startAgentRun({
        provider: "custom",
        agent: "analyst",
        cabinet: "room-alpha",
        prompt: "Echo phase 6a marker",
        title: "Phase 6A Run",
        command: "/bin/sh",
        args: ["-c", "echo PHASE6A_RUNNER_LIVE"],
        timeoutSecs: 10,
      });
      assert.ok(okRun.id.startsWith("run-"));
      let finishedOk = okRun;
      const runDeadline = Date.now() + 5_000;
      while (Date.now() < runDeadline && finishedOk.status === "running") {
        await new Promise((r) => setTimeout(r, 50));
        finishedOk = await client.getAgentRun(okRun.id);
      }
      assert.equal(finishedOk.status, "completed");
      assert.equal(finishedOk.exitCode, 0);
      assert.match(finishedOk.stdout, /PHASE6A_RUNNER_LIVE/);

      const persistedRunConv = await client.getConversation(
        finishedOk.conversationId,
        "room-alpha",
      );
      assert.equal(persistedRunConv.status, "completed");
      assert.match(persistedRunConv.transcript ?? "", /PHASE6A_RUNNER_LIVE/);

      const failRun = await client.startAgentRun({
        provider: "custom",
        agent: "analyst",
        cabinet: "room-alpha",
        prompt: "Simulate 429 rate limit",
        command: "/bin/sh",
        args: ["-c", "echo 'HTTP 429 Too Many Requests' >&2; exit 1"],
        timeoutSecs: 10,
      });
      let finishedFail = failRun;
      const failDeadline = Date.now() + 5_000;
      while (Date.now() < failDeadline && finishedFail.status === "running") {
        await new Promise((r) => setTimeout(r, 50));
        finishedFail = await client.getAgentRun(failRun.id);
      }
      assert.equal(finishedFail.status, "failed");
      assert.equal(finishedFail.errorKind, "rate_limited");

      const slowRun = await client.startAgentRun({
        provider: "custom",
        agent: "analyst",
        cabinet: "room-alpha",
        prompt: "Sleep until cancelled",
        command: "/bin/sh",
        args: ["-c", "sleep 30"],
        timeoutSecs: 60,
      });
      const cancelled = await client.cancelAgentRun(slowRun.id);
      assert.equal(cancelled.status, "cancelled");

      const allRuns = await client.listAgentRuns();
      assert.ok(allRuns.length >= 3);

      // 20b. Document sidecars status + Chromium host status
      const docStatus = await client.documentsStatus();
      assert.equal(typeof docStatus.ocrAvailable, "boolean");
      assert.equal(typeof docStatus.xlsxAvailable, "boolean");
      assert.equal(typeof docStatus.genofficeAvailable, "boolean");

      const hostStatus = await client.browserHostStatus();
      assert.equal(hostStatus.running, false);
      assert.ok(hostStatus.profileDir.length > 0);

      // 21. Native Rust supervisor resolves config and finds bundled cabinetd
      if (fs.existsSync(SUPERVISOR_BIN)) {
        const dryRunOut = execFileSync(SUPERVISOR_BIN, ["--dry-run-config"], {
          env: {
            ...process.env,
            CABINET_DATA_DIR: dataDir,
            CABINET_USER_DATA: tmpDir,
          },
          encoding: "utf8",
        });
        const cfg = JSON.parse(dryRunOut) as {
          managedDataDir: string;
          cabinetdBinary: string | null;
        };
        assert.equal(cfg.managedDataDir, dataDir);
        assert.ok(cfg.cabinetdBinary?.endsWith(path.basename(CABINETD_BIN)));
      }
    } finally {
      sseAbort.abort();
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("serves the compiled Vite React 19 SPA directly from cabinetd CABINET_STATIC_DIR", async (t) => {
    const spaDir = path.join(PROJECT_ROOT, "dist", "spa");
    if (!fs.existsSync(CABINETD_BIN) || !fs.existsSync(path.join(spaDir, "index.html"))) {
      t.skip("requires built cabinetd and dist/spa (run npm run core:build && npm run spa:build)");
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-spa-e2e-"));
    const dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const port = await getFreePort();
    let child: ChildProcess | null = null;

    try {
      child = spawn(CABINETD_BIN, [], {
        env: {
          ...process.env,
          CABINET_DATA_DIR: dataDir,
          CABINET_DATA_PARENT_DIR: tmpDir,
          CABINET_CORE_HOST: "127.0.0.1",
          CABINET_CORE_PORT: String(port),
          CABINET_CORE_DISABLE_WATCHER: "1",
          CABINET_STATIC_DIR: spaDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      const client = new CabinetCoreClient({ baseUrl });
      await waitForHealth(client);

      const indexRes = await fetch(`${baseUrl}/`);
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/);
      const html = await indexRes.text();
      assert.match(html, /<div id="root"/);
      const jsMatch = html.match(/src="(\/assets\/[^"]+\.js)"/);
      assert.ok(jsMatch, "built index.html should reference a hashed Vite JS bundle");

      const jsRes = await fetch(`${baseUrl}${jsMatch[1]}`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get("content-type") ?? "", /javascript/);
      assert.match(jsRes.headers.get("cache-control") ?? "", /immutable/);

      const clientRoute = await fetch(`${baseUrl}/tasks/conv-demo`);
      assert.equal(clientRoute.status, 200);
      assert.match(clientRoute.headers.get("content-type") ?? "", /text\/html/);

      const missingApi = await fetch(`${baseUrl}/v1/nonexistent`);
      assert.equal(missingApi.status, 404);

      // Verify full standalone SPA /api/* compatibility lifecycle directly against cabinetd
      fs.mkdirSync(path.join(dataDir, "work"), { recursive: true });
      fs.writeFileSync(path.join(dataDir, "work", ".cabinet"), "name: Work\n", "utf8");

      const apiHealth = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
        status: string;
        core: string;
      };
      assert.equal(apiHealth.status, "ok");
      assert.equal(apiHealth.core, "rust");

      const authCheck = (await (await fetch(`${baseUrl}/api/auth/check`)).json()) as {
        authenticated: boolean;
        authEnabled: boolean;
      };
      assert.equal(authCheck.authenticated, true);
      assert.equal(authCheck.authEnabled, false);

      const createPageRes = await fetch(`${baseUrl}/api/pages/work/roadmap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Rust Roadmap" }),
      });
      assert.equal(createPageRes.status, 201);

      const putPageRes = await fetch(`${baseUrl}/api/pages/work/roadmap`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "# Roadmap\nPhase8SpaToken lives directly in cabinetd.",
          frontmatter: {
            title: "Rust Roadmap",
            customField: "rust-spa-preserved",
            tags: ["rust", "vite"],
          },
        }),
      });
      assert.equal(putPageRes.status, 200);

      const gotPage = (await (await fetch(`${baseUrl}/api/pages/work/roadmap`)).json()) as {
        path: string;
        assetBase: string;
        content: string;
        frontmatter: Record<string, unknown>;
      };
      assert.equal(gotPage.assetBase, "work");
      assert.equal(gotPage.frontmatter.customField, "rust-spa-preserved");
      assert.match(gotPage.content, /Phase8SpaToken/);

      const apiSearch = (await (
        await fetch(`${baseUrl}/api/search?q=Phase8SpaToken&cabinet=work`)
      ).json()) as { pages: Array<{ path: string }> };
      assert.equal(apiSearch.pages.length, 1);
      assert.equal(apiSearch.pages[0].path, "work/roadmap");

      const renameRes = (await (
        await fetch(`${baseUrl}/api/pages/work/roadmap`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rename: "roadmap-v2" }),
        })
      ).json()) as { ok: boolean; newPath: string };
      assert.equal(renameRes.ok, true);
      assert.equal(renameRes.newPath, "work/roadmap-v2");

      const setActive = await fetch(`${baseUrl}/api/rooms/active`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ room: "work", path: "work/roadmap-v2" }),
      });
      assert.equal(setActive.status, 200);

      const apiRooms = (await (await fetch(`${baseUrl}/api/rooms`)).json()) as {
        rooms: Array<{ path: string }>;
        reopen: { room: string; path: string };
      };
      assert.ok(apiRooms.rooms.some((r) => r.path === "work"));
      assert.equal(apiRooms.reopen.path, "work/roadmap-v2");

      const saveBm = await fetch(`${baseUrl}/api/browser/bookmarks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "addBookmark",
          name: "Cabinet",
          url: "https://runcabinet.com",
        }),
      });
      assert.equal(saveBm.status, 200);
      const getBm = (await (await fetch(`${baseUrl}/api/browser/bookmarks`)).json()) as {
        version: number;
        roots: { bookmark_bar: { children: Array<{ id: string; name: string; url: string }> } };
      };
      assert.equal(getBm.version, 1);
      assert.equal(getBm.roots.bookmark_bar.children[0]?.name, "Cabinet");
      assert.equal(getBm.roots.bookmark_bar.children[0]?.url, "https://runcabinet.com");

      const delPage = await fetch(`${baseUrl}/api/pages/work/roadmap-v2`, {
        method: "DELETE",
      });
      assert.equal(delPage.status, 200);

      // Phase 9 SPA workspace routes: upload, canvas, user profile, skills, documents status
      const uploadRes = await fetch(`${baseUrl}/api/upload/work/hello.txt`, {
        method: "POST",
        body: "uploaded-via-cabinetd",
      });
      assert.equal(uploadRes.status, 200);

      const canvasPut = await fetch(`${baseUrl}/api/canvas?path=work/board.canvas`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodes: [{ id: "n1", text: "Rust Core" }], edges: [] }),
      });
      assert.equal(canvasPut.status, 200);
      const canvasGet = (await (
        await fetch(`${baseUrl}/api/canvas?path=work/board.canvas`)
      ).json()) as { nodes: Array<{ id: string }> };
      assert.equal(canvasGet.nodes[0].id, "n1");

      const profilePut = await fetch(`${baseUrl}/api/user/profile`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile: { name: "Olivier", displayName: "Olivier", role: "Founder" } }),
      });
      assert.equal(profilePut.status, 200);
      const profileGet = (await (
        await fetch(`${baseUrl}/api/user/profile`)
      ).json()) as { profile: { name: string; displayName: string } };
      assert.equal(profileGet.profile.name, "Olivier");
      assert.equal(profileGet.profile.displayName, "Olivier");

      const skillsRes = (await (
        await fetch(`${baseUrl}/api/agents/skills`)
      ).json()) as { skills: unknown[] };
      assert.ok(Array.isArray(skillsRes.skills));

      const docsStatusCompat = (await (
        await fetch(`${baseUrl}/api/documents/status`)
      ).json()) as { ocrAvailable: boolean };
      assert.equal(typeof docsStatusCompat.ocrAvailable, "boolean");
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
