import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";

import { CHART_TYPES } from "../src/lib/charts/catalog";
import { markdownToHtml } from "../src/lib/markdown/to-html";
import { createChartSpec } from "../src/lib/charts/templates";
import { toEChartsOption } from "../src/lib/charts/options";
import { CHART_LIMITS, validateChart } from "../src/lib/charts/schema";
import {
  canonicalizeChartJson, mapRegistrationId, stableHashHex,
} from "../src/lib/charts/snapshot";
import type {
  ChartRenderContext, ChartValidationError, ResolvedChart,
} from "../src/lib/charts/types";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const STATIC_CTX: ChartRenderContext = {
  width: 640, height: 320, theme: "light",
  locale: "en", fontFamily: "Liberation Sans", mode: "static",
};
const INTERACTIVE_CTX: ChartRenderContext = { ...STATIC_CTX, mode: "interactive" };

type Option = Record<string, unknown>;

function resolve(input: unknown): ResolvedChart {
  const result = validateChart(input);
  assert.ok(result.ok, JSON.stringify(result.ok ? {} : result.errors));
  assert.ok("data" in result.value, "expected inline data");
  return result.value as ResolvedChart;
}

function option(input: unknown, ctx: ChartRenderContext = STATIC_CTX): Option {
  return toEChartsOption(resolve(input), ctx) as unknown as Option;
}

function invalid(input: unknown, codes?: string[]): ChartValidationError[] {
  const result = validateChart(input);
  assert.ok(!result.ok, `expected invalid input: ${JSON.stringify(input).slice(0, 120)}`);
  if (codes) {
    for (const code of codes) {
      assert.ok(
        result.errors.some((e) => e.code === code),
        `expected error code "${code}" in ${JSON.stringify(result.errors)}`,
      );
    }
  }
  return result.errors;
}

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

const VALID_SPECS: Record<string, Record<string, unknown>> = {
  bar: { version: 1, type: "bar", title: "Revenue by quarter", data: { categories: ["Q1", "Q2", "Q3", "Q4"], series: [{ name: "2026", values: [120, 155, 148, 190] }] }, options: { height: 320, currency: "CHF" } },
  line: { version: 1, type: "line", data: { categories: ["a", "b"], series: [{ name: "s", values: [1, 2] }] } },
  area: { version: 1, type: "area", data: { categories: ["a", "b"], series: [{ name: "s", values: [1, 2] }] } },
  pie: { version: 1, type: "pie", data: { categories: ["a", "b"], series: [{ name: "share", values: [40, 60] }] } },
  donut: { version: 1, type: "donut", data: { categories: ["a", "b"], series: [{ name: "share", values: [40, 60] }] } },
  scatter: { version: 1, type: "scatter", data: { series: [{ name: "pts", points: [[1, 2], [3, 4]] }] } },
  radar: { version: 1, type: "radar", data: { indicators: [{ name: "speed", max: 10 }, { name: "power", max: 20 }], series: [{ name: "s", values: [5, 15] }] } },
  heatmap: { version: 1, type: "heatmap", data: { xCategories: ["a", "b"], yCategories: ["x", "y"], values: [[0, 0, 1], [1, 1, 9]] } },
  treemap: { version: 1, type: "treemap", data: { nodes: [{ name: "root", children: [{ name: "leaf", value: 3 }] }] } },
  map: { version: 1, type: "map", data: { regions: [{ name: "Alpha", value: 1 }], geometry: GEO_A } },
  candlestick: { version: 1, type: "candlestick", data: { categories: ["a", "b"], series: [{ name: "s", values: [{ open: 1, close: 3, low: 1, high: 4 }, { open: 3, close: 2, low: 2, high: 5 }] }] } },
  boxplot: { version: 1, type: "boxplot", data: { categories: ["a", "b"], series: [{ name: "s", values: [{ min: 1, q1: 2, median: 3, q3: 4, max: 5 }, { min: 2, q1: 3, median: 4, q3: 5, max: 6 }], outliers: [[1, 9]] }] } },
  graph: { version: 1, type: "graph", data: { nodes: [{ id: "a" }, { id: "b" }, { id: "c" }], links: [{ source: "a", target: "b" }, { source: "b", target: "c" }, { source: "c", target: "a" }] } },
  lines: { version: 1, type: "lines", data: { paths: [{ name: "p", points: [[0, 0], [1, 1], [2, 0]] }] } },
  tree: { version: 1, type: "tree", data: { nodes: [{ name: "root", children: [{ name: "leaf", value: 2 }] }] } },
  sunburst: { version: 1, type: "sunburst", data: { nodes: [{ name: "root", children: [{ name: "leaf", value: 3 }] }] } },
  parallel: { version: 1, type: "parallel", data: { dimensions: [{ name: "cpu", type: "value" }, { name: "tier", type: "category", categories: ["a", "b"] }, { name: "ts", type: "time" }], series: [{ name: "s", rows: [[8, "a", 1735689600000], [16, "b", 1738368000000]] }] } },
  sankey: { version: 1, type: "sankey", data: { nodes: [{ id: "a" }, { id: "b" }, { id: "c" }], links: [{ source: "a", target: "b", value: 3 }, { source: "b", target: "c", value: 2 }] } },
  chord: { version: 1, type: "chord", data: { nodes: [{ id: "a" }, { id: "b" }, { id: "c" }], links: [{ source: "a", target: "b", value: 2 }, { source: "b", target: "c", value: 3 }, { source: "c", target: "a", value: 4 }] } },
  funnel: { version: 1, type: "funnel", data: { categories: ["a", "b", "c"], series: [{ name: "s", values: [100, 65, 30] }] } },
  gauge: { version: 1, type: "gauge", data: { min: 0, max: 100, values: [{ name: "CPU", value: 62 }] } },
  pictorialBar: { version: 1, type: "pictorialBar", data: { categories: ["a", "b"], series: [{ name: "s", values: [3, 5] }] } },
  themeRiver: { version: 1, type: "themeRiver", data: { values: [{ date: "2026-01-01", name: "A", value: 4 }, { date: "2026-01-02", name: "A", value: 6 }, { date: "2026-01-01", name: "B", value: 2 }, { date: "2026-01-02", name: "B", value: 3 }] } },
  effectScatter: { version: 1, type: "effectScatter", data: { series: [{ name: "pts", points: [[1, 2], [3, 4]] }] } },
};

test("all chart families validate and map to the right ECharts series", () => {
  const expected: Record<string, string> = {
    bar: "bar", line: "line", area: "line", pie: "pie", donut: "pie",
    scatter: "scatter", radar: "radar", heatmap: "heatmap",
    treemap: "treemap", map: "map",
    candlestick: "candlestick", boxplot: "boxplot", graph: "graph",
    lines: "lines", tree: "tree", sunburst: "sunburst",
    parallel: "parallel", sankey: "sankey", chord: "chord",
    funnel: "funnel", gauge: "gauge", pictorialBar: "pictorialBar",
    themeRiver: "themeRiver", effectScatter: "effectScatter",
  };
  for (const type of CHART_TYPES.filter((type) => type in expected)) {
    const opt = option(VALID_SPECS[type], INTERACTIVE_CTX);
    const series = opt.series as Record<string, unknown>[];
    assert.equal(series[0].type, expected[type], `${type} maps to ${expected[type]}`);
    assert.equal(opt.animation, false);
    assert.deepEqual((opt.aria as Option).enabled, true);
  }
  const areaSeries = (option(VALID_SPECS.area).series as Option[])[0];
  assert.ok("areaStyle" in areaSeries);
  assert.ok(Array.isArray((option(VALID_SPECS.donut).series as Option[])[0].radius));
  assert.equal(typeof (option(VALID_SPECS.pie).series as Option[])[0].radius, "string");
});

