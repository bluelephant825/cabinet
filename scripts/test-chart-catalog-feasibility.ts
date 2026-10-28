#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as echarts from "echarts";
import * as esbuild from "esbuild";
import { PNG } from "pngjs";
import type { EChartsCoreOption } from "echarts";

import { bootCabinet, type CabinetInstance } from "../test/support/harness";
import {
  CHART_HEIGHT,
  CHART_WIDTH,
  CHORD_SSR_OPTION,
  GL_CASE_NAMES,
  MATRIX_SSR_OPTION,
} from "./chart-catalog-feasibility-fixtures";

const DIAGNOSTIC_SETTLE_MS = 600;
const FROZEN_CHECK_GAP_MS = 700;
const NEAR_WHITE = 245;

export interface PngRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function isRedPixel(r: number, g: number, b: number, a: number): boolean {
  return r > 180 && g < 100 && b < 100 && a > 200;
}

export interface PngAnalysis {
  width: number;
  height: number;
  region: PngRegion;
  nonBlank: number;
  total: number;
  fraction: number;
}

function assertPng(bytes: Buffer): void {
  assert.ok(
    bytes.length > 24 &&
      bytes.readUInt32BE(0) === 0x89504e47 &&
      bytes.readUInt32BE(4) === 0x0d0a1a0a,
    "not a PNG",
  );
}

export function pngSize(bytes: Buffer): { width: number; height: number } {
  assertPng(bytes);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function clippedRegion(
  png: { width: number; height: number },
  region?: PngRegion,
): { x: number; y: number; right: number; bottom: number } {
  const x = Math.max(0, Math.min(png.width - 1, Math.floor(region?.x ?? 0)));
  const y = Math.max(0, Math.min(png.height - 1, Math.floor(region?.y ?? 0)));
  const width = Math.max(
    1,
    Math.min(png.width, Math.floor(region?.width ?? png.width)),
  );
  const height = Math.max(
    1,
    Math.min(png.height, Math.floor(region?.height ?? png.height)),
  );
  return {
    x,
    y,
    right: Math.min(png.width, x + width),
    bottom: Math.min(png.height, y + height),
  };
}

export function countPngPixels(
  bytes: Buffer,
  region: PngRegion | undefined,
  match: (r: number, g: number, b: number, a: number) => boolean,
): { matching: number; total: number } {
  assertPng(bytes);
  const png = PNG.sync.read(bytes);
  const r = clippedRegion(png, region);
  let matching = 0;
  let total = 0;
  for (let y = r.y; y < r.bottom; y++) {
    for (let x = r.x; x < r.right; x++) {
      const i = (y * png.width + x) * 4;
      total += 1;
      if (match(png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3])) {
        matching += 1;
      }
    }
  }
  return { matching, total };
}

export function analyzePng(bytes: Buffer, region?: PngRegion): PngAnalysis {
  assertPng(bytes);
  const png = PNG.sync.read(bytes);
  const r = clippedRegion(png, region);
  let nonBlank = 0;
  let total = 0;
  for (let y = r.y; y < r.bottom; y++) {
    for (let x = r.x; x < r.right; x++) {
      const i = (y * png.width + x) * 4;
      total += 1;
      if (
        png.data[i] < NEAR_WHITE ||
        png.data[i + 1] < NEAR_WHITE ||
        png.data[i + 2] < NEAR_WHITE
      ) {
        nonBlank += 1;
      }
    }
  }
  return {
    width: png.width,
    height: png.height,
    region: { x: r.x, y: r.y, width: r.right - r.x, height: r.bottom - r.y },
    nonBlank,
    total,
    fraction: total === 0 ? 0 : nonBlank / total,
  };
}

