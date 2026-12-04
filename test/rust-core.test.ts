import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CabinetCoreClient,
  CabinetCoreClientError,
} from "../src/lib/core/client";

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
    assert.ok(spec.paths["/v1/search"]);
    assert.ok(spec.paths["/v1/search/reindex"]);
    assert.ok(spec.paths["/v1/files/list"]);
    assert.ok(spec.paths["/v1/files/page"]);
    assert.ok(spec.components.schemas.SearchResponse);
    assert.ok(spec.components.schemas.HealthResponse);
    assert.ok(spec.components.schemas.PageDocument);
  });

  it("runs health, auth, fail-closed search, atomic write, and native watcher end-to-end", async (t) => {
    if (!fs.existsSync(CABINETD_BIN)) {
      t.skip(`cabinetd binary not built at ${CABINETD_BIN}; run npm run core:build`);
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-rust-core-"));
    const dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(path.join(dataDir, "room-alpha"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "room-beta"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "room-alpha", "welcome.md"),
      "---\ntitle: Alpha Welcome\ntags:\n  - onboarding\n---\n# Start\nInitial alpha content.\n",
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

    try {
      child = spawn(CABINETD_BIN, [], {
        env: {
          ...process.env,
          CABINET_DATA_DIR: dataDir,
          CABINET_DATA_PARENT_DIR: tmpDir,
          CABINET_DAEMON_TOKEN: token,
          CABINET_CORE_HOST: "127.0.0.1",
          CABINET_CORE_PORT: String(port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      const client = new CabinetCoreClient({ baseUrl, token });
      const unauthClient = new CabinetCoreClient({ baseUrl });

      const health = await waitForHealth(client);
      assert.equal(health.status, "ok");
      assert.equal(health.indexReady, true);
      assert.equal(health.indexedPages, 2);
      assert.equal(health.watcher.active, true);
      if (process.platform === "darwin") {
        assert.equal(health.watcher.backend, "fsevents");
      }

      // 1. Bearer auth enforced
      await assert.rejects(
        () => unauthClient.search({ q: "Alpha", cabinet: "room-alpha" }),
        (err: unknown) =>
          err instanceof CabinetCoreClientError && err.status === 401,
      );

      // 2. Fail-closed room isolation (omitting cabinet returns 0 hits)
      const closed = await client.search({ q: "Alpha" });
      assert.equal(closed.pages.length, 0);

      // 3. Room-scoped search only returns room-alpha
      const scoped = await client.search({ q: "Alpha", cabinet: "room-alpha" });
      assert.equal(scoped.pages.length, 1);
      assert.equal(scoped.pages[0].path, "room-alpha/welcome");

      // 4. Cross-room opt-in returns both rooms
      const cross = await client.search({
        q: "Alpha",
        cabinet: "room-alpha",
        includeOtherRooms: true,
      });
      assert.equal(cross.pages.length, 2);

      // 5. Path traversal rejected with 403
      await assert.rejects(
        () => client.readPage("../../etc/passwd"),
        (err: unknown) =>
          err instanceof CabinetCoreClientError &&
          err.status === 403 &&
          err.code === "path_traversal",
      );

      // 6. Atomic write + read + list + immediate search indexing
      const written = await client.writePage({
        path: "room-alpha/rust-spec",
        content:
          "---\ntitle: Rust Spec\ntags:\n  - openapi\n---\n# Core\nQuasarToken99 lives here.\n",
      });
      assert.equal(written.ok, true);

      const readBack = await client.readPage("room-alpha/rust-spec");
      assert.equal(readBack.frontmatter.title, "Rust Spec");
      assert.match(readBack.content, /QuasarToken99/);

      const listing = await client.listFiles("room-alpha");
      assert.ok(listing.entries.some((e) => e.name === "rust-spec.md"));

      const hit = await client.search({
        q: "QuasarToken99",
        cabinet: "room-alpha",
      });
      assert.equal(hit.pages.length, 1);
      assert.equal(hit.pages[0].path, "room-alpha/rust-spec");

      // 7. External filesystem write picked up live by native OS watcher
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
        if (res.pages.length === 1 && res.pages[0].path === "room-alpha/watched") {
          watchedFound = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.equal(
        watchedFound,
        true,
        "native OS watcher should incrementally index externally created markdown files",
      );
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
