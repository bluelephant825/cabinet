import { parseCsv } from "@/lib/csv/parse";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { slugifyHeading } from "@/lib/markdown/heading-slug";
import { chartNumber, validateChartTable, type ChartCell, type ChartTable } from "./query";
import type { ChartType, ResolvedChart, TreeDatum } from "./types";

const markdownParser = unified().use(remarkParse).use(remarkGfm).freeze();
interface MdNode { type: string; value?: string; depth?: number; children?: MdNode[] }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

export function tableFromCsv(text: string): ChartTable {
  text = text.replace(/^\uFEFF/, "");
  let quoted = false;
  let afterQuote = false;
  let start = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') i++;
      else if (ch === '"') { quoted = false; afterQuote = true; }
    } else if (ch === "," || ch === "\r" || ch === "\n") {
      start = true;
      afterQuote = false;
    } else if (ch === '"' && start && !afterQuote) {
      quoted = true;
      start = false;
    } else {
      if (afterQuote || ch === '"') throw new Error("Malformed CSV quoting");
      start = false;
    }
  }
  if (quoted) throw new Error("Unterminated CSV field");
  const normalized = text.replace(/\r(?!\n)/g, "\n");
  const [columns = [], ...rows] = parseCsv(normalized);
  return validateChartTable({ columns, rows: rows.map((row) => row.map((value) => value === "" ? null : value)) });
}

export function tableFromJson(input: unknown, pointer = ""): ChartTable {
  if (pointer !== "" && !pointer.startsWith("/")) throw new Error("Expected a JSON Pointer");
  let selected = input;
  for (const encoded of pointer === "" ? [] : pointer.slice(1).split("/")) {
    if (/~(?![01])/g.test(encoded)) throw new Error("Invalid JSON Pointer escape");
    const key = encoded.replace(/~1/g, "/").replace(/~0/g, "~");
    if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("Unsafe JSON Pointer");
    if (!selected || typeof selected !== "object" || !Object.hasOwn(selected, key)) throw new Error("JSON Pointer does not exist");
    selected = (selected as Record<string, unknown>)[key];
  }
  if (!Array.isArray(selected) || selected.length === 0 || !record(selected[0])) throw new Error("JSON source must select a nonempty array of records");
  const columns = Object.keys(selected[0]);
  const rows = selected.map((entry) => {
    if (!record(entry) || Object.keys(entry).some((key) => !columns.includes(key))) throw new Error("JSON records must use a consistent column set");
    return columns.map((column) => Object.hasOwn(entry, column) ? entry[column] : null);
  });
  return validateChartTable({ columns, rows });
}

function nodeText(node: MdNode): string {
  return node.value ?? (node.children ?? []).map(nodeText).join("");
}

export function tableFromMarkdown(markdown: string, heading?: string, tableIndex = 0): ChartTable {
  if (!Number.isInteger(tableIndex) || tableIndex < 0) throw new Error("Invalid table index");
  const root = markdownParser.parse(markdown) as unknown as MdNode;
  const children = root.children ?? [];
  let section = children;
  if (heading !== undefined) {
    const seen = new Map<string, number>();
    const headings: Array<{ index: number; slug: string; depth: number }> = [];
    children.forEach((node, index) => {
      if (node.type !== "heading") return;
      const base = slugifyHeading(nodeText(node));
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      headings.push({ index, slug: count ? `${base}-${count}` : base, depth: node.depth ?? 1 });
    });
    const target = headings.find((entry) => entry.slug === heading);
    if (!target) throw new Error(`Heading ${heading} was not found`);
    const end = headings.find((entry) => entry.index > target.index && entry.depth <= target.depth)?.index ?? children.length;
    section = children.slice(target.index + 1, end);
  }
  const tables: MdNode[] = [];
  const collect = (node: MdNode) => {
    if (node.type === "table") tables.push(node);
    else node.children?.forEach(collect);
  };
  section.forEach(collect);
  const table = tables[tableIndex];
  if (!table) throw new Error(`Table ${tableIndex} was not found`);
  const [columns = [], ...rows] = (table.children ?? []).map((row) => (row.children ?? []).map(nodeText));
  return validateChartTable({ columns, rows: rows.map((row) => row.map((value) => value === "" ? null : value)) });
}

