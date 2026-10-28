import type { CustomSeriesRenderItem } from "echarts";

import { isGalleryType, type GalleryChart, type ViolinData } from "./gallery-types";
import { mapRegistrationId } from "./snapshot";
import { chartTheme } from "./themes";
import type { ChartRenderContext, EChartsOption, ResolvedChart } from "./types";

type Option = Record<string, unknown>;
type Converter = (chart: ResolvedChart, context: ChartRenderContext) => EChartsOption;

function violinBins(data: ViolinData) {
  return data.series.map((series) => {
    const low = Math.min(...series.samples), high = Math.max(...series.samples);
    const span = high - low || Math.max(1, Math.abs(low) * 0.02);
    const min = low === high ? low - span / 2 : low;
    const bins = Array.from({ length: 24 }, () => 0);
    for (const sample of series.samples) bins[Math.min(23, Math.floor((sample - min) / span * 24))] += 1;
    const smoothed = bins.map((v, i) => ((bins[i - 1] ?? 0) + 2 * v + (bins[i + 1] ?? 0)) / 4);
    const max = Math.max(...smoothed, 1);
    return { min, max: min + span, points: smoothed.map((v, i) => [min + (i + 0.5) * span / 24, v / max]) };
  });
}

function customSeries(chart: Extract<GalleryChart, { type: "range" | "errorBar" | "violin" }>, color: string): Option {
  const density = chart.type === "violin" ? violinBins(chart.data) : [];
  const renderItem: CustomSeriesRenderItem = (_params, api) => {
    const index = Number(api.value(0));
    const p = (value: number) => api.coord(chart.type === "range" ? [value, index] : [index, value]) as number[];
    const a = p(Number(api.value(1))), b = p(Number(api.value(2)));
    const size = api.size?.(chart.type === "range" ? [0, 1] : [1, 0]) as number[] | undefined;
    const width = Math.max(2, Math.abs(size?.[chart.type === "range" ? 1 : 0] ?? 20) * 0.6);
    if (chart.type === "range") return {
      type: "rect", shape: { x: a[0], y: a[1] - width / 2, width: Math.max(1, b[0] - a[0]), height: width },
      style: { fill: color },
    };
    if (chart.type === "errorBar") {
      const middle = p(Number(api.value(3)));
      return { type: "group", children: [
        { type: "line", shape: { x1: a[0], y1: a[1], x2: b[0], y2: b[1] }, style: { stroke: color, lineWidth: 2 } },
        ...[a, b].map((point) => ({
          type: "line" as const,
          shape: { x1: point[0] - Math.min(width, 20) / 2, y1: point[1], x2: point[0] + Math.min(width, 20) / 2, y2: point[1] },
          style: { stroke: color, lineWidth: 2 },
        })),
        { type: "circle", shape: { cx: middle[0], cy: middle[1], r: 4 }, style: { fill: color } },
      ] };
    }
    const bins = density[index];
    const left = bins.points.map(([value, ratio]) => {
      const point = p(value);
      return [point[0] - ratio * width / 2, point[1]];
    });
    const right = bins.points.map(([value, ratio]) => {
      const point = p(value);
      return [point[0] + ratio * width / 2, point[1]];
    }).reverse();
    return { type: "polygon", shape: { points: [...left, ...right] }, style: { fill: color, opacity: 0.8 } };
  };
  if (chart.type === "violin") return {
    type: "custom", renderItem, encode: { x: 0, y: [1, 2] },
    data: density.map((entry, i) => [i, entry.min, entry.max]),
  };
  return {
    type: "custom", renderItem,
    encode: chart.type === "range" ? { x: [1, 2], y: 0 } : { x: 0, y: [1, 2, 3] },
    data: chart.data.values.map((value) => chart.type === "range" && "start" in value
      ? [chart.data.categories.indexOf(value.category), value.start, value.end]
      : [chart.data.categories.indexOf(value.category), "low" in value ? value.low : 0, "high" in value ? value.high : 0, "value" in value ? value.value : 0]),
  };
}