test("category data maps directly; values are never transformed", () => {
  const spec = {
    version: 1, type: "bar",
    data: { categories: ["a", "b", "c"], series: [{ name: "s", values: [3, 0, null] }] },
  };
  const series = (option(spec).series as Option[])[0];
  assert.equal(series.type, "bar");
  assert.deepEqual(series.data, [3, 0, null]);
  const xAxis = option(spec).xAxis as Option;
  assert.equal(xAxis.type, "category");
  assert.deepEqual(xAxis.data, ["a", "b", "c"]);
});

test("horizontal bar puts the category axis on y", () => {
  const spec = {
    version: 1, type: "bar",
    data: { categories: ["a", "b"], series: [{ name: "s", values: [1, 2] }] },
    options: { orientation: "horizontal" },
  };
  const opt = option(spec);
  assert.equal((opt.yAxis as Option).type, "category");
  assert.equal((opt.xAxis as Option).type, "value");
  assert.deepEqual((opt.yAxis as Option).data, ["a", "b"]);
});

test("stacked uses stack 'total'", () => {
  const spec = {
    version: 1, type: "bar",
    data: { categories: ["a"], series: [{ name: "x", values: [1] }, { name: "y", values: [2] }] },
    options: { stacked: true },
  };
  for (const s of option(spec).series as Option[]) {
    assert.equal(s.stack, "total");
  }
});

test("static mode omits tooltip and dataZoom; interactive keeps them", () => {
  const spec = {
    version: 1, type: "bar",
    data: { categories: ["a", "b"], series: [{ name: "s", values: [1, 2] }] },
    options: { zoom: true },
  };
  const staticOpt = option(spec, STATIC_CTX);
  assert.ok(!("tooltip" in staticOpt), "static output must not carry a tooltip");
  assert.ok(!("dataZoom" in staticOpt), "static output must not carry dataZoom");

  const interactiveOpt = option(spec, INTERACTIVE_CTX);
  const tooltip = interactiveOpt.tooltip as Option;
  assert.equal(tooltip.renderMode, "richText");
  assert.ok(Array.isArray(interactiveOpt.dataZoom));
});

test("currency/decimals format labels but leave data values unchanged", () => {
  const spec = {
    version: 1, type: "bar",
    data: { categories: ["a"], series: [{ name: "s", values: [1234.5] }] },
    options: { currency: "CHF", decimals: 2 },
  };
  const opt = option(spec);
  assert.deepEqual((opt.series as Option[])[0].data, [1234.5]);
  const formatter = ((opt.yAxis as Option).axisLabel as Option).formatter as (v: unknown) => string;
  assert.equal(typeof formatter, "function");
  const formatted = formatter(1234.5);
  assert.match(formatted, /1.*234/);
  assert.match(formatted, /CHF/);
});

test("zero is kept and null is a gap: pie omits nulls, bars keep both", () => {
  const pie = option({
    version: 1, type: "pie",
    data: { categories: ["a", "b", "c"], series: [{ name: "s", values: [0, null, 5] }] },
  });
  assert.deepEqual((pie.series as Option[])[0].data, [
    { name: "a", value: 0 },
    { name: "c", value: 5 },
  ]);

  const bar = option({
    version: 1, type: "bar",
    data: { categories: ["a", "b"], series: [{ name: "s", values: [0, null] }] },
  });
  assert.deepEqual((bar.series as Option[])[0].data, [0, null]);
});

test("scatter, radar, heatmap, treemap and map pass data through unchanged", () => {
  const scatter = option(VALID_SPECS.scatter);
  assert.deepEqual((scatter.series as Option[])[0].data, [[1, 2], [3, 4]]);

  const radar = option(VALID_SPECS.radar);
  assert.deepEqual((radar.radar as Option).indicator, [
    { name: "speed", max: 10 }, { name: "power", max: 20 },
  ]);
  assert.deepEqual((radar.series as Option[])[0].data, [{ name: "s", value: [5, 15] }]);

  const heatmap = option(VALID_SPECS.heatmap);
  assert.deepEqual((heatmap.series as Option[])[0].data, [[0, 0, 1], [1, 1, 9]]);
  assert.equal((heatmap.xAxis as Option).type, "category");
  assert.equal((heatmap.yAxis as Option).type, "category");
  const visualMap = heatmap.visualMap as Option;
  assert.equal(visualMap.min, 1);
  assert.equal(visualMap.max, 9);

  const treemap = option(VALID_SPECS.treemap);
  assert.deepEqual((treemap.series as Option[])[0].data, [
    { name: "root", children: [{ name: "leaf", value: 3 }] },
  ]);

  const map = option(VALID_SPECS.map);
  const mapSeries = (map.series as Option[])[0];
  assert.equal(mapSeries.map, mapRegistrationId(GEO_A));
  assert.deepEqual(mapSeries.data, [{ name: "Alpha", value: 1 }]);
});

test("advanced allowlist applies and unknown advanced keys are rejected", () => {
  const spec = {
    version: 1, type: "bar",
    data: { categories: ["a", "b"], series: [{ name: "s", values: [1, 2] }] },
    advanced: {
      grid: { left: 40, containLabel: true },
      yAxis: { min: 0, max: 10 },
      label: { show: true, position: "top" },
    },
  };
  const opt = option(spec);
  assert.equal((opt.grid as Option).left, 40);
  assert.equal((opt.grid as Option).containLabel, true);
  assert.equal((opt.yAxis as Option).min, 0);
  assert.equal((opt.yAxis as Option).max, 10);
  assert.equal(((opt.series as Option[])[0].label as Option).position, "top");

  invalid({ ...spec, advanced: { animation: true } }, ["unknown_field"]);
  invalid({ ...spec, advanced: { yAxis: { formatter: "() => 'x'" } } }, ["unknown_field"]);
  invalid({ ...spec, advanced: { series: [{ type: "custom" }] } }, ["unknown_field"]);
});

test("containLabel maps to grid.containLabel, false vs true", () => {
  const base = {
    version: 1, type: "bar",
    data: { categories: ["a"], series: [{ name: "s", values: [1] }] },
  };
  assert.equal((option(base).grid as Option).containLabel, true);
  assert.equal(
    (option({ ...base, advanced: { grid: { containLabel: false } } }).grid as Option).containLabel,
    false,
  );
});