export function diffPngRegion(
  a: Buffer,
  b: Buffer,
  region?: PngRegion,
): { changed: number; total: number; fraction: number } {
  const pa = PNG.sync.read(a);
  const pb = PNG.sync.read(b);
  const width = Math.min(pa.width, pb.width);
  const height = Math.min(pa.height, pb.height);
  const r = clippedRegion({ width, height }, region);
  let changed = 0;
  let total = 0;
  for (let y = r.y; y < r.bottom; y++) {
    for (let x = r.x; x < r.right; x++) {
      const i = (y * pa.width + x) * 4;
      const j = (y * pb.width + x) * 4;
      total += 1;
      if (
        Math.abs(pa.data[i] - pb.data[j]) > 8 ||
        Math.abs(pa.data[i + 1] - pb.data[j + 1]) > 8 ||
        Math.abs(pa.data[i + 2] - pb.data[j + 2]) > 8
      ) {
        changed += 1;
      }
    }
  }
  return { changed, total, fraction: total === 0 ? 0 : changed / total };
}

export function countSvgPrimitives(svg: string): number {
  const matches = svg.match(/<(path|rect|polygon|circle|ellipse)\b[^>]*>/g) ?? [];
  let count = 0;
  for (const tag of matches) {
    if (
      /d="[^"]*[MLCQAZmlcqaz][^"]*"/.test(tag) ||
      /points="[^"]+"/.test(tag) ||
      /<(rect|circle|ellipse)/.test(tag)
    ) {
      count += 1;
    }
  }
  return count;
}

