import { test } from "node:test";
import assert from "node:assert/strict";
import { chartDataFromTable, tableFromCsv, tableFromJson, tableFromMarkdown } from "../src/lib/charts/data";
import { applyChartQuery } from "../src/lib/charts/query";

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
