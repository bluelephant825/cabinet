import { chartTheme } from "./themes";
import type { ChartRenderContext, GraphData, ResolvedChart } from "./types";

type GenericOption = Record<string, unknown>;

function axisTitle(text: string | undefined): GenericOption | undefined {
  return text ? { name: text, nameLocation: "middle", nameGap: 30 } : undefined;
}

function cartesianGrid(hasTitle: boolean, bottom = 32): GenericOption {
  return { left: 12, right: 16, top: hasTitle ? 48 : 24, bottom, containLabel: true };
}

function cartesianAxes(
  option: GenericOption, chart: ResolvedChart,
  theme: ReturnType<typeof chartTheme>, format: (v: unknown) => string,
): void {
  const opts = chart.options ?? {};
  const cat: GenericOption = {
    type: "category",
    axisLine: { lineStyle: { color: theme.axisLineColor } },
    axisLabel: { color: theme.mutedTextColor },
  };
  const val: GenericOption = {
    type: "value",
    axisLabel: { color: theme.mutedTextColor, formatter: format },
    splitLine: { show: opts.grid ?? true, lineStyle: { color: theme.splitLineColor } },
  };
  const catTitle = axisTitle(opts.xTitle);
  const valTitle = axisTitle(opts.yTitle);
  if (catTitle) Object.assign(cat, catTitle);
  if (valTitle) Object.assign(val, valTitle);
  option.xAxis = cat;
  option.yAxis = val;
  option.grid = cartesianGrid(!!chart.title);
}

function valueAxes(
  option: GenericOption, chart: ResolvedChart,
  theme: ReturnType<typeof chartTheme>, format: (v: unknown) => string,
): void {
  const opts = chart.options ?? {};
  const axis = (title: string | undefined): GenericOption => ({
    type: "value",
    axisLabel: { color: theme.mutedTextColor, formatter: format },
    splitLine: { show: opts.grid ?? true, lineStyle: { color: theme.splitLineColor } },
    ...(axisTitle(title) ?? {}),
  });
  option.xAxis = axis(opts.xTitle);
  option.yAxis = axis(opts.yTitle);
  option.grid = cartesianGrid(!!chart.title);
}

function makeValueFormatter(opts: { currency?: string; decimals?: number; locale?: string }, locale: string) {
  const currency = opts.currency;
  const decimals = opts.decimals;
  const loc = opts.locale ?? locale;
  if (currency === undefined && decimals === undefined) {
    return (value: unknown) => (value == null ? "" : String(value));
  }
  const intl = new Intl.NumberFormat(loc, {
    ...(currency !== undefined ? { style: "currency", currency } : { style: "decimal" }),
    ...(decimals !== undefined ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals } : {}),
  });
  return (value: unknown) =>
    value == null || typeof value !== "number" || !Number.isFinite(value) ? "" : intl.format(value);
}

function graphNodes(data: GraphData): Record<string, unknown>[] {
  return data.nodes.map((node) => ({
    id: node.id,
    name: node.name ?? node.id,
    ...(node.value !== undefined ? { value: node.value } : {}),
    ...(node.x !== undefined ? { x: node.x, y: node.y } : {}),
  }));
}

function graphLinks(data: GraphData): Record<string, unknown>[] {
  return data.links.map((link) => ({
    source: link.source,
    target: link.target,
    ...(link.value !== undefined ? { value: link.value } : {}),
  }));
}

function idLabelFormatter(data: GraphData) {
  const labels = new Map<string, string>();
  for (const node of data.nodes) labels.set(node.id, node.name ?? node.id);
  return (params: { name?: string; value?: unknown }) => {
    const name = params?.name;
    return name !== undefined && labels.has(name) ? (labels.get(name) as string) : (name ?? "");
  };
}

