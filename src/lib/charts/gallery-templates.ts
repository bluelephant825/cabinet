import type { GalleryChart, GalleryData, GalleryType } from "./gallery-types";

const geometry = {
  type: "FeatureCollection",
  features: [{
    type: "Feature", properties: { name: "Region A" },
    geometry: { type: "Polygon", coordinates: [[[0, 0], [0, 5], [5, 5], [5, 0], [0, 0]]] },
  }],
};
const xyz = { series: [{ name: "Samples", points: [[0, 0, 1], [1, 0, 3], [0, 1, 2], [1, 1, 4]] as [number, number, number][] }] };
const geoPoints = { geometry, series: [{ name: "Sites", points: [[1, 1, 10], [3, 3, 20]] as [number, number, number][] }] };
const routes = { paths: [{ name: "Route", points: [[0, 0], [1, 2], [3, 1]] as [number, number][] }] };
const calendar = { values: [{ date: "2026-01-01", value: 3 }, { date: "2026-01-02", value: 8 }, { date: "2026-01-03", value: 5 }] };
const category = { categories: ["A", "B", "C"], series: [{ name: "Values", values: [10, 20, 15] }] };

const DATA: GalleryData = {
  calendarHeatmap: calendar, calendarScatter: calendar,
  matrix: { xCategories: ["A", "B"], yCategories: ["X", "Y"], values: [[0, 0, 2], [1, 0, 5], [0, 1, 8], [1, 1, 3]] },
  range: { categories: ["Build", "Test"], values: [
    { name: "Build", category: "Build", start: 1, end: 5 }, { name: "Test", category: "Test", start: 4, end: 7 },
  ] },
  errorBar: { categories: ["A", "B"], values: [
    { name: "A", category: "A", value: 10, low: 8, high: 13 }, { name: "B", category: "B", value: 15, low: 12, high: 19 },
  ] },
  violin: { series: [{ name: "A", samples: [1, 2, 2, 3, 3, 4, 6] }, { name: "B", samples: [2, 3, 4, 4, 5, 5, 7] }] },
  waterfall: { categories: ["Start", "Gain", "Cost", "Recovery"], series: [{ name: "Change", values: [20, 8, -5, 10] }] },
  composite: { layout: "overlay", panels: [
    { id: "volume", type: "bar", data: category },
    { id: "trend", type: "line", data: { ...category, series: [{ name: "Trend", values: [12, 18, 17] }] } },
  ] },
  geoScatter: geoPoints,
  geoLines: { geometry, ...routes },
  bubble: xyz,
  bar3D: xyz, scatter3D: xyz, line3D: xyz,
  surface: { x: [-1, 0, 1], y: [-1, 0, 1], values: [[2, 1, 2], [1, 0, 1], [2, 1, 2]] },
  map3D: { geometry, regions: [{ name: "Region A", value: 20 }] },
  globe: { points: [{ name: "Site", longitude: 45, latitude: 20, altitude: 8, value: 10 }] },
  lines3D: { paths: [{ name: "Route", points: [[0, 0, 10], [45, 30, 10], [90, 0, 10]] }] },
  scatterGL: { series: [{ name: "Samples", points: [[0, 0], [1, 2], [2, 1]] }] },
  linesGL: routes,
  flowGL: { vectors: [[0, 0, 1, 0.5], [1, 0, 0.5, 1], [0, 1, 1, -0.5], [1, 1, -0.5, 1]] },
  graphGL: { nodes: [{ id: "a", x: 0, y: 0 }, { id: "b", x: 1, y: 2 }, { id: "c", x: 2, y: 0 }],
    links: [{ source: "a", target: "b", value: 1 }, { source: "b", target: "c", value: 2 }] },
};

export function createGalleryChart(type: GalleryType): GalleryChart {
  return JSON.parse(JSON.stringify({
    version: 1, type, data: DATA[type],
    ...(type === "globe" || type === "lines3D" ? { options: { camera: { distance: 150 } } } : {}),
  })) as GalleryChart;
}