export function applyGalleryOption(option: Option, chart: ResolvedChart, context: ChartRenderContext, convert: Converter): boolean {
  if (!isGalleryType(chart.type)) return false;
  const current = chart as GalleryChart;
  const theme = chartTheme(context.theme);
  const colors = current.options?.palette ?? theme.palette;
  const axis = { type: "value", axisLabel: { color: theme.mutedTextColor }, splitLine: { lineStyle: { color: theme.splitLineColor } } };
  const color = colors[0];
  const width = current.options?.lineWidth ?? 1;
  option.grid = { left: 45, right: 25, top: chart.title ? 50 : 25, bottom: 50, containLabel: true };
  option.xAxis = { ...axis }; option.yAxis = { ...axis };
  const viewControl = { autoRotate: false, ...(current.options?.camera ?? {}), animation: false };
  const globe = (focus?: number[]) => {
    delete option.xAxis; delete option.yAxis; delete option.grid;
    const hasView = current.options?.camera?.alpha !== undefined || current.options?.camera?.beta !== undefined;
    option.globe = { shading: "color", baseColor: context.theme === "dark" ? "#374151" : "#d1d5db",
      viewControl: focus && !hasView ? { ...viewControl, alpha: focus[1], beta: focus[0] + 90 } : viewControl, globeRadius: 100,
      postEffect: { enable: false }, temporalSuperSampling: { enable: false } };
  };
  switch (current.type) {
    case "calendarHeatmap": case "calendarScatter": {
      const dates = current.data.values.map((v) => v.date).sort();
      delete option.xAxis; delete option.yAxis; delete option.grid; delete option.legend;
      option.useUTC = true;
      option.calendar = {
        range: [dates[0], dates[dates.length - 1]], top: chart.title ? 65 : 40, left: 45, right: 25, bottom: 65,
        cellSize: ["auto", "auto"], yearLabel: { show: false }, dayLabel: { color: theme.textColor }, monthLabel: { color: theme.textColor },
        itemStyle: { color: theme.tooltipBackground, borderColor: theme.axisLineColor },
      };
      const values = current.data.values.map((v) => v.value);
      option.visualMap = { min: Math.min(...values), max: Math.max(...values, 1), orient: "horizontal", left: "center", bottom: 12, textStyle: { color: theme.textColor }, inRange: { color: [theme.tooltipBackground, color] } };
      option.series = [{ type: current.type === "calendarHeatmap" ? "heatmap" : "scatter", coordinateSystem: "calendar", symbolSize: 15, data: current.data.values.map((v) => [v.date, v.value]) }];
      return true;
    }
    case "matrix": {
      delete option.xAxis; delete option.yAxis; delete option.grid;
      const values = current.data.values.map((v) => v[2]);
      option.matrix = {
        x: { data: current.data.xCategories, levelSize: 30 },
        y: { data: current.data.yCategories, levelSize: 50 },
        top: chart.title ? 50 : 20, bottom: 70, left: 20, right: 20,
        body: { itemStyle: { borderColor: theme.axisLineColor } },
      };
      option.visualMap = { min: Math.min(...values), max: Math.max(...values, 1), bottom: 0, orient: "horizontal", left: "center", textStyle: { color: theme.textColor }, inRange: { color: [theme.tooltipBackground, color] } };
      option.series = [{ type: "heatmap", coordinateSystem: "matrix", data: current.data.values.map((v) => [...v]) }];
      return true;
    }
    case "range": case "errorBar": case "violin": {
      const categories = current.type === "violin" ? current.data.series.map((s) => s.name) : current.data.categories;
      const category = { type: "category", data: categories, axisLabel: { color: theme.textColor } };
      option[current.type === "range" ? "yAxis" : "xAxis"] = category;
      option.series = [customSeries(current, color)];
      return true;
    }
    case "waterfall": {
      let total = 0;
      const data: { value: number[]; itemStyle: { color: string } }[] = [];
      for (const value of current.data.series[0].values) {
        const amount = value ?? 0, next = total + amount;
        data.push({ value: [data.length, Math.min(total, next), Math.max(total, next)], itemStyle: { color: colors[amount >= 0 ? 0 : Math.min(1, colors.length - 1)] } });
        total = next;
      }
      option.xAxis = { type: "category", data: current.data.categories, axisLabel: { color: theme.textColor } };
      const renderItem: CustomSeriesRenderItem = (_params, api) => {
        const a = api.coord([api.value(0), api.value(1)]) as number[];
        const b = api.coord([api.value(0), api.value(2)]) as number[];
        const size = api.size?.([1, 0]) as number[];
        const width = Math.abs(size[0]) * 0.6;
        return { type: "rect", shape: { x: a[0] - width / 2, y: b[1], width, height: Math.max(1, a[1] - b[1]) },
          style: { fill: api.visual("color") as string } };
      };
      option.series = [{ type: "custom", name: current.data.series[0].name, renderItem, encode: { x: 0, y: [1, 2] }, data }];
      return true;
    }
    case "composite": {
      const overlay = current.data.layout === "overlay";
      const count = overlay ? 1 : current.data.panels.length;
      const columns = Math.ceil(Math.sqrt(count)), rows = Math.ceil(count / columns);
      const grid: Option[] = [], xAxis: Option[] = [], yAxis: Option[] = [], series: Option[] = [];
      const visualMaps: Option[] = [];
      current.data.panels.forEach((panel, i) => {
        const index = overlay ? 0 : i;
        const child = convert({ version: 1, type: panel.type, data: panel.data } as ResolvedChart, context) as Option;
        if (child.visualMap) {
          visualMaps.push({ ...child.visualMap as Option, seriesIndex: (child.series as Option[]).map((_s, j) => series.length + j), show: true, orient: "horizontal", bottom: 0, left: `${index * 100 / count}%`, itemWidth: 10, itemHeight: 50 });
        }
        if (!overlay || i === 0) {
          grid.push({ left: `${(index % columns) * 100 / columns + 5}%`, top: `${Math.floor(index / columns) * 85 / rows + 10}%`, width: `${85 / columns}%`, height: `${65 / rows}%`, containLabel: true });
          xAxis.push({ ...child.xAxis as Option, gridIndex: index });
          yAxis.push({ ...child.yAxis as Option, gridIndex: index });
        }
        for (const entry of child.series as Option[]) {
          series.push({ ...entry, name: `${panel.id}: ${entry.name ?? panel.type}`, xAxisIndex: index, yAxisIndex: index });
        }
      });
      option.grid = grid; option.xAxis = xAxis; option.yAxis = yAxis; option.series = series;
      if (visualMaps.length) option.visualMap = visualMaps;
      return true;
    }
    case "geoScatter": case "geoLines": {
      delete option.xAxis; delete option.yAxis; delete option.grid;
      option.geo = { map: mapRegistrationId(current.data.geometry), roam: context.mode === "interactive", nameProperty: current.data.nameProperty,
        itemStyle: { areaColor: theme.tooltipBackground, borderColor: theme.axisLineColor } };
      option.series = current.type === "geoScatter"
        ? current.data.series.map((s) => ({ type: "scatter", coordinateSystem: "geo", name: s.name, symbolSize: 15, data: s.points }))
        : current.data.paths.map((p) => ({ type: "lines", coordinateSystem: "geo", polyline: true, name: p.name, data: [{ coords: p.points }], lineStyle: { color, width: 2, opacity: 1 } }));
      return true;
    }
    case "bubble":
      option.series = current.data.series.map((s) => ({ type: "scatter", name: s.name, data: s.points,
        symbolSize: (value: number[]) => Math.max(4, Math.min(64, Math.sqrt(value[2]) * 4)) }));
      return true;
    case "bar3D": case "scatter3D": case "line3D":
      delete option.xAxis; delete option.yAxis;
      option.xAxis3D = { type: "value" }; option.yAxis3D = { type: "value" }; option.zAxis3D = { type: "value" };
      option.grid3D = { viewControl, postEffect: { enable: false }, temporalSuperSampling: { enable: false } };
      option.series = current.data.series.map((s) => ({
        type: current.type, name: s.name, data: s.points, shading: "color", symbolSize: 15,
        itemStyle: { color }, lineStyle: { color, width },
      }));
      return true;
    case "surface":
      delete option.xAxis; delete option.yAxis;
      option.xAxis3D = { type: "value" }; option.yAxis3D = { type: "value" }; option.zAxis3D = { type: "value" };
      option.grid3D = { viewControl, postEffect: { enable: false }, temporalSuperSampling: { enable: false } };
      option.series = [{ type: "surface", shading: "color", itemStyle: { color }, wireframe: { show: true },
        dataShape: [current.data.y.length, current.data.x.length],
        data: current.data.y.flatMap((y, row) => current.data.x.map((x, column) => [x, y, current.data.values[row][column]])) }];
      return true;
    case "map3D":
      delete option.xAxis; delete option.yAxis;
      option.series = [{ type: "map3D", map: mapRegistrationId(current.data.geometry), nameProperty: current.data.nameProperty,
        shading: "color", itemStyle: { color }, viewControl, postEffect: { enable: false }, temporalSuperSampling: { enable: false },
        data: current.data.regions.map((r) => ({ name: r.name, value: r.value, height: Math.max(0, r.value ?? 0) })) }];
      return true;
    case "globe":
      globe([current.data.points[0].longitude, current.data.points[0].latitude]);
      if (current.data.texture && "dataUrl" in current.data.texture) (option.globe as Option).baseTexture = current.data.texture.dataUrl;
      option.series = [{ type: "scatter3D", coordinateSystem: "globe", symbolSize: 12, itemStyle: { color },
        data: current.data.points.map((p) => ({ name: p.name, value: [p.longitude, p.latitude, p.altitude, p.value] })) }];
      return true;
    case "lines3D":
      globe(current.data.paths[0].points[Math.floor(current.data.paths[0].points.length / 2)]);
      option.series = [{ type: "lines3D", coordinateSystem: "globe", effect: { show: false }, lineStyle: { color, width: Math.max(2, width), opacity: 1 },
        data: current.data.paths.map((p) => ({ name: p.name, coords: p.points })) }];
      return true;
    case "scatterGL":
      option.series = current.data.series.map((s) => ({ type: "scatterGL", name: s.name, data: s.points, symbolSize: 15, itemStyle: { color }, progressive: 0 }));
      return true;
    case "linesGL":
      option.series = current.data.paths.map((p) => ({ type: "linesGL", coordinateSystem: "cartesian2d", polyline: true, name: p.name, data: [{ coords: p.points }], progressive: 0, lineStyle: { width: 1, color, opacity: 1 } }));
      return true;
    case "flowGL":
      option.series = context.mode === "static"
        ? [{ type: "linesGL", coordinateSystem: "cartesian2d", polyline: true, progressive: 0, lineStyle: { width: 1, color, opacity: 1 },
          data: current.data.vectors.map(([x, y, u, v]) => ({ coords: [[x, y], [x + u, y + v]] })) }]
        : [{ type: "flowGL", coordinateSystem: "cartesian2d", data: current.data.vectors, itemStyle: { color }, particleDensity: 16 }];
      return true;
    case "graphGL":
      delete option.xAxis; delete option.yAxis; delete option.grid;
      option.series = [{ type: "graphGL", layout: "none", symbolSize: 18, itemStyle: { color }, lineStyle: { color, width: 1, opacity: 1 },
        data: current.data.nodes.map((n) => ({ ...n, name: n.name ?? n.id })), edges: current.data.links.map((l) => ({ ...l })) }];
      return true;
  }
}
