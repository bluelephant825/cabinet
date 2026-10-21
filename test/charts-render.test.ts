import test from "node:test";
import assert from "node:assert/strict";

import { mapRegistrationId } from "../src/lib/charts/snapshot";
import { toEChartsOption } from "../src/lib/charts/options";
import type { ResolvedChart } from "../src/lib/charts/types";

import { renderChartPng } from "../server/documents/charts/png";
import { chartRenderContext } from "../server/documents/charts/render";
import { ChartSvgError, renderChartSvg, sanitizeChartSvg } from "../server/documents/charts/svg";

const GEO_A = {
  type: "FeatureCollection",
  features: [{
    type: "Feature",
    properties: { name: "Alpha" },
    geometry: { type: "Polygon", coordinates: [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]] },
  }],
};
const GEO_B = {
  type: "FeatureCollection",
  features: [{
    type: "Feature",
    properties: { name: "Beta" },
    geometry: { type: "Polygon", coordinates: [[[0, 0], [0, 2], [2, 2], [2, 0], [0, 0]]] },
  }],
};

const SPECS: Record<string, ResolvedChart> = {
  bar: { version: 1, type: "bar", title: "Revenue", data: { categories: ["Q1", "Q2"], series: [{ name: "2026", values: [120, 155] }] } } as ResolvedChart,
  line: { version: 1, type: "line", data: { categories: ["a", "b"], series: [{ name: "s", values: [1, 2] }] } } as ResolvedChart,
  area: { version: 1, type: "area", data: { categories: ["a", "b"], series: [{ name: "s", values: [1, 2] }] } } as ResolvedChart,
  pie: { version: 1, type: "pie", data: { categories: ["a", "b"], series: [{ name: "s", values: [40, 60] }] } } as ResolvedChart,
  donut: { version: 1, type: "donut", data: { categories: ["a", "b"], series: [{ name: "s", values: [40, 60] }] } } as ResolvedChart,
  scatter: { version: 1, type: "scatter", data: { series: [{ name: "pts", points: [[1, 2], [3, 4]] }] } } as ResolvedChart,
  radar: { version: 1, type: "radar", data: { indicators: [{ name: "i", max: 10 }], series: [{ name: "s", values: [5] }] } } as ResolvedChart,
  heatmap: { version: 1, type: "heatmap", data: { xCategories: ["a", "b"], yCategories: ["x", "y"], values: [[0, 0, 1], [1, 1, 9]] } } as ResolvedChart,
  treemap: { version: 1, type: "treemap", data: { nodes: [{ name: "root", children: [{ name: "leaf", value: 3 }] }] } } as ResolvedChart,
  map: { version: 1, type: "map", data: { regions: [{ name: "Alpha", value: 1 }], geometry: GEO_A } } as ResolvedChart,
};

test("dark SVG legends use the chart theme rather than ECharts' dark default text", async () => {
  const svg = await renderChartSvg(SPECS.bar, { theme: "dark" });
  assert.match(svg, /<text(?=[^>]*fill="#e5e7eb")[^>]*>2026<\/text>/);
});

