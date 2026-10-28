import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import Ajv from "ajv";

import { GALLERY_TYPES, isGlType } from "../src/lib/charts/gallery-types";
import { createChartSpec } from "../src/lib/charts/templates";
import { validateChart } from "../src/lib/charts/schema";
import { toEChartsOption } from "../src/lib/charts/options";
import { renderChartSvg } from "../server/documents/charts/svg";
import { chartTableRows } from "../src/lib/charts/table";

const context = { width: 640, height: 360, theme: "light", locale: "en", fontFamily: "Liberation Sans", mode: "static" } as const;

test("every gallery starter validates in runtime and JSON Schema and converts without author code", () => {
  const schema = JSON.parse(fs.readFileSync("src/lib/charts/chart.schema.json", "utf8"));
  const validate = new Ajv({ strict: false, allErrors: true }).compile(schema);
  for (const type of GALLERY_TYPES) {
    const chart = createChartSpec(type);
    const result = validateChart(chart);
    assert.ok(result.ok, `${type}: ${JSON.stringify(result.ok ? [] : result.errors)}`);
    assert.ok(validate(chart), `${type}: ${JSON.stringify(validate.errors)}`);
    const option = toEChartsOption(chart, context);
    assert.ok(option);
    assert.ok(chartTableRows(chart).body.length > 0, type);
  }
});

test("non-GL gallery presets render actual sanitized SVG; GL explicitly rejects SVG", async () => {
  for (const type of GALLERY_TYPES) {
    const chart = createChartSpec(type);
    if (isGlType(type)) await assert.rejects(renderChartSvg(chart, context), /PNG.*not SVG/);
    else {
      const svg = await renderChartSvg(chart, context);
      assert.match(svg, /<svg/);
      assert.match(svg, /<(path|rect|circle|polygon)/, type);
    }
  }
});

test("composites reject recursive panels and mismatched overlay categories", () => {
  const chart = createChartSpec("composite");
  assert.ok(chart.type === "composite");
  const malformed = structuredClone(chart) as unknown as { data: { panels: { type: string }[] } };
  malformed.data.panels[0].type = "composite";
  assert.equal(validateChart(malformed).ok, false);
  chart.data.panels[1].data = { categories: ["Different"], series: [{ name: "Trend", values: [2] }] };
  assert.equal(validateChart(chart).ok, false);
});

test("calendar dates, surfaces, error bounds, camera and Lines GL width are bounded", () => {
  assert.equal(validateChart({ version: 1, type: "calendarHeatmap", data: { values: [{ date: "2026-02-30", value: 2 }] } }).ok, false);
  assert.equal(validateChart({ version: 1, type: "surface", data: { x: [1, 0], y: [0, 1], values: [[1, 2], [3, 4]] } }).ok, false);
  assert.equal(validateChart({ version: 1, type: "errorBar", data: { categories: ["A"], values: [{ name: "A", category: "A", low: 10, value: 2, high: 20 }] } }).ok, false);
  const lines = createChartSpec("linesGL");
  assert.equal(validateChart({ ...lines, options: { lineWidth: 2 } }).ok, false);
  const bars = createChartSpec("bar3D");
  assert.equal(validateChart({ ...bars, options: { camera: { distance: 1000 } } }).ok, false);
});

test("annotations accept bounded text and shapes but not image URLs or raw rendering options", async () => {
  const chart = createChartSpec("bar");
  chart.annotations = [{ type: "text", x: 0.2, y: 0.1, text: "<safe text>", color: "#123456" }];
  assert.equal(validateChart(chart).ok, true);
  assert.match(await renderChartSvg(chart, context), /&lt;safe text&gt;/);
  assert.equal(validateChart({ ...chart, annotations: [{ type: "image", x: 0, y: 0, src: "https://example.test/x.png" }] }).ok, false);
});
