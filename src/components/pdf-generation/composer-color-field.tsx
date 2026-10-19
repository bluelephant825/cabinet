"use client";

import { useState } from "react";
import { isPdfColor, PDF_COLOR_KEYS } from "@/lib/documents/pdf-theme-catalog";
import { useLocale } from "@/i18n/use-locale";

export function ComposerColorField({ value, resolved, onChange, tokens = true }: {
  value?: string; resolved?: string; onChange: (value: string | undefined) => void; tokens?: boolean;
}) {
  const { t } = useLocale();
  const [draft, setDraft] = useState(value ?? "");
  const [invalid, setInvalid] = useState(false);
  const [previous, setPrevious] = useState(value);
  if (previous !== value) { setPrevious(value); setDraft(value ?? ""); setInvalid(false); }
  const commit = () => {
    const next = draft.trim();
    if (!next || isPdfColor(next, tokens)) { onChange(next || undefined); setInvalid(false); }
    else setInvalid(true);
  };
  const swatch = resolved || value || "#000000";
  const named: Record<string, string> = { black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff", gray: "#808080", grey: "#808080", orange: "#ffa500", yellow: "#ffff00", purple: "#800080", pink: "#ffc0cb", brown: "#a52a2a" };
  const picker = /^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(swatch) ? swatch.slice(0,7) : /^#[\da-f]{3}$/i.test(swatch) ? `#${swatch.slice(1).split("").map((c) => c + c).join("")}` : named[swatch.toLowerCase()] ?? "#000000";
  return <div className="space-y-1">
    <div className="flex items-center gap-1.5">
      <input type="color" value={picker} aria-label={t("pdfBuilder:pickColor")} className="h-8 w-8 shrink-0 cursor-pointer rounded border border-input bg-background p-0.5"
        onChange={(e) => { const next = e.target.value + (/^#[\da-f]{8}$/i.test(swatch) ? swatch.slice(7) : ""); setDraft(next); setInvalid(false); onChange(next); }} />
      <input value={draft} placeholder="#rrggbb" aria-label={t("pdfBuilder:colorValue")} aria-invalid={invalid}
        className="h-8 min-w-0 flex-1 rounded border border-input bg-background px-2 text-xs"
        onChange={(e) => { setDraft(e.target.value); setInvalid(false); }}
        onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } if (e.key === "Escape") { setDraft(value ?? ""); setInvalid(false); } }} />
    </div>
    {tokens && <select aria-label={t("pdfBuilder:themeColor")} className="h-7 w-full rounded border border-input bg-background text-xs" value={PDF_COLOR_KEYS.includes(value as never) ? value : ""}
      onChange={(e) => { onChange(e.target.value || undefined); setDraft(e.target.value); }}>
      <option value="">{t("pdfBuilder:inherit")}</option>
      {PDF_COLOR_KEYS.map((key) => <option key={key} value={key}>{key}</option>)}
    </select>}
    {invalid && <p role="alert" className="text-[10px] text-destructive">{t("pdfBuilder:invalidColor")}</p>}
  </div>;
}
