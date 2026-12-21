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
  type BrowserExtensionRecord,
} from "../src/lib/core/client";

const REPO_ROOT = process.cwd();
const SEED_CABINET = path.join(REPO_ROOT, "test/support/fixtures/seed-cabinet");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAIAAAUAAW7yOQIAAAAASUVORK5CYII=",
  "base64",
);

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

test("cabinetd manages browser extensions across /api and /v1 with persistence and unpacked safety", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-ext-int-"));
  const dataDir = path.join(tmpRoot, "cabinet");
  const userDataDir = path.join(tmpRoot, "user-data");
  const homeDir = path.join(tmpRoot, "home");
  const extDir = path.join(tmpRoot, "sample-extension");
  const token = "ext-integration-secret";

  fs.cpSync(SEED_CABINET, dataDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(extDir, "_locales/en"), { recursive: true });
  fs.writeFileSync(
    path.join(extDir, "_locales/en/messages.json"),
    JSON.stringify({ extName: { message: "Localized Test Clip" } }),
  );
  fs.writeFileSync(path.join(extDir, "icon.png"), TINY_PNG);
  fs.writeFileSync(
    path.join(extDir, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      default_locale: "en",
      name: "__MSG_extName__",
      version: "1.0.0",
      description: "Extension integration test",
      icons: { "128": "icon.png" },
      action: { default_popup: "popup.html" },
      content_scripts: [{ matches: ["https://*.example.com/*"], js: ["cs.js"] }],
    }),
  );

  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  let proc: ChildProcess | null = null;
  try {
    const first = await startIsolatedDaemon({ dataDir, userDataDir, homeDir, token });
    proc = first.proc;
    const baseUrl = first.baseUrl;
    const client = new CabinetCoreClient({ baseUrl, token });

    // Initial list is empty
    const initRes = await fetch(`${baseUrl}/api/browser/extensions`, { headers });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as { extensions: BrowserExtensionRecord[] };
    assert.deepEqual(initJson.extensions, []);
    assert.deepEqual((await client.listBrowserExtensions()).extensions, []);

    // Load unpacked via /api/browser/extensions/unpacked
    const loadRes = await fetch(`${baseUrl}/api/browser/extensions/unpacked`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: extDir }),
    });
    assert.equal(loadRes.status, 200);
    const loaded = ((await loadRes.json()) as { extension: BrowserExtensionRecord }).extension;
    assert.equal(loaded.name, "Localized Test Clip");
    assert.equal(loaded.version, "1.0.0");
    assert.equal(loaded.unpacked, true);
    assert.equal(loaded.enabled, true);
    assert.equal(loaded.pinned, false);
    assert.ok(loaded.iconDataUrl?.startsWith("data:image/png;base64,"));

    const extId = loaded.id;

    // Pin -> Unpin -> Disable -> Enable round-trip via /api
    const pinRes = await fetch(`${baseUrl}/api/browser/extensions/${extId}/pin`, {
      method: "POST",
      headers,
    });
    assert.equal(pinRes.status, 200);
    assert.equal(
      ((await pinRes.json()) as { extension: BrowserExtensionRecord }).extension.pinned,
      true,
    );

    const unpinRes = await fetch(`${baseUrl}/api/browser/extensions/${extId}/unpin`, {
      method: "POST",
      headers,
    });
    assert.equal(unpinRes.status, 200);
    assert.equal(
      ((await unpinRes.json()) as { extension: BrowserExtensionRecord }).extension.pinned,
      false,
    );

    const disableRes = await fetch(`${baseUrl}/api/browser/extensions/${extId}/disable`, {
      method: "POST",
      headers,
    });
    assert.equal(disableRes.status, 200);
    assert.equal(
      ((await disableRes.json()) as { extension: BrowserExtensionRecord }).extension.enabled,
      false,
    );

    const enableRes = await fetch(`${baseUrl}/api/browser/extensions/${extId}/enable`, {
      method: "POST",
      headers,
    });
    assert.equal(enableRes.status, 200);
    assert.equal(
      ((await enableRes.json()) as { extension: BrowserExtensionRecord }).extension.enabled,
      true,
    );

    // Edit manifest version and reload through typed CabinetCoreClient
    fs.writeFileSync(
      path.join(extDir, "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        default_locale: "en",
        name: "__MSG_extName__",
        version: "2.1.0",
        description: "Updated extension integration test",
      }),
    );
    const reloaded = await client.reloadBrowserExtension(extId);
    assert.equal(reloaded.extension.version, "2.1.0");
    assert.equal(reloaded.extension.description, "Updated extension integration test");

    // Invalid install input -> 400; unknown extension ID -> 404
    await assert.rejects(
      () => client.installBrowserExtension("not-a-valid-extension-id"),
      (err: unknown) => err instanceof CabinetCoreClientError && err.status === 400,
    );
    await assert.rejects(
      () => client.enableBrowserExtension("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
      (err: unknown) => err instanceof CabinetCoreClientError && err.status === 404,
    );

    // Restart cabinetd against the same CABINET_USER_DATA and confirm persistence
    await stopChild(proc);
    proc = null;

    const second = await startIsolatedDaemon({ dataDir, userDataDir, homeDir, token });
    proc = second.proc;
    const baseUrl2 = second.baseUrl;

    const persistedRes = await fetch(`${baseUrl2}/api/browser/extensions`, { headers });
    assert.equal(persistedRes.status, 200);
    const persistedJson = (await persistedRes.json()) as {
      extensions: BrowserExtensionRecord[];
    };
    assert.equal(persistedJson.extensions.length, 1);
    assert.equal(persistedJson.extensions[0].id, extId);
    assert.equal(persistedJson.extensions[0].version, "2.1.0");

    // Uninstall removes registration while keeping user's unpacked source directory intact
    const delRes = await fetch(`${baseUrl2}/api/browser/extensions/${extId}`, {
      method: "DELETE",
      headers,
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean };
    assert.equal(delJson.ok, true);

    const afterRes = await fetch(`${baseUrl2}/api/browser/extensions`, { headers });
    assert.equal(afterRes.status, 200);
    const afterJson = (await afterRes.json()) as { extensions: BrowserExtensionRecord[] };
    assert.deepEqual(afterJson.extensions, []);
    assert.ok(fs.existsSync(path.join(extDir, "manifest.json")));
  } finally {
    await stopChild(proc);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("cabinetd persists MV3 fixture with service worker, popup, commands, and side panel", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-mv3-fixture-"));
  const dataDir = path.join(tmpRoot, "cabinet");
  const userDataDir = path.join(tmpRoot, "user-data");
  const homeDir = path.join(tmpRoot, "home");
  const extDir = path.join(tmpRoot, "mv3-fixture");
  const token = "mv3-fixture-secret";

  fs.cpSync(SEED_CABINET, dataDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(extDir, "icon.png"), TINY_PNG);
  fs.writeFileSync(
    path.join(extDir, "background.js"),
    `chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ installedCount: 1 });
  chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html") });
});
chrome.commands.onCommand.addListener((cmd) => {
  chrome.storage.local.set({ lastCommand: cmd });
});
`,
  );
  fs.writeFileSync(path.join(extDir, "popup.html"), "<!doctype html><title>Popup</title><h1>MV3 Popup</h1>");
  fs.writeFileSync(path.join(extDir, "sidepanel.html"), "<!doctype html><title>SidePanel</title><h1>MV3 Panel</h1>");
  fs.writeFileSync(path.join(extDir, "onboarding.html"), "<!doctype html><title>Onboarding</title><h1>Installed</h1>");
  const writeManifest = (version: string) =>
    fs.writeFileSync(
      path.join(extDir, "manifest.json"),
      JSON.stringify(
        {
          manifest_version: 3,
          name: "Cabinet Deterministic MV3 Fixture",
          version,
          description: "Deterministic MV3 test fixture",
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
  writeManifest("1.0.0");

  let proc: ChildProcess | null = null;
  try {
    const first = await startIsolatedDaemon({ dataDir, userDataDir, homeDir, token });
    proc = first.proc;
    const client = new CabinetCoreClient({ baseUrl: first.baseUrl, token });

    const loaded = (await client.loadUnpackedBrowserExtension(extDir)).extension;
    assert.equal(loaded.name, "Cabinet Deterministic MV3 Fixture");
    assert.equal(loaded.version, "1.0.0");
    assert.equal(loaded.popupHtml, "popup.html");
    assert.equal(loaded.unpacked, true);
    assert.equal(loaded.enabled, true);

    await client.pinBrowserExtension(loaded.id, true);
    await client.disableBrowserExtension(loaded.id);
    const afterDisable = (await client.listBrowserExtensions()).extensions[0];
    assert.equal(afterDisable.enabled, false);
    assert.equal(afterDisable.pinned, true);

    await client.enableBrowserExtension(loaded.id);
    writeManifest("1.2.0");
    const reloaded = (await client.reloadBrowserExtension(loaded.id)).extension;
    assert.equal(reloaded.version, "1.2.0");
    assert.equal(reloaded.enabled, true);
    assert.equal(reloaded.pinned, true);

    // Full daemon restart preserves enabled, pinned, and reloaded version
    await stopChild(proc);
    proc = null;
    const second = await startIsolatedDaemon({ dataDir, userDataDir, homeDir, token });
    proc = second.proc;
    const client2 = new CabinetCoreClient({ baseUrl: second.baseUrl, token });
    const persisted = (await client2.listBrowserExtensions()).extensions;
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].id, loaded.id);
    assert.equal(persisted[0].version, "1.2.0");
    assert.equal(persisted[0].pinned, true);
    assert.equal(persisted[0].enabled, true);

    // Uninstall removes registration without deleting user's unpacked source directory
    await client2.uninstallBrowserExtension(loaded.id);
    assert.deepEqual((await client2.listBrowserExtensions()).extensions, []);
    assert.ok(fs.existsSync(path.join(extDir, "manifest.json")));
    assert.ok(fs.existsSync(path.join(extDir, "background.js")));
    assert.ok(fs.existsSync(path.join(extDir, "sidepanel.html")));
  } finally {
    await stopChild(proc);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
