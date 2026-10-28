import { CHART_CATALOG } from "./catalog";
import { applyStandardChartOption } from "./options-standard";
import { applyGalleryOption } from "./gallery-options";
import { annotationGraphics } from "./annotations";
import { mapRegistrationId } from "./snapshot";
import { chartTheme } from "./themes";
import type {
  CategoryData, ChartAdvancedOptions, ChartRenderContext, EChartsOption,
  MapData, ResolvedChart,
} from "./types";

type GenericOption = Record<string, unknown>;

export function toEChartsOption(chart: ResolvedChart, context: ChartRenderContext): EChartsOption {
  const theme = chartTheme(context.theme);
  const opts = chart.options ?? {};
  const interactive = context.mode === "interactive";
  const format = makeValueFormatter(opts.currency, opts.decimals, opts.locale ?? context.locale);

  const option: GenericOption = {
    animation: false,
    aria: { enabled: true },
    color: opts.palette && opts.palette.length > 0 ? [...opts.palette] : [...theme.palette],
    backgroundColor: "transparent",
    textStyle: { color: theme.textColor, fontFamily: context.fontFamily },
  };

  if (chart.title) {
    option.title = { text: chart.title, left: "center", textStyle: { color: theme.textColor } };
  }

  const legend = buildLegend(chart, opts.legend);
  if (legend) option.legend = { ...legend, textStyle: { color: theme.textColor } };

  if (interactive) {
    option.tooltip = buildTooltip(chart, format, theme.tooltipBackground, theme.tooltipTextColor);
  }

  const info = CHART_CATALOG[chart.type];
  if (!applyGalleryOption(option, chart, context, toEChartsOption) && !applyStandardChartOption(option as GenericOption, chart, context)) {
    switch (chart.type) {
    case "bar": case "line": case "area":
      buildCategoryCartesian(option, chart, theme, format);
      break;
    case "pie": case "donut":
      buildPie(option, chart, opts.labels ?? false);
      break;
    case "scatter":
      buildScatter(option, chart, theme, format);
      break;
    case "radar":
      buildRadar(option, chart);
      break;
    case "heatmap":
      buildHeatmap(option, chart, theme);
      break;
    case "treemap":
      buildTreemap(option, chart, opts.labels ?? true);
      break;
    case "map":
      buildMap(option, chart, theme, interactive);
      break;
    }
  }

  if (interactive && opts.zoom === true && info.supportsZoom) {
    option.dataZoom = buildDataZoom(chart);
  }

  applyAdvanced(option, chart.advanced);
  if (chart.annotations?.length) option.graphic = annotationGraphics(chart.annotations, context);
  if (context.mode === "interactive" && chart.options?.brush) {
    option.brush = { toolbox: ["rect", "polygon", "keep", "clear"], xAxisIndex: "all", yAxisIndex: "all", brushLink: "all" };
  }
  if (context.mode === "interactive" && chart.options?.toolbox) {
    option.toolbox = { show: true, right: 15, feature: { restore: {}, saveAsImage: { type: "png", pixelRatio: 1 } } };
  }
  if (context.mode === "static" && chart.advanced?.dataZoom && info.supportsZoom) {
    option.dataZoom = [{ type: "inside", filterMode: "filter", ...chart.advanced.dataZoom }];
  }
  if (chart.options?.coordinate === "polar") {
    option.polar = {};
    option.angleAxis = option.xAxis;
    option.radiusAxis = option.yAxis;
    delete option.xAxis; delete option.yAxis; delete option.grid;
    for (const series of option.series as GenericOption[]) series.coordinateSystem = "polar";
  }
  return option as EChartsOption;
}


function makeValueFormatter(currency: string | undefined, decimals: number | undefined, locale: string) {
  if (currency === undefined && decimals === undefined) {
    return (value: unknown) => (value == null ? "" : String(value));
  }
  const intl = new Intl.NumberFormat(locale, {
    ...(currency !== undefined ? { style: "currency", currency } : { style: "decimal" }),
    ...(decimals !== undefined ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals } : {}),
  });
  return (value: unknown) => (value == null || typeof value !== "number" || !Number.isFinite(value) ? "" : intl.format(value));
}

function buildLegend(chart: ResolvedChart, mode: "bottom" | "right" | "none" | undefined): GenericOption | undefined {
  const position = mode ?? "bottom";
  if (position === "none") return { show: false };
  return position === "right"
    ? { show: true, orient: "vertical", right: 0, top: "middle" }
    : { show: true, orient: "horizontal", bottom: 0 };
}

function buildTooltip(chart: ResolvedChart, format: (v: unknown) => string, background: string, textColor: string): GenericOption {
  const tooltip: GenericOption = {
    renderMode: "richText",
    confine: true,
    backgroundColor: background,
    textStyle: { color: textColor },
  };
  switch (chart.type) {
    case "pie": case "donut": case "treemap": case "map":
      tooltip.trigger = "item";
      tooltip.valueFormatter = format;
      break;
    case "scatter":
      tooltip.trigger = "item";
      break;
    case "radar":
      tooltip.trigger = "item";
      break;
    case "heatmap":
      tooltip.trigger = "item";
      tooltip.valueFormatter = format;
      break;
    default:
      tooltip.trigger = "axis";
      tooltip.valueFormatter = format;
  }
  return tooltip;
}

