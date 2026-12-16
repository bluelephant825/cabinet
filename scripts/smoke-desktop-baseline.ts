#!/usr/bin/env node
/**
 * Repeatable P0 baseline smoke test for the Node-free Cabinet desktop stack.
 *
 * Verifies:
 *   1. Packaged `dist/Cabinet.app` invariants (Node-free layout, codesign,
 *      Chromium version, isolated `CabinetSupervisor --dry-run-config`).
 *   2. `cabinetd` + `dist/spa` vertical journey against an isolated copy of
 *      `test/support/fixtures/seed-cabinet`: open note, edit/save, navigate to
 *      a local test article, switch back, import a synthetic PDF, verify tree
 *      refresh and git/file history, quit and reopen, verify persistence.
 *   3. Browser security policy, default-deny automation, run ownership &
 *      revocation, and agent cancel endpoint checks.
 *   4. Optional `--live-chromium` host-mode launch via `createTestChromiumLauncher`
 *      (`--remote-debugging-pipe` + `--use-mock-keychain`, never TCP debug ports).
 *
 * Usage:
 *   npx tsx scripts/smoke-desktop-baseline.ts [--out path/to/report.json] [--live-chromium]
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

import { readProcessRssBytes } from "../test/support/desktop-spa-harness";
import { createTestChromiumLauncher } from "../test/support/test-chromium-launcher";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED_CABINET = path.join(REPO_ROOT, "test/support/fixtures/seed-cabinet");

interface CheckRecord {
  name: string;
  status: "passed" | "skipped" | "failed";
  durationMs: number;
  details: Record<string, unknown>;
}

interface TreeNodeLike {
  name?: string;
  path?: string;
  children?: TreeNodeLike[];
}

function parseArgs(argv: string[]) {
  const outIdx = argv.indexOf("--out");
  return {
    outPath: outIdx >= 0 ? argv[outIdx + 1] ?? null : null,
    liveChromium: argv.includes("--live-chromium"),
  };
}

function sanitizeValue(value: unknown, homeDir: string): unknown {
  if (typeof value === "string") {
    const escapedHome = homeDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return value.replace(new RegExp(escapedHome, "g"), "~");
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, homeDir));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeValue(v, homeDir);
    }
    return out;
  }
  return value;
}

function makePdfBytes(text: string): Buffer {
  const escaped = text.replace(/[()\\]/g, "\\$&");
  const stream = `BT /F1 16 Tf 60 740 Td (${escaped}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate ephemeral port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "not started";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        return (await res.json()) as Record<string, unknown>;
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url} (${lastError})`);
}

async function stopChild(child: ChildProcess | null, timeoutMs = 5000): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function listChildPids(ppid: number): number[] {
  try {
    const out = execFileSync("pgrep", ["-P", String(ppid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return [];
    return out
      .split(/\s+/)
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isFinite(n));
  } catch {
    return [];
  }
}

function collectTreeNodes(nodes: TreeNodeLike[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (typeof node.path === "string") out.push(node.path);
    if (Array.isArray(node.children)) collectTreeNodes(node.children, out);
  }
  return out;
}

function resolveBundledOrTargetCabinetd(): string {
  const candidates = [
    path.join(REPO_ROOT, "dist/Cabinet.app/Contents/MacOS/cabinetd"),
    path.join(REPO_ROOT, "target/release/cabinetd"),
    path.join(REPO_ROOT, "target/debug/cabinetd"),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(`No cabinetd binary found (checked ${candidates.join(", ")})`);
  }
  return found;
}

function resolveBundledOrDistSpa(): string {
  const candidates = [
    path.join(REPO_ROOT, "dist/Cabinet.app/Contents/Resources/spa"),
    path.join(REPO_ROOT, "dist/spa"),
  ];
  const found = candidates.find((p) => existsSync(path.join(p, "index.html")));
  if (!found) {
    throw new Error(`No SPA bundle found (checked ${candidates.join(", ")})`);
  }
  return found;
}

async function spawnCabinetd(opts: {
  bin: string;
  spaDir: string;
  dataDir: string;
  userDataDir: string;
  homeDir: string;
  token: string;
  chromiumPath?: string;
  hostMode?: boolean;
}) {
  const port = await freePort();
  const appUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: opts.homeDir,
    CABINET_DATA_DIR: opts.dataDir,
    CABINET_DATA_PARENT_DIR: opts.dataDir,
    CABINET_USER_DATA: opts.userDataDir,
    CABINET_STATIC_DIR: opts.spaDir,
    CABINET_CORE_HOST: "127.0.0.1",
    CABINET_CORE_PORT: String(port),
    CABINET_APP_ORIGIN: appUrl,
    CABINET_DAEMON_TOKEN: opts.token,
    CABINET_CORE_DISABLE_WATCHER: "0",
    KB_PASSWORD: "",
  };
  if (opts.chromiumPath) {
    env.CABINET_CHROMIUM_PATH = opts.chromiumPath;
  } else {
    delete env.CABINET_CHROMIUM_PATH;
  }
  env.CABINET_BROWSER_HOST_MODE = opts.hostMode ? "1" : "0";
  delete env.CABINET_BROWSER_DEBUG_PORT;

  const t0 = performance.now();
  const child = spawn(opts.bin, [], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs: string[] = [];
  child.stdout?.on("data", (d) => logs.push(String(d)));
  child.stderr?.on("data", (d) => logs.push(String(d)));

  try {
    const health = await waitForHealth(`${appUrl}/api/health`, 30_000);
    const bootMs = Math.round((performance.now() - t0) * 100) / 100;
    return {
      child,
      port,
      appUrl,
      bootMs,
      health,
      logs: () => logs.join(""),
    };
  } catch (err) {
    await stopChild(child);
    throw new Error(
      `${err instanceof Error ? err.message : String(err)}\n--- cabinetd log ---\n${logs.join("").slice(-2000)}`,
    );
  }
}

async function main() {
  const { outPath, liveChromium } = parseArgs(process.argv.slice(2));
  const homeDir = os.homedir();
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-p0-smoke-"));
  const checks: CheckRecord[] = [];
  let articleServer: http.Server | null = null;
  let activeDaemon: ChildProcess | null = null;

  const record = async (
    name: string,
    fn: () => Promise<Record<string, unknown>>,
  ) => {
    const t0 = performance.now();
    try {
      const details = await fn();
      checks.push({
        name,
        status: "passed",
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
        details,
      });
      console.log(`PASS ${name} (${Math.round(performance.now() - t0)} ms)`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      checks.push({
        name,
        status: "failed",
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
        details: { error: message },
      });
      console.error(`FAIL ${name}: ${message}`);
      throw err;
    }
  };

  try {
    // 1. Packaged Cabinet.app invariants & isolated supervisor dry-run
    await record("packaged-bundle-and-supervisor-isolation", async () => {
      const appBundle = path.join(REPO_ROOT, "dist/Cabinet.app");
      assert.equal(existsSync(appBundle), true, "dist/Cabinet.app must exist");

      const expectedBins = [
        "Contents/MacOS/Cabinet",
        "Contents/MacOS/CabinetSupervisor",
        "Contents/MacOS/cabinetd",
        "Contents/MacOS/Chromium",
        "Contents/Resources/spa/index.html",
      ];
      for (const rel of expectedBins) {
        assert.equal(
          existsSync(path.join(appBundle, rel)),
          true,
          `Missing packaged file: ${rel}`,
        );
      }

      // Node-free verification: neither bin/node nor server.js may be staged.
      assert.equal(existsSync(path.join(appBundle, "Contents/Resources/app/bin/node")), false);
      assert.equal(existsSync(path.join(appBundle, "Contents/Resources/app/server.js")), false);

      const chromiumVersion = execFileSync(
        path.join(appBundle, "Contents/MacOS/Chromium"),
        ["--version"],
        { encoding: "utf8" },
      ).trim();
      execFileSync("codesign", ["--verify", "--deep", "--strict", appBundle], {
        stdio: "pipe",
      });

      const supData = path.join(tempRoot, "sup-data");
      const supUser = path.join(tempRoot, "sup-user");
      await fs.cp(SEED_CABINET, supData, { recursive: true });
      await fs.mkdir(supUser, { recursive: true });
      const dryRunRaw = execFileSync(
        path.join(appBundle, "Contents/MacOS/CabinetSupervisor"),
        ["--dry-run-config"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: path.join(tempRoot, "sup-home"),
            CABINET_DATA_DIR: supData,
            CABINET_USER_DATA: supUser,
          },
        },
      );
      const dryRun = JSON.parse(dryRunRaw) as {
        nodeFreeMode: boolean;
        managedDataDir: string;
        userDataDir: string;
      };
      const realTempRoot = await fs.realpath(tempRoot);
      const realManagedDataDir = await fs.realpath(dryRun.managedDataDir);
      const realUserDataDir = await fs.realpath(dryRun.userDataDir);
      assert.equal(dryRun.nodeFreeMode, true, "Expected nodeFreeMode=true");
      assert.equal(
        realManagedDataDir.startsWith(realTempRoot),
        true,
        `managedDataDir escaped tempRoot: ${dryRun.managedDataDir}`,
      );
      assert.equal(
        realUserDataDir.startsWith(realTempRoot),
        true,
        `userDataDir escaped tempRoot: ${dryRun.userDataDir}`,
      );

      return {
        chromiumVersion,
        codesign: "strict-ok",
        nodeFreeMode: dryRun.nodeFreeMode,
      };
    });

    // Start local synthetic article server for browse/article checks
    articleServer = http.createServer((req, res) => {
      if (req.url === "/article.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          "<!doctype html><html><head><title>Local Baseline Article</title></head><body><main><h1>Local Test Article</h1><p>Synthetic article content for P0 baseline.</p></main></body></html>",
        );
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    await new Promise<void>((resolve) => articleServer?.listen(0, "127.0.0.1", resolve));
    const articleAddr = articleServer.address();
    assert(articleAddr && typeof articleAddr !== "string");
    const articleUrl = `http://127.0.0.1:${articleAddr.port}/article.html`;

    const cabinetdBin = resolveBundledOrTargetCabinetd();
    const spaDir = resolveBundledOrDistSpa();
    const smokeDataDir = path.join(tempRoot, "smoke-data");
    const smokeUserData = path.join(tempRoot, "smoke-user-data");
    const smokeHome = path.join(tempRoot, "smoke-home");
    const token = crypto.randomBytes(24).toString("hex");

    await fs.cp(SEED_CABINET, smokeDataDir, { recursive: true });
    await fs.mkdir(path.join(smokeDataDir, ".agents/.config"), { recursive: true });
    await fs.writeFile(
      path.join(smokeDataDir, ".agents/.config/workspace.json"),
      JSON.stringify(
        {
          exists: true,
          version: 2,
          home: { name: "Home" },
          room: {
            id: "research-01",
            type: "office",
            name: "Research",
            slug: "research",
          },
          cabinet: {
            name: "P0 Baseline",
            description: "Synthetic P0 baseline fixture",
            size: "",
          },
          setupDate: "2026-01-01T00:00:00.000Z",
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    await fs.mkdir(path.join(smokeDataDir, "research"), { recursive: true });
    await fs.writeFile(path.join(smokeDataDir, "research/.cabinet"), "name: Research\n", "utf8");
    await fs.writeFile(
      path.join(smokeDataDir, "research/index.md"),
      "---\ntitle: Research\n---\n\n# Research\n\nSynthetic research room.\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(smokeDataDir, "research/baseline-note.md"),
      "---\ntitle: Baseline Note\n---\n\nInitial baseline body.\n",
      "utf8",
    );
    await fs.mkdir(smokeHome, { recursive: true });

    // Initialize isolated git repository inside synthetic data dir
    execFileSync("git", ["init"], { cwd: smokeDataDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Cabinet Smoke"], {
      cwd: smokeDataDir,
      stdio: "pipe",
    });
    execFileSync("git", ["config", "user.email", "smoke@example.invalid"], {
      cwd: smokeDataDir,
      stdio: "pipe",
    });
    execFileSync("git", ["add", "."], { cwd: smokeDataDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "Initial synthetic fixture"], {
      cwd: smokeDataDir,
      stdio: "pipe",
    });

    // 2. Vertical SPA + cabinetd document, article, PDF import, history, restart check
    await record("vertical-spa-note-article-pdf-history-restart", async () => {
      const boot1 = await spawnCabinetd({
        bin: cabinetdBin,
        spaDir,
        dataDir: smokeDataDir,
        userDataDir: smokeUserData,
        homeDir: smokeHome,
        token,
      });
      activeDaemon = boot1.child;
      assert.equal(boot1.health.core, "rust");
      assert.equal(
        await fs.realpath(String(boot1.health.dataDir)),
        await fs.realpath(smokeDataDir),
      );
      const childPids = listChildPids(boot1.child.pid ?? -1);
      const rss1MiB = (() => {
        const b = readProcessRssBytes(boot1.child.pid);
        return b ? Math.round((b / 1024 ** 2) * 100) / 100 : null;
      })();

      const browser = await chromium.launch({ headless: true });
      try {
        const context = await browser.newContext();
        await context.addInitScript(() => {
          window.localStorage.setItem("cabinet.dataDirConfirmed", "1");
          window.localStorage.setItem("cabinet.tour-done", "1");
        });
        const page = await context.newPage();
        const pageErrors: string[] = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));

        await page.goto(`${boot1.appUrl}/room/research/baseline-note`, {
          waitUntil: "domcontentloaded",
        });
        const editor = page.locator(".ProseMirror").first();
        try {
          await editor.waitFor({ state: "visible", timeout: 15_000 });
        } catch (waitErr) {
          const bodySnippet = await page.locator("body").innerText().catch(() => "");
          throw new Error(
            `${waitErr instanceof Error ? waitErr.message : String(waitErr)} | url=${page.url()} | pageErrors=${JSON.stringify(pageErrors)} | body=${JSON.stringify(bodySnippet.slice(0, 400))}`,
          );
        }
        assert.equal(
          (await editor.innerText()).includes("Initial baseline body."),
          true,
          "Fixture note body missing",
        );

        await editor.click();
        await page.keyboard.press("End");
        await page.keyboard.type(" Edited in P0 smoke.");

        // Navigate to local synthetic article in a second page, then switch back
        const articlePage = await context.newPage();
        await articlePage.goto(articleUrl, { waitUntil: "domcontentloaded" });
        const articleText = await articlePage.locator("main").innerText();
        assert.equal(articleText.includes("Synthetic article content for P0 baseline."), true);
        await articlePage.close();

        // Flush save via route navigation and poll disk
        await page.goto(`${boot1.appUrl}/room/research`, { waitUntil: "domcontentloaded" });
        const pollDeadline = Date.now() + 10_000;
        let savedContent = "";
        while (Date.now() < pollDeadline) {
          savedContent = await fs.readFile(
            path.join(smokeDataDir, "research/baseline-note.md"),
            "utf8",
          );
          if (savedContent.includes("Edited in P0 smoke.")) break;
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.equal(
          savedContent.includes("Edited in P0 smoke."),
          true,
          "Edited note was not persisted to disk",
        );

        await page.goto(`${boot1.appUrl}/room/research/baseline-note`, {
          waitUntil: "domcontentloaded",
        });
        await page.locator(".ProseMirror").first().waitFor({ state: "visible", timeout: 30_000 });
        assert.equal(
          (await page.locator(".ProseMirror").first().innerText()).includes("Edited in P0 smoke."),
          true,
        );

        // Import fixture PDF once via /api/upload
        const pdfBytes = makePdfBytes("P0 baseline synthetic paper");
        const uploadRes = await fetch(
          `${boot1.appUrl}/api/upload/research?name=fixture-paper.pdf`,
          {
            method: "POST",
            headers: { "content-type": "application/pdf" },
            body: new Uint8Array(pdfBytes),
          },
        );
        assert.equal(uploadRes.status, 200, `PDF upload failed: ${uploadRes.status}`);
        const uploadJson = (await uploadRes.json()) as { ok?: boolean; path?: string };
        assert.equal(uploadJson.ok, true);

        const treeRes = await fetch(`${boot1.appUrl}/api/tree?fresh=1`);
        assert.equal(treeRes.status, 200);
        const treeJson = (await treeRes.json()) as TreeNodeLike[] | { tree?: TreeNodeLike[] };
        const treeNodes = Array.isArray(treeJson) ? treeJson : (treeJson.tree ?? []);
        const treePaths = collectTreeNodes(treeNodes);
        assert.equal(
          treePaths.some((p) => p.endsWith("research/fixture-paper.pdf")),
          true,
          "Imported PDF missing from refreshed tree",
        );

        const assetRes = await fetch(`${boot1.appUrl}/api/assets/research/fixture-paper.pdf`);
        assert.equal(assetRes.status, 200);
        const assetHeader = Buffer.from(await assetRes.arrayBuffer()).subarray(0, 8).toString("latin1");
        assert.equal(assetHeader.startsWith("%PDF-1.4"), true);

        // Commit changes in isolated git repo & verify file history
        const commitRes = await fetch(`${boot1.appUrl}/v1/git/commit`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ message: "P0 baseline smoke commit" }),
        });
        assert.equal(commitRes.status, 200);
        const historyRes = await fetch(
          `${boot1.appUrl}/api/history/file?path=${encodeURIComponent("research/baseline-note.md")}`,
        );
        assert.equal(historyRes.status, 200);
        const historyJson = (await historyRes.json()) as { commits?: unknown[] };
        assert.equal((historyJson.commits?.length ?? 0) >= 1, true, "Expected >=1 git history entry");
        assert.deepEqual(pageErrors, []);
        await context.close();
      } finally {
        await browser.close();
      }

      // Quit and reopen on the same isolated data directory
      await stopChild(boot1.child);
      activeDaemon = null;

      const boot2 = await spawnCabinetd({
        bin: cabinetdBin,
        spaDir,
        dataDir: smokeDataDir,
        userDataDir: smokeUserData,
        homeDir: smokeHome,
        token,
      });
      activeDaemon = boot2.child;

      const browser2 = await chromium.launch({ headless: true });
      try {
        const context2 = await browser2.newContext();
        await context2.addInitScript(() => {
          window.localStorage.setItem("cabinet.dataDirConfirmed", "1");
          window.localStorage.setItem("cabinet.tour-done", "1");
        });
        const page2 = await context2.newPage();
        await page2.goto(`${boot2.appUrl}/room/research/baseline-note`, {
          waitUntil: "domcontentloaded",
        });
        await page2.locator(".ProseMirror").first().waitFor({ state: "visible", timeout: 30_000 });
        assert.equal(
          (await page2.locator(".ProseMirror").first().innerText()).includes("Edited in P0 smoke."),
          true,
          "Edited note did not survive restart",
        );

        const researchEntries = await fs.readdir(path.join(smokeDataDir, "research"));
        const pdfMatches = researchEntries.filter((f) => f.endsWith(".pdf"));
        assert.deepEqual(pdfMatches, ["fixture-paper.pdf"]);

        const treeAfter = (await (await fetch(`${boot2.appUrl}/api/tree`)).json()) as
          | TreeNodeLike[]
          | { tree?: TreeNodeLike[] };
        const nodesAfter = Array.isArray(treeAfter) ? treeAfter : (treeAfter.tree ?? []);
        const pathsAfter = collectTreeNodes(nodesAfter);
        assert.equal(
          pathsAfter.some((p) => p.endsWith("research/fixture-paper.pdf")),
          true,
        );

        // 3. Browser policy, default-deny automation, run ownership & cancel endpoint
        const unauthTree = await fetch(`${boot2.appUrl}/v1/tree`);
        assert.equal(unauthTree.status, 401, "Expected 401 on unauthenticated /v1/tree");

        const autoStatus = (await (
          await fetch(`${boot2.appUrl}/api/browser/automation/status`)
        ).json()) as { enabled?: boolean; installed?: boolean };
        assert.equal(autoStatus.enabled, false, "Browser automation must default to disabled");

        const extStatus = (await (
          await fetch(`${boot2.appUrl}/api/browser/extensions`)
        ).json()) as { extensions?: unknown[] };
        assert.equal(Array.isArray(extStatus.extensions), true);

        const checkPolicy = async (url: string, clientOrigin: string) => {
          const res = await fetch(`${boot2.appUrl}/v1/browser/policy/validate-url`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ url, clientOrigin }),
          });
          assert.equal(res.status, 200);
          return (await res.json()) as { allowed: boolean; loopbackEligible: boolean };
        };
        assert.equal((await checkPolicy("https://example.com", "http://127.0.0.1:4000")).allowed, true);
        assert.equal((await checkPolicy("javascript:alert(1)", "http://127.0.0.1:4000")).allowed, false);
        assert.equal((await checkPolicy("file:///etc/passwd", "http://127.0.0.1:4000")).allowed, false);
        assert.equal(
          (await checkPolicy("https://example.com", "https://192.168.1.50:3000")).loopbackEligible,
          false,
        );

        const runRes = await fetch(`${boot2.appUrl}/v1/browser/automation/runs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ runId: "p0-smoke-run", hiddenOrigin: boot2.appUrl }),
        });
        assert.equal(runRes.status, 200);

        const regRes = await fetch(`${boot2.appUrl}/v1/browser/automation/runs/p0-smoke-run/targets`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ targetId: "agent-tab-1" }),
        });
        assert.equal(regRes.status, 200);

        const canCloseAgent = (await (
          await fetch(
            `${boot2.appUrl}/v1/browser/automation/runs/p0-smoke-run/targets/agent-tab-1/can-close`,
            { headers: { authorization: `Bearer ${token}` } },
          )
        ).json()) as { canClose: boolean };
        assert.equal(canCloseAgent.canClose, true);

        const canCloseUser = (await (
          await fetch(
            `${boot2.appUrl}/v1/browser/automation/runs/p0-smoke-run/targets/user-tab-1/can-close`,
            { headers: { authorization: `Bearer ${token}` } },
          )
        ).json()) as { canClose: boolean };
        assert.equal(canCloseUser.canClose, false);

        const relRes = await fetch(`${boot2.appUrl}/v1/browser/automation/runs/p0-smoke-run`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(relRes.status, 200);

        const afterRelease = await fetch(
          `${boot2.appUrl}/v1/browser/automation/runs/p0-smoke-run/targets/agent-tab-1/can-close`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        assert.equal(afterRelease.status, 404);

        const cancelMissing = await fetch(`${boot2.appUrl}/v1/agents/runs/nonexistent-p0/cancel`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(cancelMissing.status, 404);

        await context2.close();
      } finally {
        await browser2.close();
        await stopChild(boot2.child);
        activeDaemon = null;
      }

      return {
        boot1Ms: boot1.bootMs,
        boot2Ms: boot2.bootMs,
        cabinetdRssMiB: rss1MiB,
        cabinetdChildPids: childPids.length,
        pdfCountAfterRestart: 1,
        extensionsStubCount: 0,
        automationDefaultEnabled: false,
      };
    });

    // 4. Optional live Chromium host-mode check (--remote-debugging-pipe + mock keychain)
    if (liveChromium) {
      await record("live-chromium-host-pipe", async () => {
        const realChromium = path.join(REPO_ROOT, "dist/Cabinet.app/Contents/MacOS/Chromium");
        const wrapper = await createTestChromiumLauncher(tempRoot, realChromium);
        const liveData = path.join(tempRoot, "live-data");
        const liveUserData = path.join(tempRoot, "live-user-data");
        const liveHome = path.join(tempRoot, "live-home");
        await fs.cp(SEED_CABINET, liveData, { recursive: true });
        await fs.mkdir(liveHome, { recursive: true });

        const boot = await spawnCabinetd({
          bin: cabinetdBin,
          spaDir,
          dataDir: liveData,
          userDataDir: liveUserData,
          homeDir: liveHome,
          token,
          chromiumPath: wrapper,
          hostMode: true,
        });
        activeDaemon = boot.child;
        try {
          const launchRes = await fetch(`${boot.appUrl}/browser/launch`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          });
          assert.equal(launchRes.status, 200, `launch failed: ${launchRes.status}`);

          const statusDeadline = Date.now() + 20_000;
          let browserStatus: Record<string, unknown> = {};
          while (Date.now() < statusDeadline) {
            browserStatus = (await (
              await fetch(`${boot.appUrl}/api/browser/status`)
            ).json()) as Record<string, unknown>;
            if (browserStatus.running === true) break;
            await new Promise((r) => setTimeout(r, 200));
          }
          assert.equal(browserStatus.running, true, "Chromium did not report running");
          assert.equal(browserStatus.hostMode, true, "Chromium did not report hostMode=true");

          const openRes = await fetch(`${boot.appUrl}/api/browser/tabs`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: articleUrl }),
          });
          assert.equal(openRes.status, 200);
          const openJson = (await openRes.json()) as { tab?: { id?: string } };
          const tabId = openJson.tab?.id;
          assert.ok(tabId, "Expected tab id from POST /api/browser/tabs");

          let extractedText = "";
          const extractDeadline = Date.now() + 15_000;
          while (Date.now() < extractDeadline) {
            const exRes = await fetch(
              `${boot.appUrl}/api/browser/tabs/${encodeURIComponent(tabId)}/extract`,
            );
            if (exRes.ok) {
              const exJson = (await exRes.json()) as { text?: string };
              extractedText = exJson.text ?? "";
              if (extractedText.includes("Synthetic article content for P0 baseline.")) break;
            }
            await new Promise((r) => setTimeout(r, 250));
          }
          assert.equal(
            extractedText.includes("Synthetic article content for P0 baseline."),
            true,
            `Failed to extract local article via CDP pipe: ${extractedText.slice(0, 200)}`,
          );

          const browserPid =
            typeof browserStatus.pid === "number" ? browserStatus.pid : undefined;
          const childPids = browserPid ? listChildPids(browserPid) : [];
          return {
            chromiumPidPresent: typeof browserPid === "number",
            chromiumHelperCount: childPids.length,
          };
        } finally {
          await stopChild(boot.child);
          activeDaemon = null;
        }
      });
    } else {
      checks.push({
        name: "live-chromium-host-pipe",
        status: "skipped",
        durationMs: 0,
        details: { reason: "Pass --live-chromium in an interactive macOS GUI session to run." },
      });
      console.log("SKIP live-chromium-host-pipe (pass --live-chromium to run)");
    }

    const report = sanitizeValue(
      {
        recordedAt: new Date().toISOString(),
        os: `${os.platform()} ${os.release()} (${os.arch()})`,
        nodeVersion: process.version,
        liveChromiumRequested: liveChromium,
        checks,
      },
      homeDir,
    );

    if (outPath) {
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      console.log(`Wrote sanitized smoke report to ${outPath}`);
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await stopChild(activeDaemon);
    if (articleServer) {
      await new Promise<void>((resolve) => articleServer?.close(() => resolve()));
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
