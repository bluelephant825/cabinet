"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  editStructuredArray, setStructuredCell, structuredDataProjection, structuredPointer,
} from "@/lib/charts/structured-data";
import type { ResolvedChart } from "@/lib/charts/types";

export function ChartStructuredEditor({ spec, onChange, onError, t }: {
  spec: ResolvedChart;
  onChange: (data: ResolvedChart["data"]) => void;
  onError: (error: string | null) => void;
  t: (key: string) => string;
}) {
  const { cells, arrays } = useMemo(() => structuredDataProjection(spec.data), [spec.data]);
  const seedsRef = useRef(new Map<string, unknown>());
  useEffect(() => {
    for (const array of arrays) {
      const key = structuredPointer(array.path);
      if (array.values.length && !seedsRef.current.has(key)) seedsRef.current.set(key, structuredClone(array.values[0]));
    }
  }, [arrays]);
  const [selected, setSelected] = useState(() => arrays[0] ? structuredPointer(arrays[0].path) : "");
  const [page, setPage] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const selectedArray = arrays.find((array) => structuredPointer(array.path) === selected) ?? arrays[0];
  const prefix = selectedArray ? structuredPointer(selectedArray.path) : "";
  const filtered = cells.filter((cell) => !prefix || structuredPointer(cell.path).startsWith(prefix + "/"));
  const lastPage = Math.max(0, Math.ceil(filtered.length / 25) - 1);
  const currentPage = Math.min(page, lastPage);
  const visible = filtered.slice(currentPage * 25, (currentPage + 1) * 25);
  const draftError = () => t("chartEditor:numericDraftError");
  const changeList = (action: "add" | "remove") => {
    if (!selectedArray || Object.keys(drafts).length) return;
    onChange(editStructuredArray(spec, selectedArray.path, action, seedsRef.current.get(prefix)));
    onError(null);
  };
  return (
    <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {t("chartEditor:structuredList")}
        <select className="rounded border border-border bg-background p-1 text-foreground" value={prefix}
          onChange={(e) => { if (!Object.keys(drafts).length) { setSelected(e.target.value); setPage(0); } }}>
          {arrays.map((array) => <option key={structuredPointer(array.path)} value={structuredPointer(array.path)}>{structuredPointer(array.path)} ({array.values.length})</option>)}
        </select>
      </label>
      <table className="w-full text-xs">
        <thead><tr><th className="text-left">{t("chartEditor:structuredPath")}</th><th className="text-left">{t("chartEditor:structuredValue")}</th></tr></thead>
        <tbody>{visible.map((cell) => {
          const pointer = structuredPointer(cell.path);
          return <tr key={pointer}>
            <td className="break-all pr-2 font-mono text-muted-foreground">{pointer}</td>
            <td><input className="w-full rounded border border-border bg-background p-1"
              aria-label={pointer} type={typeof cell.value === "boolean" ? "checkbox" : "text"}
              inputMode={typeof cell.value === "number" ? "decimal" : undefined}
              checked={typeof cell.value === "boolean" ? cell.value : undefined}
              value={drafts[pointer] ?? (typeof cell.value === "boolean" ? "" : cell.value ?? "")}
              onChange={(e) => {
                const raw = e.target.value;
                if (typeof cell.value === "number" && (!raw.trim() || !Number.isFinite(Number(raw)))) {
                  setDrafts({ ...drafts, [pointer]: raw }); onError(draftError()); return;
                }
                const remaining = { ...drafts }; delete remaining[pointer];
                setDrafts(remaining);
                onChange(setStructuredCell(spec.data, cell.path,
                  typeof cell.value === "number" ? Number(raw) : typeof cell.value === "boolean" ? e.target.checked : raw));
                onError(Object.keys(remaining).length ? draftError() : null);
              }} /></td>
          </tr>;
        })}</tbody>
      </table>
      <div className="flex flex-wrap gap-2 text-xs">
        <button type="button" disabled={!selectedArray || Object.keys(drafts).length > 0 || cells.length >= 60_000}
          className="rounded border border-border px-2 py-1 disabled:opacity-40" onClick={() => changeList("add")}>{t("chartEditor:structuredAdd")}</button>
        <button type="button" disabled={!selectedArray?.values.length || Object.keys(drafts).length > 0}
          className="rounded border border-border px-2 py-1 disabled:opacity-40" onClick={() => changeList("remove")}>{t("chartEditor:structuredRemove")}</button>
        <button type="button" aria-label={t("chartEditor:previousPage")} disabled={currentPage === 0}
          className="rounded border border-border px-2 py-1 disabled:opacity-40" onClick={() => setPage(currentPage - 1)}>&lt;</button>
        <span>{currentPage + 1} / {lastPage + 1}</span>
        <button type="button" aria-label={t("chartEditor:nextPage")} disabled={currentPage === lastPage}
          className="rounded border border-border px-2 py-1 disabled:opacity-40" onClick={() => setPage(currentPage + 1)}>&gt;</button>
      </div>
    </div>
  );
}