test("advanced range sanity: min <= max, start <= end, grid within 0..4096", () => {
  const spec = VALID_SPECS.bar as Record<string, unknown>;
  invalid({ ...spec, advanced: { xAxis: { min: 10, max: 0 } } }, ["range"]);
  invalid({ ...spec, advanced: { yAxis: { min: 5, max: 1 } } }, ["range"]);
  invalid({ ...spec, advanced: { visualMap: { min: 9, max: 2 } } }, ["range"]);
  invalid({ ...spec, advanced: { dataZoom: { start: 80, end: 20 } } }, ["range"]);
  invalid({ ...spec, advanced: { grid: { left: -1 } } }, ["range"]);
  invalid({ ...spec, advanced: { grid: { top: 5000 } } }, ["range"]);
  assert.ok(validateChart({ ...spec, advanced: { xAxis: { min: 0, max: 10 }, dataZoom: { start: 10, end: 90 }, grid: { left: 0, right: 4096 } } }).ok);
});

test("malformed series entries return errors instead of throwing", () => {
  for (const entry of [null, "oops", [1, 2], 42]) {
    const cases = [
      { type: "bar", data: { categories: ["a"], series: [entry] } },
      { type: "scatter", data: { series: [entry] } },
      { type: "radar", data: { indicators: [{ name: "i", max: 5 }], series: [entry] } },
    ];
    for (const input of cases) {
      let result: ReturnType<typeof validateChart> | undefined;
      assert.doesNotThrow(() => {
        result = validateChart({ version: 1, ...input });
      });
      assert.ok(result && !result.ok, `expected invalid for ${input.type} entry ${JSON.stringify(entry)}`);
    }
  }
});


test("version must be 1; unknown top-level fields are rejected", () => {
  const spec = VALID_SPECS.bar as Record<string, unknown>;
  invalid({ ...spec, version: 2 }, ["version"]);
  invalid({ ...spec, version: "1" }, ["version"]);
  invalid({ ...spec, echarts: { animation: true } }, ["unknown_field"]);
  invalid({ ...spec, series: [] }, ["unknown_field"]);
  invalid({ version: 1, src: "x.chart.json", type: "bar" }, ["exclusive"]);
});

test("non-plain inputs, functions and prototype keys are rejected anywhere", () => {
  invalid(null);
  invalid([]);
  invalid("chart");
  invalid(42);

  invalid({ ...VALID_SPECS.bar, options: { height: () => 3 } }, ["unsafe"]);
  invalid(JSON.parse('{"version":1,"type":"bar","data":{"categories":["a"],"series":[{"name":"s","values":[1]}]},"__proto__":{"x":1}}'), ["unsafe"]);
  invalid(JSON.parse('{"version":1,"type":"bar","data":{"categories":["a"],"series":[{"name":"s","values":[1],"constructor":{}}]}}'), ["unsafe"]);
  invalid({ ...VALID_SPECS.bar, data: { categories: ["a"], series: [{ name: "s", values: [new Date()] }] } }, ["unsafe"]);
});

test("data and dataSource are exclusive; one of them is required", () => {
  const spec = VALID_SPECS.bar as Record<string, unknown>;
  const source = { kind: "csv", path: "data/revenue.csv", bindings: { category: "quarter", values: "rev" } };
  invalid({ ...spec, dataSource: source }, ["exclusive"]);
  invalid({ version: 1, type: "bar" }, ["required"]);
  const resourced = validateChart({ version: 1, type: "bar", dataSource: source });
  assert.ok(resourced.ok);
});

test("source definitions validate kind, path, bindings, query and geometry", () => {
  const spec = { version: 1, type: "bar" };
  const base = { kind: "csv", path: "a/b.csv", bindings: { x: "col" } };
  const ok = validateChart({ ...spec, dataSource: base });
  assert.ok(ok.ok);
  invalid({ ...spec, dataSource: { ...base, kind: "sql" } }, ["invalid"]);
  invalid({ ...spec, dataSource: { ...base, path: "https://x/y.csv" } }, ["invalid"]);
  invalid({ ...spec, dataSource: { ...base, path: "/abs.csv" } }, ["invalid"]);
  invalid({ ...spec, dataSource: { ...base, path: "a\\b.csv" } }, ["invalid"]);
  invalid({ ...spec, dataSource: { ...base, path: "a\0b.csv" } }, ["invalid"]);
  invalid({ ...spec, dataSource: { ...base, bindings: {} } });
  assert.ok(validateChart({ ...spec, dataSource: { ...base, query: { select: ["x"], limit: 10 } } }).ok);
  invalid({ ...spec, dataSource: { ...base, query: { select: ["x"], limit: 0 } } }, ["invalid"]);
  invalid({ ...spec, dataSource: { ...base, query: { bogus: 1 } } }, ["invalid"]);
  invalid({ ...spec, dataSource: { ...base, geometry: { path: "g.geojson" } } }, ["invalid"]);
  const mapSpec = { version: 1, type: "map" };
  invalid({ ...mapSpec, dataSource: base }, ["required"]);
  assert.ok(
    validateChart({
      ...mapSpec,
      dataSource: { ...base, geometry: { path: "geo/regions.geojson", nameProperty: "name" } },
    }).ok,
  );
  invalid({ ...mapSpec, dataSource: { ...base, geometry: { path: "/abs.geojson" } } }, ["invalid"]);
  invalid({ ...spec, dataSource: { ...base, url: "x" } }, ["unknown_field"]);
});

test("chart file references accept relative paths only", () => {
  assert.ok(validateChart({ version: 1, src: "charts/revenue.chart.json" }).ok);
  assert.ok(validateChart({ version: 1, src: "../shared/base.chart.json" }).ok);
  invalid({ version: 1, src: "https://example.com/x.json" }, ["invalid"]);
  invalid({ version: 1, src: "file:///etc/passwd" }, ["invalid"]);
  invalid({ version: 1, src: "/abs/x.json" }, ["invalid"]);
  invalid({ version: 1, src: "C:\\x.json" }, ["invalid"]);
});

test("option bounds: dimensions, decimals, currency, palette", () => {
  const spec = VALID_SPECS.bar as Record<string, unknown>;
  invalid({ ...spec, options: { width: 100 } }, ["range"]);
  invalid({ ...spec, options: { width: 5000 } }, ["range"]);
  invalid({ ...spec, options: { height: 100 } }, ["range"]);
  invalid({ ...spec, options: { height: 2000 } }, ["range"]);
  invalid({ ...spec, options: { decimals: 11 } }, ["range"]);
  invalid({ ...spec, options: { decimals: 1.5 } }, ["range"]);
  invalid({ ...spec, options: { currency: "CHF!" } }, ["invalid"]);
  invalid({ ...spec, options: { palette: ["red"] } }, ["invalid"]);
  invalid({ ...spec, options: { legend: "top" } }, ["invalid"]);
  invalid({ ...spec, options: { formatter: "x" } }, ["unknown_field"]);
});

test("string, series-count and serialized-size limits", () => {
  const spec = VALID_SPECS.bar as Record<string, unknown>;
  invalid({ ...spec, title: "x".repeat(2001) }, ["invalid"]);
  invalid({ ...spec, data: { categories: ["a"], series: [{ name: "x".repeat(501), values: [1] }] } }, ["invalid"]);
  const many = Array.from({ length: CHART_LIMITS.maxSeries + 1 }, (_, i) => ({ name: `s${i}`, values: [1] }));
  invalid({ ...spec, data: { categories: ["a"], series: many } }, ["too_large"]);
  invalid({ ...spec, caption: "y".repeat(CHART_LIMITS.maxBytes) }, ["too_large"]);
});