export function chartDataFromTable(
  type: ChartType,
  input: ChartTable,
  bindings: Record<string, string | string[]>,
  geometry?: Record<string, unknown>,
  nameProperty?: string,
): ResolvedChart["data"] {
  const table = validateChartTable(input);
  const binding = (key: string): string => {
    const value = bindings[key];
    if (typeof value !== "string" || !table.columns.includes(value)) throw new Error(`Binding ${key} must name a source column`);
    return value;
  };
  const column = (key: string) => table.columns.indexOf(binding(key));
  const values = (): string[] => {
    const value = bindings.values ?? bindings.value;
    const columns = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
    if (!columns.length || new Set(columns).size !== columns.length || columns.some((col) => !table.columns.includes(col))) {
      throw new Error("values must name distinct source columns");
    }
    return columns;
  };
  const label = (value: ChartCell): string => {
    if (value === null || value === "") throw new Error("Chart labels must not be missing");
    return String(value);
  };
  const requiredNumber = (value: ChartCell): number => {
    const number = chartNumber(value);
    if (number === null) throw new Error("This chart requires a numeric value for every row");
    return number;
  };
  const allowed: Record<ChartType, string[]> = {
    bar: ["category", "values", "value"], line: ["category", "values", "value"], area: ["category", "values", "value"],
    pie: ["category", "values", "value"], donut: ["category", "values", "value"],
    scatter: ["x", "values", "value"], radar: ["category", "max", "values", "value"],
    heatmap: ["x", "y", "value"], treemap: ["path", "value"], map: ["category", "value"],
  };
  if (Object.keys(bindings).some((key) => !allowed[type].includes(key))) throw new Error(`Unsupported binding for ${type}`);
  if (bindings.values !== undefined && bindings.value !== undefined) throw new Error("Specify values or value, not both");
  if (["bar", "line", "area", "pie", "donut"].includes(type)) {
    const category = column("category");
    return {
      categories: table.rows.map((row) => label(row[category])),
      series: values().map((name) => ({ name, values: table.rows.map((row) => chartNumber(row[table.columns.indexOf(name)])) })),
    };
  }
  if (type === "scatter") {
    const x = column("x");
    return { series: values().map((name) => ({
      name,
      points: table.rows.map((row): [number, number] => [requiredNumber(row[x]), requiredNumber(row[table.columns.indexOf(name)])]),
    })) };
  }
  if (type === "radar") {
    const category = column("category");
    const max = column("max");
    return {
      indicators: table.rows.map((row) => ({ name: label(row[category]), max: requiredNumber(row[max]) })),
      series: values().map((name) => ({ name, values: table.rows.map((row) => requiredNumber(row[table.columns.indexOf(name)])) })),
    };
  }
  if (type === "heatmap") {
    const x = column("x");
    const y = column("y");
    const value = column("value");
    const xCategories = [...new Set(table.rows.map((row) => label(row[x])))];
    const yCategories = [...new Set(table.rows.map((row) => label(row[y])))];
    const seen = new Set<string>();
    return {
      xCategories, yCategories,
      values: table.rows.map((row): [number, number, number] => {
        const xi = xCategories.indexOf(label(row[x]));
        const yi = yCategories.indexOf(label(row[y]));
        const key = `${xi}:${yi}`;
        if (seen.has(key)) throw new Error("Duplicate heatmap cell; aggregate source rows explicitly");
        seen.add(key);
        return [xi, yi, requiredNumber(row[value])];
      }),
    };
  }
  if (type === "treemap") {
    const paths = bindings.path;
    if (!Array.isArray(paths) || !paths.length || paths.length > 8 || new Set(paths).size !== paths.length) {
      throw new Error("Treemap path must list 1 to 8 distinct hierarchy columns");
    }
    const indexes = paths.map((path) => {
      const index = table.columns.indexOf(path);
      if (index < 0) throw new Error(`Unknown hierarchy column ${path}`);
      return index;
    });
    const value = column("value");
    const nodes: TreeDatum[] = [];
    for (const row of table.rows) {
      let siblings = nodes;
      indexes.forEach((index, depth) => {
        const name = label(row[index]);
        let node = siblings.find((entry) => entry.name === name);
        if (depth === indexes.length - 1) {
          if (node) throw new Error("Duplicate tree leaf; aggregate source rows explicitly");
          siblings.push({ name, value: requiredNumber(row[value]) });
        } else {
          if (!node) { node = { name, children: [] }; siblings.push(node); }
          siblings = node.children!;
        }
      });
    }
    return { nodes };
  }
  if (type === "map") {
    if (!geometry) throw new Error("Map data requires local GeoJSON geometry");
    const category = column("category");
    const value = column("value");
    return {
      regions: table.rows.map((row) => ({ name: label(row[category]), value: chartNumber(row[value]) })),
      geometry,
      ...(nameProperty ? { nameProperty } : {}),
    };
  }
  throw new Error(`Unsupported chart type ${type}`);
}
