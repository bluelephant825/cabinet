import type { ResolvedChart } from "./types";

export function chartTableRows(chart: ResolvedChart): { header: string[]; body: string[][] } {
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
  }
}