export function applyStandardChartOption(
  option: GenericOption,
  chart: ResolvedChart,
  context: ChartRenderContext,
): boolean {
  const theme = chartTheme(context.theme);
  const opts = chart.options ?? {};
  const interactive = context.mode === "interactive";
  const format = makeValueFormatter(
    { currency: opts.currency, decimals: opts.decimals, locale: opts.locale },
    context.locale,
  );

  switch (chart.type) {
    case "candlestick": {
      cartesianAxes(option, chart, theme, format);
      (option.xAxis as GenericOption).data = chart.data.categories;
      option.series = chart.data.series.map((series) => ({
        type: "candlestick",
        name: series.name,
        data: series.values.map((v) => [v.open, v.close, v.low, v.high]),
      }));
      return true;
    }
    case "boxplot": {
      cartesianAxes(option, chart, theme, format);
      (option.xAxis as GenericOption).data = chart.data.categories;
      const series: GenericOption[] = chart.data.series.map((series) => ({
        type: "boxplot",
        name: series.name,
        data: series.values.map((v) => [v.min, v.q1, v.median, v.q3, v.max]),
      }));
      for (const entry of chart.data.series) {
        if (entry.outliers?.length) {
          series.push({
            type: "scatter",
            name: `${entry.name} outliers`,
            data: entry.outliers.map(([index, value]) => [
              chart.data.categories[index] ?? index,
              value,
            ]),
          });
        }
      }
      option.series = series;
      return true;
    }
    case "graph": {
      option.series = [{
        type: "graph",
        layout: chart.options?.layout ?? "circular",
        roam: interactive,
        data: graphNodes(chart.data),
        links: graphLinks(chart.data),
        label: { show: opts.labels ?? true, color: theme.textColor },
      }];
      return true;
    }
    case "sankey": {
      const data = chart.data;
      option.series = [{
        type: "sankey",
        data: graphNodes(data).map((node) => ({ ...node, name: (node.id ?? node.name) as string })),
        links: graphLinks(data),
        label: { show: opts.labels ?? true, color: theme.textColor, formatter: idLabelFormatter(data) },
      }];
      return true;
    }
    case "chord": {
      const data = chart.data;
      option.series = [{
        type: "chord",
        data: graphNodes(data).map((node) => ({ ...node, name: (node.id ?? node.name) as string })),
        links: graphLinks(data),
        label: { show: opts.labels ?? true, color: theme.textColor, formatter: idLabelFormatter(data) },
      }];
      return true;
    }
    case "tree": {
      option.series = [{
        type: "tree",
        layout: chart.options?.treeLayout ?? "orthogonal",
        data: chart.data.nodes.map((node) => ({ ...node })),
        roam: interactive,
        label: { show: opts.labels ?? true, color: theme.textColor },
        expandAndCollapse: false,
      }];
      return true;
    }
    case "sunburst": {
      option.series = [{
        type: "sunburst",
        data: chart.data.nodes.map((node) => ({ ...node })),
        label: { show: opts.labels ?? true, color: theme.textColor },
      }];
      return true;
    }
    case "lines": {
      valueAxes(option, chart, theme, format);
      option.series = chart.data.paths.map((entry) => ({
        type: "lines",
        name: entry.name,
        coordinateSystem: "cartesian2d",
        polyline: true,
        effect: { show: false },
        data: [{ name: entry.name, coords: entry.points.map((p) => [...p]) }],
      }));
      return true;
    }
    case "parallel": {
      option.parallel = {};
      option.parallelAxis = chart.data.dimensions.map((dim, dimIndex) => ({
        dim: dimIndex,
        name: dim.name,
        type: dim.type,
        ...(dim.type === "category" ? { data: dim.categories } : {}),
        axisLabel: { color: theme.mutedTextColor },
      }));
      option.series = chart.data.series.map((series) => ({
        type: "parallel",
        name: series.name,
        data: series.rows.map((row) => [...row]),
      }));
      return true;
    }
    case "funnel": {
      const series = chart.data.series[0];
      const zipped = chart.data.categories
        .map((name, i) => ({ name, value: series?.values[i] ?? null }))
        .filter((entry) => entry.value !== null);
      option.series = [{
        type: "funnel",
        name: series?.name ?? "funnel",
        sort: "descending",
        data: zipped,
        label: { show: opts.labels ?? true },
      }];
      return true;
    }
    case "gauge": {
      const data = chart.data;
      const count = data.values.length;
      if (count === 1) {
        option.series = [{
          type: "gauge",
          name: data.values[0].name,
          min: data.min,
          max: data.max,
          center: ["50%", "60%"],
          radius: "75%",
          title: { show: true, offsetCenter: [0, "60%"], color: theme.textColor },
          detail: { show: true, color: theme.textColor, formatter: (v: number) => format(v) },
          data: [{ name: data.values[0].name, value: data.values[0].value }],
        }];
        return true;
      }
      const cols = Math.min(4, Math.ceil(Math.sqrt((count * context.width) / context.height)));
      const rows = Math.ceil(count / cols);
      const top = chart.title ? 48 : 16;
      const bottom = 32;
      const cellWidth = context.width / cols;
      const cellHeight = Math.max(1, (context.height - top - bottom) / rows);
      const fontSize = Math.max(8, Math.min(14, Math.min(cellWidth, cellHeight) * 0.12));
      option.series = data.values.map((entry, i) => ({
        type: "gauge",
        name: entry.name,
        min: data.min,
        max: data.max,
        center: [
          Math.round(cellWidth * ((i % cols) + 0.5)),
          Math.round(top + cellHeight * (Math.floor(i / cols) + 0.5)),
        ],
        radius: Math.round(0.36 * Math.min(cellWidth, cellHeight)),
        title: { show: true, offsetCenter: [0, "60%"], color: theme.textColor, fontSize },
        detail: { show: true, color: theme.textColor, fontSize, formatter: (v: number) => format(v) },
        data: [{ name: entry.name, value: entry.value }],
      }));
      return true;
    }
    case "pictorialBar": {
      cartesianAxes(option, chart, theme, format);
      (option.xAxis as GenericOption).data = chart.data.categories;
      option.series = chart.data.series.map((series) => ({
        type: "pictorialBar",
        name: series.name,
        symbol: chart.options?.symbol ?? "rect",
        symbolRepeat: true,
        data: series.values,
      }));
      return true;
    }
    case "themeRiver": {
      const dates = [...new Set(chart.data.values.map((v) => v.date))].sort();
      const themes = [...new Set(chart.data.values.map((v) => v.name))];
      const seen = new Map<string, number>();
      for (const v of chart.data.values) seen.set(`${v.date} ${v.name}`, v.value);
      const tuples: unknown[][] = [];
      for (const date of dates) {
        const epoch = Date.parse(`${date}T00:00:00Z`);
        for (const name of themes) {
          tuples.push([epoch, seen.get(`${date} ${name}`) ?? 0, name]);
        }
      }
      option.useUTC = true;
      option.singleAxis = {
        type: "time",
        bottom: "10%",
        axisLabel: { color: theme.mutedTextColor },
      };
      option.tooltip = interactive ? { trigger: "axis" } : undefined;
      option.series = [{
        type: "themeRiver",
        label: { show: opts.labels ?? false, color: theme.textColor },
        data: tuples,
      }];
      return true;
    }
    case "effectScatter": {
      valueAxes(option, chart, theme, format);
      option.series = chart.data.series.map((series) => ({
        type: "effectScatter",
        name: series.name,
        symbol: chart.options?.symbol ?? "circle",
        showEffectOn: "emphasis",
        rippleEffect: { number: interactive ? 3 : 0 },
        data: series.points.map((p) => [...p]),
      }));
      return true;
    }
    default:
      return false;
  }
}
