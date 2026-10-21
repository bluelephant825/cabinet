"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";

import { Chart } from "@/components/charts/chart";
import { resolvedInlineChart } from "@/lib/charts/parse";
import { useLocale } from "@/i18n/use-locale";
import type { ChartInput, ChartSnapshot, ResolvedChart } from "@/lib/charts/types";

export interface ResolvedChartViewProps {
  input: ChartInput;
  documentPath: string;
  documentContent?: string;
  height?: number;
  theme?: "light" | "dark";
  showDataTable?: boolean;
  resolveDeadlineMs?: number;
  resolveDebounceMs?: number;
}

const RESOLVE_URL = "/api/documents/charts/resolve";
const DEADLINE_MS = 30_000;
const DEBOUNCE_MS = 300;

export function ResolvedChartView({
  input,
  documentPath,
  documentContent,
  height,
  theme = "light",
  showDataTable = false,
  resolveDeadlineMs = DEADLINE_MS,
  resolveDebounceMs = DEBOUNCE_MS,
}: ResolvedChartViewProps) {
  const { t } = useLocale();
  const inline = resolvedInlineChart(input);
  const [snapshot, setSnapshot] = useState<{ key: string; chart: ResolvedChart; id: string } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const requestSeq = useRef(0);
  const requestKey = JSON.stringify({ input, documentPath, documentContent, refreshTick });
  const needsResolve = !inline && !!documentPath;

  useEffect(() => {
    const seq = ++requestSeq.current;
    if (!needsResolve) return;
    const controller = new AbortController();
    const deadline = setTimeout(() => {
      requestSeq.current = seq + 1_000_000;
      controller.abort();
      setSnapshot(null);
      setFailure({ key: requestKey, message: t("chartEditor:resolveTimeout") });
      setLoading(false);
    }, resolveDeadlineMs);
    const debounce = setTimeout(() => {
      setLoading(true);
      fetch(RESOLVE_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input, documentPath, documentContent }),
        signal: controller.signal,
      })
        .then(async (res) => {
          const data = await res.json().catch(() => null);
          if (controller.signal.aborted || requestSeq.current !== seq) return null;
          if (!res.ok) {
            throw new Error(
              (data as { error?: string } | null)?.error ?? `Resolve failed (${res.status})`,
            );
          }
          return data as ChartSnapshot;
        })
        .then((snap) => {
          clearTimeout(deadline);
          if (!snap || requestSeq.current !== seq || controller.signal.aborted) return;
          setSnapshot({ key: requestKey, chart: snap.chart, id: snap.id });
          setFailure(null);
          setLoading(false);
        })
        .catch((err: unknown) => {
          clearTimeout(deadline);
          if (requestSeq.current !== seq || controller.signal.aborted) return;
          setSnapshot(null);
          setFailure({
            key: requestKey,
            message: err instanceof Error ? err.message : String(err),
          });
          setLoading(false);
        });
    }, resolveDebounceMs);
    return () => {
      requestSeq.current++;
      clearTimeout(deadline);
      clearTimeout(debounce);
      controller.abort();
    };
  }, [needsResolve, requestKey, input, documentPath, documentContent, resolveDeadlineMs, resolveDebounceMs, t]);

  if (inline) {
    return <Chart chart={inline} height={height} theme={theme} showDataTable={showDataTable} />;
  }
  if (!documentPath) {
    return (
      <div role="alert" className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        {t("chartEditor:sourcePreviewNote")}
      </div>
    );
  }
  const current = snapshot && snapshot.key === requestKey ? snapshot : null;
  const shownError = failure && failure.key === requestKey ? failure.message : null;
  if (shownError) {
    return (
      <div
        role="alert"
        className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
      >
        <div>{shownError}</div>
        <button
          type="button"
          className="mt-2 inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-muted-foreground hover:bg-accent"
          onClick={() => setRefreshTick((v) => v + 1)}
        >
          <RefreshCw className="h-3 w-3" /> {t("chartEditor:refresh")}
        </button>
      </div>
    );
  }
  return (
    <div className="relative" data-chart-snapshot={current?.id ?? ""}>
      {current ? (
        <Chart chart={current.chart} height={height} theme={theme} showDataTable={showDataTable} />
      ) : (
        <div
          className="flex items-center justify-center rounded-md border border-border bg-muted/20 text-xs text-muted-foreground"
          style={{ minHeight: height ?? 240 }}
        >
          {loading ? t("chartEditor:resolving") : t("chartEditor:resolvePending")}
        </div>
      )}
      <div className="absolute right-2 top-2 inline-flex items-center gap-1" contentEditable={false}>
        {loading && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
        <button
          type="button"
          aria-label={t("chartEditor:refresh")}
          className="inline-flex items-center gap-1 rounded-md border border-border bg-background/90 px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
          onClick={() => setRefreshTick((v) => v + 1)}
        >
          <RefreshCw className="h-3 w-3" /> {t("chartEditor:refresh")}
        </button>
      </div>
    </div>
  );
}
