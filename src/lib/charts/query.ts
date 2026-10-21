export type ChartCell = string | number | boolean | null;
export interface ChartTable { columns: string[]; rows: ChartCell[][] }
export type ChartColumnType = "string" | "number" | "boolean";
export interface ChartFilter {
  column: string;
  op: "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "in" | "isNull";
  as?: ChartColumnType;
  value?: ChartCell | ChartCell[];
}
export interface ChartAggregate {
  op: "sum" | "count" | "min" | "max" | "mean";
  column?: string;
  as: string;
}
export interface ChartQuery {
  select?: string[];
  filter?: ChartFilter[];
  groupBy?: string[];
  aggregates?: ChartAggregate[];
  sort?: Array<{ column: string; direction: "asc" | "desc"; as?: ChartColumnType }>;
  limit?: number;
}

const MAX_ROWS = 50_000;
const MAX_CELLS = 100_000;
const MAX_COLUMNS = 128;
const forbidden = new Set(["__proto__", "prototype", "constructor"]);
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function keys(value: Record<string, unknown>, allowed: string[], context: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key) || forbidden.has(key)) throw new Error(`${context}: unknown field ${key}`);
  }
}

function name(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 500 && !forbidden.has(value);
}

function cell(value: unknown): value is ChartCell {
  return value === null || typeof value === "boolean"
    || (typeof value === "string" && value.length <= 20_000)
    || (typeof value === "number" && Number.isFinite(value));
}

function names(value: unknown, allowEmpty = false): value is string[] {
  return Array.isArray(value) && (allowEmpty || value.length > 0) && value.length <= MAX_COLUMNS
    && value.every(name) && new Set(value).size === value.length;
}

function columnType(value: unknown): boolean {
  return value === undefined || value === "string" || value === "number" || value === "boolean";
}

export function validateChartQuery(input: unknown): ChartQuery {
  if (!object(input)) throw new Error("query must be an object");
  keys(input, ["select", "filter", "groupBy", "aggregates", "sort", "limit"], "query");
  if (input.select !== undefined && !names(input.select)) throw new Error("select must contain unique column names");
  if (input.groupBy !== undefined && !names(input.groupBy, true)) throw new Error("groupBy must contain unique column names");
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || Number(input.limit) < 1 || Number(input.limit) > MAX_ROWS)) {
    throw new Error(`limit must be an integer from 1 to ${MAX_ROWS}`);
  }
  if (input.filter !== undefined) {
    if (!Array.isArray(input.filter) || input.filter.length > 32) throw new Error("filter must contain at most 32 predicates");
    for (const filter of input.filter) {
      if (!object(filter)) throw new Error("filter predicate must be an object");
      keys(filter, ["column", "op", "as", "value"], "filter");
      if (!name(filter.column) || !columnType(filter.as)
        || !["eq", "ne", "lt", "lte", "gt", "gte", "in", "isNull"].includes(String(filter.op))) {
        throw new Error("invalid filter predicate");
      }
      if (filter.op === "isNull") {
        if (filter.value !== undefined) throw new Error("isNull does not accept a value");
      } else if (filter.op === "in") {
        if (!Array.isArray(filter.value) || filter.value.length > 1000 || !filter.value.every(cell)) throw new Error("in requires scalar values");
      } else if (!cell(filter.value)) throw new Error("filter requires a scalar value");
    }
  }
  if (input.aggregates !== undefined) {
    if (!Array.isArray(input.aggregates) || input.aggregates.length === 0 || input.aggregates.length > 32) {
      throw new Error("aggregates must contain 1 to 32 operations");
    }
    const aliases = new Set<string>();
    for (const aggregate of input.aggregates) {
      if (!object(aggregate)) throw new Error("aggregate must be an object");
      keys(aggregate, ["op", "column", "as"], "aggregate");
      if (!["sum", "count", "min", "max", "mean"].includes(String(aggregate.op))
        || !name(aggregate.as) || aliases.has(aggregate.as)
        || (aggregate.op !== "count" && !name(aggregate.column))
        || (aggregate.column !== undefined && !name(aggregate.column))) throw new Error("invalid aggregate");
      aliases.add(aggregate.as);
    }
  }
  if (input.sort !== undefined) {
    if (!Array.isArray(input.sort) || input.sort.length > 16) throw new Error("sort must contain at most 16 keys");
    for (const sort of input.sort) {
      if (!object(sort)) throw new Error("sort key must be an object");
      keys(sort, ["column", "direction", "as"], "sort");
      if (!name(sort.column) || !["asc", "desc"].includes(String(sort.direction)) || !columnType(sort.as)) {
        throw new Error("invalid sort key");
      }
    }
  }
  return input as ChartQuery;
}

export function validateChartTable(input: unknown): ChartTable {
  if (!object(input) || !names(input.columns) || !Array.isArray(input.rows)) throw new Error("invalid table");
  keys(input, ["columns", "rows"], "table");
  if (input.rows.length > MAX_ROWS || input.rows.length * input.columns.length > MAX_CELLS) throw new Error("table exceeds row or cell limits");
  for (const row of input.rows) {
    if (!Array.isArray(row) || row.length !== input.columns.length || !row.every(cell)) throw new Error("table rows must have one scalar cell per column");
  }
  return input as unknown as ChartTable;
}

