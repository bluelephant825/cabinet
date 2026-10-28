"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";

import { CHART_CATALOG } from "@/lib/charts/catalog";
import { toEChartsOption } from "@/lib/charts/options";
import { validateChart } from "@/lib/charts/schema";
import { mapRegistrationId } from "@/lib/charts/snapshot";
import { chartTableRows } from "@/lib/charts/table";
import { CHART_STATIC_FONT_FAMILY, DEFAULT_CHART_HEIGHT } from "@/lib/charts/themes";
import type { ChartRenderContext, ResolvedChart } from "@/lib/charts/types";
import { isGlType, type ChartCamera } from "@/lib/charts/gallery-types";
import { loadGlRuntime } from "@/lib/charts/gl-client";
import type { GlHandle } from "@/lib/charts/gl-runtime";
import { useLocale } from "@/i18n/use-locale";

export interface ChartProps {
  chart: ResolvedChart;
  height?: number;
  theme?: "light" | "dark";
  showDataTable?: boolean;
  onSaveView?: (camera: ChartCamera) => void;
}

type EchartsModule = typeof import("@/lib/charts/engine");
type EchartsInstance = ReturnType<EchartsModule["echarts"]["init"]>;

export function Chart({ chart, height, theme = "light", showDataTable = false, onSaveView }: ChartProps) {
  const { t } = useLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const glRef = useRef<GlHandle | null>(null);
  const [error, setError] = useState<string | null>(null);
  const captionId = useId();

  const meta = (typeof chart === "object" && chart !== null ? chart : {}) as Partial<ResolvedChart>;
  const resolved = useMemo<ResolvedChart | null>(() => {
    const result = validateChart(chart);
    if (!result.ok || !("data" in result.value) || result.value.data === undefined) return null;
    return result.value as unknown as ResolvedChart;
  }, [chart]);
  const validationError = useMemo(() => {
    if (resolved) return null;
    const result = validateChart(chart);
    if (result.ok) return "chart input is not an inline spec";
    return result.errors.map((e) => `${e.path ? `${e.path}: ` : ""}${e.message}`).join("; ");
  }, [chart, resolved]);

  const chartHeight = height ?? resolved?.options?.height ?? DEFAULT_CHART_HEIGHT;

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !resolved) return;

    let cancelled = false;
    let instance: EchartsInstance | null = null;
    let mounting = false;
    const onLost = () => setError(t("chartEditor:contextLost"));
    host.addEventListener("cabinet-chart-context-lost", onLost);

    const mount = async () => {
      if (cancelled || mounting || instance || glRef.current || host.clientWidth === 0 || host.clientHeight === 0) return;
      mounting = true;
      try {
        const context: ChartRenderContext = {
          width: Math.max(host.clientWidth, 1),
          height: chartHeight,
          theme,
          locale: typeof navigator !== "undefined" ? navigator.language : "en",
          fontFamily: hostFontFamily(host),
          mode: "interactive",
        };
        if (isGlType(resolved.type)) {
          const runtime = await loadGlRuntime();
          if (cancelled) return;
          const handle = await runtime.mount(host, resolved, context);
          if (cancelled) { handle.dispose(); return; }
          glRef.current = handle;
          setError(null);
          return;
        }
        const { echarts } = await import("@/lib/charts/engine");
        if (cancelled || instance) return;
        const option = toEChartsOption(resolved, context);
        if ("geometry" in resolved.data) {
          echarts.registerMap(mapRegistrationId(resolved.data.geometry), resolved.data.geometry as never);
        }
        const created = echarts.init(host, undefined, { renderer: "svg" });
        try {
          created.setOption(option);
        } catch (setErr) {
          created.dispose();
          throw setErr;
        }
        instance = created;
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        mounting = false;
      }
    };

    const observer = new ResizeObserver(() => {
      if (glRef.current) {
        glRef.current.resize(host.clientWidth, chartHeight);
      } else if (instance) {
        instance.resize();
      } else {
        void mount();
      }
    });
    observer.observe(host);
    void mount();

    return () => {
      cancelled = true;
      observer.disconnect();
      host.removeEventListener("cabinet-chart-context-lost", onLost);
      instance?.dispose();
      glRef.current?.dispose();
      glRef.current = null;
      instance = null;
    };
  }, [resolved, theme, chartHeight, t]);

  const typeLabel =
    meta.type !== undefined && CHART_CATALOG[meta.type as keyof typeof CHART_CATALOG]
      ? `${CHART_CATALOG[meta.type as keyof typeof CHART_CATALOG].label} chart`
      : "chart";
  const accessibleName = meta.altText ?? meta.title ?? meta.description ?? typeLabel;
  const displayError = validationError ?? error;

  return (
    <figure className="cabinet-chart" data-chart-type={meta.type}>
      <div
        ref={hostRef}
        role="img"
        aria-label={accessibleName}
        aria-describedby={meta.description ? captionId : undefined}
        style={{ width: "100%", height: chartHeight }}
      />
      {onSaveView && resolved && CHART_CATALOG[resolved.type].supportsCamera && (
        <button type="button" className="rounded border border-border px-2 py-1 text-xs" onClick={() => {
          const camera = glRef.current?.camera();
          if (camera) onSaveView(camera);
        }}>{t("chartEditor:saveView")}</button>
      )}
      {displayError ? (
        <div role="alert" style={{ color: "var(--destructive, #b91c1c)", fontSize: 13 }}>
          {displayError}
        </div>
      ) : null}
      {meta.description ? (
        <div id={captionId} style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)" }}>
          {meta.description}
        </div>
      ) : null}
      {meta.caption ? (
        <figcaption style={{ fontSize: 13, color: "var(--muted-foreground, #6b7280)", marginTop: 8 }}>
          {meta.caption}
        </figcaption>
      ) : null}
      {showDataTable && resolved ? <ChartDataTable chart={resolved} label={accessibleName} /> : null}
    </figure>
  );
}

function hostFontFamily(host: HTMLElement): string {
  const family = getComputedStyle(host).fontFamily;
  return family && family.length > 0 ? family : CHART_STATIC_FONT_FAMILY;
}

function ChartDataTable({ chart, label }: { chart: ResolvedChart; label: string | undefined }) {
  const rows = chartTableRows(chart);
  return (
    <table aria-label={label} style={{ borderCollapse: "collapse", fontSize: 13, marginTop: 8 }}>
      <thead>
        <tr>{rows.header.map((h, i) => <th key={i} style={cellStyle}>{h}</th>)}</tr>
      </thead>
      <tbody>
        {rows.body.map((row, i) => (
          <tr key={i}>{row.map((cell, j) => <td key={j} style={cellStyle}>{cell}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

const cellStyle = { border: "1px solid var(--border, #e5e7eb)", padding: "2px 8px", textAlign: "left" as const };
