import type { ResolvedChart } from "./types";
import { isGalleryType } from "./gallery-types";

export function chartTableRows(chart: ResolvedChart): { header: string[]; body: string[][] } {
  if (isGalleryType(chart.type)) {
    const body: string[][] = [];
    const walk = (value: unknown, pointer: string) => {
      if (Array.isArray(value)) value.forEach((entry, index) => walk(entry, `${pointer}/${index}`));
      else if (value && typeof value === "object") {
        for (const [key, entry] of Object.entries(value)) {
          if (key !== "geometry" && key !== "texture") walk(entry, `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`);
        }
      } else body.push([pointer, value === null ? "" : String(value)]);
    };
    walk(chart.data, "");
    return { header: ["path", "value"], body };
  }
  const fmt = (v: number | null | undefined) => (v === null || v === undefined ? "" : String(v));
  switch (chart.type) {
    case "bar": case "line": case "area": case "pie": case "donut":
      return {
        header: ["category", ...chart.data.series.map((s) => s.name)],
        body: chart.data.categories.map((category, i) => [
          category,
          ...chart.data.series.map((s) => fmt(s.values[i])),
        ]),
      };
    case "scatter":
      return {
        header: ["series", "x", "y"],
        body: chart.data.series.flatMap((s) => s.points.map(([x, y]) => [s.name, String(x), String(y)])),
      };
    case "radar":
      return {
        header: ["indicator", ...chart.data.series.map((s) => s.name)],
        body: chart.data.indicators.map((indicator, i) => [
          indicator.name,
          ...chart.data.series.map((s) => fmt(s.values[i])),
        ]),
      };
    case "heatmap":
      return {
        header: ["x", "y", "value"],
        body: chart.data.values.map(([x, y, v]) => [
          chart.data.xCategories[x] ?? String(x),
          chart.data.yCategories[y] ?? String(y),
          String(v),
        ]),
      };
    case "treemap": {
      const body: string[][] = [];
      const walk = (nodes: { name: string; value?: number; children?: unknown[] }[], depth: number) => {
        for (const node of nodes) {
          body.push(["  ".repeat(depth) + node.name, fmt(node.value)]);
          if (Array.isArray(node.children)) walk(node.children as typeof nodes, depth + 1);
        }
      };
      walk(chart.data.nodes, 0);
      return { header: ["name", "value"], body };
    }
    case "map":
      return {
        header: ["region", "value"],
        body: chart.data.regions.map((r) => [r.name, fmt(r.value)]),
      };
    case "funnel": case "pictorialBar":
      return {
        header: ["category", ...chart.data.series.map((s) => s.name)],
        body: chart.data.categories.map((category, i) => [
          category,
          ...chart.data.series.map((s) => fmt(s.values[i])),
        ]),
      };
    case "effectScatter":
      return {
        header: ["series", "x", "y"],
        body: chart.data.series.flatMap((s) => s.points.map(([x, y]) => [s.name, String(x), String(y)])),
      };
    case "tree": case "sunburst": {
      const body: string[][] = [];
      const walk = (nodes: { name: string; value?: number; children?: unknown[] }[], depth: number) => {
        for (const node of nodes) {
          body.push(["  ".repeat(depth) + node.name, fmt(node.value)]);
          if (Array.isArray(node.children)) walk(node.children as typeof nodes, depth + 1);
        }
      };
      walk(chart.data.nodes, 0);
      return { header: ["name", "value"], body };
    }
    case "candlestick":
      return {
        header: ["category", "series", "open", "close", "low", "high"],
        body: chart.data.series.flatMap((s) =>
          s.values.map((v, i) => [
            chart.data.categories[i] ?? String(i), s.name,
            String(v.open), String(v.close), String(v.low), String(v.high),
          ]),
        ),
      };
    case "boxplot":
      return {
        header: ["category", "series", "min", "q1", "median", "q3", "max", "outlier"],
        body: chart.data.series.flatMap((s) => {
          const rows = s.values.map((v, i) => [
            chart.data.categories[i] ?? String(i), s.name,
            String(v.min), String(v.q1), String(v.median), String(v.q3), String(v.max), "",
          ]);
          for (const [index, value] of s.outliers ?? []) {
            rows.push([chart.data.categories[index] ?? String(index), s.name, "", "", "", "", "", String(value)]);
          }
          return rows;
        }),
      };
    case "graph": case "sankey": case "chord":
      return {
        header: ["record", "id", "name", "x", "y", "source", "target", "value"],
        body: [
          ...chart.data.nodes.map((n) => [
            "node", n.id, n.name ?? "", n.x === undefined ? "" : String(n.x),
            n.y === undefined ? "" : String(n.y), "", "", fmt(n.value),
          ]),
          ...chart.data.links.map((l) => [
            "link", "", "", "", "", l.source, l.target, fmt(l.value),
          ]),
        ],
      };
    case "lines":
      return {
        header: ["path", "index", "x", "y"],
        body: chart.data.paths.flatMap((p) =>
          p.points.map(([x, y], i) => [p.name, String(i), String(x), String(y)]),
        ),
      };
    case "parallel": {
      return {
        header: ["series", ...chart.data.dimensions.map((d) => d.name)],
        body: chart.data.series.flatMap((s) =>
          s.rows.map((row) => [s.name, ...row.map((cell) => String(cell))]),
        ),
      };
    }
    case "gauge":
      return {
        header: ["name", "value", "min", "max"],
        body: chart.data.values.map((v) => [v.name, String(v.value), String(chart.data.min), String(chart.data.max)]),
      };
    case "themeRiver":
      return {
        header: ["date", "theme", "value"],
        body: chart.data.values.map((v) => [v.date, v.name, String(v.value)]),
      };
  }
  throw new Error(`Unsupported chart table type: ${chart.type}`);
}
