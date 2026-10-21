"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";

import { CHART_CATALOG } from "@/lib/charts/catalog";
import { toEChartsOption } from "@/lib/charts/options";
import { validateChart } from "@/lib/charts/schema";
import { mapRegistrationId } from "@/lib/charts/snapshot";
import { chartTableRows } from "@/lib/charts/table";
import { CHART_STATIC_FONT_FAMILY, DEFAULT_CHART_HEIGHT } from "@/lib/charts/themes";
import type { ChartRenderContext, ResolvedChart } from "@/lib/charts/types";

export interface ChartProps {
  chart: ResolvedChart;
  height?: number;
  theme?: "light" | "dark";
  showDataTable?: boolean;
}

type EchartsModule = typeof import("@/lib/charts/engine");
type EchartsInstance = ReturnType<EchartsModule["echarts"]["init"]>;

export function Chart({ chart, height, theme = "light", showDataTable = false }: ChartProps) {
  const hostRef = useRef<HTMLDivElement>(null);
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

    const mount = async () => {
      if (cancelled || instance || host.clientWidth === 0 || host.clientHeight === 0) return;
      try {
        const { echarts } = await import("@/lib/charts/engine");
        if (cancelled || instance) return;
        const option = toEChartsOption(resolved, {
          width: Math.max(host.clientWidth, 1),
          height: chartHeight,
          theme,
          locale: typeof navigator !== "undefined" ? navigator.language : "en",
          fontFamily: hostFontFamily(host),
          mode: "interactive",
        } satisfies ChartRenderContext);
        if (resolved.type === "map") {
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
      }
    };

    const observer = new ResizeObserver(() => {
      if (instance) {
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
      instance?.dispose();
      instance = null;
    };
  }, [resolved, theme, chartHeight]);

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
