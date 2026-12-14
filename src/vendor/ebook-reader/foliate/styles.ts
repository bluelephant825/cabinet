import type {
  FontFamilyOption,
  HighlightColor,
  ReaderAppearanceSettings,
  ReaderTheme,
} from "../types";

export const HIGHLIGHT_COLORS: Record<
  HighlightColor,
  { fill: string; swatch: string; accent: string; label: string }
> = {
  yellow: {
    fill: "rgba(250, 204, 21, 0.36)",
    swatch: "#facc15",
    accent: "#eab308",
    label: "Yellow",
  },
  green: {
    fill: "rgba(74, 222, 128, 0.34)",
    swatch: "#4ade80",
    accent: "#22c55e",
    label: "Green",
  },
  blue: {
    fill: "rgba(96, 165, 250, 0.34)",
    swatch: "#60a5fa",
    accent: "#3b82f6",
    label: "Blue",
  },
  red: {
    fill: "rgba(248, 113, 113, 0.34)",
    swatch: "#f87171",
    accent: "#ef4444",
    label: "Red",
  },
  orange: {
    fill: "rgba(251, 146, 60, 0.34)",
    swatch: "#fb923c",
    accent: "#f97316",
    label: "Orange",
  },
  purple: {
    fill: "rgba(192, 132, 252, 0.34)",
    swatch: "#c084fc",
    accent: "#a855f7",
    label: "Purple",
  },
};

export const HIGHLIGHT_COLOR_LIST: HighlightColor[] = [
  "yellow",
  "green",
  "blue",
  "red",
  "orange",
  "purple",
];

export function resolveHighlightFill(color?: string | null): string {
  if (color && color in HIGHLIGHT_COLORS) {
    return HIGHLIGHT_COLORS[color as HighlightColor].fill;
  }
  return HIGHLIGHT_COLORS.yellow.fill;
}

export function resolveHighlightAccent(color?: string | null): string {
  if (color && color in HIGHLIGHT_COLORS) {
    return HIGHLIGHT_COLORS[color as HighlightColor].accent;
  }
  return HIGHLIGHT_COLORS.yellow.accent;
}

export const READER_THEME_PALETTES: Record<
  ReaderTheme,
  { bg: string; fg: string; muted: string; link: string; selection: string; border: string }
> = {
  light: {
    bg: "#ffffff",
    fg: "#1c1917",
    muted: "#78716c",
    link: "#2563eb",
    selection: "rgba(59, 130, 246, 0.22)",
    border: "rgba(0, 0, 0, 0.08)",
  },
  sepia: {
    bg: "#f6efe0",
    fg: "#3b2f23",
    muted: "#7c6a56",
    link: "#9a5b13",
    selection: "rgba(180, 118, 36, 0.24)",
    border: "rgba(59, 47, 35, 0.12)",
  },
  dark: {
    bg: "#141416",
    fg: "#e7e5e4",
    muted: "#a8a29e",
    link: "#93c5fd",
    selection: "rgba(147, 197, 253, 0.24)",
    border: "rgba(255, 255, 255, 0.08)",
  },
};

const FONT_STACKS: Record<FontFamilyOption, string | null> = {
  original: null,
  serif: "'Iowan Old Style', 'Georgia', 'Charter', 'Times New Roman', serif",
  sans: "-apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', sans-serif",
  mono: "'JetBrains Mono', 'SFMono-Regular', ui-monospace, monospace",
};

export function buildReaderCss(settings: ReaderAppearanceSettings): string {
  const palette = READER_THEME_PALETTES[settings.theme];
  const fontRule = FONT_STACKS[settings.fontFamily]
    ? `font-family: ${FONT_STACKS[settings.fontFamily]} !important;`
    : "";

  return `
    @namespace epub "http://www.idpf.org/2007/ops";
    html, body {
      background: ${palette.bg} !important;
      color: ${palette.fg} !important;
      font-size: ${settings.fontSize}px !important;
      line-height: ${settings.lineHeight} !important;
      ${fontRule}
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
    }
    p, li, blockquote, dd, dt, div {
      line-height: ${settings.lineHeight} !important;
      text-align: ${settings.textAlign};
      ${fontRule}
    }
    a:any-link {
      color: ${palette.link} !important;
    }
    img, svg, video {
      max-width: 100% !important;
      height: auto;
    }
    ::selection {
      background: ${palette.selection};
    }
  `;
}

export function applyRendererLayout(
  renderer: { setAttribute(name: string, value: string): void },
  settings: ReaderAppearanceSettings,
  viewportWidth: number
): void {
  const isCompact = viewportWidth < 768;
  renderer.setAttribute("flow", settings.flow === "scroll" ? "scrolled" : "paginated");
  renderer.setAttribute(
    "max-column-count",
    settings.layout === "double" && !isCompact && settings.flow === "paged" ? "2" : "1"
  );
  renderer.setAttribute("gap", isCompact ? "4%" : "6%");
  renderer.setAttribute("margin", isCompact ? "36px" : "60px");
  renderer.setAttribute(
    "max-inline-size",
    `${Math.max(540, Math.round(settings.fontSize * 38))}px`
  );
  renderer.setAttribute("max-block-size", "900px");
}
