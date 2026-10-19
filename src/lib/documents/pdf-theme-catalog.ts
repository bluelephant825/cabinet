export const PDF_COLOR_KEYS = ["foreground", "background", "primary", "primaryForeground", "muted", "mutedForeground", "accent", "border", "destructive", "success", "warning", "info"] as const;
export type PdfColorKey = typeof PDF_COLOR_KEYS[number];
export const PDF_FONT_FAMILIES = ["Helvetica", "Times-Roman", "Courier", "Lora", "Playfair Display", "Open Sans", "Merriweather", "Lato", "Nunito", "Inter", "Source Code Pro", "JetBrains Mono"] as const;
export const PDF_FONT_ALIASES: Record<string, string> = {
  Helvetica: "Liberation Sans", "Times-Roman": "Liberation Serif", Courier: "Liberation Mono",
  Lora: "Liberation Serif", "Playfair Display": "Liberation Serif", "Open Sans": "Liberation Sans",
  Merriweather: "Liberation Serif", Lato: "Liberation Sans", Nunito: "Liberation Sans",
  Inter: "Liberation Sans", "Source Code Pro": "Liberation Mono", "JetBrains Mono": "Liberation Mono",
};
export interface PdfThemeOverrides {
  colors?: Partial<Record<PdfColorKey, string>>;
  body?: { fontFamily?: string; fontSize?: number; lineHeight?: number };
  heading?: { fontFamily?: string; fontWeight?: number; lineHeight?: number; fontSize?: Partial<Record<"h1" | "h2" | "h3" | "h4" | "h5" | "h6", number>> };
  spacing?: { componentGap?: number; paragraphGap?: number; sectionGap?: number };
}
export const PDF_THEME_IDS = ["professional", "modern", "minimal", "executive", "corporate", "elegant", "vivid", "forest", "blueprint"] as const;
export type PdfThemeName = typeof PDF_THEME_IDS[number];
const colors = (values: string[]): Record<PdfColorKey, string> => Object.fromEntries(PDF_COLOR_KEYS.map((key, i) => [key, values[i]])) as Record<PdfColorKey, string>;
const preset = (palette: string[], bodyFont: string, headingFont: string, sizes: number[], weight: number, bodyHeight: number, headingHeight: number, gaps: number[], margins: number[], bodySize = 11) => ({
  colors: colors(palette),
  body: { fontFamily: bodyFont, fontSize: bodySize, lineHeight: bodyHeight },
  heading: { fontFamily: headingFont, fontWeight: weight, lineHeight: headingHeight, fontSize: Object.fromEntries(sizes.map((v, i) => [`h${i + 1}`, v])) as Record<"h1" | "h2" | "h3" | "h4" | "h5" | "h6", number> },
  spacing: { componentGap: gaps[0], paragraphGap: gaps[1], sectionGap: gaps[2] },
  margins: { top: margins[0], right: margins[1], bottom: margins[0], left: margins[1] },
});
export const PDF_THEME_PRESETS = {
  professional: preset(["#18181b","#ffffff","#18181b","#ffffff","#f4f4f5","#71717a","#3b82f6","#e4e4e7","#dc2626","#16a34a","#d97706","#0ea5e9"], "Helvetica", "Times-Roman", [32,24,20,16,14,12],700,1.6,1.25,[14,10,28],[56,48]),
  modern: preset(["#0f172a","#ffffff","#334155","#ffffff","#f1f5f9","#64748b","#6366f1","#e2e8f0","#ef4444","#22c55e","#f59e0b","#3b82f6"],"Helvetica","Helvetica",[28,22,18,16,14,12],600,1.6,1.25,[12,10,24],[40,40]),
  minimal: preset(["#18181b","#ffffff","#18181b","#ffffff","#fafafa","#a1a1aa","#71717a","#e4e4e7","#b91c1c","#15803d","#a16207","#0369a1"],"Helvetica","Courier",[24,20,16,14,12,10],600,1.65,1.25,[18,14,36],[72,56]),
  executive: preset(["#0f172a","#ffffff","#1e3a5f","#ffffff","#f1f5f9","#64748b","#1e40af","#cbd5e1","#dc2626","#15803d","#b45309","#0369a1"],"Open Sans","Merriweather",[34,26,20,16,14,12],700,1.65,1.25,[16,10,32],[64,56]),
  corporate: preset(["#1e293b","#ffffff","#0f4c81","#ffffff","#f8fafc","#64748b","#0ea5e9","#e2e8f0","#ef4444","#22c55e","#f59e0b","#3b82f6"],"Lato","Lato",[30,22,18,15,13,11],700,1.55,1.2,[13,9,24],[52,44]),
  elegant: preset(["#1c1917","#ffffff","#78350f","#fffbeb","#fafaf9","#78716c","#b45309","#d6d3d1","#dc2626","#16a34a","#d97706","#0ea5e9"],"Lora","Playfair Display",[36,26,20,16,14,12],700,1.7,1.2,[16,12,30],[60,52]),
  vivid: preset(["#1e1b4b","#ffffff","#6d28d9","#ffffff","#f5f3ff","#7c3aed","#8b5cf6","#ddd6fe","#dc2626","#16a34a","#d97706","#0ea5e9"],"Nunito","Nunito",[32,24,19,16,14,12],700,1.6,1.2,[14,10,26],[48,44]),
  forest: preset(["#14532d","#ffffff","#15803d","#ffffff","#f0fdf4","#4d7c5f","#16a34a","#bbf7d0","#dc2626","#15803d","#d97706","#0ea5e9"],"Inter","Merriweather",[32,24,19,15,13,11],700,1.6,1.25,[14,10,28],[56,48]),
  blueprint: preset(["#0f172a","#ffffff","#0f172a","#f0f9ff","#f1f5f9","#475569","#0891b2","#cbd5e1","#e11d48","#059669","#d97706","#0284c7"],"Source Code Pro","JetBrains Mono",[28,21,17,14,12,10],700,1.75,1.2,[14,10,26],[52,48],10),
};
export function effectivePdfTheme(id: string, overrides: PdfThemeOverrides = {}) {
  const base = PDF_THEME_PRESETS[id as PdfThemeName] ?? PDF_THEME_PRESETS.professional;
  return {
    ...base, colors: { ...base.colors, ...overrides.colors }, body: { ...base.body, ...overrides.body },
    heading: { ...base.heading, ...overrides.heading, fontSize: { ...base.heading.fontSize, ...overrides.heading?.fontSize } },
    spacing: { ...base.spacing, ...overrides.spacing },
  };
}
export function isPdfColor(value: unknown, tokens = true): value is string {
  return typeof value === "string" && (/^#(?:[\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.test(value) ||
    /^(black|white|red|green|blue|gr[ae]y|orange|yellow|purple|pink|brown|transparent|currentcolor)$/i.test(value) ||
    (tokens && (PDF_COLOR_KEYS as readonly string[]).includes(value)));
}
export function validatePdfThemeOverrides(value: unknown): value is PdfThemeOverrides {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (!object(value) || Object.keys(value).some((k) => !["colors", "body", "heading", "spacing"].includes(k))) return false;
  for (const [group, fields] of Object.entries(value)) {
    if (!object(fields)) return false;
    for (const [key, v] of Object.entries(fields)) {
      if (group === "colors") {
        if (!(PDF_COLOR_KEYS as readonly string[]).includes(key) || !isPdfColor(v, false)) return false;
      } else if (key === "fontFamily" && (group === "body" || group === "heading")) {
        if (!(PDF_FONT_FAMILIES as readonly unknown[]).includes(v)) return false;
      } else if (group === "heading" && key === "fontSize") {
        if (!object(v) || Object.entries(v).some(([k, n]) => !/^h[1-6]$/.test(k) || typeof n !== "number" || !Number.isFinite(n) || n < 4 || n > 96)) return false;
      } else {
        const range = group === "spacing" && ["componentGap", "paragraphGap", "sectionGap"].includes(key) ? [0,120] :
          (group === "body" || group === "heading") && key === "lineHeight" ? [1,3] :
          group === "body" && key === "fontSize" ? [4,96] : group === "heading" && key === "fontWeight" ? [400,700] : null;
        if (!range || typeof v !== "number" || !Number.isFinite(v) || v < range[0] || v > range[1]) return false;
      }
    }
  }
  return true;
}
