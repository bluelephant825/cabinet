import { CHART_CATALOG, CHART_GROUPS, CHART_TYPES } from "./catalog";
import { CHART_PRESETS } from "./editor-model";
import { createChartSpec } from "./templates";

export function chartCatalogManifest() {
  return {
    version: 1,
    engines: { standard: "echarts@6.1.0", webgl: "echarts-gl@2.1.0" },
    schema: "/api/documents/charts/schema",
    groups: CHART_GROUPS,
    families: CHART_TYPES.map((type) => ({
      ...CHART_CATALOG[type],
      dataSources: {
        naturalJson: true,
        table: ["bar", "line", "area", "pie", "donut", "scatter", "radar", "heatmap", "treemap", "map",
          "candlestick", "boxplot", "graph", "lines", "tree", "sunburst", "parallel", "sankey", "chord",
          "funnel", "gauge", "pictorialBar", "themeRiver", "effectScatter", "matrix", "waterfall", "map3D", "scatterGL", "linesGL"].includes(type),
      },
      example: createChartSpec(type),
      presets: CHART_PRESETS.filter((preset) => preset.type === type),
    })),
    constraints: {
      custom: "Cabinet-owned presets only; no author JavaScript or raw ECharts options.",
      webgl: "PNG snapshots require daemon-owned Chromium/WebGL. SVG and GLB are not supported.",
      linesGL: "One-pixel lines only.",
      flowGL: "Interactive particles; static exports show frozen vector segments.",
      graphGL: "Explicit saved node coordinates; no nondeterministic force simulation.",
      resources: "Room-scoped local GeoJSON and PNG/JPEG textures; no hosted basemaps or network textures.",
    },
  };
}