test("finite numbers only; mismatched lengths and duplicates rejected", () => {
  const spec = VALID_SPECS.bar as Record<string, unknown>;
  invalid({ ...spec, data: { categories: ["a"], series: [{ name: "s", values: [Infinity] }] } }, ["finite"]);
  invalid({ ...spec, data: { categories: ["a"], series: [{ name: "s", values: [NaN] }] } }, ["finite"]);
  invalid({ ...spec, data: { categories: ["a", "a"], series: [{ name: "s", values: [1, 2] }] } }, ["duplicate"]);
  invalid({ ...spec, data: { categories: ["a"], series: [{ name: "s", values: [1] }, { name: "s", values: [2] }] } }, ["duplicate"]);
  invalid({ ...spec, data: { categories: ["a", "b"], series: [{ name: "s", values: [1] }] } }, ["length"]);
});

test("pie requires exactly one series of non-negative values", () => {
  invalid({ version: 1, type: "pie", data: { categories: ["a", "b"], series: [{ name: "s", values: [1, -2] }] } }, ["range"]);
  invalid({ version: 1, type: "pie", data: { categories: ["a"], series: [{ name: "s", values: [1] }, { name: "t", values: [2] }] } }, ["invalid"]);
  assert.ok(validateChart({ version: 1, type: "donut", data: { categories: ["a"], series: [{ name: "s", values: [0] }] } }).ok);
});

test("radar: indicator max > 0 and values within range", () => {
  invalid({ version: 1, type: "radar", data: { indicators: [{ name: "i", max: 0 }], series: [{ name: "s", values: [0] }] } }, ["range"]);
  invalid({ version: 1, type: "radar", data: { indicators: [{ name: "i", max: 5 }], series: [{ name: "s", values: [9] }] } }, ["range"]);
  invalid({ version: 1, type: "radar", data: { indicators: [{ name: "i", max: 5 }], series: [{ name: "s", values: [-1] }] } }, ["range"]);
  invalid({ version: 1, type: "radar", data: { indicators: [{ name: "i", max: 5 }, { name: "j", max: 5 }], series: [{ name: "s", values: [1] }] } }, ["length"]);
});

test("heatmap indexes must be integral and in bounds", () => {
  const base = { version: 1, type: "heatmap", data: { xCategories: ["a", "b"], yCategories: ["x", "y"], values: [[0, 0, 1]] } };
  invalid({ ...base, data: { ...base.data, values: [[2, 0, 1]] } }, ["range"]);
  invalid({ ...base, data: { ...base.data, values: [[0.5, 0, 1]] } }, ["range"]);
  invalid({ ...base, data: { ...base.data, values: [[0, -1, 1]] } }, ["range"]);
  invalid({ ...base, data: { ...base.data, values: [[0, 0, Infinity]] } }, ["finite"]);
});

test("treemap leaves require a non-negative value", () => {
  invalid({ version: 1, type: "treemap", data: { nodes: [{ name: "leaf" }] } }, ["required"]);
  invalid({ version: 1, type: "treemap", data: { nodes: [{ name: "leaf", value: -1 }] } }, ["range"]);
  invalid({ version: 1, type: "treemap", data: { nodes: [{ name: "root", children: [{ name: "leaf" }] }] } }, ["required"]);
  assert.ok(validateChart({ version: 1, type: "treemap", data: { nodes: [{ name: "root", children: [{ name: "leaf", value: 2 }] }] } }).ok);
});

test("treemap depth is limited to 8", () => {
  const deep = (n: number): Record<string, unknown> =>
    n <= 0 ? { name: `d${n}`, value: 1 } : { name: `d${n}`, children: [deep(n - 1)] };
  assert.ok(validateChart({ version: 1, type: "treemap", data: { nodes: [deep(7)] } }).ok);
  invalid({ version: 1, type: "treemap", data: { nodes: [deep(8)] } }, ["depth"]);
});

