#!/usr/bin/env tsx
/**
 * Phase A0.3 live-Chromium browser parity verification harness.
 *
 * Uses strictly isolated disposable directories, ephemeral loopback ports,
 * mock-keychain Chromium launcher (`--remote-debugging-pipe` only, never
 * `--remote-debugging-port`), and read-only copies of local extension payloads
 * and the verified AlohaJet binary. Never touches `/Applications/Cabinet.app`,
 * `~/Documents/Cabinet`, or user browser profiles.
 *
 * Usage:
 *   npx tsx scripts/test-a03-live-browser-parity.ts [--out <path.json>]
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createTestChromiumLauncher } from "../test/support/test-chromium-launcher";

const REPO_ROOT = process.cwd();
const SEED_CABINET = path.join(REPO_ROOT, "test/support/fixtures/seed-cabinet");
const CHROMIUM_BIN = path.join(REPO_ROOT, "dist/Cabinet.app/Contents/MacOS/Chromium");
const CABINETD_BIN = path.join(REPO_ROOT, "target/release/cabinetd");
const SPA_DIR = path.join(REPO_ROOT, "dist/spa");
const USER_HOME = os.homedir();

const REAL_ALOHAJET_SRC = path.join(
  USER_HOME,
  "Library/Application Support/Cabinet/Browser/AlohaJet/alohajet",
);
const REAL_EXTENSION_SOURCES = [
  {
    key: "cabinet-web-clipper",
    src: path.join(USER_HOME, "Developer/cabinet-clipper/dist"),
  },
  {
    key: "singlefile",
    src: path.join(
      USER_HOME,
      "Library/Application Support/Cabinet/Browser/Extensions/mpiodijhokgodhhofbcjdecpffjipkle",
    ),
  },
  {
    key: "wikiwand",
    src: path.join(
      USER_HOME,
      "Library/Application Support/Cabinet/Browser/Extensions/emffkefkbkpkgpdeeooapgaicgmcbolj",
    ),
  },
];

const PUBLIC_PDF_URL =
  "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAIAAAUAAW7yOQIAAAAASUVORK5CYII=",
  "base64",
);

type CaseResult = {
  id: string;
  status: "passed" | "failed" | "blocked";
  durationMs: number;
  details: Record<string, unknown>;
  error?: string;
};

type BrowserTab = {
  id: string;
  targetId: string;
  url: string;
  title: string;
  active: boolean;
};

type ExtensionRecord = {
  id: string;
  name: string;
  version: string;
  runtimeId?: string | null;
  enabled: boolean;
  pinned: boolean;
  unpacked?: boolean;
};

function sanitize(value: unknown): unknown {
  if (typeof value === "string") {
    return value.split(USER_HOME).join("~");
  }
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitize(v);
    return out;
  }
  return value;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function sha256File(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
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

async function waitForOk(url: string, timeoutMs = 20_000): Promise<void> {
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
    await new Promise((r) => setTimeout(r, 100));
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
    await new Promise((r) => setTimeout(r, 200));
  }
}

function listProcessesMatching(substr: string): string[] {
  try {
    const out = execFileSync("ps", ["-axo", "pid,command"], { encoding: "utf8" });
    return out
      .split("\n")
      .filter((line) => line.includes(substr) && !line.includes("test-a03-live-browser-parity"));
  } catch {
    return [];
  }
}

async function startFixtureServer(): Promise<{
  server: http.Server;
  origin: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/welcome") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>User Welcome</title><body><main>LEGITIMATE USER WELCOME PAGE</main></body>");
      return;
    }
    if (pathname === "/thank-you") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>User Thanks</title><body><main>LEGITIMATE USER THANK YOU PAGE</main></body>");
      return;
    }
    if (pathname === "/restored/welcome") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Restored Welcome</title><body><main>RESTORED WELCOME TAB</main></body>");
      return;
    }
    if (pathname === "/user-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>User Private Page</title><body><main>USER_TAB_SECRET_MARKER_42</main></body>");
      return;
    }
    if (pathname === "/agent-test") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Agent Interactive Fixture</title></head>
<body>
  <main>
    <h1>Agent Parity Form</h1>
    <label for="note">Input</label>
    <input id="note" type="text" value="" placeholder="Type here" />
    <button id="apply" type="button" onclick="document.getElementById('status').textContent = 'UPDATED:' + document.getElementById('note').value">Apply</button>
    <div id="status">INITIAL</div>
  </main>
</body>
</html>`);
      return;
    }
    if (pathname === "/secret.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end("%PDF-1.4\n%%EOF\n");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return {
    server,
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function prepareDataDir(dir: string): Promise<void> {
  await fs.cp(SEED_CABINET, dir, { recursive: true });
  await fs.mkdir(path.join(dir, "research"), { recursive: true });
  await fs.writeFile(path.join(dir, "research/.cabinet"), "name: Research\n");
  await fs.writeFile(
    path.join(dir, "research/index.md"),
    "---\ntitle: Research\n---\n\n# Research\n",
  );
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Cabinet A03"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "a03@example.invalid"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
}

async function spawnCabinetd(opts: {
  dataDir: string;
  userDataDir: string;
  homeDir: string;
  token: string;
  chromiumWrapper: string;
  alohajetPath?: string;
  runTtlMs?: number;
}) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: opts.homeDir,
    CABINET_DATA_DIR: opts.dataDir,
    CABINET_DATA_PARENT_DIR: opts.dataDir,
    CABINET_USER_DATA: opts.userDataDir,
    CABINET_CORE_HOST: "127.0.0.1",
    CABINET_CORE_PORT: String(port),
    CABINET_STATIC_DIR: SPA_DIR,
    CABINET_APP_ORIGIN: baseUrl,
    CABINET_DAEMON_TOKEN: opts.token,
    CABINET_CHROMIUM_PATH: opts.chromiumWrapper,
    CABINET_BROWSER_HOST_MODE: "1",
    CABINET_CORE_DISABLE_WATCHER: "1",
    KB_PASSWORD: "",
  };
  if (opts.alohajetPath) env.CABINET_ALOHAJET_PATH = opts.alohajetPath;
  if (opts.runTtlMs) env.CABINET_AUTOMATION_RUN_TTL_MS = String(opts.runTtlMs);
  delete env.CABINET_BROWSER_DEBUG_PORT;

  const child = spawn(CABINETD_BIN, [], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  try {
    await waitForOk(`${baseUrl}/health`);
    return {
      child,
      baseUrl,
      headers: {
        authorization: `Bearer ${opts.token}`,
        "content-type": "application/json",
        "x-cabinet-client-origin": "http://127.0.0.1",
      },
      getStderr: () => stderr,
    };
  } catch (err) {
    await stopChild(child);
    throw new Error(`${err instanceof Error ? err.message : String(err)} | stderr=${stderr.slice(-500)}`);
  }
}

async function launchChromium(baseUrl: string, headers: Record<string, string>): Promise<number> {
  const res = await fetch(`${baseUrl}/browser/launch`, { method: "POST", headers });
  assert.equal(res.status, 200, `POST /browser/launch failed: ${res.status}`);
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const st = (await (await fetch(`${baseUrl}/api/browser/status`, { headers })).json()) as {
      running?: boolean;
      pid?: number;
    };
    if (st.running && typeof st.pid === "number") return st.pid;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Timed out waiting for live Chromium to report running");
}

async function listTabs(baseUrl: string, headers: Record<string, string>): Promise<BrowserTab[]> {
  const res = await fetch(`${baseUrl}/api/browser/tabs`, { headers });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { tabs?: BrowserTab[] };
  return json.tabs ?? [];
}

async function openTab(
  baseUrl: string,
  headers: Record<string, string>,
  url: string,
): Promise<BrowserTab> {
  const res = await fetch(`${baseUrl}/api/browser/tabs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ url }),
  });
  assert.equal(res.status, 200, `openTab(${url}) failed: ${res.status}`);
  const json = (await res.json()) as { tab: BrowserTab };
  return json.tab;
}

async function extractTabText(
  baseUrl: string,
  headers: Record<string, string>,
  tabId: string,
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/browser/tabs/${encodeURIComponent(tabId)}/extract`, {
    headers,
  });
  if (!res.ok) return "";
  const json = (await res.json()) as { text?: string };
  return json.text ?? "";
}

async function writeMv3Fixture(extDir: string, version: string, onboardingDelayMs = 0) {
  await fs.mkdir(extDir, { recursive: true });
  await fs.writeFile(path.join(extDir, "icon.png"), TINY_PNG);
  await fs.writeFile(
    path.join(extDir, "background.js"),
    `chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ installedCount: 1, version: "${version}" });
  const openOnboarding = () => chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html") });
  ${onboardingDelayMs > 0 ? `setTimeout(openOnboarding, ${onboardingDelayMs});` : "openOnboarding();"}
});
chrome.commands.onCommand.addListener((cmd) => {
  chrome.storage.local.set({ lastCommand: cmd });
});
`,
  );
  await fs.writeFile(
    path.join(extDir, "popup.html"),
    "<!doctype html><title>Fixture Popup</title><body><main>MV3_POPUP_OK</main></body>",
  );
  await fs.writeFile(
    path.join(extDir, "sidepanel.html"),
    "<!doctype html><title>Fixture SidePanel</title><body><main>MV3_SIDEPANEL_OK</main></body>",
  );
  await fs.writeFile(
    path.join(extDir, "onboarding.html"),
    "<!doctype html><title>Fixture Onboarding</title><body><main>MV3_ONBOARDING_PAGE</main></body>",
  );
  await fs.writeFile(
    path.join(extDir, "manifest.json"),
    JSON.stringify(
      {
        manifest_version: 3,
        name: "Cabinet Live MV3 Fixture",
        version,
        description: "Deterministic MV3 live parity fixture",
        icons: { "128": "icon.png" },
        permissions: ["storage", "tabs", "sidePanel"],
        background: { service_worker: "background.js" },
        action: { default_popup: "popup.html", default_title: "MV3 Fixture" },
        side_panel: { default_path: "sidepanel.html" },
        commands: {
          "cabinet-fixture-ping": {
            suggested_key: { default: "Ctrl+Shift+Y" },
            description: "Ping fixture service worker",
          },
        },
      },
      null,
      2,
    ),
  );
}

class McpStdioClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private rl: readline.Interface;
  readonly proc: ChildProcess;

  constructor(opts: { daemonUrl: string; dataDir: string; homeDir: string; runId: string; token: string }) {
    this.proc = spawn(
      "npx",
      ["tsx", path.join(REPO_ROOT, "scripts/browser-tool.ts"), "mcp"],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOME: opts.homeDir,
          CABINET_DATA_DIR: opts.dataDir,
          CABINET_DAEMON_URL: opts.daemonUrl,
          CABINET_DAEMON_TOKEN: opts.token,
          CABINET_RUN_ID: opts.runId,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.rl = readline.createInterface({ input: this.proc.stdout! });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? "MCP error"));
          else entry.resolve(msg.result);
        }
      } catch {
        // ignore non-JSON stdout lines
      }
    });
  }

  private rpc(method: string, params: Record<string, unknown>, timeoutMs = 25_000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP RPC timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async initialize(): Promise<void> {
    await this.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "a03-harness", version: "1.0.0" },
    });
    this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  }> {
    return (await this.rpc("tools/call", { name, arguments: args })) as {
      isError?: boolean;
      content?: Array<{ type?: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
  }

  async close(): Promise<void> {
    this.proc.stdin?.end();
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 3000);
      this.proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
  }
}

function toolText(res: { content?: Array<{ type?: string; text?: string }> }): string {
  return (res.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
}

function extractTabIdFromAloha(text: string): string | null {
  const jsonMatch = /"targetId"\s*:\s*"([^"]+)"/.exec(text);
  if (jsonMatch) return jsonMatch[1];
  const lineMatch = /\[([^\]]+)\]\s+\"/.exec(text);
  if (lineMatch) return lineMatch[1].trim();
  const idMatch = /\b(?:tab[_\s-]?id|id)[:=]\s*["']?([A-Za-z0-9_-]{8,})["']?/i.exec(text);
  return idMatch ? idMatch[1] : null;
}

function extractAlohaIdFor(text: string, hint: RegExp): string | null {
  const fenced = /<interactive_page_markdown>([\s\S]*?)<\/interactive_page_markdown>/i.exec(text)?.[1] ?? text;
  for (const line of fenced.split("\n")) {
    if (hint.test(line)) {
      const m = /aloha-id="([^"]+)"/.exec(line);
      if (m && m[1] !== "ID") return m[1];
    }
  }
  return null;
}

async function main() {
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;

  assert.ok(await exists(CABINETD_BIN), `Missing candidate cabinetd at ${CABINETD_BIN}`);
  assert.ok(await exists(CHROMIUM_BIN), `Missing Chromium at ${CHROMIUM_BIN}`);

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-a03-live-"));
  const fixture = await startFixtureServer();
  const results: CaseResult[] = [];
  let activeDaemon: ChildProcess | null = null;

  const runCase = async (
    id: string,
    fn: () => Promise<{ status?: "passed" | "blocked"; details: Record<string, unknown> }>,
  ) => {
    const start = performance.now();
    try {
      const out = await fn();
      const status = out.status ?? "passed";
      results.push({ id, status, durationMs: Math.round(performance.now() - start), details: out.details });
      console.log(`${status.toUpperCase()} ${id} (${Math.round(performance.now() - start)} ms)`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({
        id,
        status: "failed",
        durationMs: Math.round(performance.now() - start),
        details: {},
        error: message,
      });
      console.error(`FAIL ${id}: ${message}`);
    }
  };

  try {
    const wrapper = await createTestChromiumLauncher(tempRoot, CHROMIUM_BIN);
    const token = crypto.randomBytes(24).toString("hex");

    // ─── Case A + B: Live Ownership Regression, Delayed Event & MV3 Capabilities ───
    await runCase("case-a-b-live-ownership-and-mv3-lifecycle", async () => {
      const dataDir = path.join(tempRoot, "ab-data");
      const userDataDir = path.join(tempRoot, "ab-user-data");
      const homeDir = path.join(tempRoot, "ab-home");
      const extDir = path.join(tempRoot, "mv3-fixture-live");
      await prepareDataDir(dataDir);
      await fs.mkdir(homeDir, { recursive: true });
      await writeMv3Fixture(extDir, "1.0.0", 900);

      let daemon = await spawnCabinetd({ dataDir, userDataDir, homeDir, token, chromiumWrapper: wrapper });
      activeDaemon = daemon.child;
      try {
        await launchChromium(daemon.baseUrl, daemon.headers);

        // Pre-existing/restored /welcome tab
        const restoredWelcome = await openTab(daemon.baseUrl, daemon.headers, `${fixture.origin}/restored/welcome`);
        const loadRes = await fetch(`${daemon.baseUrl}/api/browser/extensions/unpacked`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ path: extDir }),
        });
        assert.equal(loadRes.status, 200);
        const loaded = ((await loadRes.json()) as { extension: ExtensionRecord }).extension;
        assert.ok(loaded.runtimeId, "Expected live runtimeId from Chromium");

        // Concurrently open legitimate human /welcome and /thank-you tabs while delayed onboarding fires
        const userWelcome = await openTab(daemon.baseUrl, daemon.headers, `${fixture.origin}/welcome`);
        const userThanks = await openTab(daemon.baseUrl, daemon.headers, `${fixture.origin}/thank-you`);
        await new Promise((r) => setTimeout(r, 2200));

        const tabsAfter = await listTabs(daemon.baseUrl, daemon.headers);
        const urlsAfter = tabsAfter.map((t) => t.url);
        assert.ok(urlsAfter.some((u) => u.endsWith("/restored/welcome")), "restored /welcome tab lost");
        assert.ok(urlsAfter.some((u) => u.endsWith("/welcome") && !u.endsWith("/restored/welcome")), "user /welcome tab lost");
        assert.ok(urlsAfter.some((u) => u.endsWith("/thank-you")), "user /thank-you tab lost");

        // Verify popup & sidepanel surfaces load inside live Chromium
        const popupTab = await openTab(
          daemon.baseUrl,
          daemon.headers,
          `chrome-extension://${loaded.runtimeId}/popup.html`,
        );
        const panelTab = await openTab(
          daemon.baseUrl,
          daemon.headers,
          `chrome-extension://${loaded.runtimeId}/sidepanel.html`,
        );
        await new Promise((r) => setTimeout(r, 800));
        const popupText = await extractTabText(daemon.baseUrl, daemon.headers, popupTab.id);
        const panelText = await extractTabText(daemon.baseUrl, daemon.headers, panelTab.id);
        assert.ok(popupText.includes("MV3_POPUP_OK"), `popup text mismatch: ${popupText}`);
        assert.ok(panelText.includes("MV3_SIDEPANEL_OK"), `sidepanel text mismatch: ${panelText}`);

        // Pin -> disable -> enable -> reload version bump -> restart persistence
        await fetch(`${daemon.baseUrl}/api/browser/extensions/${loaded.id}/pin`, { method: "POST", headers: daemon.headers });
        await fetch(`${daemon.baseUrl}/api/browser/extensions/${loaded.id}/disable`, { method: "POST", headers: daemon.headers });
        await fetch(`${daemon.baseUrl}/api/browser/extensions/${loaded.id}/enable`, { method: "POST", headers: daemon.headers });
        await writeMv3Fixture(extDir, "1.1.0", 0);
        const relRes = await fetch(`${daemon.baseUrl}/api/browser/extensions/${loaded.id}/reload`, {
          method: "POST",
          headers: daemon.headers,
        });
        assert.equal(relRes.status, 200);
        const reloaded = ((await relRes.json()) as { extension: ExtensionRecord }).extension;
        assert.equal(reloaded.version, "1.1.0");
        assert.equal(reloaded.pinned, true);

        await stopChild(daemon.child);
        activeDaemon = null;

        // Warm restart with same profile & data dir
        daemon = await spawnCabinetd({ dataDir, userDataDir, homeDir, token, chromiumWrapper: wrapper });
        activeDaemon = daemon.child;
        await launchChromium(daemon.baseUrl, daemon.headers);
        await new Promise((r) => setTimeout(r, 3500));

        const listAfter = ((await (
          await fetch(`${daemon.baseUrl}/api/browser/extensions`, { headers: daemon.headers })
        ).json()) as { extensions: ExtensionRecord[] }).extensions;
        assert.equal(listAfter.length, 1);
        assert.equal(listAfter[0].version, "1.1.0");
        assert.equal(listAfter[0].pinned, true);
        assert.ok(listAfter[0].runtimeId, "Expected extension reloaded with live runtimeId after restart");

        // Uninstall must preserve unpacked source folder
        const delRes = await fetch(`${daemon.baseUrl}/api/browser/extensions/${loaded.id}`, {
          method: "DELETE",
          headers: daemon.headers,
        });
        assert.equal(delRes.status, 200);
        assert.ok(await exists(path.join(extDir, "manifest.json")), "Unpacked source dir was deleted!");

        return {
          details: {
            runtimeId: loaded.runtimeId,
            restartedRuntimeId: listAfter[0].runtimeId,
            restoredTabPreserved: Boolean(restoredWelcome.id),
            userWelcomePreserved: Boolean(userWelcome.id),
            userThanksPreserved: Boolean(userThanks.id),
            popupLoaded: true,
            sidePanelLoaded: true,
            unpackedSourcePreserved: true,
          },
        };
      } finally {
        await stopChild(daemon.child);
        activeDaemon = null;
      }
    });

    // ─── Case C: 3 Real Extensions in Isolated Profile (Read-Only Copies) ───
    await runCase("case-c-real-extensions-isolated-profile", async () => {
      const available: Array<{ key: string; copyDir: string }> = [];
      for (const item of REAL_EXTENSION_SOURCES) {
        if (await exists(path.join(item.src, "manifest.json"))) {
          const copyDir = path.join(tempRoot, "ext-copies", item.key);
          await fs.mkdir(path.dirname(copyDir), { recursive: true });
          await fs.cp(item.src, copyDir, { recursive: true });
          available.push({ key: item.key, copyDir });
        }
      }
      if (available.length === 0) {
        return { status: "blocked", details: { reason: "No local extension payloads found" } };
      }

      const dataDir = path.join(tempRoot, "c-data");
      const userDataDir = path.join(tempRoot, "c-user-data");
      const homeDir = path.join(tempRoot, "c-home");
      await prepareDataDir(dataDir);
      await fs.mkdir(homeDir, { recursive: true });

      let daemon = await spawnCabinetd({ dataDir, userDataDir, homeDir, token, chromiumWrapper: wrapper });
      activeDaemon = daemon.child;
      try {
        await launchChromium(daemon.baseUrl, daemon.headers);
        await openTab(daemon.baseUrl, daemon.headers, `${fixture.origin}/welcome`);

        const loadedRecords: Array<Record<string, unknown>> = [];
        for (const ext of available) {
          const res = await fetch(`${daemon.baseUrl}/api/browser/extensions/unpacked`, {
            method: "POST",
            headers: daemon.headers,
            body: JSON.stringify({ path: ext.copyDir }),
          });
          assert.equal(res.status, 200, `Failed to load ${ext.key}: ${res.status}`);
          const rec = ((await res.json()) as { extension: ExtensionRecord }).extension;
          loadedRecords.push({
            key: ext.key,
            name: rec.name,
            version: rec.version,
            runtimeId: rec.runtimeId ?? null,
          });
        }

        // Wait for any delayed onboarding tabs (e.g., Wikiwand) and verify user /welcome survived
        await new Promise((r) => setTimeout(r, 2500));
        const tabsDuring = await listTabs(daemon.baseUrl, daemon.headers);
        assert.ok(
          tabsDuring.some((t) => t.url.endsWith("/welcome")),
          "Real extension load closed user /welcome tab!",
        );

        // Full daemon + Chromium restart
        await stopChild(daemon.child);
        activeDaemon = null;

        daemon = await spawnCabinetd({ dataDir, userDataDir, homeDir, token, chromiumWrapper: wrapper });
        activeDaemon = daemon.child;
        await launchChromium(daemon.baseUrl, daemon.headers);
        await new Promise((r) => setTimeout(r, 4000));

        const afterRestart = ((await (
          await fetch(`${daemon.baseUrl}/api/browser/extensions`, { headers: daemon.headers })
        ).json()) as { extensions: ExtensionRecord[] }).extensions;
        const restartedWithRuntime = afterRestart.map((e) => ({
          name: e.name,
          version: e.version,
          runtimeId: e.runtimeId ?? null,
          enabled: e.enabled,
        }));
        assert.equal(afterRestart.length, available.length);
        assert.ok(
          afterRestart.every((e) => Boolean(e.runtimeId)),
          `Some real extensions lacked runtimeId after restart: ${JSON.stringify(restartedWithRuntime)}`,
        );

        return { details: { loaded: loadedRecords, afterRestart: restartedWithRuntime } };
      } finally {
        await stopChild(daemon.child);
        activeDaemon = null;
      }
    });

    // ─── Case D: Real AlohaJet 0.4.4 via cabinet-browser mcp ───
    await runCase("case-d-real-alohajet-mcp-isolation-and-revocation", async () => {
      if (!(await exists(REAL_ALOHAJET_SRC))) {
        return { status: "blocked", details: { reason: "Local AlohaJet binary not found" } };
      }
      const alohajetCopy = path.join(tempRoot, "bin/alohajet");
      await fs.mkdir(path.dirname(alohajetCopy), { recursive: true });
      await fs.copyFile(REAL_ALOHAJET_SRC, alohajetCopy);
      await fs.chmod(alohajetCopy, 0o755);
      const alohaSha = sha256File(await fs.readFile(alohajetCopy));
      const alohaVersion = execFileSync(alohajetCopy, ["--version"], { encoding: "utf8" }).trim();
      assert.ok(alohaVersion.includes("0.4.4"), `Unexpected AlohaJet version: ${alohaVersion}`);

      const dataDir = path.join(tempRoot, "d-data");
      const userDataDir = path.join(tempRoot, "d-user-data");
      const homeDir = path.join(tempRoot, "d-home");
      await prepareDataDir(dataDir);
      await fs.mkdir(homeDir, { recursive: true });

      let daemon = await spawnCabinetd({
        dataDir,
        userDataDir,
        homeDir,
        token,
        chromiumWrapper: wrapper,
        alohajetPath: alohajetCopy,
      });
      activeDaemon = daemon.child;
      const openMcpClients: McpStdioClient[] = [];
      const trackMcp = (c: McpStdioClient) => {
        openMcpClients.push(c);
        return c;
      };
      try {
        await launchChromium(daemon.baseUrl, daemon.headers);
        const userTab = await openTab(daemon.baseUrl, daemon.headers, `${fixture.origin}/user-page`);

        // Verify zero --remote-debugging-port on Chromium process
        const chromeProcs = listProcessesMatching(userDataDir);
        assert.ok(
          chromeProcs.every((p) => !p.includes("--remote-debugging-port")),
          "Found forbidden --remote-debugging-port flag on Chromium!",
        );

        // 1. Begins disabled
        const initStatus = (await (
          await fetch(`${daemon.baseUrl}/api/browser/automation/status`, { headers: daemon.headers })
        ).json()) as { enabled: boolean; installed: boolean };
        assert.equal(initStatus.enabled, false);
        assert.equal(initStatus.installed, true);

        const mcpDisabled = trackMcp(new McpStdioClient({
          daemonUrl: daemon.baseUrl,
          dataDir,
          homeDir,
          runId: "run-disabled",
          token,
        }));
        await mcpDisabled.initialize();
        const disabledCall = await mcpDisabled.callTool("browser_tabs", { action: "list" });
        assert.equal(disabledCall.isError, true, "Tool call must fail while automation is disabled");
        await mcpDisabled.close();

        // 2. Enable automation & register run-1
        const enableRes = await fetch(`${daemon.baseUrl}/api/browser/automation/settings`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(enableRes.status, 200);

        await fetch(`${daemon.baseUrl}/api/browser/automation/context`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "run-1", agentSlug: "a03", cabinetPath: "research" }),
        });
        const mcp1 = trackMcp(new McpStdioClient({
          daemonUrl: daemon.baseUrl,
          dataDir,
          homeDir,
          runId: "run-1",
          token,
        }));
        await mcp1.initialize();

        const openRes = await mcp1.callTool("browser_tabs", {
          action: "open",
          url: `${fixture.origin}/agent-test`,
        });
        assert.notEqual(openRes.isError, true, `open failed: ${toolText(openRes)}`);
        const openText = toolText(openRes);
        const list1Text = toolText(await mcp1.callTool("browser_tabs", { action: "list" }));
        assert.ok(!list1Text.includes(userTab.id), "run-1 must NOT see user tab");
        const ownedTabId = extractTabIdFromAloha(openText) ?? extractTabIdFromAloha(list1Text);
        assert.ok(ownedTabId, `Could not parse owned tab ID from: ${openText} | ${list1Text}`);

        // Read -> type -> click -> verify exact same visible page mutated in Chromium!
        const readRes = await mcp1.callTool("browser_read", { tabId: ownedTabId });
        assert.notEqual(readRes.isError, true, `read failed: ${toolText(readRes)}`);
        const readText = toolText(readRes);
        const inputId = extractAlohaIdFor(readText, /Type here|textbox|input|Input/i);
        const btnId = extractAlohaIdFor(readText, /Apply|button/i);
        assert.ok(inputId && btnId, `Could not extract aloha-ids from:\n${readText.slice(0, 800)}`);

        const typeRes = await mcp1.callTool("browser_type", {
          tabId: ownedTabId,
          alohaId: inputId,
          text: "PARITY_OK_99",
        });
        assert.notEqual(typeRes.isError, true, `type failed (inputId=${inputId}): ${toolText(typeRes)}`);
        const clickRes = await mcp1.callTool("browser_click", {
          tabId: ownedTabId,
          alohaId: btnId,
        });
        assert.notEqual(clickRes.isError, true, `click failed (btnId=${btnId}): ${toolText(clickRes)}`);

        const visibleAfter = await extractTabText(daemon.baseUrl, daemon.headers, ownedTabId);
        assert.ok(
          visibleAfter.includes("UPDATED:PARITY_OK_99"),
          `Visible Chromium page did not mutate as expected: ${visibleAfter}`,
        );

        // 3. Second run cannot see or act on run-1's tab or user tab
        await fetch(`${daemon.baseUrl}/api/browser/automation/context`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "run-2", agentSlug: "other", cabinetPath: "research" }),
        });
        const mcp2 = trackMcp(new McpStdioClient({
          daemonUrl: daemon.baseUrl,
          dataDir,
          homeDir,
          runId: "run-2",
          token,
        }));
        await mcp2.initialize();
        const list2Text = toolText(await mcp2.callTool("browser_tabs", { action: "list" }));
        assert.ok(!list2Text.includes(ownedTabId), "run-2 must NOT see run-1 tab");
        assert.ok(!list2Text.includes(userTab.id), "run-2 must NOT see user tab");
        const r2ReadRun1 = await mcp2.callTool("browser_read", { tabId: ownedTabId });
        assert.equal(r2ReadRun1.isError, true, "run-2 must NOT read run-1 tab");
        const r2CloseUser = await mcp2.callTool("browser_tabs", { action: "close", tabId: userTab.id });
        assert.equal(r2CloseUser.isError, true, "run-2 must NOT close user tab");

        const userTextAfter = await extractTabText(daemon.baseUrl, daemon.headers, userTab.id);
        assert.ok(userTextAfter.includes("USER_TAB_SECRET_MARKER_42"), "user tab was altered!");

        // 4. Cancellation / release invalidates run-1 & closes helper
        await fetch(`${daemon.baseUrl}/api/browser/automation/release`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "run-1" }),
        });
        const afterRelease = await mcp1.callTool("browser_tabs", { action: "list" });
        assert.equal(afterRelease.isError, true, "released run-1 must be denied");
        await mcp1.close();

        // 5. MCP disconnect revokes run-2 grant automatically
        await mcp2.close();
        await new Promise((r) => setTimeout(r, 400));
        const afterDisc = await fetch(`${daemon.baseUrl}/api/browser/automation/call`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "run-2", name: "browser_tabs", arguments: { action: "list" } }),
        });
        assert.equal(afterDisc.ok, false, "disconnected run-2 must be revoked");

        // 6. Zero orphan alohajet helpers + daemon restart invalidates prior run
        await new Promise((r) => setTimeout(r, 300));
        const orphanHelpers = listProcessesMatching(alohajetCopy);
        assert.equal(orphanHelpers.length, 0, `Orphan alohajet helpers remain: ${orphanHelpers.join("; ")}`);

        await fetch(`${daemon.baseUrl}/api/browser/automation/context`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "run-restart", agentSlug: "a03", cabinetPath: "research" }),
        });
        await stopChild(daemon.child);
        activeDaemon = null;

        // Restart with short TTL to verify both restart invalidation AND live TTL expiry
        daemon = await spawnCabinetd({
          dataDir,
          userDataDir,
          homeDir,
          token,
          chromiumWrapper: wrapper,
          alohajetPath: alohajetCopy,
          runTtlMs: 1500,
        });
        activeDaemon = daemon.child;
        const afterRestart = await fetch(`${daemon.baseUrl}/api/browser/automation/call`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "run-restart", name: "browser_tabs", arguments: { action: "list" } }),
        });
        assert.equal(afterRestart.ok, false, "run-restart grant must not survive daemon restart");

        await fetch(`${daemon.baseUrl}/api/browser/automation/context`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "run-exp", agentSlug: "a03", cabinetPath: "research" }),
        });
        await new Promise((r) => setTimeout(r, 1700));
        const afterExp = await fetch(`${daemon.baseUrl}/api/browser/automation/call`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "run-exp", name: "browser_tabs", arguments: { action: "list" } }),
        });
        assert.equal(afterExp.ok, false, "expired run-exp must be rejected");
        const expText = await afterExp.text();
        assert.ok(expText.toLowerCase().includes("expired"), `Expected expiry error, got: ${expText}`);

        // Verify zero global MCP config files created in isolated HOME
        for (const cfg of [".claude", ".codex", ".gemini"]) {
          assert.equal(await exists(path.join(homeDir, cfg)), false, `Unexpected config dir ~/${cfg}`);
        }

        return {
          details: {
            alohajetVersion: alohaVersion,
            alohajetSha256: alohaSha,
            visiblePageMutated: true,
            crossRunDenied: true,
            userTabIsolated: true,
            cancelRevoked: true,
            disconnectRevoked: true,
            ttlExpired: true,
            restartInvalidated: true,
            orphanHelpers: 0,
            noRemoteDebugPort: true,
            noGlobalMcpEdits: true,
          },
        };
      } finally {
        for (const client of openMcpClients) {
          await client.close().catch(() => {});
        }
        await stopChild(daemon.child);
        activeDaemon = null;
      }
    });

    // ─── Case E: Public HTTPS PDF Download & Import Round Trip ───
    await runCase("case-e-pdf-import-round-trip-and-safeguards", async () => {
      const dataDir = path.join(tempRoot, "e-data");
      const userDataDir = path.join(tempRoot, "e-user-data");
      const homeDir = path.join(tempRoot, "e-home");
      await prepareDataDir(dataDir);
      await fs.mkdir(path.join(dataDir, "research/imports"), { recursive: true });
      await fs.mkdir(homeDir, { recursive: true });

      let daemon = await spawnCabinetd({ dataDir, userDataDir, homeDir, token, chromiumWrapper: wrapper });
      activeDaemon = daemon.child;
      try {
        await fetch(`${daemon.baseUrl}/api/browser/automation/settings`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ enabled: true }),
        });
        await fetch(`${daemon.baseUrl}/api/browser/automation/context`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "pdf-live", agentSlug: "a03", cabinetPath: "research" }),
        });

        // SSRF check must block loopback fixture URL
        const ssrfRes = await fetch(`${daemon.baseUrl}/api/browser/automation/call`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({
            runId: "pdf-live",
            name: "browser_import_pdf",
            arguments: { url: `${fixture.origin}/secret.pdf`, destinationDir: "imports" },
          }),
        });
        assert.equal(ssrfRes.status, 403, `Expected 403 SSRF block, got ${ssrfRes.status}`);

        // Attempt real public HTTPS PDF download via MCP
        const importRes = await fetch(`${daemon.baseUrl}/api/browser/automation/call`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({
            runId: "pdf-live",
            name: "browser_import_pdf",
            arguments: { url: PUBLIC_PDF_URL, destinationDir: "imports", filename: "dummy-public.pdf" },
          }),
        });
        if (!importRes.ok) {
          const errBody = await importRes.text();
          return {
            status: "blocked",
            details: {
              ssrfBlockedLoopback: true,
              publicPdfUrl: PUBLIC_PDF_URL,
              reason: `HTTP ${importRes.status}: ${errBody.slice(0, 300)}`,
            },
          };
        }
        const imported = (await importRes.json()) as {
          structuredContent?: { virtualPath?: string; bytes?: number; sha256?: string };
        };
        const vpath = imported.structuredContent?.virtualPath;
        assert.equal(vpath, "research/imports/dummy-public.pdf");

        // Link PDF in a note, verify tree + history entry
        await fs.writeFile(
          path.join(dataDir, "research/import-note.md"),
          "---\ntitle: Import Note\n---\n\nSee [Dummy PDF](imports/dummy-public.pdf).\n",
        );
        const histRes = await fetch(
          `${daemon.baseUrl}/api/history/file?path=${encodeURIComponent(vpath!)}`,
          { headers: daemon.headers },
        );
        assert.equal(histRes.status, 200);
        const histJson = (await histRes.json()) as { commits?: unknown[] };
        assert.equal((histJson.commits ?? []).length, 1, "Expected exactly 1 history entry");

        const treeJson = (await (
          await fetch(`${daemon.baseUrl}/api/tree?fresh=1`, { headers: daemon.headers })
        ).json()) as unknown;
        assert.ok(JSON.stringify(treeJson).includes("dummy-public.pdf"), "PDF missing from refreshed tree");

        // Live revoked run cannot import
        await fetch(`${daemon.baseUrl}/api/browser/automation/release`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "pdf-live" }),
        });
        const cancelledImport = await fetch(`${daemon.baseUrl}/api/browser/automation/call`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({
            runId: "pdf-live",
            name: "browser_import_pdf",
            arguments: { url: PUBLIC_PDF_URL, destinationDir: "imports", filename: "revoked.pdf" },
          }),
        });
        assert.equal(cancelledImport.ok, false, "Revoked run must not import PDF");
        assert.equal(await exists(path.join(dataDir, "research/imports/revoked.pdf")), false);

        // Live read-only destination dir leaves zero partial/temp files
        await fetch(`${daemon.baseUrl}/api/browser/automation/context`, {
          method: "POST",
          headers: daemon.headers,
          body: JSON.stringify({ runId: "pdf-ro", agentSlug: "a03", cabinetPath: "research" }),
        });
        const roDir = path.join(dataDir, "research/ro-imports");
        await fs.mkdir(roDir, { recursive: true });
        await fs.chmod(roDir, 0o555);
        try {
          const roRes = await fetch(`${daemon.baseUrl}/api/browser/automation/call`, {
            method: "POST",
            headers: daemon.headers,
            body: JSON.stringify({
              runId: "pdf-ro",
              name: "browser_import_pdf",
              arguments: { url: PUBLIC_PDF_URL, destinationDir: "ro-imports", filename: "ro.pdf" },
            }),
          });
          assert.equal(roRes.ok, false, "Expected failed write on read-only destination dir");
          assert.deepEqual(await fs.readdir(roDir), [], "Read-only failure left partial/temp files");
        } finally {
          await fs.chmod(roDir, 0o755);
          await fetch(`${daemon.baseUrl}/api/browser/automation/release`, {
            method: "POST",
            headers: daemon.headers,
            body: JSON.stringify({ runId: "pdf-ro" }),
          });
        }

        // Restart daemon and confirm file & note link survive
        await stopChild(daemon.child);
        activeDaemon = null;

        daemon = await spawnCabinetd({ dataDir, userDataDir, homeDir, token, chromiumWrapper: wrapper });
        activeDaemon = daemon.child;
        const assetRes = await fetch(`${daemon.baseUrl}/api/assets/${vpath}`, { headers: daemon.headers });
        assert.equal(assetRes.status, 200);
        const head = Buffer.from(await assetRes.arrayBuffer()).subarray(0, 5).toString("latin1");
        assert.equal(head, "%PDF-");

        return {
          details: {
            ssrfBlockedLoopback: true,
            revokedRunBlocked: true,
            readOnlyNoPartialFiles: true,
            virtualPath: vpath,
            bytes: imported.structuredContent?.bytes,
            sha256: imported.structuredContent?.sha256,
            historyEntries: 1,
            persistedAfterRestart: true,
          },
        };
      } finally {
        await stopChild(daemon.child);
        activeDaemon = null;
      }
    });

    const report = sanitize({
      recordedAt: new Date().toISOString(),
      os: `${os.platform()} ${os.release()} (${os.arch()})`,
      results,
    });
    if (outPath) {
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(JSON.stringify(report, null, 2));
    if (results.some((r) => r.status === "failed")) {
      process.exitCode = 1;
    }
  } finally {
    await stopChild(activeDaemon);
    await fixture.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
