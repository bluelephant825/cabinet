"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, RotateCcw, Search, X } from "lucide-react";
import {
  DEFAULT_READER_APPEARANCE,
  READER_CURATED_FONTS,
  READER_FONT_SIZE_BOUNDS,
  READER_THEMES,
  READER_WIDTH_BOUNDS,
  makeLocalFontId,
  resolveReaderFont,
  type ReaderAppearance,
  type ReaderThemeId,
} from "@/lib/browser/reader-appearance";
import { listLocalFonts } from "@/lib/browser/sidecar-client";
import { useLocalFonts } from "@/components/editor/documents/use-local-fonts";

export interface ReaderAppearancePopoverProps {
  open: boolean;
  position: { top: number; left: number; maxHeight: number } | null;
  appearance: ReaderAppearance;
  onChange: (next: ReaderAppearance) => void;
  onReset: () => void;
  onClose: () => void;
  popoverRef: React.RefObject<HTMLDivElement | null>;
}

const CURATED_MATCH_NAMES = new Set(
  READER_CURATED_FONTS.map((f) => f.matchFamily?.toLowerCase()).filter(Boolean) as string[],
);

export function ReaderAppearancePopover({
  open,
  position,
  appearance,
  onChange,
  onReset,
  onClose,
  popoverRef,
}: ReaderAppearancePopoverProps) {
  const widthSliderId = useId();
  const sizeSliderId = useId();
  const fontSearchId = useId();
  const [fontQuery, setFontQuery] = useState("");
  const [daemonFonts, setDaemonFonts] = useState<string[]>([]);
  const [loadingFonts, setLoadingFonts] = useState(false);
  const fetchedDaemonRef = useRef(false);
  const browserLocalFonts = useLocalFonts();

  useEffect(() => {
    if (!open || fetchedDaemonRef.current) return;
    fetchedDaemonRef.current = true;
    let cancelled = false;
    setLoadingFonts(true);
    void listLocalFonts()
      .then((families) => {
        if (cancelled) return;
        setDaemonFonts(families);
      })
      .finally(() => {
        if (!cancelled) setLoadingFonts(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const installedFonts = useMemo(() => {
    const source = daemonFonts.length > 0 ? daemonFonts : browserLocalFonts.families;
    return source.filter((family) => !CURATED_MATCH_NAMES.has(family.toLowerCase()));
  }, [daemonFonts, browserLocalFonts.families]);

  const normalizedQuery = fontQuery.trim().toLowerCase();

  const filteredCurated = useMemo(() => {
    if (!normalizedQuery) return READER_CURATED_FONTS;
    return READER_CURATED_FONTS.filter((font) =>
      font.label.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const filteredLocal = useMemo(() => {
    if (!normalizedQuery) return installedFonts;
    return installedFonts.filter((family) => family.toLowerCase().includes(normalizedQuery));
  }, [installedFonts, normalizedQuery]);

  const activeFont = resolveReaderFont(appearance.fontId);
  const isDefault =
    appearance.theme === DEFAULT_READER_APPEARANCE.theme &&
    appearance.widthPx === DEFAULT_READER_APPEARANCE.widthPx &&
    appearance.fontSizePx === DEFAULT_READER_APPEARANCE.fontSizePx &&
    appearance.fontId === DEFAULT_READER_APPEARANCE.fontId;

  if (!open || !position) return null;

  const setTheme = (theme: ReaderThemeId) => onChange({ ...appearance, theme });
  const setWidth = (widthPx: number) => onChange({ ...appearance, widthPx });
  const setFontSize = (fontSizePx: number) => onChange({ ...appearance, fontSizePx });
  const setFontId = (fontId: string) => onChange({ ...appearance, fontId });

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Reader View appearance"
      data-reader-appearance-popover
      className="fixed z-120 w-[332px] rounded-xl bg-popover text-popover-foreground shadow-lg ring-1 ring-foreground/12"
      style={{
        top: position.top,
        left: position.left,
      }}
    >
      <div
        className="flex flex-col gap-3.5 overflow-y-auto overscroll-contain p-3.5"
        style={{ maxHeight: `${Math.max(240, position.maxHeight)}px` }}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold tracking-tight text-foreground">
            Reader appearance
          </span>
          <div className="flex items-center gap-1">
            {!isDefault && (
              <button
                type="button"
                onClick={onReset}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                title="Reset Reader View appearance to defaults"
              >
                <RotateCcw className="h-3 w-3" />
                Reset
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label="Close appearance settings"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Theme swatches */}
        <div className="flex flex-col gap-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">Page colour</span>
          <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Page colour">
            {READER_THEMES.map((theme) => {
              const selected = appearance.theme === theme.id;
              return (
                <button
                  key={theme.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-reader-theme={theme.id}
                  onClick={() => setTheme(theme.id)}
                  className={`flex items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors ${
                    selected
                      ? "border-primary ring-2 ring-primary/25"
                      : "border-border hover:border-foreground/30"
                  }`}
                  style={{
                    backgroundColor: theme.swatchBg,
                    color: theme.text,
                  }}
                >
                  {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                  <span>{theme.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Paragraph width slider */}
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-[11px]">
            <label htmlFor={widthSliderId} className="font-medium text-muted-foreground">
              Paragraph width
            </label>
            <span className="tabular-nums text-foreground/80">{appearance.widthPx} px</span>
          </div>
          <input
            id={widthSliderId}
            type="range"
            min={READER_WIDTH_BOUNDS.min}
            max={READER_WIDTH_BOUNDS.max}
            step={READER_WIDTH_BOUNDS.step}
            value={appearance.widthPx}
            aria-valuetext={`${appearance.widthPx} pixels`}
            data-reader-width-slider
            onChange={(event) => setWidth(Number(event.target.value))}
            className="h-6 w-full cursor-pointer accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          />
          <div className="flex justify-between text-[10px] text-muted-foreground">
            <span>Narrow</span>
            <span>Wide</span>
          </div>
        </div>

        {/* Font size slider */}
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-[11px]">
            <label htmlFor={sizeSliderId} className="font-medium text-muted-foreground">
              Font size
            </label>
            <span className="tabular-nums text-foreground/80">{appearance.fontSizePx} px</span>
          </div>
          <input
            id={sizeSliderId}
            type="range"
            min={READER_FONT_SIZE_BOUNDS.min}
            max={READER_FONT_SIZE_BOUNDS.max}
            step={READER_FONT_SIZE_BOUNDS.step}
            value={appearance.fontSizePx}
            aria-valuetext={`${appearance.fontSizePx} pixels`}
            data-reader-size-slider
            onChange={(event) => setFontSize(Number(event.target.value))}
            className="h-6 w-full cursor-pointer accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          />
          <div className="flex justify-between text-[10px] text-muted-foreground">
            <span>Small</span>
            <span>Large</span>
          </div>
        </div>

        {/* Font family picker: curated + installed Mac fonts */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <label htmlFor={fontSearchId} className="font-medium text-muted-foreground">
              Font
            </label>
            <span className="truncate text-foreground/80" title={activeFont.label}>
              {activeFont.label}
            </span>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              id={fontSearchId}
              type="text"
              value={fontQuery}
              onFocus={() => {
                if (daemonFonts.length === 0) browserLocalFonts.load();
              }}
              onChange={(event) => setFontQuery(event.target.value)}
              placeholder="Search curated & Mac fonts…"
              className="h-8 w-full rounded-md border border-border bg-background ps-8 pe-7 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
            {fontQuery && (
              <button
                type="button"
                onClick={() => setFontQuery("")}
                className="absolute end-1.5 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                aria-label="Clear font search"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <div
            role="listbox"
            aria-label="Font family"
            className="max-h-48 overflow-y-auto overscroll-contain rounded-lg border border-border bg-background/60 p-1"
          >
            {filteredCurated.length > 0 && (
              <div className="mb-1">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Curated
                </div>
                {filteredCurated.map((font) => {
                  const selected = appearance.fontId === font.id;
                  return (
                    <button
                      key={font.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-reader-font={font.id}
                      onClick={() => setFontId(font.id)}
                      className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-start text-xs transition-colors ${
                        selected
                          ? "bg-primary/15 font-medium text-primary"
                          : "text-foreground hover:bg-muted"
                      }`}
                    >
                      <span className="truncate" style={{ fontFamily: font.css }}>
                        {font.label}
                      </span>
                      {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}

            <div>
              <div className="flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                <span>Installed on this Mac</span>
                {installedFonts.length > 0 && (
                  <span className="tabular-nums font-normal">{filteredLocal.length}</span>
                )}
              </div>
              {loadingFonts ? (
                <div className="px-2 py-1.5 text-xs text-muted-foreground">
                  Loading installed fonts…
                </div>
              ) : filteredLocal.length > 0 ? (
                filteredLocal.map((family) => {
                  const id = makeLocalFontId(family);
                  if (!id) return null;
                  const selected = appearance.fontId === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-reader-font={id}
                      onClick={() => setFontId(id)}
                      className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-start text-xs transition-colors ${
                        selected
                          ? "bg-primary/15 font-medium text-primary"
                          : "text-foreground hover:bg-muted"
                      }`}
                    >
                      <span className="truncate" style={{ fontFamily: `"${family}", sans-serif` }}>
                        {family}
                      </span>
                      {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                    </button>
                  );
                })
              ) : (
                <div className="px-2 py-1.5 text-xs text-muted-foreground">
                  {normalizedQuery
                    ? "No matching installed fonts."
                    : "No additional system fonts reported."}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