test("map geometry must be a FeatureCollection of polygons with finite pairs", () => {
  const spec = { version: 1, type: "map" };
  assert.ok(validateChart(VALID_SPECS.map).ok);
  invalid({ ...spec, data: { regions: [{ name: "A", value: 1 }], geometry: { type: "Feature", features: [] } } }, ["invalid"]);
  invalid({ ...spec, data: { regions: [{ name: "A", value: 1 }], geometry: { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "LineString", coordinates: [[0, 0], [1, 1]] } }] } } }, ["invalid"]);
  invalid({ ...spec, data: { regions: [{ name: "A", value: 1 }], geometry: { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Polygon", coordinates: [[[0, 0], [Infinity, 1]]] } }] } } }, ["finite"]);
  invalid({ ...spec, data: { regions: [{ name: "A", value: 1 }, { name: "A", value: 2 }], geometry: GEO_A } }, ["duplicate"]);
});

test("map polygons need closed rings of at least four positions", () => {
  const spec = { version: 1, type: "map" };
  const regions = [{ name: "Alpha", value: 1 }];
  const geo = (coordinates: unknown) => ({
    type: "FeatureCollection",
    features: [{
      type: "Feature",
      properties: { name: "Alpha" },
      geometry: { type: "Polygon", coordinates },
    }],
  });
  invalid({ ...spec, data: { regions, geometry: geo([]) } }, ["type"]);
  invalid({ ...spec, data: { regions, geometry: geo([[]]) } }, ["invalid"]);
  invalid({ ...spec, data: { regions, geometry: geo([[[0, 0], [1, 1], [0, 0]]]) } }, ["invalid"]);
  invalid({ ...spec, data: { regions, geometry: geo([[[0, 0], [0, 1], [1, 1], [1, 0]]]) } }, ["invalid"]);
  invalid({ ...spec, data: { regions, geometry: geo([[[0, 0], [0, 1], [1, 1], [1, 0], [9, 9]]]) } }, ["invalid"]);
});

test("map feature names must exist, be unique, and cover the data regions", () => {
  const spec = { version: 1, type: "map" };
  const feature = (props: unknown, coords = [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]]) => ({
    type: "Feature", properties: props,
    geometry: { type: "Polygon", coordinates: coords },
  });
  const fc = (features: unknown[]) => ({ type: "FeatureCollection", features });

  invalid({ ...spec, data: { regions: [{ name: "Alpha", value: 1 }], geometry: fc([feature({})]) } }, ["invalid"]);
  invalid({ ...spec, data: { regions: [{ name: "Alpha", value: 1 }], geometry: fc([feature({ name: "" })]) } }, ["invalid"]);
  invalid({ ...spec, data: { regions: [{ name: "Alpha", value: 1 }], geometry: fc([feature({ name: "Alpha" }), feature({ name: "Alpha" })]) } }, ["duplicate"]);
  invalid({ ...spec, data: { regions: [{ name: "Beta", value: 1 }], geometry: GEO_A } }, ["invalid"]);
  invalid({ ...spec, data: { regions: [{ name: "Alpha", value: 1 }], geometry: GEO_A, nameProperty: "" } }, ["invalid"]);

  const renamed = fc([feature({ label: "Alpha" })]);
  invalid({ ...spec, data: { regions: [{ name: "Alpha", value: 1 }], geometry: renamed } }, ["invalid"]);
  assert.ok(validateChart({ ...spec, data: { regions: [{ name: "Alpha", value: 1 }], geometry: renamed, nameProperty: "label" } }).ok);
});


test("chart.schema.json stays aligned with the runtime contract", () => {
  const schema = JSON.parse(readFileSync(path.join(repoRoot, "src/lib/charts/chart.schema.json"), "utf8"));
  assert.equal(schema.$schema, "http://json-schema.org/draft-07/schema#");
  assert.equal(schema.oneOf.length, CHART_TYPES.length + 1);
  const defs = schema.definitions;
  assert.deepEqual(defs.base.required, ["version", "type"]);
  assert.equal(defs.base.properties.version.const, 1);
  assert.equal(defs.base.additionalProperties, false);
  assert.equal(defs.options.additionalProperties, false);
  assert.equal(defs.advanced.additionalProperties, false);
  for (const type of CHART_TYPES) {
    const variant = defs[`${type}Chart`];
    assert.ok(variant, `schema variant for ${type}`);
    const clauses = variant.allOf as { properties?: Record<string, { const?: string }> }[];
    assert.ok(clauses.some((c) => c.properties?.type?.const === type), `${type} pins its const`);
  }
  assert.equal(defs.categoryData.properties.series.maxItems, CHART_LIMITS.maxSeries);
  assert.equal(defs.options.properties.height.maximum, CHART_LIMITS.maxHeight);
  assert.equal(defs.options.properties.width.maximum, CHART_LIMITS.maxWidth);
  assert.equal(defs.options.properties.decimals.maximum, CHART_LIMITS.maxDecimals);
});

test("AJV compiles the schema; valid fixtures pass and structural violations fail", () => {
  const schema = JSON.parse(readFileSync(path.join(repoRoot, "src/lib/charts/chart.schema.json"), "utf8"));
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);

  for (const type of CHART_TYPES) {
    assert.ok(validate(VALID_SPECS[type] ?? createChartSpec(type)), `${type} fixture must pass: ${JSON.stringify(validate.errors)}`);
  }
  assert.ok(validate({ version: 1, src: "charts/a.chart.json" }));
  assert.ok(validate({ version: 1, type: "bar", dataSource: { kind: "csv", path: "a/b.csv", bindings: { x: "y" } } }));
  assert.ok(validate({ version: 1, type: "bar", dataSource: { kind: "json", path: "a/b.json", pointer: "", bindings: { x: "y" } } }));
  assert.ok(validate({ version: 1, type: "bar", dataSource: { kind: "json", path: "a/b.json", pointer: "/rows", bindings: { x: "y" } } }));

  const spec = VALID_SPECS.bar as Record<string, unknown>;
  const rejected = (input: unknown, why: string) => {
    assert.ok(!validate(input), `${why} must fail the JSON schema`);
  };
  rejected({ ...spec, version: 2 }, "unsupported version");
  rejected({ ...spec, echarts: { animation: true } }, "unknown top-level field");
  rejected({ version: 1, type: "bubble", data: { categories: ["a"], series: [{ name: "s", values: [1] }] } }, "unknown chart type");
  rejected({ version: 1, type: "bar" }, "missing data and dataSource");
  rejected({ ...spec, dataSource: { kind: "csv", path: "a.csv", bindings: { x: "y" } } }, "data and dataSource together");
  rejected({ version: 1, src: "a.json", type: "bar" }, "src mixed with spec fields");
  rejected({ version: 1, src: "/abs/a.json" }, "absolute src path");
  rejected({ version: 1, src: "a//b.json" }, "double slash in path");
  rejected({ version: 1, src: "dir/" }, "trailing slash in path");
  rejected({ version: 1, src: "https://x/y.json" }, "URL scheme in path");
  rejected({ version: 1, type: "bar", dataSource: { kind: "json", path: "a.json", pointer: "rows", bindings: { x: "y" } } }, "pointer without leading slash");
  rejected({ ...spec, options: { width: 100 } }, "width below minimum");
  rejected({ ...spec, options: { decimals: 11 } }, "decimals above maximum");
  rejected({ ...spec, advanced: { grid: { left: -1 } } }, "grid bound below zero");
  rejected({ ...spec, advanced: { grid: { top: 5000 } } }, "grid bound above maximum");
  rejected({ version: 1, type: "pie", data: { categories: ["a", "b"], series: [{ name: "s", values: [1, 2] }, { name: "t", values: [3, 4] }] } }, "pie with two series");
  rejected({ version: 1, type: "pie", data: { categories: ["a"], series: [{ name: "s", values: [-1] }] } }, "pie with negative value");
  rejected({ version: 1, type: "radar", data: { indicators: [{ name: "i", max: 0 }], series: [{ name: "s", values: [0] }] } }, "radar max of zero");
  rejected({ version: 1, type: "heatmap", data: { xCategories: ["a"], yCategories: ["b"], values: [[0.5, 0, 1]] } }, "non-integral heatmap index");
  rejected({ version: 1, type: "treemap", data: { nodes: [{ name: "leaf" }] } }, "treemap leaf without value or children");
  rejected({ version: 1, type: "treemap", data: { nodes: [{ name: "leaf", value: -2 }] } }, "negative treemap value");
  rejected({ version: 1, type: "map", data: { regions: [{ name: "Alpha" }], geometry: GEO_A } }, "map region without value");
  rejected({ version: 1, type: "map", data: { regions: [{ name: "Alpha", value: 1 }], geometry: { type: "FeatureCollection", features: [{ type: "Feature", properties: { name: "Alpha" }, geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 1], [0, 0]]] } }] } } }, "ring with fewer than four positions");
  rejected({ version: 1, type: "map", data: { regions: [{ name: "Alpha", value: 1 }], geometry: GEO_A, nameProperty: "" } }, "empty nameProperty");
  rejected({ ...spec, data: { categories: ["a", "a"], series: [{ name: "s", values: [1, 2] }] } }, "duplicate categories");
});


test("canonical JSON sorts keys deterministically and rejects non-JSON", () => {
  assert.equal(
    canonicalizeChartJson({ b: 1, a: { d: 2, c: [3, { y: 1, x: 2 }] } }),
    '{"a":{"c":[3,{"x":2,"y":1}],"d":2},"b":1}',
  );
  assert.equal(canonicalizeChartJson({ a: 1, b: 2 }), canonicalizeChartJson({ b: 2, a: 1 }));

  assert.throws(() => canonicalizeChartJson({ f: () => {} }));
  assert.throws(() => canonicalizeChartJson({ v: Infinity }));
  assert.throws(() => canonicalizeChartJson({ v: undefined }));
});

