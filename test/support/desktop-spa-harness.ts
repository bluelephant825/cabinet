/**
 * Boots the production Vite SPA served directly by the native Rust `cabinetd`
 * binary against an isolated, temporary CABINET_DATA_DIR on an ephemeral port.
 *
 * Mirrors `test/support/harness.ts` without starting Next.js or the legacy
 * Node daemon, so Playwright tests and benchmarks exercise the exact Node-free
 * runtime shipped in `Cabinet.app`.
 *
 * Never exposes a Chromium remote debugging port (per docs/BROWSER.md).
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { createFakeAgentCli, type FakeAgentCli } from "./fake-agent-cli";
import type { BootOptions, CabinetInstance } from "./harness";

const REPO_ROOT = findRepoRoot(__dirname);
const DEFAULT_SEED = path.join(REPO_ROOT, "test/support/fixtures/e2e-cabinet");

function findRepoRoot(start: string): string {
  let dir = start;
  while (dir !== path.dirname(dir)) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error(`no package.json found above ${start}`);
}

export interface DesktopSpaBootOptions extends BootOptions {
  /** Path to the `cabinetd` binary. Defaults to `target/release/cabinetd`, then `target/debug/cabinetd`. */
  cabinetdBin?: string;
  /** Path to the built SPA directory. Defaults to `dist/spa`. */
  spaDir?: string;
  /** Optional KB_PASSWORD to test authentication flows. Empty/unset disables auth. */
  kbPassword?: string;
  /** Optional bearer token for `/v1/*` routes. Defaults to unset (open local test daemon). */
  daemonToken?: string;
  /** Optional binary files written into `dataDir` before boot. */
  binaryFiles?: Record<string, Buffer>;
  /** Optional async callback to populate large synthetic fixtures inside `dataDir` before `cabinetd` starts. */
  prepareDataDir?: (dataDir: string) => Promise<void>;
  /** Disable the OS file watcher (useful for massive synthetic fixtures like 10k pages). */
  disableWatcher?: boolean;
  /** Readiness timeout in ms. Defaults to 60_000. */
  readyTimeoutMs?: number;
}

export interface DesktopSpaInstance extends CabinetInstance {
  /** PID of the spawned `cabinetd` process, if still running. */
  pid: number | undefined;
  /** Resolved `cabinetd` binary path used for this run. */
  cabinetdBin: string;
  /** Resolved static SPA directory used for this run. */
  spaDir: string;
  /** Process startup duration (spawn -> `/api/health` 200 OK) in milliseconds. */
  bootMs: number;
  /** Current resident set size (RSS) of `cabinetd` in bytes, or null if unavailable. */
  rssBytes(): number | null;
}

export function resolveCabinetdBin(explicit?: string): string {
  const candidates = [
    explicit,
    process.env.CABINET_DESKTOP_DAEMON_BIN,
    path.join(REPO_ROOT, "target/release/cabinetd"),
    path.join(REPO_ROOT, "target/debug/cabinetd"),
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `cabinetd binary not found (checked ${candidates.join(", ")}). Run \`cargo build --release -p cabinetd\` first.`
  );
}

export function resolveSpaDir(explicit?: string): string {
  const dir = explicit ?? process.env.CABINET_DESKTOP_SPA_DIR ?? path.join(REPO_ROOT, "dist/spa");
  if (!existsSync(path.join(dir, "index.html"))) {
    throw new Error(
      `Production SPA bundle missing at ${path.join(dir, "index.html")}. Run \`npm run spa:build\` first.`
    );
  }
  return dir;
}

