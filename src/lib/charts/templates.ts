import type { ChartType, ResolvedChart } from "./types";

const TEMPLATES: Record<ChartType, ResolvedChart> = {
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
};

export function createChartSpec(type: ChartType): ResolvedChart {
  return JSON.parse(JSON.stringify(TEMPLATES[type])) as ResolvedChart;
}