test("expanded structural contracts agree between runtime and JSON Schema", () => {
  const schema = JSON.parse(readFileSync(path.join(repoRoot, "src/lib/charts/chart.schema.json"), "utf8"));
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
  const fixtures = [
    { ...VALID_SPECS.parallel, data: { dimensions: [{ name: "A", type: "category" }, { name: "B", type: "value" }], series: [{ name: "s", rows: [["x", 1]] }] } },
    { ...VALID_SPECS.parallel, data: { dimensions: [{ name: "A", type: "value", categories: ["x"] }, { name: "B", type: "value" }], series: [{ name: "s", rows: [[1, 2]] }] } },
    { ...VALID_SPECS.graph, data: { nodes: [{ id: "a", x: 1 }], links: [] } },
    { ...VALID_SPECS.sankey, data: { nodes: [{ id: "a" }, { id: "b" }], links: [{ source: "a", target: "b" }] } },
    { ...VALID_SPECS.chord, data: { nodes: [{ id: "a" }, { id: "b" }], links: [{ source: "a", target: "b" }] } },
    { ...VALID_SPECS.boxplot, data: { categories: ["a"], series: [{ name: "s", values: [{ min: 1, q1: 2, median: 3, q3: 4, max: 5 }], outliers: [[0.5, 10]] }] } },
    { ...VALID_SPECS.line, options: { smooth: true, step: "end" } },
    { ...VALID_SPECS.bar, options: { rose: "area" } },
  ];
  for (const fixture of fixtures) {
    assert.equal(validateChart(fixture).ok, false, JSON.stringify(fixture));
    assert.equal(validate(fixture), false, JSON.stringify(fixture));
  }
  const mapSource = { version: 1, type: "map", dataSource: { kind: "json-data", path: "data/map.json" } };
  assert.equal(validateChart(mapSource).ok, true);
  assert.equal(validate(mapSource), true, JSON.stringify(validate.errors));
});

test("canonical JSON rejects circular structures and dangerous keys", () => {
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = cyclic;
  assert.throws(() => canonicalizeChartJson(cyclic), /circular/);
  assert.throws(() => canonicalizeChartJson(JSON.parse('{"__proto__":{"x":1}}')), /dangerous/);
  assert.throws(() => canonicalizeChartJson({ nested: JSON.parse('{"constructor":{"x":1}}') }), /dangerous/);

  const shared = { v: 1 };
  assert.equal(
    canonicalizeChartJson({ a: shared, b: shared }),
    '{"a":{"v":1},"b":{"v":1}}',
  );
});

