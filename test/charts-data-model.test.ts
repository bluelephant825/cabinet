import { test } from "node:test";
import assert from "node:assert/strict";
import { chartDataFromTable, tableFromCsv, tableFromJson, tableFromMarkdown } from "../src/lib/charts/data";
import { applyChartQuery } from "../src/lib/charts/query";
import { validateChart } from "../src/lib/charts/schema";
import type { ChartType } from "../src/lib/charts/types";

test("CSV retains quoted labels, zero and missing values without locale guessing", () => {
  assert.deepEqual(tableFromCsv('\uFEFF"a",b\nx,1'), { columns: ["a", "b"], rows: [["x", "1"]] });
  const table = tableFromCsv('quarter,sales,prior\r\n"Q1, early",120,0\r\nQ2,,155\r\n');
  assert.deepEqual(chartDataFromTable("bar", table, { category: "quarter", values: ["sales", "prior"] }), {
    categories: ["Q1, early", "Q2"],
    series: [{ name: "sales", values: [120, null] }, { name: "prior", values: [0, 155] }],
  });
  for (const source of ['a,b\n"oops,1', 'a,b\nx"oops,1', 'a,b\n"x"bad,1', "a,a\n1,2", "a,b\n1,2,3"]) {
    assert.throws(() => tableFromCsv(source));
  }
  assert.throws(() => chartDataFromTable("bar", tableFromCsv('x,y\nA,"1,234"'), { category: "x", value: "y" }));
});

test("JSON Pointer accesses own properties and preserves typed scalar data", () => {
  assert.deepEqual(tableFromJson({ "a/b": { "~x": [{ year: 2026, value: 0 }, { year: 2025 }] } }, "/a~1b/~0x"), {
    columns: ["year", "value"], rows: [[2026, 0], [2025, null]],
  });
  for (const pointer of ["/constructor", "/missing", "/a~2b"]) assert.throws(() => tableFromJson({}, pointer));
  assert.throws(() => tableFromJson([{ a: 1 }, { a: 2, b: 3 }]));
  assert.throws(() => tableFromJson([{ a: { nested: 1 } }]));
});

test("Markdown selects a heading section and ignores fenced table examples", () => {
  const md = '# Revenue\n\n| Quarter | Value |\n| --- | --- |\n| Q1 | 120 |\n\n# Revenue\n\n```md\n| x | y |\n| - | - |\n```\n\n| Quarter | Value |\n| --- | --- |\n| Q2 | 155 |\n\n# Other\n\n| x | y |\n| - | - |\n| a | b |';
  assert.deepEqual(tableFromMarkdown(md, "revenue-1"), { columns: ["Quarter", "Value"], rows: [["Q2", "155"]] });
  assert.throws(() => tableFromMarkdown(md, "missing"));
  assert.throws(() => tableFromMarkdown(md, "revenue", 1));
});

test("file query feeds chart values without a second aggregation", () => {
  const table = applyChartQuery(tableFromCsv("quarter,revenue\nQ1,120\nQ1,35\nQ2,190"), {
    groupBy: ["quarter"], aggregates: [{ op: "sum", column: "revenue", as: "total" }],
  });
  assert.deepEqual(chartDataFromTable("line", table, { category: "quarter", value: "total" }), {
    categories: ["Q1", "Q2"], series: [{ name: "total", values: [155, 190] }],
  });
});

test("scatter and radar require values rather than silently replacing blanks", () => {
  assert.deepEqual(chartDataFromTable("scatter", tableFromCsv("x,y\n1,2\n3,4"), { x: "x", value: "y" }), {
    series: [{ name: "y", points: [[1, 2], [3, 4]] }],
  });
  assert.deepEqual(chartDataFromTable("radar", tableFromCsv("axis,max,actual\nSpeed,10,7\nQuality,20,18"),
    { category: "axis", max: "max", value: "actual" }), {
    indicators: [{ name: "Speed", max: 10 }, { name: "Quality", max: 20 }],
    series: [{ name: "actual", values: [7, 18] }],
  });
  assert.throws(() => chartDataFromTable("scatter", tableFromCsv("x,y\n1,"), { x: "x", value: "y" }));
});

test("heatmap and hierarchy mappings preserve labels and reject ambiguous rows", () => {
  assert.deepEqual(chartDataFromTable("heatmap", tableFromCsv("day,hour,count\nMon,AM,3\nTue,PM,5"),
    { x: "day", y: "hour", value: "count" }), {
    xCategories: ["Mon", "Tue"], yCategories: ["AM", "PM"], values: [[0, 0, 3], [1, 1, 5]],
  });
  assert.throws(() => chartDataFromTable("heatmap", tableFromCsv("x,y,n\nA,B,1\nA,B,2"), { x: "x", y: "y", value: "n" }));
  assert.deepEqual(chartDataFromTable("treemap", tableFromCsv("group,name,size\nMedia,Photos,12\nMedia,Video,20\nWork,Notes,3"),
    { path: ["group", "name"], value: "size" }), {
    nodes: [{ name: "Media", children: [{ name: "Photos", value: 12 }, { name: "Video", value: 20 }] },
      { name: "Work", children: [{ name: "Notes", value: 3 }] }],
  });
  assert.throws(() => chartDataFromTable("treemap", tableFromCsv("name,size\nA,1\nA,2"), { path: ["name"], value: "size" }));
});

