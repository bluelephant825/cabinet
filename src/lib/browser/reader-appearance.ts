/**
 * Appearance settings, curated fonts, and CSS generation for Chromium's
 * built-in Reader View (`chrome-distiller://`).
 */

export type ReaderThemeId = "light" | "sepia" | "dark";

export interface ReaderAppearance {
  theme: ReaderThemeId;
  /** Paragraph column width in px (460–1100, default 680). */
  widthPx: number;
  /** Base root font size in px (12–30, default 17). */
  fontSizePx: number;
  /** Curated preset (`preset:<id>`) or locally installed font (`local:<Family Name>`). */
  fontId: string;
}

export interface ReaderStylePayload {
  theme: ReaderThemeId;
  widthPx: number;
  fontSizePx: number;
  fontFamily: string;
}

export interface ReaderThemeSpec {
  id: ReaderThemeId;
  label: string;
  bg: string;
  text: string;
  link: string;
  visitedLink: string;
  codeBg: string;
  codeBorder: string;
  tableStripe: string;
  tableBorder: string;
  swatchBg: string;
  swatchBorder: string;
}

export interface ReaderFontPreset {
  id: string;
  label: string;
  category: "serif" | "sans" | "mono";
  css: string;
  /** Primary family name used to avoid duplicating the preset in the local Mac list. */
  matchFamily?: string;
}

export const READER_APPEARANCE_STORAGE_KEY = "cabinet.browser.reader-appearance";

export const READER_WIDTH_BOUNDS = {
  min: 460,
  max: 1100,
  step: 20,
  defaultWidth: 680,
} as const;

export const READER_FONT_SIZE_BOUNDS = {
  min: 12,
  max: 30,
  step: 1,
  defaultSize: 17,
} as const;

export const READER_THEMES: readonly ReaderThemeSpec[] = [
  {
    id: "light",
    label: "Light",
    bg: "#ffffff",
    text: "#202124",
    link: "#1a73e8",
    visitedLink: "#7627bb",
    codeBg: "#f1f3f4",
    codeBorder: "#dadce0",
    tableStripe: "#f5f5f5",
    tableBorder: "#dadce0",
    swatchBg: "#ffffff",
    swatchBorder: "#d4d4d8",
  },
  {
    id: "sepia",
    label: "Sepia",
    bg: "#f8f1e3",
    text: "#3b2f24",
    link: "#1a5fb4",
    visitedLink: "#6b3fa0",
    codeBg: "#efe5d1",
    codeBorder: "rgba(59, 47, 36, 0.22)",
    tableStripe: "#efe5d1",
    tableBorder: "rgba(59, 47, 36, 0.28)",
    swatchBg: "#f8f1e3",
    swatchBorder: "#d6c7ae",
  },
  {
    id: "dark",
    label: "Dark grey",
    bg: "#2f3237",
    text: "#e6e8ec",
    link: "#8ab4f8",
    visitedLink: "#c58af9",
    codeBg: "#25282c",
    codeBorder: "rgba(255, 255, 255, 0.16)",
    tableStripe: "#383c42",
    tableBorder: "#525760",
    swatchBg: "#2f3237",
    swatchBorder: "#525760",
  },
] as const;

export const READER_CURATED_FONTS: readonly ReaderFontPreset[] = [
  {
    id: "preset:charter",
    label: "Charter",
    category: "serif",
    css: '"Charter", "Bitstream Charter", Georgia, serif',
    matchFamily: "Charter",
  },
  {
    id: "preset:iowan",
    label: "Iowan Old Style",
    category: "serif",
    css: '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif',
    matchFamily: "Iowan Old Style",
  },
  {
    id: "preset:new-york",
    label: "New York",
    category: "serif",
    css: 'ui-serif, "New York", Georgia, serif',
    matchFamily: "New York",
  },
  {
    id: "preset:georgia",
    label: "Georgia",
    category: "serif",
    css: 'Georgia, Cambria, "Times New Roman", serif',
    matchFamily: "Georgia",
  },
  {
    id: "preset:palatino",
    label: "Palatino",
    category: "serif",
    css: 'Palatino, "Palatino Linotype", "Book Antiqua", serif',
    matchFamily: "Palatino",
  },
  {
    id: "preset:baskerville",
    label: "Baskerville",
    category: "serif",
    css: 'Baskerville, "Baskerville Old Face", Georgia, serif',
    matchFamily: "Baskerville",
  },
  {
    id: "preset:system-sans",
    label: "SF Pro / System Sans",
    category: "sans",
    css: '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif',
  },
  {
    id: "preset:avenir-next",
    label: "Avenir Next",
    category: "sans",
    css: '"Avenir Next", Avenir, "Helvetica Neue", sans-serif',
    matchFamily: "Avenir Next",
  },
  {
    id: "preset:helvetica-neue",
    label: "Helvetica Neue",
    category: "sans",
    css: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    matchFamily: "Helvetica Neue",
  },
  {
    id: "preset:verdana",
    label: "Verdana",
    category: "sans",
    css: 'Verdana, Geneva, sans-serif',
    matchFamily: "Verdana",
  },
  {
    id: "preset:lexend",
    label: "Lexend",
    category: "sans",
    css: '"Lexend", -apple-system, sans-serif',
    matchFamily: "Lexend",
  },
  {
    id: "preset:sf-mono",
    label: "SF Mono / Monospace",
    category: "mono",
    css: 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace',
    matchFamily: "SF Mono",
  },
] as const;

