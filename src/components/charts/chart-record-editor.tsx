"use client";

import { useState } from "react";

import { CHART_LIMITS } from "@/lib/charts/schema";
import type { BoxplotData, CandlestickData, ResolvedChart } from "@/lib/charts/types";

type Path = (string | number)[];
type DraftCell = { path: Path; value: string; numeric: boolean };
type RecordChart = Extract<ResolvedChart, { type: "candlestick" | "boxplot" | "gauge" | "themeRiver" }>;
type FinancialData = CandlestickData | BoxplotData;
type Mutable = Record<string | number, unknown>;

const inputClass = "w-full min-w-20 rounded border border-border bg-background px-1 py-0.5 text-xs";
const buttonClass = "rounded border border-border px-2 py-1 text-xs disabled:opacity-50";
const tableClass = "w-full border-separate border-spacing-1 text-xs";

function readAt(data: unknown, path: Path): unknown {
  return path.reduce<unknown>((node, key) => (node as Mutable)[key], data);
}

function writeAt(data: unknown, path: Path, value: unknown): void {
  const parent = readAt(data, path.slice(0, -1)) as Mutable;
  parent[path[path.length - 1]] = value;
}

function nextLabel(prefix: string, labels: readonly string[]): string {
  const used = new Set(labels);
  let suffix = labels.length + 1;
  while (used.has(`${prefix} ${suffix}`)) suffix += 1;
  return `${prefix} ${suffix}`;
}

