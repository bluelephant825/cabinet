import type { ChartType, ResolvedChart } from "./types";
import { createGalleryChart } from "./gallery-templates";
import { isGalleryType } from "./gallery-types";

const TEMPLATES: Partial<Record<ChartType, ResolvedChart>> = {
  bar: {
    version: 1,
    type: "bar",
    title: "Revenue by quarter",
    data: {
      categories: ["Q1", "Q2", "Q3", "Q4"],
      series: [{ name: "2026", values: [120, 155, 148, 190] }],
    },
  },
  line: {
    version: 1,
    type: "line",
    title: "Weekly traffic",
    data: {
      categories: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
      series: [{ name: "Visits", values: [120, 210, 185, 290, 340, 180, 220] }],
    },
  },
  area: {
    version: 1,
    type: "area",
    title: "Storage growth",
    data: {
      categories: ["Jan", "Feb", "Mar", "Apr", "May", "Jun"],
      series: [{ name: "GB used", values: [42, 55, 61, 80, 95, 120] }],
    },
  },
  pie: {
    version: 1,
    type: "pie",
    title: "Browser share",
    data: {
      categories: ["Chrome", "Safari", "Firefox", "Edge", "Other"],
      series: [{ name: "Share", values: [63, 19, 8, 6, 4] }],
    },
  },
  donut: {
    version: 1,
    type: "donut",
    title: "Budget split",
    data: {
      categories: ["Engineering", "Marketing", "Operations", "Other"],
      series: [{ name: "Budget", values: [52, 24, 16, 8] }],
    },
  },
  scatter: {
    version: 1,
    type: "scatter",
    title: "Price vs demand",
    data: {
      series: [
        { name: "Region A", points: [[10, 42], [20, 51], [30, 49], [40, 63], [50, 70]] },
      ],
    },
  },
  radar: {
    version: 1,
    type: "radar",
    title: "Capability review",
    data: {
      indicators: [
        { name: "Speed", max: 10 },
        { name: "Quality", max: 10 },
        { name: "Reach", max: 10 },
        { name: "Cost", max: 10 },
      ],
      series: [{ name: "Current", values: [7, 8, 5, 6] }],
    },
  },
  heatmap: {
    version: 1,
    type: "heatmap",
    title: "Activity by hour",
    data: {
      xCategories: ["Mon", "Tue", "Wed", "Thu", "Fri"],
      yCategories: ["Morning", "Afternoon", "Evening"],
      values: [
        [0, 0, 5], [1, 0, 8], [2, 0, 6], [3, 0, 9], [4, 0, 4],
        [0, 1, 9], [1, 1, 12], [2, 1, 10], [3, 1, 14], [4, 1, 8],
        [0, 2, 3], [1, 2, 6], [2, 2, 7], [3, 2, 5], [4, 2, 2],
      ],
    },
  },
  treemap: {
    version: 1,
    type: "treemap",
    title: "Space by folder",
    data: {
      nodes: [
        { name: "Documents", children: [{ name: "Reports", value: 42 }, { name: "Notes", value: 18 }] },
        { name: "Media", children: [{ name: "Images", value: 60 }, { name: "Video", value: 95 }] },
      ],
    },
  },
  map: {
    version: 1,
    type: "map",
    title: "Sample map",
    data: {
      regions: [{ name: "Region A", value: 42 }],
      geometry: {
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          properties: { name: "Region A" },
          geometry: {
            type: "Polygon",
            coordinates: [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]],
          },
        }],
      },
    },
  },
  candlestick: {
    version: 1,
    type: "candlestick",
    title: "Daily prices",
    data: {
      categories: ["Mon", "Tue", "Wed"],
      series: [{ name: "Price", values: [
        { open: 20, close: 34, low: 10, high: 38 },
        { open: 34, close: 30, low: 24, high: 40 },
        { open: 30, close: 45, low: 28, high: 48 },
      ] }],
    },
  },
  boxplot: {
    version: 1,
    type: "boxplot",
    title: "Response times",
    data: {
      categories: ["East", "West"],
      series: [{ name: "Latency ms", values: [
        { min: 12, q1: 20, median: 34, q3: 48, max: 60 },
        { min: 15, q1: 26, median: 38, q3: 52, max: 70 },
      ], outliers: [[1, 95]] }],
    },
  },
  graph: {
    version: 1,
    type: "graph",
    title: "Service links",
    data: {
      nodes: [
        { id: "a", name: "API", value: 10 },
        { id: "b", name: "Worker", value: 8 },
        { id: "c", name: "Store", value: 6 },
      ],
      links: [
        { source: "a", target: "b", value: 3 },
        { source: "b", target: "c", value: 2 },
        { source: "c", target: "a", value: 1 },
      ],
    },
  },
  lines: {
    version: 1,
    type: "lines",
    title: "Route samples",
    data: {
      paths: [
        { name: "Route A", points: [[0, 0], [1, 2], [2, 1]] },
        { name: "Route B", points: [[0, 1], [1, 0], [2, 2]] },
      ],
    },
  },
  tree: {
    version: 1,
    type: "tree",
    title: "Team map",
    data: {
      nodes: [
        { name: "Root", children: [
          { name: "Engineering", children: [{ name: "Platform", value: 8 }, { name: "Apps", value: 6 }] },
          { name: "Operations", children: [{ name: "Support", value: 4 }] },
        ] },
      ],
    },
  },
  sunburst: {
    version: 1,
    type: "sunburst",
    title: "Folder sizes",
    data: {
      nodes: [
        { name: "Root", children: [
          { name: "Docs", children: [{ name: "Reports", value: 30 }, { name: "Notes", value: 20 }] },
          { name: "Media", children: [{ name: "Images", value: 45 }, { name: "Video", value: 55 }] },
        ] },
      ],
    },
  },
  parallel: {
    version: 1,
    type: "parallel",
    title: "Server profile",
    data: {
      dimensions: [
        { name: "CPU cores", type: "value" },
        { name: "Tier", type: "category", categories: ["standard", "large"] },
        { name: "Provisioned", type: "time" },
      ],
      series: [{ name: "Servers", rows: [
        [8, "standard", 1735689600000],
        [16, "large", 1738368000000],
        [32, "large", 1740787200000],
      ] }],
    },
  },
  sankey: {
    version: 1,
    type: "sankey",
    title: "Request flow",
    data: {
      nodes: [{ id: "a", name: "Edge" }, { id: "b", name: "App" }, { id: "c", name: "DB" }],
      links: [
        { source: "a", target: "b", value: 60 },
        { source: "b", target: "c", value: 40 },
      ],
    },
  },
  chord: {
    version: 1,
    type: "chord",
    title: "Region traffic",
    data: {
      nodes: [{ id: "a", name: "AMER" }, { id: "b", name: "EMEA" }, { id: "c", name: "APAC" }],
      links: [
        { source: "a", target: "b", value: 12 },
        { source: "b", target: "c", value: 8 },
        { source: "c", target: "a", value: 6 },
      ],
    },
  },
  funnel: {
    version: 1,
    type: "funnel",
    title: "Signup funnel",
    data: {
      categories: ["Visited", "Signed up", "Activated"],
      series: [{ name: "Users", values: [100, 65, 30] }],
    },
  },
  gauge: {
    version: 1,
    type: "gauge",
    title: "Utilization",
    data: {
      min: 0,
      max: 100,
      values: [{ name: "CPU", value: 62 }],
    },
  },
  pictorialBar: {
    version: 1,
    type: "pictorialBar",
    title: "Units sold",
    options: { symbol: "rect" },
    data: {
      categories: ["Jan", "Feb", "Mar", "Apr"],
      series: [{ name: "Units", values: [12, 20, 15, 28] }],
    },
  },
  themeRiver: {
    version: 1,
    type: "themeRiver",
    title: "Topic volume",
    data: {
      values: [
        { date: "2026-01-01", name: "News", value: 10 },
        { date: "2026-01-02", name: "News", value: 16 },
        { date: "2026-01-03", name: "News", value: 9 },
        { date: "2026-01-01", name: "Releases", value: 4 },
        { date: "2026-01-02", name: "Releases", value: 8 },
        { date: "2026-01-03", name: "Releases", value: 12 },
      ],
    },
  },
  effectScatter: {
    version: 1,
    type: "effectScatter",
    title: "Alert markers",
    data: {
      series: [
        { name: "Alerts", points: [[10, 42], [30, 55], [50, 70]] },
      ],
    },
  },
};

export function createChartSpec(type: ChartType): ResolvedChart {
  if (isGalleryType(type)) return createGalleryChart(type);
  return JSON.parse(JSON.stringify(TEMPLATES[type])) as ResolvedChart;
}