function mapped(type: ChartType, csv: string, bindings: Record<string, string | string[]>) {
  const data = chartDataFromTable(type, tableFromCsv(csv), bindings);
  const result = validateChart({ version: 1, type, data });
  assert.ok(result.ok, JSON.stringify(result.ok ? {} : result.errors));
  return data;
}

test("financial bindings preserve OHLC and five-number ordering", () => {
  assert.deepEqual(mapped("candlestick", "day,o,c,l,h\nMon,10,12,9,14", {
    category: "day", open: "o", close: "c", low: "l", high: "h",
  }), {
    categories: ["Mon"],
    series: [{ name: "Values", values: [{ open: 10, close: 12, low: 9, high: 14 }] }],
  });
  assert.deepEqual(mapped("boxplot", "group,a,b,c,d,e\nEast,1,2,3,4,5", {
    category: "group", min: "a", q1: "b", median: "c", q3: "d", max: "e",
  }), {
    categories: ["East"],
    series: [{ name: "Values", values: [{ min: 1, q1: 2, median: 3, q3: 4, max: 5 }] }],
  });
  assert.throws(() => chartDataFromTable("candlestick", tableFromCsv("day,o,c,l,h\nMon,10,,9,14"), {
    category: "day", open: "o", close: "c", low: "l", high: "h",
  }), /numeric/);
});

test("edge bindings retain node identity, repeated links and explicit zero weights", () => {
  const csv = "from,to,weight\nB,A,0\nA,C,2\nB,A,3";
  const expected = {
    nodes: [{ id: "B", name: "B" }, { id: "A", name: "A" }, { id: "C", name: "C" }],
    links: [
      { source: "B", target: "A", value: 0 },
      { source: "A", target: "C", value: 2 },
      { source: "B", target: "A", value: 3 },
    ],
  };
  for (const type of ["graph", "sankey", "chord"] as const) {
    assert.deepEqual(mapped(type, csv, { source: "from", target: "to", value: "weight" }), expected);
  }
  assert.deepEqual(mapped("graph", "from,to\nA,B", { source: "from", target: "to" }), {
    nodes: [{ id: "A", name: "A" }, { id: "B", name: "B" }],
    links: [{ source: "A", target: "B", value: 1 }],
  });
  for (const type of ["sankey", "chord"] as const) {
    assert.throws(() => chartDataFromTable(type, tableFromCsv(csv), { source: "from", target: "to" }), /requires a value binding/);
  }
});

test("gauge source rows must agree on bounds rather than silently rescaling", () => {
  const bindings = { category: "name", value: "used", min: "lo", max: "hi" };
  assert.deepEqual(mapped("gauge", "name,used,lo,hi\nCPU,62,0,100\nRAM,45,0,100", bindings), {
    min: 0, max: 100, values: [{ name: "CPU", value: 62 }, { name: "RAM", value: 45 }],
  });
  assert.throws(() => chartDataFromTable("gauge", tableFromCsv("name,used,lo,hi\nCPU,62,0,100\nRAM,45,0,80"), bindings), /identical/);
});

test("path binding groups before sorting and rejects ambiguous order", () => {
  const bindings = { path: "route", order: "step", x: "lon", y: "lat" };
  assert.deepEqual(mapped("lines", "route,step,lon,lat\nA,2,3,4\nB,1,8,9\nA,1,1,2\nB,2,10,11", bindings), {
    paths: [
      { name: "A", points: [[1, 2], [3, 4]] },
      { name: "B", points: [[8, 9], [10, 11]] },
    ],
  });
  assert.throws(() => chartDataFromTable("lines", tableFromCsv("route,step,lon,lat\nA,1,1,2\nA,1,3,4"), bindings), /Duplicate order/);
});

test("parallel and river bindings preserve dimension and date semantics", () => {
  assert.deepEqual(mapped("parallel", "cpu,ram\n8,16\n12,24", { dimensions: ["ram", "cpu"] }), {
    dimensions: [{ name: "ram", type: "value" }, { name: "cpu", type: "value" }],
    series: [{ name: "Values", rows: [[16, 8], [24, 12]] }],
  });
  assert.throws(() => chartDataFromTable("parallel", tableFromCsv("cpu,ram\n8,16"), { dimensions: ["cpu", "cpu"] }), /distinct/);
  assert.deepEqual(mapped("themeRiver", "day,topic,hits\n2026-01-01,News,0\n2026-01-02,News,10", {
    date: "day", theme: "topic", value: "hits",
  }), {
    values: [{ date: "2026-01-01", name: "News", value: 0 }, { date: "2026-01-02", name: "News", value: 10 }],
  });
});

test("new families reuse established category, hierarchy and scatter bindings", () => {
  const categories = "label,value\nA,3\nB,5";
  for (const type of ["funnel", "pictorialBar"] as const) {
    assert.deepEqual(mapped(type, categories, { category: "label", value: "value" }),
      chartDataFromTable("bar", tableFromCsv(categories), { category: "label", value: "value" }));
  }
  const hierarchy = "group,name,size\nTeam,A,3\nTeam,B,5";
  for (const type of ["tree", "sunburst"] as const) {
    assert.deepEqual(mapped(type, hierarchy, { path: ["group", "name"], value: "size" }),
      chartDataFromTable("treemap", tableFromCsv(hierarchy), { path: ["group", "name"], value: "size" }));
  }
  assert.deepEqual(mapped("effectScatter", "x,y\n1,2\n3,4", { x: "x", value: "y" }),
    chartDataFromTable("scatter", tableFromCsv("x,y\n1,2\n3,4"), { x: "x", value: "y" }));
});
