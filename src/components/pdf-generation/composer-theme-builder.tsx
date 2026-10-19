"use client";

import { useRef, useState } from "react";
import { usePdfComposerStore } from "@/lib/documents/pdf-composer-store";
import { effectivePdfTheme, PDF_COLOR_KEYS, PDF_FONT_FAMILIES, PDF_FONT_ALIASES, PDF_THEME_PRESETS, validatePdfThemeOverrides, type PdfThemeName, type PdfThemeOverrides } from "@/lib/documents/pdf-theme-catalog";
import { useLocale } from "@/i18n/use-locale";
import { ComposerColorField } from "./composer-color-field";

export function ComposerThemeBuilder() {
  const { t } = useLocale();
  const composition = usePdfComposerStore((s) => s.composition);
  const setDoc = usePdfComposerStore((s) => s.setDoc);
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState("colors");
  if (!composition) return null;
  const overrides = composition.themeOverrides ?? {};
  const theme = effectivePdfTheme(composition.theme, overrides);
  const change = (patch: PdfThemeOverrides) => setDoc({ themeOverrides: { ...overrides, ...patch } });
  const number = (label: string, value: number, onChange: (v: number) => void, min = 0, max = 120) =>
    <label key={label} className="block space-y-1 text-xs"><span>{label}</span><input aria-label={label} type="number" step="any" min={min} max={max} value={value} className="h-8 w-full rounded border border-input bg-background px-2"
      onChange={(e) => { const n = e.target.valueAsNumber; if (Number.isFinite(n) && n >= min && n <= max) onChange(n); }} /></label>;
  return <details className="my-3 rounded border border-border p-2" data-testid="pdf-theme-builder">
    <summary className="cursor-pointer text-xs font-medium">{t("pdfBuilder:themeBuilder")}</summary>
    <div className="my-2 flex gap-1">
      {["colors", "typography", "layout"].map((key) => <button type="button" key={key} onClick={() => setTab(key)} aria-pressed={tab === key} className="rounded border border-border px-2 py-1 text-xs capitalize">{t(`pdfBuilder:${key}`)}</button>)}
    </div>
    <div className="space-y-3">
      {tab === "colors" && PDF_COLOR_KEYS.map((key) => <div key={key} className="text-xs"><span>{key}</span>
        <ComposerColorField tokens={false} value={theme.colors[key]} onChange={(v) => {
          const colors = { ...overrides.colors };
          if (v) colors[key] = v; else delete colors[key];
          change({ colors });
        }} />
      </div>)}
      {tab === "typography" && <>
        <p className="text-[10px] text-muted-foreground">{t("pdfBuilder:fontAliases")}</p>
        {(["body", "heading"] as const).map((group) => <div key={group} className="space-y-2">
          <h4 className="text-xs font-medium capitalize">{t(`pdfBuilder:${group}`)}</h4>
          <select aria-label={`${group} font`} value={theme[group].fontFamily} className="h-8 w-full rounded border border-input bg-background text-xs" onChange={(e) => change({ [group]: { ...overrides[group], fontFamily: e.target.value } })}>
            {PDF_FONT_FAMILIES.map((family) => <option key={family} value={family}>{family} ({PDF_FONT_ALIASES[family]})</option>)}
          </select>
          {number(`${group} line height`, theme[group].lineHeight, (lineHeight) => change({ [group]: { ...overrides[group], lineHeight } }),1,3)}
        </div>)}
        {number(t("pdfBuilder:bodySize"), theme.body.fontSize, (fontSize) => change({ body: { ...overrides.body, fontSize } }),4,96)}
        {number(t("pdfBuilder:headingWeight"), theme.heading.fontWeight, (fontWeight) => change({ heading: { ...overrides.heading, fontWeight } }),400,700)}
        {Object.entries(theme.heading.fontSize).map(([key, size]) => number(key.toUpperCase(), size, (v) => change({ heading: { ...overrides.heading, fontSize: { ...overrides.heading?.fontSize, [key]: v } } }),4,96))}
      </>}
      {tab === "layout" && <>
        <p className="text-xs text-muted-foreground">{t("pdfBuilder:pageSettingsHint")}</p>
        {Object.entries(theme.spacing).map(([key, value]) => number(key, value, (v) => change({ spacing: { ...overrides.spacing, [key]: v } })))}
        <button type="button" className="text-xs underline" onClick={() => setDoc({ page: { ...composition.page, margins: PDF_THEME_PRESETS[composition.theme as PdfThemeName].margins } })}>{t("pdfBuilder:applyMargins")}</button>
      </>}
    </div>
    <div className="mt-3 flex flex-wrap gap-2 text-xs">
      <button type="button" onClick={() => setDoc({ themeOverrides: {} })}>{t("pdfBuilder:reset")}</button>
      <button type="button" onClick={() => {
        const blob = new Blob([JSON.stringify({ colors: theme.colors, body: theme.body, heading: theme.heading, spacing: theme.spacing }, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a"); a.href = url; a.download = `${composition.theme}-theme.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      }}>{t("pdfBuilder:export")}</button>
      <button type="button" onClick={() => input.current?.click()}>{t("pdfBuilder:import")}</button>
      <input ref={input} hidden type="file" accept="application/json,.json" onChange={async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          if (file.size > 64_000) throw new Error();
          const value: unknown = JSON.parse(await file.text());
          if (!validatePdfThemeOverrides(value)) throw new Error();
          setDoc({ themeOverrides: value }); setError("");
        } catch { setError(t("pdfBuilder:invalidTheme")); }
        e.target.value = "";
      }} />
    </div>
    {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
  </details>;
}
