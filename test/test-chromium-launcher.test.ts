import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

import { createTestChromiumLauncher } from "./support/test-chromium-launcher";
import { buildChromiumArgs } from "../server/browser/chromium-manager";

const run = promisify(execFile);

test("normal Chromium launches retain the real keychain configuration", () => {
  const args = buildChromiumArgs({ profileDir: "/fixture/profile", persisted: {}, initialUrl: null, hostMode: false });
  assert.equal(args.includes("--use-mock-keychain"), false);
  assert.equal(args.includes("--password-store=basic"), false);
});

test("non-macOS test launchers leave the installed executable unchanged", async () => {
  assert.equal(await createTestChromiumLauncher("/unused", "/fixture/chrome", "linux"), "/fixture/chrome");
});

test("macOS test launcher confines mock keychain use and preserves debugging pipes", { skip: process.platform !== "darwin" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-launcher-'quoted-"));
  try {
    const browser = path.join(root, "fake-browser");
    const profile = path.join(root, "test-profile");
    await fs.mkdir(profile);
    await fs.writeFile(browser, '#!/bin/sh\nprintf "%s\\n" "$@"\nprintf "pipe-preserved" >&4\n', { mode: 0o700 });
    const launcher = await createTestChromiumLauncher(root, browser);
    const child = spawn(launcher, [`--user-data-dir=${profile}`, "--remote-debugging-pipe", "about:blank"], {
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let pipe = "";
    child.stdout!.on("data", (chunk) => { stdout += String(chunk); });
    child.stdio[4]!.on("data", (chunk) => { pipe += String(chunk); });
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(status, 0);
    assert.match(stdout, /--use-mock-keychain/);
    assert.match(stdout, /--remote-debugging-pipe/);
    assert.equal(pipe, "pipe-preserved");
    for (const args of [
      ["--user-data-dir=/Users/example/real-profile"],
      [`--user-data-dir=${root}/../outside`],
      [`--user-data-dir=${profile}`, "--remote-debugging-port=9222"],
    ]) {
      await assert.rejects(run(launcher, args), (err: unknown) => (err as { code?: number }).code === 2);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