function buildDataZoom(chart: ResolvedChart): GenericOption[] {
  const targetY = chart.type === "bar" && chart.options?.orientation === "horizontal";
  const axisKey = targetY ? "yAxisIndex" : "xAxisIndex";
  return [
    { type: "inside", [axisKey]: 0 },
    { type: "slider", [axisKey]: 0 },
  ];
}

function axisTitle(text: string | undefined): GenericOption | undefined {
  return text ? { name: text, nameLocation: "middle", nameGap: 30 } : undefined;
}

function cartesianGrid(hasTitle: boolean, bottom = 32): GenericOption {
  return { left: 12, right: 16, top: hasTitle ? 48 : 24, bottom, containLabel: true };
}

function applyAdvanced(option: GenericOption, advanced: ChartAdvancedOptions | undefined): void {
  if (!advanced) return;
  const grid = option.grid as GenericOption | undefined;
  if (advanced.grid && grid) {
    const g = advanced.grid;
    if (g.left !== undefined) grid.left = g.left;
    if (g.right !== undefined) grid.right = g.right;
    if (g.top !== undefined) grid.top = g.top;
    if (g.bottom !== undefined) grid.bottom = g.bottom;
    if (g.containLabel !== undefined) grid.containLabel = g.containLabel;
  }
  const applyAxis = (axis: GenericOption | undefined, patch: { min?: number; max?: number; inverse?: boolean } | undefined) => {
    if (!axis || !patch) return;
    if (patch.min !== undefined) axis.min = patch.min;
    if (patch.max !== undefined) axis.max = patch.max;
    if (patch.inverse !== undefined) axis.inverse = patch.inverse;
  };
  applyAxis(option.xAxis as GenericOption | undefined, advanced.xAxis);
  applyAxis(option.yAxis as GenericOption | undefined, advanced.yAxis);

  const legend = option.legend as GenericOption | undefined;
  if (advanced.legend && legend) {
    if (advanced.legend.show !== undefined) legend.show = advanced.legend.show;
    if (advanced.legend.orient !== undefined) legend.orient = advanced.legend.orient;
  }
  if (advanced.label) {
    const series = option.series;
    if (Array.isArray(series)) {
      for (const entry of series) {
        const s = entry as GenericOption;
        const label = { ...(s.label as GenericOption | undefined) };
        if (advanced.label.show !== undefined) label.show = advanced.label.show;
        if (advanced.label.position !== undefined) label.position = advanced.label.position;
        s.label = label;
      }
    }
  }
  const dataZoom = option.dataZoom as GenericOption[] | undefined;
  if (advanced.dataZoom && dataZoom) {
    for (const zoom of dataZoom) {
      if (advanced.dataZoom.start !== undefined) zoom.start = advanced.dataZoom.start;
      if (advanced.dataZoom.end !== undefined) zoom.end = advanced.dataZoom.end;
    }
  }
  const visualMap = option.visualMap as GenericOption | undefined;
  if (advanced.visualMap && visualMap) {
    if (advanced.visualMap.min !== undefined) visualMap.min = advanced.visualMap.min;
    if (advanced.visualMap.max !== undefined) visualMap.max = advanced.visualMap.max;
  }
}


function buildCategoryCartesian(
  option: GenericOption, chart: ResolvedChart & { data: CategoryData },
  theme: ReturnType<typeof chartTheme>, format: (v: unknown) => string,
): void {
  const opts = chart.options ?? {};
  const horizontal = chart.type === "bar" && opts.orientation === "horizontal";
  const categoryAxis: GenericOption = {
    type: "category",
    data: chart.data.categories,
    axisLine: { lineStyle: { color: theme.axisLineColor } },
    axisLabel: { color: theme.mutedTextColor },
  };
  const valueAxis: GenericOption = {
    type: "value",
    axisLabel: { color: theme.mutedTextColor, formatter: format },
    splitLine: { show: opts.grid ?? true, lineStyle: { color: theme.splitLineColor } },
  };
  const categoryTitle = axisTitle(horizontal ? opts.yTitle : opts.xTitle);
  const valueTitle = axisTitle(horizontal ? opts.xTitle : opts.yTitle);
  if (categoryTitle) Object.assign(categoryAxis, categoryTitle);
  if (valueTitle) Object.assign(valueAxis, valueTitle);

  option.xAxis = horizontal ? valueAxis : categoryAxis;
  option.yAxis = horizontal ? categoryAxis : valueAxis;
  option.grid = cartesianGrid(!!chart.title);

  option.series = chart.data.series.map((series) => ({
    type: "line" === chart.type || chart.type === "area" ? "line" : "bar",
    name: series.name,
    data: series.values,
    ...(chart.type === "area" ? { areaStyle: {} } : {}),
    ...(opts.stacked ? { stack: "total" } : {}),
    ...(opts.smooth !== undefined ? { smooth: opts.smooth } : {}),
    ...(opts.step !== undefined ? { step: opts.step } : {}),
    ...(opts.labels ? { label: { show: true } } : {}),
  }));
}