export const DEFAULT_READER_APPEARANCE: ReaderAppearance = {
  theme: "sepia",
  widthPx: READER_WIDTH_BOUNDS.defaultWidth,
  fontSizePx: READER_FONT_SIZE_BOUNDS.defaultSize,
  fontId: "preset:charter",
};

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function isReaderThemeId(value: unknown): value is ReaderThemeId {
  return value === "light" || value === "sepia" || value === "dark";
}

/**
 * Strips characters that could break out of a quoted CSS font family string.
 * Returns null if the resulting family name is empty.
 */
export function sanitizeLocalFontName(raw: string): string | null {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f"'\\;{}<>`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  if (!cleaned || cleaned.startsWith(".")) return null;
  if (/url\s*\(|expression\s*\(|@import/i.test(cleaned)) return null;
  return cleaned;
}

/**
 * Validates and sanitizes an incoming CSS font-family stack for server-side
 * Reader View CSS generation.
 */
export function sanitizeFontFamilyStack(raw: unknown): string {
  if (typeof raw !== "string") return READER_CURATED_FONTS[0].css;
  const trimmed = raw.trim().slice(0, 240);
  if (!trimmed) return READER_CURATED_FONTS[0].css;
  if (/[;{}<>\\`\u0000-\u001f\u007f]|\/\*|\*\/|url\s*\(|expression\s*\(|@/i.test(trimmed)) {
    return READER_CURATED_FONTS[0].css;
  }
  const parts = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return READER_CURATED_FONTS[0].css;
  const sanitizedParts: string[] = [];
  for (const part of parts.slice(0, 8)) {
    const unquoted = part.replace(/^["']|["']$/g, "").trim();
    if (!unquoted || /["']/.test(unquoted)) continue;
    const isGeneric = /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif|ui-monospace|-apple-system|BlinkMacSystemFont)$/.test(
      unquoted
    );
    if (isGeneric) {
      sanitizedParts.push(unquoted);
    } else {
      const safe = sanitizeLocalFontName(unquoted);
      if (safe) sanitizedParts.push(`"${safe}"`);
    }
  }
  return sanitizedParts.length > 0 ? sanitizedParts.join(", ") : READER_CURATED_FONTS[0].css;
}

export function makeLocalFontId(family: string): string | null {
  const safe = sanitizeLocalFontName(family);
  return safe ? `local:${safe}` : null;
}

export function resolveReaderFont(fontId: string): {
  id: string;
  label: string;
  css: string;
  isLocal: boolean;
} {
  const preset = READER_CURATED_FONTS.find((entry) => entry.id === fontId);
  if (preset) {
    return { id: preset.id, label: preset.label, css: preset.css, isLocal: false };
  }
  if (fontId.startsWith("local:")) {
    const family = sanitizeLocalFontName(fontId.slice("local:".length));
    if (family) {
      return {
        id: `local:${family}`,
        label: family,
        css: `"${family}", -apple-system, BlinkMacSystemFont, Georgia, serif`,
        isLocal: true,
      };
    }
  }
  const fallback = READER_CURATED_FONTS[0];
  return { id: fallback.id, label: fallback.label, css: fallback.css, isLocal: false };
}

export function normalizeReaderAppearance(
  raw: Partial<ReaderAppearance> | null | undefined
): ReaderAppearance {
  if (!raw || typeof raw !== "object") return DEFAULT_READER_APPEARANCE;
  const theme = isReaderThemeId(raw.theme) ? raw.theme : DEFAULT_READER_APPEARANCE.theme;
  const widthPx = clampInt(
    Number(raw.widthPx),
    READER_WIDTH_BOUNDS.min,
    READER_WIDTH_BOUNDS.max,
    DEFAULT_READER_APPEARANCE.widthPx
  );
  const fontSizePx = clampInt(
    Number(raw.fontSizePx),
    READER_FONT_SIZE_BOUNDS.min,
    READER_FONT_SIZE_BOUNDS.max,
    DEFAULT_READER_APPEARANCE.fontSizePx
  );
  const fontId =
    typeof raw.fontId === "string"
      ? resolveReaderFont(raw.fontId).id
      : DEFAULT_READER_APPEARANCE.fontId;
  return { theme, widthPx, fontSizePx, fontId };
}

export function toReaderStylePayload(appearance: ReaderAppearance): ReaderStylePayload {
  const normalized = normalizeReaderAppearance(appearance);
  return {
    theme: normalized.theme,
    widthPx: normalized.widthPx,
    fontSizePx: normalized.fontSizePx,
    fontFamily: resolveReaderFont(normalized.fontId).css,
  };
}

export function normalizeReaderStylePayload(
  raw: Partial<ReaderStylePayload> | null | undefined
): ReaderStylePayload {
  const theme = isReaderThemeId(raw?.theme) ? raw.theme : DEFAULT_READER_APPEARANCE.theme;
  const widthPx = clampInt(
    Number(raw?.widthPx),
    READER_WIDTH_BOUNDS.min,
    READER_WIDTH_BOUNDS.max,
    DEFAULT_READER_APPEARANCE.widthPx
  );
  const fontSizePx = clampInt(
    Number(raw?.fontSizePx),
    READER_FONT_SIZE_BOUNDS.min,
    READER_FONT_SIZE_BOUNDS.max,
    DEFAULT_READER_APPEARANCE.fontSizePx
  );
  const fontFamily = sanitizeFontFamilyStack(raw?.fontFamily);
  return { theme, widthPx, fontSizePx, fontFamily };
}

export function buildReaderDistillerCss(input: Partial<ReaderStylePayload>): string {
  const payload = normalizeReaderStylePayload(input);
  const theme = READER_THEMES.find((t) => t.id === payload.theme) ?? READER_THEMES[0];
  return [
    `html { font-size: ${payload.fontSizePx}px !important; background-color: ${theme.bg} !important; }`,
    `body, body.light, body.sepia, body.dark { background-color: ${theme.bg} !important; color: ${theme.text} !important; font-family: ${payload.fontFamily} !important; transition-duration: 120ms !important; }`,
    `#main-content { width: min(100%, ${payload.widthPx}px) !important; max-width: 100% !important; box-sizing: border-box !important; padding-inline: 1.5rem !important; font-family: ${payload.fontFamily} !important; }`,
    `#article-header { margin-top: 24px !important; }`,
    `#settings-container { display: none !important; }`,
    `a:link { color: ${theme.link} !important; }`,
    `a:visited { color: ${theme.visitedLink} !important; }`,
    `code, pre { background-color: ${theme.codeBg} !important; border-color: ${theme.codeBorder} !important; font-family: ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace !important; }`,
    `tbody tr:nth-child(2n+1) { background-color: ${theme.tableStripe} !important; }`,
    `th, td { border-inline-start-color: ${theme.tableBorder} !important; }`,
  ].join("\n");
}

export function buildReaderDistillerInjectScript(input: Partial<ReaderStylePayload>): string {
  const css = buildReaderDistillerCss(input);
  return `(() => {
  if (typeof location === "undefined" || location.protocol !== "chrome-distiller:") return;
  const css = ${JSON.stringify(css)};
  const apply = () => {
    try {
      if (typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in document) {
        let sheet = window.__cabinetReaderSheet;
        if (!sheet) {
          sheet = new CSSStyleSheet();
          window.__cabinetReaderSheet = sheet;
        }
        sheet.replaceSync(css);
        if (!document.adoptedStyleSheets.includes(sheet)) {
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        }
        return;
      }
    } catch {}
    const id = "cabinet-reader-appearance";
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement("style");
      el.id = id;
      (document.head || document.documentElement).appendChild(el);
    }
    if (el.textContent !== css) el.textContent = css;
  };
  apply();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", apply, { once: true });
  }
})();`;
}

export function safeReadReaderAppearance(
  storage: Pick<Storage, "getItem"> | null | undefined,
  key = READER_APPEARANCE_STORAGE_KEY
): ReaderAppearance {
  if (!storage) return DEFAULT_READER_APPEARANCE;
  try {
    const raw = storage.getItem(key);
    if (!raw) return DEFAULT_READER_APPEARANCE;
    const parsed = JSON.parse(raw) as Partial<ReaderAppearance> | null;
    return normalizeReaderAppearance(parsed);
  } catch {
    return DEFAULT_READER_APPEARANCE;
  }
}

export function safeWriteReaderAppearance(
  storage: Pick<Storage, "setItem"> | null | undefined,
  appearance: ReaderAppearance,
  key = READER_APPEARANCE_STORAGE_KEY
): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(normalizeReaderAppearance(appearance)));
  } catch {
    // Ignore storage quota or disabled storage errors.
  }
}
