
export interface ChartTheme {
  palette: string[];
  textColor: string;
  mutedTextColor: string;
  axisLineColor: string;
  splitLineColor: string;
  background: string;
  tooltipBackground: string;
  tooltipTextColor: string;
}

const LIGHT_PALETTE = [
  "#4e79a7", "#f28e2b", "#e15759", "#76b7b2", "#59a14f",
  "#edc948", "#b07aa1", "#ff9da7", "#9c755f", "#bab0ac",
];

const DARK_PALETTE = [
  "#6f9ed8", "#f5a25c", "#ef7b7d", "#8ccdc8", "#7bbd73",
  "#f2d56b", "#c495b8", "#f5a8b3", "#b8937e", "#c9c2be",
];

export const CHART_THEMES: Record<"light" | "dark", ChartTheme> = {
  light: {
    palette: LIGHT_PALETTE,
    textColor: "#1f2937",
    mutedTextColor: "#4b5563",
    axisLineColor: "#9ca3af",
    splitLineColor: "#e5e7eb",
    background: "#ffffff",
    tooltipBackground: "#ffffff",
    tooltipTextColor: "#1f2937",
  },
  dark: {
    palette: DARK_PALETTE,
    textColor: "#e5e7eb",
    mutedTextColor: "#9ca3af",
    axisLineColor: "#4b5563",
    splitLineColor: "#374151",
    background: "#111827",
    tooltipBackground: "#1f2937",
    tooltipTextColor: "#e5e7eb",
  },
};

export function chartTheme(theme: "light" | "dark"): ChartTheme {
  return CHART_THEMES[theme];
}

export const CHART_STATIC_FONT_FAMILY = "Liberation Sans";

export const DEFAULT_CHART_WIDTH = 640;
export const DEFAULT_CHART_HEIGHT = 320;