function buildPie(option: GenericOption, chart: ResolvedChart & { data: CategoryData }, showLabels: boolean): void {
  const series = chart.data.series[0];
  option.series = [{
    type: "pie",
    name: series.name,
    data: chart.data.categories
      .map((name, i) => ({ name, value: series.values[i] }))
      .filter((entry) => entry.value !== null),
    ...(chart.type === "donut" ? { radius: ["40%", "70%"] } : { radius: "70%" }),
    ...(chart.options?.rose !== undefined ? { roseType: chart.options.rose } : {}),
    label: { show: showLabels },
  }];
}

function buildScatter(
  option: GenericOption, chart: ResolvedChart,
  theme: ReturnType<typeof chartTheme>, format: (v: unknown) => string,
): void {
  if (chart.type !== "scatter") return;
  const opts = chart.options ?? {};
  const data = chart.data;
  option.xAxis = {
    type: "value", axisLabel: { color: theme.mutedTextColor, formatter: format },
    splitLine: { show: opts.grid ?? true, lineStyle: { color: theme.splitLineColor } },
    ...(axisTitle(opts.xTitle) ?? {}),
  };
  option.yAxis = {
    type: "value", axisLabel: { color: theme.mutedTextColor, formatter: format },
    splitLine: { show: opts.grid ?? true, lineStyle: { color: theme.splitLineColor } },
    ...(axisTitle(opts.yTitle) ?? {}),
  };
  option.grid = cartesianGrid(!!chart.title);
  option.series = data.series.map((series) => ({
    type: "scatter",
    name: series.name,
    data: series.points.map((p) => [...p]),
    ...(opts.symbol !== undefined ? { symbol: opts.symbol } : {}),
    ...(opts.labels ? { label: { show: true } } : {}),
  }));
}

function buildRadar(option: GenericOption, chart: ResolvedChart): void {
  if (chart.type !== "radar") return;
  option.radar = { indicator: chart.data.indicators.map((i) => ({ name: i.name, max: i.max })) };
  option.series = [{
    type: "radar",
    data: chart.data.series.map((series) => ({ name: series.name, value: series.values })),
  }];
}

function buildHeatmap(
  option: GenericOption, chart: ResolvedChart, theme: ReturnType<typeof chartTheme>,
): void {
  if (chart.type !== "heatmap") return;
  const data = chart.data;
  const axis = (categories: string[], title: string | undefined): GenericOption => ({
    type: "category",
    data: categories,
    axisLine: { lineStyle: { color: theme.axisLineColor } },
    axisLabel: { color: theme.mutedTextColor },
    splitArea: { show: true },
    ...(axisTitle(title) ?? {}),
  });
  const opts = chart.options ?? {};
  option.xAxis = axis(data.xCategories, opts.xTitle);
  option.yAxis = axis(data.yCategories, opts.yTitle);
  option.grid = cartesianGrid(!!chart.title, 60);
  const nums = data.values.map((v) => v[2]);
  option.visualMap = {
    type: "continuous",
    min: nums.length ? Math.min(...nums) : 0,
    max: nums.length ? Math.max(...nums) : 1,
    calculable: false,
    orient: "horizontal",
    left: "center",
    bottom: 0,
    textStyle: { color: theme.mutedTextColor },
  };
  option.series = [{
    type: "heatmap",
    name: chart.title ?? "heatmap",
    data: data.values.map((v) => [...v]),
    label: { show: opts.labels ?? false },
  }];
}

function buildTreemap(option: GenericOption, chart: ResolvedChart, showLabels: boolean): void {
  if (chart.type !== "treemap") return;
  option.series = [{
    type: "treemap",
    name: chart.title ?? "treemap",
    roam: false,
    breadcrumb: { show: false },
    data: chart.data.nodes,
    label: { show: showLabels },
  }];
}

function buildMap(
  option: GenericOption, chart: ResolvedChart,
  theme: ReturnType<typeof chartTheme>, interactive: boolean,
): void {
  if (chart.type !== "map") return;
  const data = chart.data as MapData;
  const nums = data.regions.map((r) => r.value).filter((v): v is number => typeof v === "number");
  option.visualMap = {
    type: "continuous",
    min: nums.length ? Math.min(...nums) : 0,
    max: nums.length ? Math.max(...nums) : 1,
    calculable: false,
    orient: "horizontal",
    left: "center",
    bottom: 0,
    textStyle: { color: theme.mutedTextColor },
  };
  option.series = [{
    type: "map",
    name: chart.title ?? "map",
    map: mapRegistrationId(data.geometry),
    roam: interactive,
    ...(data.nameProperty ? { nameProperty: data.nameProperty } : {}),
    data: data.regions.map((region) => ({ name: region.name, value: region.value })),
  }];
}