export async function bootDesktopSpa(
  options: DesktopSpaBootOptions = {}
): Promise<DesktopSpaInstance> {
  const cabinetdBin = resolveCabinetdBin(options.cabinetdBin);
  const spaDir = resolveSpaDir(options.spaDir);

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-desktop-e2e-"));
  const seed = options.seed ?? DEFAULT_SEED;
  await fs.cp(seed, dataDir, { recursive: true });

  const home = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-desktop-home-"));
  const binDir = path.join(home, ".local", "bin");
  await fs.mkdir(binDir, { recursive: true });

  for (const [relativePath, content] of Object.entries(options.files ?? {})) {
    const dest = path.join(dataDir, relativePath);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, content, "utf8");
  }

  for (const [relativePath, content] of Object.entries(options.binaryFiles ?? {})) {
    const dest = path.join(dataDir, relativePath);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, content);
  }

  if (options.prepareDataDir) {
    await options.prepareDataDir(dataDir);
  }

  const fakes = new Map<string, FakeAgentCli>();
  for (const agent of options.fakeAgents ?? []) {
    fakes.set(
      agent.name,
      await createFakeAgentCli(agent.name, agent.steps ?? [], binDir, agent.fallback)
    );
  }

  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PATH: [binDir, process.env.PATH ?? ""].filter(Boolean).join(path.delimiter),
    CABINET_DATA_DIR: dataDir,
    CABINET_DATA_PARENT_DIR: dataDir,
    CABINET_USER_DATA: path.join(home, "user-data"),
    CABINET_STATIC_DIR: spaDir,
    CABINET_CORE_HOST: "127.0.0.1",
    CABINET_CORE_PORT: String(port),
    CABINET_CORE_DISABLE_WATCHER: options.disableWatcher ? "1" : "0",
    KB_PASSWORD: options.kbPassword ?? "",
  };
  if (options.daemonToken) {
    env.CABINET_DAEMON_TOKEN = options.daemonToken;
  } else {
    delete env.CABINET_DAEMON_TOKEN;
  }
  // Never expose a Chromium debugging port (docs/BROWSER.md).
  delete env.CABINET_BROWSER_DEBUG_PORT;

  const bootStart = performance.now();
  const child: ChildProcess = spawn(cabinetdBin, [], {
    cwd: REPO_ROOT,
    env,
    stdio: "pipe",
  });

  const logs: string[] = [];
  child.stdout?.on("data", (d) => logs.push(String(d)));
  child.stderr?.on("data", (d) => logs.push(String(d)));

  const appUrl = `http://127.0.0.1:${port}`;

  const close = async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
      await waitForExit(child, 5_000);
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await waitForExit(child, 2_000);
      }
    }
    await Promise.all([...fakes.values()].map((fake) => fake.cleanup()));
    const rm = { recursive: true, force: true, maxRetries: 10, retryDelay: 300 } as const;
    await fs.rm(dataDir, rm);
    await fs.rm(home, rm);
  };

  const agent = (name: string): FakeAgentCli => {
    const fake = fakes.get(name);
    if (!fake) {
      const known = [...fakes.keys()].join(", ") || "none";
      throw new Error(`no fake agent named "${name}" was booted (have: ${known})`);
    }
    return fake;
  };

  try {
    await waitForOk(`${appUrl}/api/health`, options.readyTimeoutMs ?? 60_000);
  } catch (error) {
    const tail = logs.join("").split("\n").slice(-30).join("\n");
    await close();
    throw new Error(`${(error as Error).message}\n--- cabinetd output ---\n${tail}`);
  }

  const bootMs = Math.round((performance.now() - bootStart) * 100) / 100;

  return {
    appUrl,
    daemonUrl: appUrl,
    dataDir,
    pid: child.pid,
    cabinetdBin,
    spaDir,
    bootMs,
    agent,
    read: (relativePath: string) => fs.readFile(path.join(dataDir, relativePath), "utf8"),
    logs: () => logs.join(""),
    rssBytes: () => readProcessRssBytes(child.pid),
    close,
  };
}

export function readProcessRssBytes(pid: number | undefined): number | null {
  if (!pid) return null;
  try {
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const kb = Number.parseInt(out, 10);
    return Number.isFinite(kb) ? kb * 1024 : null;
  } catch {
    return null;
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitForOk(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${url} (last: ${last})`);
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "string" || !address) {
        server.close();
        reject(new Error("could not determine a free port"));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}
