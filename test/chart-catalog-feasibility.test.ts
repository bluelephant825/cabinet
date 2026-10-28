import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PNG } from "pngjs";
import { fileURLToPath } from "node:url";

import {
  analyzePng,
  buildBrowserBundle,
  countPngPixels,
  countSvgPrimitives,
  deepImportShim,
  diffPngRegion,
  fixturePageHtml,
  isRedPixel,
  pngSize,
  recordRuntimeErrors,
  renderSsrSvg,
  resultsFailed,
} from "../scripts/test-chart-catalog-feasibility";
import {
  ALPHA_GEOJSON,
  ALPHA_MAP_NAME,
  CHORD_SSR_OPTION,
  GL_CASE_NAMES,
  MATRIX_SSR_OPTION,
  glCaseOption,
} from "../scripts/chart-catalog-feasibility-fixtures";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

test("echarts-gl is pinned at the reviewed release", () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  ) as { dependencies: Record<string, string> };
  assert.equal(pkg.dependencies["echarts-gl"], "2.1.0");
  const lock = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"),
  ) as { packages: Record<string, { version?: string }> };
  assert.equal(lock.packages["node_modules/echarts-gl"]?.version, "2.1.0");
  assert.equal(lock.packages["node_modules/claygl"]?.version, "1.3.0");
});

test("all eleven GL fixture families use static literal options with primary-red series", () => {
  assert.equal(GL_CASE_NAMES.length, 11);
  for (const name of GL_CASE_NAMES) {
    const option = glCaseOption(name, { globeTexture: "probe-texture" });
    assert.equal(option.animation, false, `${name} must disable animation`);
    assert.equal(
      option.backgroundColor,
      "#ffffff",
      `${name} needs a white background`,
    );
    const series = (option.series ?? []) as {
      type?: string;
      itemStyle?: { color?: string };
      lineStyle?: { color?: string; width?: number };
      layout?: string;
      coordinateSystem?: string;
    }[];
    if (name === "globe") {
      assert.ok("globe" in option);
      continue;
    }
    assert.equal(series.length, 1, `${name} must have exactly one series`);
    const s = series[0];
    const red =
      s.itemStyle?.color === "#ff0000" || s.lineStyle?.color === "#ff0000";
    assert.ok(red, `${name} must style its series primary red`);
    if (name === "lines3D-globe") {
      assert.equal(s.coordinateSystem, "globe");
    }
    if (name === "linesGL") {
      assert.equal(s.lineStyle?.width, 1);
      assert.equal((s as { progressive?: number }).progressive, 0);
    }
  }
  const graph = glCaseOption("graphGL", { globeTexture: "x" });
  const gSeries = (graph.series as { layout?: string }[])[0];
  assert.equal(gSeries.layout, "none");
  assert.ok(!("xAxis" in graph) && !("yAxis" in graph));
  const globe = glCaseOption("globe", { globeTexture: "x" }) as {
    globe: { viewControl: { autoRotate: boolean; alpha: number } };
  };
  const withLines = glCaseOption("lines3D-globe", { globeTexture: "x" }) as {
    globe: { viewControl: { autoRotate: boolean; alpha: number } };
  };
  assert.deepEqual(globe.globe.viewControl, withLines.globe.viewControl);
  assert.equal(ALPHA_MAP_NAME, "feas-alpha");
  const feature = ALPHA_GEOJSON.features[0] as {
    properties: { name: string };
    geometry: { type: string };
  };
  assert.equal(feature.properties.name, "Alpha");
  assert.equal(feature.geometry.type, "Polygon");
});

test("chord SSR produces an SVG root with drawable primitives", () => {
  const svg = renderSsrSvg(CHORD_SSR_OPTION);
  assert.ok(svg.startsWith("<svg"), svg.slice(0, 120));
  assert.ok(countSvgPrimitives(svg) > 0, "chord must emit drawable paths");
});

