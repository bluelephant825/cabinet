import { test } from "node:test";
import assert from "node:assert/strict";
import { applyChartQuery, chartNumber, validateChartQuery, type ChartTable } from "../src/lib/charts/query";

test("file query selects, filters, groups, sorts then limits without changing input", () => {
  const table: ChartTable = {
    columns: ["region", "revenue", "year", "ignored"],
    rows: [["West", "120", 2026, "a"], ["East", "50", 2026, "b"], ["West", "30", 2026, "c"], ["East", "900", 2025, "d"], ["North", null, 2026, "e"]],
  };
  const before = structuredClone(table);
  assert.deepEqual(applyChartQuery(table, {
    select: ["region", "revenue", "year"],
    filter: [{ column: "year", op: "eq", value: 2026 }],
    groupBy: ["region"],
    aggregates: [{ op: "sum", column: "revenue", as: "total" }, { op: "mean", column: "revenue", as: "average" }, { op: "count", as: "count" }],
    sort: [{ column: "total", direction: "desc" }],
    limit: 2,
  }), { columns: ["region", "total", "average", "count"], rows: [["West", 150, 75, 2], ["East", 50, 50, 1]] });
  assert.deepEqual(table, before);
});

test("null, zero, blanks and typed group keys remain distinct", () => {
  const table: ChartTable = { columns: ["key", "value"], rows: [[1, 0], ["1", null], [null, ""], ["", "3"]] };
  assert.deepEqual(applyChartQuery(table, {
    groupBy: ["key"],
    aggregates: [{ op: "sum", column: "value", as: "sum" }, { op: "count", column: "value", as: "present" }],
  }).rows, [[1, 0, 1], ["1", null, 0], [null, null, 1], ["", 3, 1]]);
  assert.deepEqual(applyChartQuery({ columns: ["n"], rows: [] }, {
    aggregates: [{ op: "count", as: "n" }, { op: "mean", column: "n", as: "mean" }],
  }), { columns: ["n", "mean"], rows: [[0, null]] });
});

test("numeric conversions are explicit and locale independent", () => {
  for (const value of ["1,200", "CHF 12", true, "0x10", "Infinity"]) assert.throws(() => chartNumber(value));
  assert.equal(chartNumber("1.25e2"), 125);
  assert.equal(chartNumber("  "), null);
  const table: ChartTable = { columns: ["value"], rows: [["2"], ["10"], [null], ["0"]] };
  assert.deepEqual(applyChartQuery(table, {
    filter: [{ column: "value", op: "gte", as: "number", value: 2 }],
    sort: [{ column: "value", direction: "desc", as: "number" }],
  }).rows, [["10"], ["2"]]);
  assert.deepEqual(applyChartQuery(table, { filter: [{ column: "value", op: "eq", value: 2 }] }).rows, []);
});

test("min, max, in, null filtering and stable null-last sorts", () => {
  const table: ChartTable = { columns: ["name", "n"], rows: [["a", 3], ["b", 1], ["c", 3], ["d", null]] };
  assert.deepEqual(applyChartQuery(table, { sort: [{ column: "n", direction: "desc" }] }).rows,
    [["a", 3], ["c", 3], ["b", 1], ["d", null]]);
  assert.deepEqual(applyChartQuery(table, { filter: [{ column: "name", op: "in", value: ["a", "b"] }],
    aggregates: [{ op: "min", column: "n", as: "min" }, { op: "max", column: "n", as: "max" }] }).rows, [[1, 3]]);
  assert.deepEqual(applyChartQuery(table, { filter: [{ column: "n", op: "isNull" }] }).rows, [["d", null]]);
});

test("invalid operations, ambiguous columns, overflow and limits fail rather than truncate", () => {
  const table: ChartTable = { columns: ["n"], rows: [[1]] };
  for (const query of [{ sql: "select *" }, { filter: [{ column: "n", op: "eval", value: 1 }] },
    { aggregates: [{ op: "sum", column: "n", as: "__proto__" }] }, { limit: 0 }, { limit: 50_001 }]) {
    assert.throws(() => validateChartQuery(query));
  }
  assert.throws(() => applyChartQuery(table, { select: ["missing"] }));
  assert.throws(() => applyChartQuery(table, { groupBy: ["n"], aggregates: [{ op: "sum", column: "n", as: "n" }] }));
  assert.throws(() => applyChartQuery({ columns: ["n"], rows: [[1], ["1"]] }, { sort: [{ column: "n", direction: "asc" }] }));
  assert.throws(() => applyChartQuery({ columns: ["n"], rows: Array.from({ length: 50_001 }, () => [1]) }));
  assert.throws(() => applyChartQuery({ columns: ["n", "n"], rows: [[1, 2]] }));
  assert.throws(() => applyChartQuery({ columns: ["n"], rows: [[Number.MAX_VALUE], [Number.MAX_VALUE]] }, {
    aggregates: [{ op: "sum", column: "n", as: "total" }],
  }));
});