test("stableHashHex is a real SHA-256 and map ids isolate geometry", () => {
  assert.equal(
    stableHashHex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  const idA = mapRegistrationId(GEO_A);
  const idB = mapRegistrationId(GEO_B);
  assert.notEqual(idA, idB);
  assert.equal(idA, mapRegistrationId({ features: GEO_A.features, type: "FeatureCollection" }));
  assert.match(idA, /^cabinet-map-[0-9a-f]{32}$/);
});

test("candlestick values enforce low <= open/close <= high and length parity", () => {
  invalid({ version: 1, type: "candlestick", data: { categories: ["a", "b"], series: [{ name: "s", values: [{ open: 1, close: 2, low: 0, high: 3 }] }] } }, ["length"]);
  invalid({ version: 1, type: "candlestick", data: { categories: ["a"], series: [{ name: "s", values: [{ open: 1, close: 2, low: 5, high: 3 }] }] } }, ["range"]);
  invalid({ version: 1, type: "candlestick", data: { categories: ["a"], series: [{ name: "s", values: [{ open: 1, close: 2, low: 1, high: 1.5 }] }] } }, ["range"]);
  invalid({ version: 1, type: "candlestick", data: { categories: ["a"], series: [{ name: "s", values: [{ open: 1, close: 2, low: 1 }] }] } }, ["finite"]);
  invalid({ version: 1, type: "candlestick", data: { categories: ["a"], series: [{ name: "s", values: [{ open: 1, close: 2, low: 1, high: 3, extra: 1 }] }] } }, ["unknown_field"]);
  const series = (option(VALID_SPECS.candlestick).series as Option[])[0];
  assert.deepEqual(series.data, [[1, 3, 1, 4], [3, 2, 2, 5]]);
});

test("boxplot values must be ordered and outliers in bounds", () => {
  invalid({ version: 1, type: "boxplot", data: { categories: ["a"], series: [{ name: "s", values: [{ min: 2, q1: 1, median: 3, q3: 4, max: 5 }] }] } }, ["range"]);
  invalid({ version: 1, type: "boxplot", data: { categories: ["a"], series: [{ name: "s", values: [{ min: 1, q1: 2, median: 3, q3: 4, max: 5 }], outliers: [[3, 9]] }] } }, ["range"]);
  const option_ = option(VALID_SPECS.boxplot);
  const series = option_.series as Option[];
  assert.equal(series[0].type, "boxplot");
  assert.deepEqual(series[0].data, [[1, 2, 3, 4, 5], [2, 3, 4, 5, 6]]);
  assert.equal(series[1].type, "scatter");
  assert.equal(series[1].name, "s outliers");
  assert.deepEqual(series[1].data, [["b", 9]]);
});

test("boxplot outlier scatter series preserve their own series identity", () => {
  const opt = option({
    version: 1, type: "boxplot",
    data: {
      categories: ["a"],
      series: [
        { name: "first", values: [{ min: 1, q1: 2, median: 3, q3: 4, max: 5 }], outliers: [[0, 9]] },
        { name: "second", values: [{ min: 2, q1: 3, median: 4, q3: 5, max: 6 }], outliers: [[0, 12]] },
      ],
    },
  });
  const series = opt.series as Option[];
  assert.equal(series.length, 4);
  assert.deepEqual(series[2], { type: "scatter", name: "first outliers", data: [["a", 9]] });
  assert.deepEqual(series[3], { type: "scatter", name: "second outliers", data: [["a", 12]] });
});

test("graph links must reference nodes; layout none requires coordinates", () => {
  invalid({ version: 1, type: "graph", data: { nodes: [{ id: "a" }], links: [{ source: "a", target: "zz" }] } }, ["invalid"]);
  invalid({ version: 1, type: "graph", data: { nodes: [{ id: "a" }, { id: "a" }], links: [] } }, ["duplicate"]);
  invalid({ version: 1, type: "graph", data: { nodes: [{ id: "a", x: 1 }], links: [] } }, ["invalid"]);
  invalid({ version: 1, type: "graph", options: { layout: "none" }, data: { nodes: [{ id: "a" }], links: [] } }, ["required"]);
  assert.ok(validateChart({ version: 1, type: "graph", options: { layout: "none" }, data: { nodes: [{ id: "a", x: 1, y: 2 }], links: [] } }).ok);
  assert.ok(validateChart({ version: 1, type: "graph", data: { nodes: [{ id: "a" }], links: [] } }).ok);
  const graph = (option(VALID_SPECS.graph).series as Option[])[0];
  assert.equal(graph.layout, "circular");
  assert.deepEqual((graph.data as Option[]).map((n) => n.id), ["a", "b", "c"]);
});

test("sankey requires weights, rejects self-links and cycles without recursion", () => {
  invalid({ version: 1, type: "sankey", data: { nodes: [{ id: "a" }, { id: "b" }], links: [{ source: "a", target: "b" }] } }, ["required"]);
  invalid({ version: 1, type: "sankey", data: { nodes: [{ id: "a" }], links: [{ source: "a", target: "a", value: 1 }] } }, ["invalid"]);
  const sankey = (option(VALID_SPECS.sankey).series as Option[])[0];
  assert.deepEqual((sankey.data as Option[]).map((n) => n.name), ["a", "b", "c"]);
});

test("sankey cycle check is a correct iterative topological pass", () => {
  const sankey = (nodes: string[], links: [string, string, number][]) => ({
    version: 1,
    type: "sankey",
    data: { nodes: nodes.map((id) => ({ id })), links: links.map(([source, target, value]) => ({ source, target, value })) },
  });
  const dagOrders: [string[], [string, string, number][]][] = [
    [["a", "b", "c"], [["a", "b", 1], ["c", "a", 1]]],
    [["c", "a", "b"], [["a", "b", 1], ["c", "a", 1]]],
    [["b", "a", "c"], [["a", "b", 1], ["c", "a", 1]]],
    [["a", "c", "b"], [["c", "a", 1], ["a", "b", 1]]],
    [["a", "b", "c", "d"], [["a", "b", 1], ["a", "c", 1], ["b", "d", 1], ["c", "d", 1]]],
    [["d", "a", "c", "b"], [["a", "b", 1], ["a", "c", 1], ["b", "d", 1], ["c", "d", 1]]],
  ];
  for (const [nodes, links] of dagOrders) {
    const result = validateChart(sankey(nodes, links));
    assert.ok(result.ok, `DAG must pass: ${JSON.stringify(result.ok ? {} : result.errors)}`);
  }
  invalid(sankey(["a", "b", "c"], [["a", "b", 1], ["b", "c", 1], ["c", "a", 1]]), ["cycle"]);
  invalid(sankey(["a", "b", "c", "d"], [["a", "b", 1], ["a", "c", 1], ["c", "d", 1], ["d", "c", 1]]), ["cycle"]);
  invalid(sankey(["a", "b", "c", "d", "e"], [["a", "b", 1], ["c", "d", 1], ["d", "e", 1], ["e", "c", 1]]), ["cycle"]);
  const manyNodes = Array.from({ length: 500 }, (_, i) => `n${i}`);
  const chain = Array.from({ length: 499 }, (_, i): [string, string, number] => [`n${i}`, `n${i + 1}`, 1]);
  assert.ok(validateChart(sankey(manyNodes, chain)).ok);
});

test("gauge enforces min < max, in-range values and unique names", () => {
  invalid({ version: 1, type: "gauge", data: { min: 10, max: 5, values: [{ name: "v", value: 7 }] } }, ["range"]);
  invalid({ version: 1, type: "gauge", data: { min: 0, max: 10, values: [{ name: "v", value: 11 }] } }, ["range"]);
  invalid({ version: 1, type: "gauge", data: { min: 0, max: 10, values: [{ name: "v", value: 5 }, { name: "v", value: 6 }] } }, ["duplicate"]);
  invalid({ version: 1, type: "gauge", data: { min: 0, max: 10, values: Array.from({ length: 9 }, (_, i) => ({ name: `v${i}`, value: i })) } }, ["too_large"]);
});

test("multi-gauge grid keeps every gauge inside bounds without overlap", () => {
  const spec = (count: number) => ({
    version: 1, type: "gauge",
    data: { min: 0, max: 100, values: Array.from({ length: count }, (_, i) => ({ name: `g${i}`, value: 50 })) },
  });
  for (const [w, h] of [[640, 320], [320, 320]] as const) {
    const ctx = { ...STATIC_CTX, width: w, height: h };
    for (const count of [2, 4, 5, 8]) {
      const opt = option(spec(count), ctx);
      const series = opt.series as { center: [number, number]; radius: number }[];
      assert.equal(series.length, count);
      for (const s of series) {
        assert.ok(s.center[0] - s.radius >= -1 && s.center[0] + s.radius <= w + 1,
          `gauge x ${s.center[0]} radius ${s.radius} outside width ${w}`);
        assert.ok(s.center[1] - s.radius >= -1 && s.center[1] + s.radius <= h + 1,
          `gauge y ${s.center[1]} radius ${s.radius} outside height ${h}`);
      }
      for (let i = 0; i < count; i++) {
        for (let j = i + 1; j < count; j++) {
          const dx = series[i].center[0] - series[j].center[0];
          const dy = series[i].center[1] - series[j].center[1];
          const dist = Math.hypot(dx, dy);
          assert.ok(dist >= series[i].radius + series[j].radius - 1,
            `gauges ${i}/${j} overlap at ${count} values ${w}x${h}`);
        }
      }
    }
  }
});

test("lines paths need unique names and at least two points", () => {
  invalid({ version: 1, type: "lines", data: { paths: [{ name: "p", points: [[0, 0]] }] } }, ["type"]);
  invalid({ version: 1, type: "lines", data: { paths: [{ name: "p", points: [[0, 0], [1, 1]] }, { name: "p", points: [[0, 1], [1, 0]] }] } }, ["duplicate"]);
  const lines = (option(VALID_SPECS.lines).series as Option[])[0];
  assert.equal(lines.coordinateSystem, "cartesian2d");
  assert.deepEqual((lines.data as Option[])[0].coords, [[0, 0], [1, 1], [2, 0]]);
});

test("parallel rows match dimension count and category membership", () => {
  const dims = [
    { name: "a", type: "value" },
    { name: "b", type: "category", categories: ["x", "y"] },
  ];
  invalid({ version: 1, type: "parallel", data: { dimensions: [{ name: "a", type: "value" }], series: [{ name: "s", rows: [[1]] }] } }, ["invalid"]);
  invalid({ version: 1, type: "parallel", data: { dimensions: dims, series: [{ name: "s", rows: [[1]] }] } }, ["length"]);
  invalid({ version: 1, type: "parallel", data: { dimensions: dims, series: [{ name: "s", rows: [[1, "z"]] }] } }, ["invalid"]);
  invalid({ version: 1, type: "parallel", data: { dimensions: [{ name: "a", type: "value" }, { name: "a", type: "value" }], series: [{ name: "s", rows: [[1, 2]] }] } }, ["duplicate"]);
  invalid({ version: 1, type: "parallel", data: { dimensions: [{ name: "a", type: "time" }, { name: "b", type: "value" }], series: [{ name: "s", rows: [[8.64e15 + 1, 1]] }] } }, ["range"]);
  invalid({ version: 1, type: "parallel", data: { dimensions: [{ name: "a", type: "time" }, { name: "b", type: "value" }], series: [{ name: "s", rows: [[-8.64e15 - 1, 1]] }] } }, ["range"]);
  assert.ok(validateChart({ version: 1, type: "parallel", data: { dimensions: [{ name: "a", type: "time" }, { name: "b", type: "value" }], series: [{ name: "s", rows: [[8.64e15, 1]] }] } }).ok);
  const parallel = option(VALID_SPECS.parallel);
  const axes = parallel.parallelAxis as Option[];
  assert.equal(axes.length, 3);
  assert.equal(axes[0].type, "value");
  assert.equal(axes[1].type, "category");
  assert.equal(axes[2].type, "time");
  assert.deepEqual((axes[0].axisLabel as Option).color, "#4b5563");
});

test("parallel counts every plotted cell toward maxPoints", () => {
  const dims = [
    { name: "a", type: "value" },
    { name: "b", type: "value" },
  ];
  const rows = Array.from({ length: 10001 }, () => [1, 2]);
  invalid({ version: 1, type: "parallel", data: { dimensions: dims, series: [{ name: "s", rows }] } }, ["too_large"]);
  assert.ok(validateChart({ version: 1, type: "parallel", data: { dimensions: dims, series: [{ name: "s", rows: rows.slice(0, 10000) }] } }).ok);
});

test("themeRiver requires real YYYY-MM-DD dates and no duplicates", () => {
  invalid({ version: 1, type: "themeRiver", data: { values: [{ date: "2026-13-01", name: "a", value: 1 }] } }, ["invalid"]);
  invalid({ version: 1, type: "themeRiver", data: { values: [{ date: "2026-02-30", name: "a", value: 1 }] } }, ["invalid"]);
  invalid({ version: 1, type: "themeRiver", data: { values: [{ date: "2026-01-01", name: "a", value: 1 }, { date: "2026-01-01", name: "a", value: 2 }] } }, ["duplicate"]);
  invalid({ version: 1, type: "themeRiver", data: { values: [{ date: "2026-01-01", name: "a", value: -1 }] } }, ["range"]);
  const epoch = (d: string) => Date.parse(`${d}T00:00:00Z`);
  const riverOpt = option(VALID_SPECS.themeRiver);
  const river = (riverOpt.series as Option[])[0];
  assert.equal(riverOpt.useUTC, true);
  assert.equal((riverOpt.singleAxis as Option).type, "time");
  assert.deepEqual(river.data, [
    [epoch("2026-01-01"), 4, "A"], [epoch("2026-01-01"), 2, "B"],
    [epoch("2026-01-02"), 6, "A"], [epoch("2026-01-02"), 3, "B"],
  ]);
  const sparse = option({ version: 1, type: "themeRiver", data: { values: [{ date: "2026-01-01", name: "A", value: 4 }, { date: "2026-01-03", name: "B", value: 2 }, { date: "2026-01-02", name: "A", value: 5 }] } });
  assert.deepEqual((sparse.series as Option[])[0].data, [
    [epoch("2026-01-01"), 4, "A"], [epoch("2026-01-01"), 0, "B"],
    [epoch("2026-01-02"), 5, "A"], [epoch("2026-01-02"), 0, "B"],
    [epoch("2026-01-03"), 0, "A"], [epoch("2026-01-03"), 2, "B"],
  ]);
});

test("themeRiver zero-fill counts toward maxPoints", () => {
  const dates = Array.from({ length: 700 }, (_, i) =>
    new Date(Date.UTC(2024, 0, 1) + i * 86400000).toISOString().slice(0, 10));
  const sparse = Array.from({ length: 3200 }, (_, i) => ({
    date: dates[i % 700], name: `t${i % 32}`, value: 1,
  }));
  invalid({ version: 1, type: "themeRiver", data: { values: sparse } }, ["too_large"]);
  const oneDate = Array.from({ length: 32 }, (_, i) => ({ date: "2026-01-15", name: `t${i}`, value: 1 }));
  assert.ok(validateChart({ version: 1, type: "themeRiver", data: { values: oneDate } }).ok);
});

test("funnel zips one series and sorts descending; pictorialBar repeats a symbol", () => {
  const funnel = (option(VALID_SPECS.funnel).series as Option[])[0];
  assert.equal(funnel.sort, "descending");
  assert.deepEqual(funnel.data, [{ name: "a", value: 100 }, { name: "b", value: 65 }, { name: "c", value: 30 }]);
  invalid({ version: 1, type: "funnel", data: { categories: ["a"], series: [{ name: "s", values: [1] }, { name: "t", values: [2] }] } }, ["invalid"]);
  const pictorial = (option(VALID_SPECS.pictorialBar).series as Option[])[0];
  assert.equal(pictorial.symbolRepeat, true);
  assert.equal(pictorial.symbol, "rect");
});

test("effectScatter disables ripple animation for static renders", () => {
  const staticSeries = (option(VALID_SPECS.effectScatter, STATIC_CTX).series as Option[])[0];
  assert.equal((staticSeries.rippleEffect as Option).number, 0);
  assert.equal(staticSeries.showEffectOn, "emphasis");
  const liveSeries = (option(VALID_SPECS.effectScatter, INTERACTIVE_CTX).series as Option[])[0];
  assert.equal((liveSeries.rippleEffect as Option).number, 3);
});

test("new option keys validate enums and type compatibility", () => {
  invalid({ version: 1, type: "graph", options: { layout: "force" }, data: { nodes: [{ id: "a" }], links: [] } }, ["invalid"]);
  invalid({ version: 1, type: "bar", options: { layout: "none" }, data: { categories: ["a"], series: [{ name: "s", values: [1] }] } }, ["incompatible"]);
  invalid({ version: 1, type: "line", options: { smooth: true, step: "end" }, data: { categories: ["a"], series: [{ name: "s", values: [1] }] } }, ["incompatible"]);
  invalid({ version: 1, type: "bar", options: { rose: "area" }, data: { categories: ["a"], series: [{ name: "s", values: [1] }] } }, ["incompatible"]);
  assert.ok(validateChart({ version: 1, type: "pie", options: { rose: "radius" }, data: { categories: ["a"], series: [{ name: "s", values: [1] }] } }).ok);
  const smooth = (option({ version: 1, type: "line", options: { smooth: true }, data: { categories: ["a"], series: [{ name: "s", values: [1] }] } }).series as Option[])[0];
  assert.equal(smooth.smooth, true);
  const rose = (option({ version: 1, type: "pie", options: { rose: "area" }, data: { categories: ["a"], series: [{ name: "s", values: [1] }] } }).series as Option[])[0];
  assert.equal(rose.roseType, "area");
});

test("json-data sources carry only path and optional pointer", () => {
  const good = { version: 1, type: "graph", dataSource: { kind: "json-data", path: "data/graph.json", pointer: "/network" } };
  assert.ok(validateChart(good).ok);
  invalid({ ...good, dataSource: { kind: "json-data", path: "a.json", bindings: { a: "b" } } }, ["invalid"]);
  invalid({ ...good, dataSource: { kind: "json-data", path: "a.json", query: {} } }, ["invalid"]);
  invalid({ ...good, dataSource: { kind: "json-data", path: "a.json", geometry: { path: "g.json" } } }, ["invalid"]);
  invalid({ ...good, dataSource: { kind: "json-data", path: "a.json", pointer: "rows" } }, ["invalid"]);
});

test("wiki-link conversion leaves fenced and inline code, including nested chart arrays, untouched", async () => {
  const html = await markdownToHtml("See [[Real Page]] and `[[code]]`\n\n```echarts\n{\"a\":[[1]],\"b\":[[2]]}\n```\n");
  assert.match(html, /data-page-name="Real Page"/);
  assert.match(html, /<code>\[\[code\]\]<\/code>/);
  assert.ok(html.includes('{"a":[[1]],"b":[[2]]}'));
  assert.ok(!/data-page-name="[12]"/.test(html));
});