export function chartNumber(value: ChartCell): number | null {
  if (value === null || (typeof value === "string" && value.trim() === "")) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && decimal.test(value.trim())) {
    const number = Number(value.trim());
    if (Number.isFinite(number)) return number;
  }
  throw new Error(`Expected a finite decimal number, received ${JSON.stringify(value)}`);
}

function cast(value: ChartCell, as?: ChartColumnType): ChartCell {
  if (value === null || as === undefined) return value;
  if (as === "number") return chartNumber(value);
  if (as === "string") return String(value);
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("Expected a boolean or the literal true/false");
}

function compare(a: Exclude<ChartCell, null>, b: Exclude<ChartCell, null>): number {
  if (typeof a !== typeof b) throw new Error("Mixed comparison types require an explicit as conversion");
  return a === b ? 0 : a < b ? -1 : 1;
}

function index(columns: string[], column: string): number {
  const result = columns.indexOf(column);
  if (result < 0) throw new Error(`Unknown column ${column}`);
  return result;
}

function matches(value: ChartCell, filter: ChartFilter): boolean {
  const actual = cast(value, filter.as);
  if (filter.op === "isNull") return actual === null;
  if (filter.op === "in") return (filter.value as ChartCell[]).some((candidate) => actual === cast(candidate, filter.as));
  const expected = cast(filter.value as ChartCell, filter.as);
  if (filter.op === "eq") return actual === expected;
  if (filter.op === "ne") return actual !== expected;
  if (actual === null || expected === null) return false;
  const result = compare(actual, expected);
  return filter.op === "lt" ? result < 0 : filter.op === "lte" ? result <= 0
    : filter.op === "gt" ? result > 0 : result >= 0;
}

function aggregateValue(rows: ChartCell[][], aggregate: ChartAggregate, column?: number): ChartCell {
  if (aggregate.op === "count") return column === undefined ? rows.length : rows.filter((row) => row[column] !== null).length;
  const values = rows.map((row) => chartNumber(row[column!])).filter((value): value is number => value !== null);
  if (values.length === 0) return null;
  if (aggregate.op === "min") return Math.min(...values);
  if (aggregate.op === "max") return Math.max(...values);
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const adjusted = value - correction;
    const next = sum + adjusted;
    correction = (next - sum) - adjusted;
    sum = next;
    if (!Number.isFinite(sum)) throw new Error("Aggregate exceeds finite number range");
  }
  return aggregate.op === "mean" ? sum / values.length : sum;
}

export function applyChartQuery(input: ChartTable, rawQuery?: ChartQuery): ChartTable {
  const source = validateChartTable(input);
  const query = rawQuery === undefined ? {} : validateChartQuery(rawQuery);
  let columns = [...source.columns];
  let rows = source.rows.map((row) => [...row]);
  if (query.select) {
    const selected = query.select.map((column) => index(columns, column));
    columns = [...query.select];
    rows = rows.map((row) => selected.map((column) => row[column]));
  }
  if (query.filter) {
    const predicates = query.filter.map((filter) => ({ filter, column: index(columns, filter.column) }));
    rows = rows.filter((row) => predicates.every(({ filter, column }) => matches(row[column], filter)));
  }
  if (query.groupBy !== undefined || query.aggregates !== undefined) {
    const groupBy = query.groupBy ?? [];
    const groupColumns = groupBy.map((column) => index(columns, column));
    const aggregates = (query.aggregates ?? []).map((aggregate) => ({
      aggregate,
      column: aggregate.column === undefined ? undefined : index(columns, aggregate.column),
    }));
    const outputColumns = [...groupBy, ...aggregates.map(({ aggregate }) => aggregate.as)];
    if (!names(outputColumns)) throw new Error("Group keys and aggregate aliases must be distinct and nonempty");
    const groups = new Map<string, { keys: ChartCell[]; rows: ChartCell[][] }>();
    for (const row of rows) {
      const values = groupColumns.map((column) => row[column]);
      const key = JSON.stringify(values);
      const group = groups.get(key) ?? { keys: values, rows: [] };
      group.rows.push(row);
      groups.set(key, group);
    }
    if (rows.length === 0 && groupColumns.length === 0) groups.set("[]", { keys: [], rows: [] });
    rows = [...groups.values()].map((group) => [
      ...group.keys,
      ...aggregates.map(({ aggregate, column }) => aggregateValue(group.rows, aggregate, column)),
    ]);
    columns = outputColumns;
  }
  if (query.sort) {
    const order = query.sort.map((sort) => ({ ...sort, index: index(columns, sort.column) }));
    rows.sort((a, b) => {
      for (const sort of order) {
        const av = cast(a[sort.index], sort.as);
        const bv = cast(b[sort.index], sort.as);
        if (av === bv) continue;
        if (av === null) return 1;
        if (bv === null) return -1;
        const result = compare(av, bv);
        if (result) return sort.direction === "desc" ? -result : result;
      }
      return 0;
    });
  }
  if (query.limit !== undefined) rows = rows.slice(0, query.limit);
  return validateChartTable({ columns, rows });
}