export function ChartRecordEditor({ spec, onChange, onError, t }: {
  spec: RecordChart;
  onChange: (data: ResolvedChart["data"]) => void;
  onError: (error: string | null) => void;
  t: (key: string) => string;
}) {
  const [drafts, setDrafts] = useState<Record<string, DraftCell>>({});
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const clone = () => JSON.parse(JSON.stringify(spec.data)) as RecordChart["data"];
  const count = "categories" in spec.data ? spec.data.categories.length : spec.data.values.length;
  const pageCount = Math.max(1, Math.ceil(count / 25));
  const currentPage = Math.min(page, pageCount - 1);
  const visibleRows = Array.from(
    { length: Math.min(25, count - currentPage * 25) },
    (_, index) => currentPage * 25 + index,
  );

  const field = (path: Path, numeric = false) => {
    const key = JSON.stringify(path);
    const value = drafts[key]?.value ?? String(readAt(spec.data, path) ?? "");
    return (
      <input
        className={inputClass}
        aria-label={path.join(".")}
        type={numeric ? "number" : "text"}
        step={numeric ? "any" : undefined}
        value={value}
        onChange={(event) => {
          const next = { ...drafts, [key]: { path, value: event.target.value, numeric } };
          setDrafts(next);
          const candidate = clone();
          for (const cell of Object.values(next)) {
            if (cell.numeric && (!cell.value.trim() || !Number.isFinite(Number(cell.value)))) {
              const message = t("chartEditor:invalidNumber");
              setError(message);
              onError(message);
              return;
            }
            writeAt(candidate, cell.path, cell.numeric ? Number(cell.value) : cell.value);
          }
          setError(null);
          onError(null);
          onChange(candidate);
        }}
      />
    );
  };

  const mutate = (change: (data: RecordChart["data"]) => void) => {
    if (error !== null) return;
    const candidate = clone();
    change(candidate);
    setDrafts({});
    onChange(candidate);
  };
  const remove = (action: () => void, disabled: boolean) => (
    <button type="button" className={buttonClass} disabled={disabled || error !== null} onClick={action}>
      {t("chartEditor:removeRow")}
    </button>
  );
  const add = (action: () => void, disabled: boolean, label = "chartEditor:addRow") => (
    <button type="button" className={buttonClass} disabled={disabled || error !== null} onClick={action}>
      {t(label)}
    </button>
  );

  const financial = (data: FinancialData) => {
    const keys = spec.type === "candlestick"
      ? ["open", "close", "low", "high"] : ["min", "q1", "median", "q3", "max"];
    const points = data.series.reduce((total, entry) =>
      total + entry.values.length + ("outliers" in entry ? entry.outliers?.length ?? 0 : 0), 0);
    return (
      <>
        {data.series.map((series, seriesIndex) => (
          <fieldset key={seriesIndex} className="min-w-0 rounded border border-border p-2">
            <legend className="px-1 text-xs">{t("chartEditor:series")} {seriesIndex + 1}</legend>
            <label className="flex flex-col gap-1 text-xs">
              {t("chartEditor:seriesName")}
              {field(["series", seriesIndex, "name"])}
            </label>
            <div className="overflow-x-auto">
              <table className={tableClass}>
                <thead><tr>
                  <th scope="col">{t("chartEditor:category")}</th>
                  {keys.map((key) => <th key={key} scope="col">{t(`chartEditor:fields.${key}`)}</th>)}
                  <th scope="col">{t("chartEditor:actions")}</th>
                </tr></thead>
                <tbody>{visibleRows.map((index) => (
                  <tr key={index}>
                    <td>{field(["categories", index])}</td>
                    {keys.map((key) => <td key={key}>{field(["series", seriesIndex, "values", index, key], true)}</td>)}
                    <td>{remove(() => mutate((candidate) => {
                      const next = candidate as FinancialData;
                      next.categories.splice(index, 1);
                      for (const entry of next.series) {
                        entry.values.splice(index, 1);
                        if ("outliers" in entry && entry.outliers) {
                          entry.outliers = entry.outliers
                            .filter(([category]) => category !== index)
                            .map(([category, value]) => [category > index ? category - 1 : category, value]);
                        }
                      }
                    }), data.categories.length <= 1)}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
            {"outliers" in series && series.outliers?.length ? (
              <p className="mt-1 text-xs text-muted-foreground">{t("chartEditor:outliersJsonNote")}</p>
            ) : null}
            {add(() => mutate((candidate) => {
              const next = candidate as FinancialData;
              next.categories.push(nextLabel(t("chartEditor:category"), next.categories));
              for (const entry of next.series) {
                if (spec.type === "candlestick") {
                  (entry as CandlestickData["series"][number]).values.push({ open: 0, close: 0, low: 0, high: 0 });
                } else {
                  (entry as BoxplotData["series"][number]).values.push({ min: 0, q1: 0, median: 0, q3: 0, max: 0 });
                }
              }
              setPage(Math.floor((next.categories.length - 1) / 25));
            }), points + data.series.length > CHART_LIMITS.maxPoints)}
          </fieldset>
        ))}
      </>
    );
  };

  return (
    <section className="flex flex-col gap-2" aria-label={t("chartEditor:data")}>
      {(spec.type === "candlestick" || spec.type === "boxplot") && financial(spec.data)}
      {spec.type === "gauge" && (
        <div className="flex gap-2">
          {(["min", "max"] as const).map((key) => (
            <label key={key} className="flex flex-1 flex-col gap-1 text-xs">
              {t(`chartEditor:fields.${key}`)}{field([key], true)}
            </label>
          ))}
        </div>
      )}
      {(spec.type === "gauge" || spec.type === "themeRiver") && (
        <>
          <div className="overflow-x-auto">
            <table className={tableClass}>
              <thead><tr>
                {spec.type === "themeRiver" && <th scope="col">{t("chartEditor:fields.date")}</th>}
                <th scope="col">{t("chartEditor:seriesName")}</th>
                <th scope="col">{t("chartEditor:fields.value")}</th>
                <th scope="col">{t("chartEditor:actions")}</th>
              </tr></thead>
              <tbody>{visibleRows.map((index) => (
                <tr key={index}>
                  {spec.type === "themeRiver" && <td>{field(["values", index, "date"])}</td>}
                  <td>{field(["values", index, "name"])}</td>
                  <td>{field(["values", index, "value"], true)}</td>
                  <td>{remove(() => mutate((candidate) => {
                    if ("values" in candidate) candidate.values.splice(index, 1);
                  }), spec.data.values.length <= 1)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          {add(() => mutate((candidate) => {
            if (!("values" in candidate)) return;
            const name = nextLabel(t("chartEditor:series"), candidate.values.map((entry) => entry.name));
            if ("min" in candidate) {
              candidate.values.push({ name, value: candidate.min });
            } else {
              candidate.values.push({ date: candidate.values[0]?.date ?? "2026-01-01", name, value: 0 });
            }
            setPage(Math.floor((candidate.values.length - 1) / 25));
          }), spec.data.values.length >= (spec.type === "gauge" ? CHART_LIMITS.maxGaugeValues : CHART_LIMITS.maxPoints))}
        </>
      )}
      {pageCount > 1 && (
        <div className="flex items-center justify-between text-xs">
          <button type="button" className={buttonClass} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            {t("chartEditor:previousPage")}
          </button>
          <span>{currentPage + 1} / {pageCount}</span>
          <button type="button" className={buttonClass} disabled={currentPage + 1 === pageCount} onClick={() => setPage(currentPage + 1)}>
            {t("chartEditor:nextPage")}
          </button>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </section>
  );
}
