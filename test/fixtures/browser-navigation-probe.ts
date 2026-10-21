import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createTestChromiumLauncher } from "../support/test-chromium-launcher";

async function main() {
  if (!process.env.CABINET_CHROMIUM_PATH) throw new Error("Set CABINET_CHROMIUM_PATH to an installed Chromium binary");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-navigation-probe-"));
  process.env.CABINET_DATA_DIR = path.join(root, "data");
  process.env.HOME = path.join(root, "home");
  process.env.CABINET_USER_DATA = path.join(root, "user-data");
  process.env.CABINET_TELEMETRY_DISABLED = "1";
  await fs.mkdir(process.env.HOME);
  process.env.CABINET_CHROMIUM_PATH = await createTestChromiumLauncher(root, process.env.CABINET_CHROMIUM_PATH);
  delete process.env.CABINET_BROWSER_DEBUG_PORT;
  await fs.cp("test/support/fixtures/seed-cabinet", process.env.CABINET_DATA_DIR, { recursive: true });
  const fixture = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>Navigation fixture</title><p>Ready</p>");
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
  const { CDPClient } = await import("../../server/browser/cdp-client");
  const { createBrowserDaemon } = await import("../../server/browser/facade");
  const original = CDPClient.prototype.send;
  const observed = new WeakSet<object>();
  const trace: Record<string, unknown>[] = [];
  const started = performance.now();
  const probes: Promise<unknown>[] = [];
  let cycle = 0;
  let failures = 0;
  const log = (value: Record<string, unknown>) => {
    trace.push({ ms: Math.round(performance.now() - started), cycle, ...value });
  };
  CDPClient.prototype.send = function (
    this: InstanceType<typeof CDPClient>,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    if (!observed.has(this)) {
      observed.add(this);
      this.onEvent("*", (event) => {
        if (!/^(Target\.(attachedToTarget|detachedFromTarget|targetCreated|targetInfoChanged)|Page\.(frameNavigated|frameStartedLoading|frameStoppedLoading|javascriptDialogOpening)|Inspector\.)/.test(event.method)) return;
        log({ event: event.method, sessionId: event.sessionId, params: event.params });
      });
    }
    log({ request: method, sessionId, params: { url: params?.url, targetId: params?.targetId } });
    const timer = method === "Page.navigate" ? setTimeout(() => {
      for (const [probe, sid] of [
        ["Browser.getVersion", undefined],
        ["Target.getTargets", undefined],
        ["Runtime.evaluate", sessionId],
        ["Page.getFrameTree", sessionId],
      ] as const) {
        const work = this.send(probe, probe === "Runtime.evaluate" ? { expression: "({href:location.href,ready:document.readyState})", returnByValue: true } : {}, sid);
        probes.push(work.catch(() => {}));
      }
    }, 2000) : undefined;
    return original.call(this, method, params, sessionId).then(
      (value) => {
        if (timer) clearTimeout(timer);
        log({ response: method, sessionId, result: value });
        return value;
      },
      (error: unknown) => {
        if (timer) clearTimeout(timer);
        log({ error: method, sessionId, message: error instanceof Error ? error.message : String(error) });
        throw error;
      },
    );
  };
  try {
    for (cycle = 1; cycle <= 2; cycle++) {
      process.env.CABINET_USER_DATA = path.join(root, `user-data-${cycle}`);
      const browser = createBrowserDaemon();
      try {
        await browser.manager.ensureRunning();
        log({ phase: "running", tabs: browser.manager.browserSession?.listTabs() });
        const tab = await browser.facade.openTab(url);
        const result = await browser.facade.evaluateTab(tab.id, "({href:location.href,ready:document.readyState})");
        log({ phase: "success", result });
        console.log(`Cycle ${cycle}: navigation succeeded`);
      } catch (error) {
        failures++;
        log({ phase: "failure", message: error instanceof Error ? error.message : String(error) });
        console.log(`Cycle ${cycle}: ${error instanceof Error ? error.message : error}`);
      } finally {
        await browser.automation.closeAll();
        await browser.manager.shutdown();
        await Promise.allSettled(probes);
      }
    }
  } finally {
    CDPClient.prototype.send = original;
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
    await fs.writeFile(path.join(root, "trace.json"), JSON.stringify(trace, null, 2));
    console.log(`Trace: ${path.join(root, "trace.json")}`);
  }
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
