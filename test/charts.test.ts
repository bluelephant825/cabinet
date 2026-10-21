import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";

import { CHART_TYPES } from "../src/lib/charts/catalog";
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
};

test("all ten chart families validate and map to the right ECharts series", () => {
  const expected: Record<string, string> = {
    bar: "bar", line: "line", area: "line", pie: "pie", donut: "pie",
    scatter: "scatter", radar: "radar", heatmap: "heatmap",
    treemap: "treemap", map: "map",
  };
  for (const type of CHART_TYPES) {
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
    assert.ok(validate(VALID_SPECS[type]), `${type} fixture must pass: ${JSON.stringify(validate.errors)}`);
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