test("matrix heatmap SSR produces an SVG root with drawable primitives", () => {
  const svg = renderSsrSvg(MATRIX_SSR_OPTION);
  assert.ok(svg.startsWith("<svg"), svg.slice(0, 120));
  assert.ok(countSvgPrimitives(svg) > 0, "matrix heatmap must emit primitives");
});

function paintedPng(paint: (png: PNG) => void): Buffer {
  const png = new PNG({ width: 64, height: 48 });
  png.data.fill(255);
  paint(png);
  return PNG.sync.write(png);
}

test("pngSize/analyzePng/diffPngRegion/countPngPixels measure real pixels", () => {
  const white = paintedPng(() => {});
  const red = paintedPng((png) => {
    for (let i = 0; i < 64 * 4; i += 4) {
      png.data[i] = 255;
      png.data[i + 1] = 0;
      png.data[i + 2] = 0;
    }
  });
  const dark = paintedPng((png) => {
    for (let i = 0; i < 64 * 4; i += 4) {
      png.data[i] = 20;
      png.data[i + 1] = 20;
      png.data[i + 2] = 200;
    }
  });
  assert.deepEqual(pngSize(white), { width: 64, height: 48 });
  assert.equal(analyzePng(white).nonBlank, 0);
  assert.equal(analyzePng(dark).nonBlank, 64);
  assert.equal(analyzePng(dark, { x: 0, y: 0, width: 16, height: 1 }).nonBlank, 16);
  assert.equal(diffPngRegion(white, white).changed, 0);
  assert.equal(diffPngRegion(white, dark).changed, 64);
  assert.equal(countPngPixels(red, undefined, isRedPixel).matching, 64);
  assert.equal(countPngPixels(dark, undefined, isRedPixel).matching, 0);
  assert.equal(
    countPngPixels(red, { x: 0, y: 0, width: 8, height: 1 }, isRedPixel)
      .matching,
    8,
  );
  assert.throws(() => pngSize(Buffer.from("not-a-png")), /not a PNG/);
});

test("deepImportShim resolves echarts/zrender deep lib imports", async () => {
  const esbuild = await import("esbuild");
  const input = {
    contents:
      "import 'echarts/lib/util/layout'; import 'zrender/lib/core/matrix';",
    loader: "ts" as const,
    resolveDir: REPO_ROOT,
  };
  await assert.rejects(
    esbuild.build({
      stdin: input,
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      logLevel: "silent",
    }),
    /Could not resolve/,
  );
  const result = await esbuild.build({
    stdin: input,
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    logLevel: "silent",
    plugins: [deepImportShim()],
  });
  assert.ok(result.outputFiles[0].text.length > 0);
});

test("browser bundle builds and exposes the mount API", async () => {
  const { js, warnings } = await buildBrowserBundle();
  assert.equal(warnings.length, 0, JSON.stringify(warnings));
  assert.ok(js.includes("__feas"), "bundle must expose window.__feas");
  assert.ok(
    js.includes("renderedCanvasDataUrl") && js.includes("renderToCanvas"),
    "capture must use renderToCanvas",
  );
  const html = fixturePageHtml(js);
  assert.ok(html.includes("__errors"), "page must capture runtime errors");
  assert.ok(
    html.indexOf("window.__errors") < html.lastIndexOf("<script>"),
    "error hook must be wired before the bundle executes",
  );
});

test("injected runtime errors fail the case and the run", () => {
  const result = { errors: [] as string[], failures: [] as string[], ok: true };
  recordRuntimeErrors(result, []);
  assert.equal(result.ok, true);
  recordRuntimeErrors(result, ["TypeError: boom"]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ["TypeError: boom"]);
  assert.deepEqual(result.failures, ["runtime: TypeError: boom"]);
  assert.equal(resultsFailed([{ ok: true }, result]), true);
  assert.equal(resultsFailed([{ ok: true }]), false);
});