test("every chart family produces a valid sanitized SVG with real content", async () => {
  for (const [type, spec] of Object.entries(SPECS)) {
    const svg = await renderChartSvg(spec);
    assert.ok(svg.startsWith("<svg"), `${type}: missing svg root`);
    assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'), `${type}: missing xmlns`);
    assert.match(svg, /<(path|polygon|polyline)[^>]*d="[^"]+"/, `${type}: no drawn shape`);
    assert.ok(!/<(script|foreignObject|iframe|image|a|link|style)\b/i.test(svg), `${type}: forbidden element survived`);
    assert.ok(!/\son[a-z]+\s*=/i.test(svg), `${type}: event handler attribute survived`);
    assert.ok(!/<!(doctype|entity)/i.test(svg), `${type}: DTD survived`);
    assert.ok(!/url\(\s*['"]?(?!#)/i.test(svg.replace(/url\(\s*['"]?#/g, "")), `${type}: non-fragment url() survived`);
    assert.ok(!/https?:\/\//i.test(svg.replace(/xmlns[^=]*="[^"]*"/g, "")), `${type}: external URL survived`);
  }
});

test("SVG contains escaped labels, never live markup from chart data", async () => {
  const spec = {
    version: 1, type: "bar",
    title: 'Totals <script>alert(1)</script>',
    data: {
      categories: ['<img src=x onerror=alert(1)>', "b"],
      series: [{ name: "s", values: [1, 2] }],
    },
  } as ResolvedChart;
  const svg = await renderChartSvg(spec);
  assert.ok(!svg.includes("<script"), "title markup must be escaped");
  assert.ok(!svg.includes("<img"), "category markup must be escaped");
  assert.ok(svg.includes("&lt;"), "escaped entities expected");
});

test("sanitizer rejects doctypes, scripts, foreignObject and external refs", () => {
  const base = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0L1 1"/></svg>';
  assert.equal(sanitizeChartSvg(base).startsWith("<svg"), true);
  assert.throws(() => sanitizeChartSvg('<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>'), ChartSvgError);
  assert.throws(() => sanitizeChartSvg('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), ChartSvgError);
  assert.throws(() => sanitizeChartSvg('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>'), ChartSvgError);
  assert.throws(() => sanitizeChartSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect onclick="x()"/></svg>'), ChartSvgError);
  assert.throws(() => sanitizeChartSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil/x)"/></svg>'), ChartSvgError);
  assert.throws(() => sanitizeChartSvg('<svg xmlns="http://www.w3.org/2000/svg"><use href="https://evil/x"/></svg>'), ChartSvgError);
  assert.throws(() => sanitizeChartSvg('<svg xmlns="http://www.w3.org/2000/svg"><text style="x:url(http://e)">t</text></svg>'), ChartSvgError);
  const clipped = '<svg xmlns="http://www.w3.org/2000/svg"><defs><clipPath id="c0"><path d="M0 0h1v1z"/></clipPath></defs><g clip-path="url(#c0)"><path d="M1 1h2v2z" fill="url(#g0)"/></g></svg>';
  const out = sanitizeChartSvg(clipped);
  assert.ok(out.includes('clip-path="url(#c0)"'));
  assert.ok(out.includes('fill="url(#g0)"'));
});

test("PNG output has a valid signature and renders at 3x logical pixels", async () => {
  const width = 400;
  const height = 300;
  const png = await renderChartPng(SPECS.bar, {
    width, height, theme: "light", fontFamily: "Liberation Sans", mode: "static",
  });
  assert.deepEqual([...png.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const buffer = Buffer.from(png);
  assert.equal(buffer.readUInt32BE(16), width * 3);
  assert.equal(buffer.readUInt32BE(20), height * 3);
});

test("PNG raster stays under the 16 MP cap for large charts", async () => {
  const width = 1600;
  const height = 1200;
  const png = await renderChartPng(SPECS.bar, {
    width, height, theme: "light", fontFamily: "Liberation Sans", mode: "static",
  });
  const buffer = Buffer.from(png);
  const pixels = buffer.readUInt32BE(16) * buffer.readUInt32BE(20);
  assert.ok(pixels <= 16_000_000, `expected <= 16 MP, got ${pixels}`);
  assert.ok(pixels > width * height, "still above logical resolution");
});

test("map geometry registration is isolated per chart", async () => {
  const mapA = SPECS.map;
  const mapB = {
    version: 1, type: "map",
    data: { regions: [{ name: "Beta", value: 2 }], geometry: GEO_B },
  } as ResolvedChart;
  const ctx = { width: 400, height: 300, theme: "light", locale: "en", fontFamily: "Liberation Sans", mode: "static" } as const;
  const seriesA = (toEChartsOption(mapA, ctx).series as { map: string }[])[0].map;
  const seriesB = (toEChartsOption(mapB, ctx).series as { map: string }[])[0].map;
  assert.notEqual(seriesA, seriesB);
  assert.equal(seriesA, mapRegistrationId(GEO_A));
  assert.equal(seriesB, mapRegistrationId(GEO_B));
  const svgA = await renderChartSvg(mapA, ctx);
  const svgB = await renderChartSvg(mapB, ctx);
  assert.ok(svgA.startsWith("<svg"));
  assert.ok(svgB.startsWith("<svg"));
  assert.ok(svgA.includes('clip-path="url(#'));
});

test("invalid specs fail before any rendering work", async () => {
  await assert.rejects(
    () => renderChartSvg({ version: 1, type: "bar", data: { categories: ["a"], series: [{ name: "s", values: [Infinity] }] } } as ResolvedChart),
    /invalid chart/,
  );
});

test("context dimensions win over spec options and stay bounded", () => {
  const spec = {
    version: 1, type: "bar",
    data: { categories: ["a"], series: [{ name: "s", values: [1] }] },
    options: { width: 1000, height: 500 },
  } as ResolvedChart;

  const targeted = chartRenderContext(spec, { width: 400, height: 300 });
  assert.equal(targeted.width, 400);
  assert.equal(targeted.height, 300);

  const fromSpec = chartRenderContext(spec);
  assert.equal(fromSpec.width, 1000);
  assert.equal(fromSpec.height, 500);

  const narrow = chartRenderContext(spec, { width: 50, height: 40 });
  assert.equal(narrow.width, 50);

  for (const bad of [
    { width: 0 }, { width: -5 }, { width: Infinity }, { width: NaN },
    { height: 0 }, { height: -5 }, { height: Infinity }, { height: NaN },
    { width: 5000 }, { height: 2000 },
  ]) {
    assert.throws(() => chartRenderContext(spec, bad), /must be a finite number/);
  }
  assert.throws(() => chartRenderContext(spec, { theme: "neon" as "light" }), /theme/);
});

test("spec width 1000 with a 400-wide target renders an SVG 400 wide", async () => {
  const spec = {
    version: 1, type: "bar",
    data: { categories: ["a"], series: [{ name: "s", values: [1] }] },
    options: { width: 1000, height: 500 },
  } as ResolvedChart;
  const svg = await renderChartSvg(spec, { width: 400, height: 300 });
  assert.match(svg, /<svg[^>]*width="400"/);
  assert.match(svg, /<svg[^>]*height="300"/);
});
