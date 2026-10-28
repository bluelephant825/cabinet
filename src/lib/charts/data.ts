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

export function jsonPointerSelect(input: unknown, pointer = ""): unknown {
  if (pointer !== "" && !pointer.startsWith("/")) throw new Error("Expected a JSON Pointer");
  let selected = input;
  for (const encoded of pointer === "" ? [] : pointer.slice(1).split("/")) {
    if (/~(?![01])/g.test(encoded)) throw new Error("Invalid JSON Pointer escape");
    const key = encoded.replace(/~1/g, "/").replace(/~0/g, "~");
    if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("Unsafe JSON Pointer");
    if (!selected || typeof selected !== "object" || !Object.hasOwn(selected, key)) throw new Error("JSON Pointer does not exist");
    selected = (selected as Record<string, unknown>)[key];
  }
  return selected;
}

export function tableFromJson(input: unknown, pointer = ""): ChartTable {
  const selected = jsonPointerSelect(input, pointer);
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
  const aliases: Partial<Record<ChartType, ChartType>> = {
    matrix: "heatmap", waterfall: "bar", map3D: "map", scatterGL: "scatter", linesGL: "lines",
  };
  const alias = aliases[type];
  if (alias) return chartDataFromTable(alias, input, bindings, geometry, nameProperty);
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
  const allowed: Partial<Record<ChartType, string[]>> = {
    bar: ["category", "values", "value"], line: ["category", "values", "value"], area: ["category", "values", "value"],
    pie: ["category", "values", "value"], donut: ["category", "values", "value"],
    scatter: ["x", "values", "value"], radar: ["category", "max", "values", "value"],
    heatmap: ["x", "y", "value"], treemap: ["path", "value"], map: ["category", "value"],
    candlestick: ["category", "open", "close", "low", "high"],
    boxplot: ["category", "min", "q1", "median", "q3", "max"],
    graph: ["source", "target", "value"], sankey: ["source", "target", "value"], chord: ["source", "target", "value"],
    gauge: ["category", "value", "min", "max"],
    lines: ["path", "order", "x", "y"],
    parallel: ["dimensions"],
    themeRiver: ["date", "theme", "value"],
    tree: ["path", "value"], sunburst: ["path", "value"],
    funnel: ["category", "value"], pictorialBar: ["category", "value", "values"],
    effectScatter: ["x", "value", "values"],
  };
  const allowedBindings = allowed[type];
  if (!allowedBindings) throw new Error(`${type} uses natural JSON data; select a json-data source with an optional JSON Pointer`);
  if (Object.keys(bindings).some((key) => !allowedBindings.includes(key))) throw new Error(`Unsupported binding for ${type}`);
  if (bindings.values !== undefined && bindings.value !== undefined) throw new Error("Specify values or value, not both");
  if (["bar", "line", "area", "pie", "donut", "funnel", "pictorialBar"].includes(type)) {
    const category = column("category");
    return {
      categories: table.rows.map((row) => label(row[category])),
      series: values().map((name) => ({ name, values: table.rows.map((row) => chartNumber(row[table.columns.indexOf(name)])) })),
    };
  }
  if (type === "scatter" || type === "effectScatter") {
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
  if (type === "treemap" || type === "tree" || type === "sunburst") {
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
  if (type === "candlestick") {
    const category = column("category");
    const open = column("open");
    const close = column("close");
    const low = column("low");
    const high = column("high");
    return {
      categories: table.rows.map((row) => label(row[category])),
      series: [{ name: "Values", values: table.rows.map((row) => ({
        open: requiredNumber(row[open]),
        close: requiredNumber(row[close]),
        low: requiredNumber(row[low]),
        high: requiredNumber(row[high]),
      })) }],
    };
  }
  if (type === "boxplot") {
    const category = column("category");
    const min = column("min");
    const q1 = column("q1");
    const median = column("median");
    const q3 = column("q3");
    const max = column("max");
    return {
      categories: table.rows.map((row) => label(row[category])),
      series: [{ name: "Values", values: table.rows.map((row) => ({
        min: requiredNumber(row[min]),
        q1: requiredNumber(row[q1]),
        median: requiredNumber(row[median]),
        q3: requiredNumber(row[q3]),
        max: requiredNumber(row[max]),
      })) }],
    };
  }
  if (type === "graph" || type === "sankey" || type === "chord") {
    const source = column("source");
    const target = column("target");
    const weight = bindings.value;
    if ((type === "sankey" || type === "chord") && typeof weight !== "string") {
      throw new Error(`${type} requires a value binding for link weights`);
    }
    const value = typeof weight === "string" ? column("value") : -1;
    const nodeIds = new Map<string, number>();
    const nodes: { id: string; name: string }[] = [];
    const addNode = (cell: ChartCell) => {
      const id = label(cell);
      if (!nodeIds.has(id)) {
        nodeIds.set(id, nodes.length);
        nodes.push({ id, name: id });
      }
    };
    const links = table.rows.map((row) => {
      addNode(row[source]);
      addNode(row[target]);
      return {
        source: label(row[source]),
        target: label(row[target]),
        value: value >= 0 ? requiredNumber(row[value]) : 1,
      };
    });
    return { nodes, links };
  }
  if (type === "gauge") {
    const category = column("category");
    const value = column("value");
    const minCol = column("min");
    const maxCol = column("max");
    let min: number | null = null;
    let max: number | null = null;
    const values = table.rows.map((row, i) => {
      const rowMin = requiredNumber(row[minCol]);
      const rowMax = requiredNumber(row[maxCol]);
      if (i === 0) { min = rowMin; max = rowMax; }
      else if (rowMin !== min || rowMax !== max) {
        throw new Error("Gauge min/max must be identical on every row");
      }
      return { name: label(row[category]), value: requiredNumber(row[value]) };
    });
    return { min: min ?? 0, max: max ?? 100, values };
  }
  if (type === "lines") {
    const path = column("path");
    const order = column("order");
    const x = column("x");
    const y = column("y");
    const grouped = new Map<string, { order: number; point: [number, number] }[]>();
    const orders = new Map<string, Set<number>>();
    for (const row of table.rows) {
      const name = label(row[path]);
      const ord = requiredNumber(row[order]);
      const seen = orders.get(name) ?? new Set<number>();
      if (seen.has(ord)) throw new Error(`Duplicate order ${ord} for path "${name}"`);
      seen.add(ord);
      orders.set(name, seen);
      const list = grouped.get(name) ?? [];
      list.push({ order: ord, point: [requiredNumber(row[x]), requiredNumber(row[y])] });
      grouped.set(name, list);
    }
    return {
      paths: [...grouped.entries()].map(([name, entries]) => ({
        name,
        points: entries.sort((a, b) => a.order - b.order).map((e) => e.point),
      })),
    };
  }
  if (type === "parallel") {
    const dims = bindings.dimensions;
    if (!Array.isArray(dims) || dims.length === 0 || new Set(dims).size !== dims.length || dims.some((d) => !table.columns.includes(d))) {
      throw new Error("dimensions must name distinct source columns");
    }
    return {
      dimensions: dims.map((name) => ({ name, type: "value" as const })),
      series: [{ name: "Values", rows: table.rows.map((row) => dims.map((d) => requiredNumber(row[table.columns.indexOf(d)]))) }],
    };
  }
  if (type === "themeRiver") {
    const date = column("date");
    const theme = column("theme");
    const value = column("value");
    return {
      values: table.rows.map((row) => ({
        date: label(row[date]),
        name: label(row[theme]),
        value: requiredNumber(row[value]),
      })),
    };
  }
  throw new Error(`Unsupported chart type ${type}`);
}
