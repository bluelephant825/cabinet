import fs from "node:fs/promises";
import path from "node:path";

import { validateChart } from "@/lib/charts/schema";
import type { ChartRenderContext, ResolvedChart } from "@/lib/charts/types";
import { DocumentError } from "@/lib/documents/errors";
import { docResourceDir } from "../documents/resource-paths";
import type { BrowserChartBackend } from "../documents/charts/browser-backend";
import { chartRuntimeSource } from "../documents/charts/runtime-source";
import type { CDPClient, CdpEventMessage } from "./cdp-client";
import { reserveOwnedContext } from "./owned-targets";

interface RendererOptions {
  ensureBrowser(): Promise<unknown>;
  getCdp(): CDPClient | null;
  runtime?: () => Promise<string>;
  fonts?: () => Promise<string[]>;
  deadlineMs?: number;
}
type Waiter = { grant(): void; reject(error: Error): void };

export class BrowserChartRenderer implements BrowserChartBackend {
  private active = false;
  private readonly queue: Waiter[] = [];
  private readonly controllers = new Set<AbortController>();
  private readonly running = new Set<Promise<Uint8Array>>();
  private closed = false;

  constructor(private readonly options: RendererOptions) {}

  private acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (!this.active) {
      this.active = true;
      return Promise.resolve(() => this.release());
    }
    if (this.queue.length >= 8) throw new DocumentError("busy", "The chart capture queue is full");
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        reject(signal.reason);
      };
      const waiter: Waiter = {
        grant: () => { signal.removeEventListener("abort", onAbort); resolve(() => this.release()); },
        reject: (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
      };
      this.queue.push(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private release() {
    const waiter = this.queue.shift();
    if (waiter) waiter.grant();
    else this.active = false;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers) controller.abort(new DocumentError("cancelled", "Chart renderer is shutting down"));
    await Promise.allSettled(this.running);
  }

  renderPng(chart: ResolvedChart, context: ChartRenderContext, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.closed) return Promise.reject(new DocumentError("degraded", "Chart renderer is shut down"));
    const controller = new AbortController();
    this.controllers.add(controller);
    const cancel = () => controller.abort(new DocumentError("cancelled", "Chart capture cancelled"));
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new DocumentError("degraded", "WebGL chart capture exceeded its deadline")), this.options.deadlineMs ?? 30_000);
    timer.unref?.();
    const work = this.capture(chart, context, controller.signal).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      this.controllers.delete(controller);
      this.running.delete(work);
    });
    this.running.add(work);
    return work;
  }

  private async capture(chart: ResolvedChart, context: ChartRenderContext, signal: AbortSignal): Promise<Uint8Array> {
    const validation = validateChart(chart);
    if (!validation.ok) throw new DocumentError("invalid", "Chart capture input failed validation", { errors: validation.errors });
    const release = await this.acquire(signal);
    let cdp: CDPClient | null = null, contextId: string | undefined, sessionId: string | undefined;
    let releaseOwnership: (() => void) | undefined;
    const errors: string[] = [];
    const onAbort = new Promise<never>((_, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    const guarded = <T>(work: Promise<T>) => Promise.race([work, onAbort]);
    const onEvent = (event: CdpEventMessage) => {
      if (event.method === "Fetch.requestPaused") {
        void cdp?.send("Fetch.failRequest", { requestId: event.params?.requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => {});
      }
      if (event.method === "Runtime.exceptionThrown" || event.method === "Runtime.consoleAPICalled" && event.params?.type === "error") {
        errors.push(JSON.stringify(event.params?.exceptionDetails ?? event.params?.args ?? "WebGL runtime error").slice(0, 1000));
      }
    };
    try {
      const runtime = await guarded((this.options.runtime ?? (() => chartRuntimeSource("gl")))());
      const fonts = await guarded((this.options.fonts ?? (async () => Promise.all(
        ["LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf", "LiberationSans-Italic.ttf", "LiberationSans-BoldItalic.ttf"].map(async (name) =>
          (await fs.readFile(path.join(docResourceDir("pdf-fonts"), name))).toString("base64")),
      )))());
      await guarded(this.options.ensureBrowser());
      cdp = this.options.getCdp();
      if (!cdp) throw new DocumentError("degraded", "Cabinet's chart browser is unavailable");
      const send = async <T>(method: string, params: Record<string, unknown> = {}, session?: string) =>
        await guarded(cdp!.send(method, params, session)) as T;
      const creating = cdp.send("Target.createBrowserContext", { disposeOnDetach: true }).then(async (value) => {
        const result = value as { browserContextId: string };
        if (signal.aborted) {
          await cdp!.send("Target.disposeBrowserContext", { browserContextId: result.browserContextId }).catch(() => {});
          throw signal.reason;
        }
        return result;
      });
      const contextResult = await guarded(creating);
      contextId = contextResult.browserContextId;
      if (!contextId) throw new Error("Capture context was not created");
      releaseOwnership = reserveOwnedContext(cdp, contextId);
      const target = await send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank", browserContextId: contextId, background: true, hidden: true,
      });
      const attached = await send<{ sessionId: string }>("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      sessionId = attached.sessionId;
      if (!sessionId) throw new Error("Capture page was not attached");
      cdp.claimIsolatedSession(sessionId, onEvent);
      await send("Runtime.enable", {}, sessionId);
      await send("Page.enable", {}, sessionId);
      await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sessionId);
      await send("Emulation.setDeviceMetricsOverride", { width: Math.ceil(context.width), height: Math.ceil(context.height), deviceScaleFactor: 1, mobile: false }, sessionId);
      const tree = await send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree", {}, sessionId);
      await send("Page.setDocumentContent", {
        frameId: tree.frameTree.frame.id,
        html: '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'; font-src data:; script-src \'unsafe-eval\'; connect-src \'none\'"><style>html,body{margin:0}#chart{width:100vw;height:100vh}</style><div id="chart"></div>',
      }, sessionId);
      const setup = await send<{ exceptionDetails?: unknown }>("Runtime.evaluate", {
        expression: `${runtime}\n;Boolean(window.CabinetGl)`, returnByValue: true,
      }, sessionId);
      if (setup.exceptionDetails) throw new Error("GL runtime initialization failed");
      const response = await send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", {
        expression: `(async()=>{const fonts=${JSON.stringify(fonts)};for(let i=0;i<fonts.length;i++){const f=new FontFace("Liberation Sans","url(data:font/ttf;base64,"+fonts[i]+")",{weight:i%2?"bold":"normal",style:i>=2?"italic":"normal"});document.fonts.add(await f.load());}await document.fonts.ready;const h=await window.CabinetGl.mount(document.getElementById("chart"),${JSON.stringify(chart)},${JSON.stringify(context)});try{return h.capture();}finally{h.dispose();}})()`,
        awaitPromise: true, returnByValue: true,
      }, sessionId);
      if (response.exceptionDetails || errors.length) throw new Error(
        `WebGL chart rendering failed: ${JSON.stringify(response.exceptionDetails ?? errors).slice(0, 1000)}`,
      );
      const dataUrl = response.result?.value;
      if (typeof dataUrl !== "string" || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(dataUrl) || dataUrl.length > 44_000_000) throw new Error("Invalid chart capture response");
      const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
      if (bytes.length < 24 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Chart capture did not produce PNG");
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      if (!width || !height || width * height > 16_000_000) throw new Error("Chart capture exceeds its pixel budget");
      return bytes;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof DocumentError) throw error;
      console.warn("[charts] WebGL capture failed:", error instanceof Error ? error.message.slice(0, 1200) : "unknown error");
      throw new DocumentError("degraded", "WebGL chart capture failed; verify Chromium/WebGL and the staged chart runtime");
    } finally {
      if (cdp && contextId) {
        try {
          await cdp.send("Target.disposeBrowserContext", { browserContextId: contextId });
          releaseOwnership?.();
        } catch { /* ownership remains reserved if disposal fails */ }
      }
      if (cdp && sessionId) cdp.releaseIsolatedSession(sessionId, onEvent);
      release();
    }
  }
}