export function renderSsrSvg(option: Record<string, unknown>): string {
  const chart = echarts.init(null, undefined, {
    renderer: "svg",
    ssr: true,
    width: CHART_WIDTH,
    height: CHART_HEIGHT,
  });
  try {
    chart.setOption(option as EChartsCoreOption);
    return chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
}

export function deepImportShim(): esbuild.Plugin {
  return {
    name: "chart-feasibility-deep-import-shim",
    setup(build) {
      build.onResolve({ filter: /^(echarts|zrender)\/lib\// }, (args) => {
        let dir = path.resolve(
          args.importer ? path.dirname(args.importer) : args.resolveDir,
        );
        while (true) {
          const candidate = path.join(dir, "node_modules", `${args.path}.js`);
          if (fs.existsSync(candidate)) return { path: candidate };
          const parent = path.dirname(dir);
          if (parent === dir) return undefined;
          dir = parent;
        }
      });
    },
  };
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const BROWSER_SOURCE = `
import * as echarts from "echarts";
import "echarts-gl";
import {
  ALPHA_GEOJSON,
  ALPHA_MAP_NAME,
  GL_CASE_NAMES,
  glCaseOption,
} from "./chart-catalog-feasibility-fixtures";

echarts.registerMap(ALPHA_MAP_NAME, ALPHA_GEOJSON as never);

function globeTexture(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 128;
  const g = canvas.getContext("2d");
  if (g) {
    g.fillStyle = "#2f6fd0";
    g.fillRect(0, 0, 256, 128);
    g.fillStyle = "#3aa655";
    g.fillRect(30, 20, 120, 70);
  }
  return canvas;
}

let chart: echarts.ECharts | null = null;
let renderedCount = 0;

function dispose(): void {
  if (chart) {
    chart.dispose();
    chart = null;
  }
}

async function mount(name: string): Promise<Record<string, unknown>> {
  dispose();
  const stage = document.getElementById("stage");
  if (!stage) return { name, fatal: "missing stage" };
  stage.innerHTML = "";
  const holder = document.createElement("div");
  holder.id = "chart-holder";
  holder.style.width = "640px";
  holder.style.height = "480px";
  stage.appendChild(holder);
  renderedCount = 0;
  const started = performance.now();
  let instance: echarts.ECharts;
  try {
    instance = echarts.init(holder, undefined, {
      renderer: "canvas",
      width: 640,
      height: 480,
    });
  } catch (error) {
    return { name, initError: String((error as Error)?.message ?? error) };
  }
  chart = instance;
  instance.on("rendered", () => {
    renderedCount += 1;
  });
  let setOptionError: string | null = null;
  try {
    instance.setOption(
      glCaseOption(name as never, { globeTexture: globeTexture() }) as never,
    );
  } catch (error) {
    setOptionError = String((error as Error)?.message ?? error);
  }
  await new Promise((resolve) => setTimeout(resolve, ${DIAGNOSTIC_SETTLE_MS}));
  const canvases = Array.from(holder.querySelectorAll("canvas")).map((c) => ({
    width: c.width,
    height: c.height,
  }));
  return {
    name,
    setOptionError,
    canvases,
    renderedCount,
    width: instance.getWidth(),
    height: instance.getHeight(),
    mountMs: Math.round(performance.now() - started),
  };
}

function webglInfo(): Record<string, unknown> {
  const probe = document.createElement("canvas");
  const gl2 = probe.getContext("webgl2") as WebGL2RenderingContext | null;
  const gl = (gl2 ?? probe.getContext("webgl")) as WebGLRenderingContext | null;
  let renderer: string | null = null;
  if (gl) {
    const ext = gl.getExtension("WEBGL_debug_renderer_info") as
      | { UNMASKED_RENDERER_WEBGL: number }
      | null;
    if (ext) renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));
  }
  return {
    webgl2: Boolean(gl2),
    webgl1: Boolean(gl),
    renderer,
    userAgent: navigator.userAgent,
    devicePixelRatio: window.devicePixelRatio,
  };
}

function holderRect(): Record<string, number> {
  const el = document.getElementById("chart-holder");
  const r = el ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
  return {
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
  };
}

function renderedCanvasDataUrl(): unknown {
  if (!chart) return "no-chart";
  try {
    const rendered = (chart as unknown as {
      renderToCanvas?: (opts?: unknown) => HTMLCanvasElement;
    }).renderToCanvas?.({ pixelRatio: 1, backgroundColor: "#fff" });
    if (!rendered) return "no-renderToCanvas";
    return rendered.toDataURL("image/png");
  } catch (error) {
    return "error:" + String((error as Error)?.message ?? error);
  }
}

(window as unknown as { __feas: unknown }).__feas = {
  cases: GL_CASE_NAMES,
  echartsVersion: echarts.version,
  echarts,
  mount,
  dispose,
  webglInfo,
  holderRect,
  renderedCanvasDataUrl,
  drainErrors: () => (window as unknown as { __errors: string[] }).__errors.splice(0),
  drainWarns: () => (window as unknown as { __warns: string[] }).__warns.splice(0),
};
`;

export async function buildBrowserBundle(): Promise<{
  js: string;
  warnings: string[];
}> {
  const result = await esbuild.build({
    stdin: {
      contents: BROWSER_SOURCE,
      loader: "ts",
      resolveDir: SCRIPT_DIR,
      sourcefile: "chart-catalog-feasibility-browser.ts",
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "chrome110",
    logLevel: "warning",
    plugins: [deepImportShim()],
  });
  return {
    js: result.outputFiles[0].text,
    warnings: result.warnings.map((w) => w.text),
  };
}

export function fixturePageHtml(bundleJs: string): string {
  const errorHook = `
window.__errors = [];
window.__warns = [];
window.addEventListener("error", function (e) {
  window.__errors.push("onerror: " + String((e.error && e.error.stack) || e.message));
});
window.addEventListener("unhandledrejection", function (e) {
  var r = e.reason;
  window.__errors.push("unhandledrejection: " + String((r && r.stack) || r));
});
var __ce = console.error.bind(console);
var __cw = console.warn.bind(console);
console.error = function () {
  window.__errors.push(Array.prototype.map.call(arguments, String).join(" "));
  return __ce.apply(null, arguments);
};
console.warn = function () {
  window.__warns.push(Array.prototype.map.call(arguments, String).join(" "));
  return __cw.apply(null, arguments);
};
`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>chart-catalog-feasibility</title>
<style>html,body{margin:0;padding:0;background:#fff}#stage{width:${CHART_WIDTH}px;height:${CHART_HEIGHT}px}</style>
<script>${errorHook}</script>
<script>${bundleJs}</script>
</head><body><div id="stage"></div></body></html>`;
}

export interface CaseResult {
  name: string;
  ok: boolean;
  failures: string[];
  setOptionError: string | null;
  canvases: { width: number; height: number }[];
  mountMs: number | null;
  renderedCount: number | null;
  png: {
    width: number;
    height: number;
    nonBlank: number;
    redPixels: number;
    fraction: number;
  } | null;
  screenshot: string | null;
  canvasCapture: { file: string; bytes: number; redPixels: number } | null;
  frameDeltaFraction: number | null;
  errors: string[];
  warns: string[];
}

export function recordRuntimeErrors(
  result: { errors: string[]; failures: string[]; ok: boolean },
  errors: unknown,
): void {
  const list = Array.isArray(errors) ? errors.map((e) => String(e)) : [];
  if (list.length === 0) return;
  result.errors.push(...list);
  result.failures.push(...list.map((e) => `runtime: ${e}`));
  result.ok = false;
}

export function resultsFailed(cases: readonly { ok: boolean }[]): boolean {
  return cases.some((c) => !c.ok);
}

const FROZEN_CHECK_CASES = new Set<string>(["flowGL", "graphGL"]);



async function main(): Promise<void> {
  const chromiumPath = process.env.CABINET_CHROMIUM_PATH?.trim();
  const alohajetPath = process.env.CABINET_ALOHAJET_PATH?.trim();
  for (const [name, value] of [
    ["CABINET_CHROMIUM_PATH", chromiumPath],
    ["CABINET_ALOHAJET_PATH", alohajetPath],
  ] as const) {
    if (!value || !fs.existsSync(value)) {
      throw new Error(
        `${name} must point at an installed local binary (got: ${value ?? "unset"})`,
      );
    }
  }

  const artifacts = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "cabinet-chart-gl-feas-"),
  );
  process.env.CABINET_TELEMETRY_DISABLED = "1";
  process.env.CABINET_DAEMON_TOKEN = crypto.randomBytes(32).toString("hex");
  const token = process.env.CABINET_DAEMON_TOKEN;

  const results: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    artifactsDir: artifacts,
    environment: {
      echarts: echarts.version,
      echartsGl: "2.1.0",
      chromiumPathSource: "CABINET_CHROMIUM_PATH",
    },
    ssr: [] as unknown[],
    bundle: null as unknown,
    webgl: null as unknown,
    cases: [] as CaseResult[],
  };

  for (const [name, option] of [
    ["chord", CHORD_SSR_OPTION],
    ["matrix", MATRIX_SSR_OPTION],
  ] as const) {
    const svg = renderSsrSvg(option);
    const primitives = countSvgPrimitives(svg);
    assert.ok(svg.startsWith("<svg"), `${name}: SSR output is not an SVG root`);
    assert.ok(primitives > 0, `${name}: SSR SVG has no drawable primitives`);
    const file = path.join(artifacts, `ssr-${name}.svg`);
    await fs.promises.writeFile(file, svg, "utf8");
    (results.ssr as unknown[]).push({
      name,
      ok: true,
      bytes: svg.length,
      primitives,
      file,
    });
  }

  const bundle = await buildBrowserBundle();
  results.bundle = { bytes: bundle.js.length, warnings: bundle.warnings };
  const page = fixturePageHtml(bundle.js);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fixturePort = (server.address() as { port: number }).port;

  let cabinet: CabinetInstance | undefined;
  let failed = false;
  const shotsByCase = new Map<string, { shot: Buffer; region: PngRegion }>();
  const tabs: string[] = [];

  try {
    cabinet = await bootCabinet();

    async function daemon(route: string, body?: unknown, timeoutMs = 120_000) {
      const res = await fetch(`${cabinet!.daemonUrl}/browser/${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`${route}: ${res.status} ${await res.text()}`);
      }
      return res;
    }
    async function evaluate(tab: string, expression: string): Promise<unknown> {
      return (
        (await (
          await daemon(`tabs/${tab}/evaluate`, { expression })
        ).json()) as { result: unknown }
      ).result;
    }
    async function waitFor(
      tab: string,
      expression: string,
      label: string,
      timeoutMs = 60_000,
    ): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evaluate(tab, expression)) return;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(`Timed out waiting for ${label}`);
    }
    async function screenshot(tab: string): Promise<Buffer> {
      return Buffer.from(
        await (
          await daemon(`tabs/${tab}/screenshot`, undefined, 120_000)
        ).arrayBuffer(),
      );
    }
    const delay = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));

    try {
      const tabId = ((
        await (
          await daemon(
            "tabs",
            { url: `http://127.0.0.1:${fixturePort}/` },
            180_000,
          )
        ).json()
      ) as { tab: { id: string } }).tab.id;
      tabs.push(tabId);
      await waitFor(
        tabId,
        "document.readyState==='complete'&&Boolean(window.__feas)",
        "fixture page __feas",
      );
      results.webgl = await evaluate(tabId, "window.__feas.webglInfo()");

      for (const name of GL_CASE_NAMES) {
        const result: CaseResult = {
          name,
          ok: false,
          failures: [],
          setOptionError: null,
          canvases: [],
          mountMs: null,
          renderedCount: null,
          png: null,
          screenshot: null,
          canvasCapture: null,
          frameDeltaFraction: null,
          errors: [],
          warns: [],
        };
        try {
          const mount = (await evaluate(
            tabId,
            `window.__feas.mount(${JSON.stringify(name)})`,
          )) as {
            name: string;
            initError?: string;
            fatal?: string;
            setOptionError: string | null;
            canvases?: { width: number; height: number }[];
            renderedCount?: number;
            mountMs?: number;
          };
          if (mount.fatal || mount.initError) {
            result.failures.push(
              `init: ${String(mount.fatal ?? mount.initError)}`,
            );
          }
          result.setOptionError = mount.setOptionError ?? null;
          if (result.setOptionError) {
            result.failures.push(`setOption: ${result.setOptionError}`);
          }
          result.canvases = mount.canvases ?? [];
          result.mountMs = mount.mountMs ?? null;
          result.renderedCount = mount.renderedCount ?? null;
          if (result.canvases.length === 0) {
            result.failures.push("no canvas elements in stage");
          }

          const rect = (await evaluate(
            tabId,
            "window.__feas.holderRect()",
          )) as {
            x: number;
            y: number;
            width: number;
            height: number;
            innerWidth: number;
          };

          const capture = await evaluate(
            tabId,
            "window.__feas.renderedCanvasDataUrl()",
          );
          if (
            typeof capture === "string" &&
            capture.startsWith("data:image/png;base64,")
          ) {
            const canvasBytes = Buffer.from(capture.slice(22), "base64");
            const canvasFile = path.join(artifacts, `case-${name}-canvas.png`);
            await fs.promises.writeFile(canvasFile, canvasBytes);
            const canvasRed = countPngPixels(canvasBytes, undefined, isRedPixel);
            result.canvasCapture = {
              file: canvasFile,
              bytes: canvasBytes.length,
              redPixels: canvasRed.matching,
            };
          } else {
            result.canvasCapture = { file: "", bytes: 0, redPixels: -1 };
            result.failures.push(
              `renderToCanvas: ${String(capture ?? "no output")}`,
            );
          }

          recordRuntimeErrors(
            result,
            await evaluate(tabId, "window.__feas.drainErrors()"),
          );
          result.warns = ((await evaluate(
            tabId,
            "window.__feas.drainWarns()",
          )) ?? []) as string[];

          const shot = await screenshot(tabId);
          const file = path.join(artifacts, `case-${name}.png`);
          await fs.promises.writeFile(file, shot);
          result.screenshot = file;
          const shotSize = pngSize(shot);
          const pngScale =
            rect.innerWidth > 0 ? shotSize.width / rect.innerWidth : 1;
          const caseRegion = {
            x: rect.x * pngScale,
            y: rect.y * pngScale,
            width: Math.max(1, rect.width * pngScale),
            height: Math.max(1, rect.height * pngScale),
          };
          shotsByCase.set(name, { shot, region: caseRegion });
          const analysis = analyzePng(shot, caseRegion);
          const red = countPngPixels(shot, caseRegion, isRedPixel);
          result.png = {
            width: analysis.width,
            height: analysis.height,
            nonBlank: analysis.nonBlank,
            redPixels: red.matching,
            fraction: Number(analysis.fraction.toFixed(4)),
          };
          if (name === "globe") {
            if (analysis.nonBlank === 0) {
              result.failures.push("screenshot region is blank");
            }
          } else if (red.matching === 0) {
            result.failures.push("no primary-red series pixels in region");
          }

          recordRuntimeErrors(
            result,
            await evaluate(tabId, "window.__feas.drainErrors()"),
          );

          if (FROZEN_CHECK_CASES.has(name)) {
            await delay(FROZEN_CHECK_GAP_MS);
            const shot2 = await screenshot(tabId);
            const file2 = path.join(artifacts, `case-${name}-t2.png`);
            await fs.promises.writeFile(file2, shot2);
            const diff = diffPngRegion(shot, shot2, caseRegion);
            result.frameDeltaFraction = Number(diff.fraction.toFixed(4));
          }

          result.ok = result.failures.length === 0;
        } catch (error) {
          result.failures.push(
            `driver: ${String((error as Error)?.message ?? error)}`,
          );
          recordRuntimeErrors(
            result,
            await evaluate(
              tabId,
              "window.__feas && window.__feas.drainErrors()",
            ).catch(() => []),
          );
        }
        if (!result.ok) failed = true;
        (results.cases as CaseResult[]).push(result);
        console.log(
          `[case] ${name}: ${result.ok ? "ok" : "FAIL"} ${JSON.stringify({
            canvases: result.canvases.length,
            nonBlank: result.png?.nonBlank,
            red: result.png?.redPixels,
            delta: result.frameDeltaFraction,
            failures: result.failures,
          })}`,
        );
      }

      const globeOnly = shotsByCase.get("globe");
      const withLines = shotsByCase.get("lines3D-globe");
      if (globeOnly && withLines) {
        const overlayDiff = diffPngRegion(
          globeOnly.shot,
          withLines.shot,
          globeOnly.region,
        );
        const target = (results.cases as CaseResult[]).find(
          (c) => c.name === "lines3D-globe",
        );
        if (target) {
          target.frameDeltaFraction = Number(overlayDiff.fraction.toFixed(4));
          if (overlayDiff.changed === 0) {
            target.ok = false;
            target.failures.push("lines3D overlay identical to plain globe");
            failed = true;
          }
        }
      }

      await evaluate(tabId, "window.__feas.dispose()").catch(() => {});
    } finally {
      for (const tab of tabs) {
        await daemon(`tabs/${tab}/close`, {}).catch(() => {});
      }
      await daemon("shutdown", {}).catch(() => {});
    }
  } finally {
    await cabinet?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.promises.writeFile(
      path.join(artifacts, "results.json"),
      JSON.stringify(results, null, 2),
      "utf8",
    );
  }

  const cases = results.cases as CaseResult[];
  const failures = cases.filter((c) => !c.ok);
  console.log(
    `\nFeasibility artifacts: ${artifacts}\nSSR probes: ${(results.ssr as { name: string }[])
      .map((s) => s.name)
      .join(", ")} | GL cases ok: ${cases.length - failures.length}/${cases.length}`,
  );
  if (failures.length > 0 || failed || resultsFailed(cases)) {
    console.error(
      `Failures: ${failures.map((f) => f.name).join(", ") || "driver error"}`,
    );
    process.exitCode = 1;
  }
}

const invokedAs = process.argv[1]
  ? fs.realpathSync.native(path.resolve(process.argv[1]))
  : "";
if (invokedAs && invokedAs === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
