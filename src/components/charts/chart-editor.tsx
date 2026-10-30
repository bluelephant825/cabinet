"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { BarChart3 } from "lucide-react";

import { CHART_CATALOG, CHART_GROUPS, isChartType } from "@/lib/charts/catalog";
import { applyChartPreset, changeChartType, CHART_PRESETS, filterChartTypes } from "@/lib/charts/editor-model";
import { resolvedInlineChart } from "@/lib/charts/parse";
import { createChartSpec } from "@/lib/charts/templates";
import { CHART_LIMITS, validateChart } from "@/lib/charts/schema";
import { useLocale } from "@/i18n/use-locale";
import type {
  CategoryData, ChartInput, ChartType,
  ChartValidationError, HeatmapData, MapData, RadarData, ResolvedChart,
  ScatterData, TreeDatum, TreemapData,
} from "@/lib/charts/types";
import {
  createChartAsset, inspectChartTarget, updateChartAsset,
} from "@/lib/charts/client";
import { Chart } from "./chart";
import { ResolvedChartView } from "./resolved-chart";
import { ChartRecordEditor } from "./chart-record-editor";
import { ChartStructuredEditor } from "./chart-structured-editor";

export interface ChartEditorProps {
  value: ChartInput;
  onApply: (value: ChartInput) => void;
  onCancel: () => void;
  documentPath?: string;
  documentContent?: string;
  /** Show reusable-asset save/edit controls (default true). */
  assetActions?: boolean;
}

type SourceMode = "inline" | "ref" | "dataSource";
type EditorTab = "design" | "json";

const inputClass = "w-full rounded border border-border bg-background px-2 py-1 text-xs";
const cellClass = "w-16 rounded border border-border bg-background px-1 py-0.5 text-xs";
const labelClass = "flex flex-col gap-1 text-xs text-muted-foreground";
const sectionClass = "text-xs font-medium text-muted-foreground uppercase tracking-wide";

export function compactDraft(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactDraft);
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        if (entry !== undefined) out[key] = compactDraft(entry);
      }
      return out;
    }
  }
  return value;
}

function isInlineSpec(value: ChartInput | undefined): value is ResolvedChart {
  return (
    !!value &&
    typeof value === "object" &&
    "data" in value &&
    (value as { data?: unknown }).data !== undefined &&
    !("dataSource" in value)
  );
}

function isRefInput(value: ChartInput): value is { version: 1; src: string } {
  return typeof value === "object" && value !== null && "src" in value;
}

function seedInlineDraft(value: ChartInput): ResolvedChart {
  if (isInlineSpec(value)) {
    return JSON.parse(JSON.stringify(value)) as ResolvedChart;
  }
  const raw = value as unknown as Record<string, unknown>;
  const type = isChartType(raw?.type) ? (raw.type as ChartType) : "bar";
  const fresh = createChartSpec(type) as unknown as Record<string, unknown>;
  if (raw && typeof raw === "object") {
    for (const key of ["id", "title", "description", "caption", "altText", "options", "advanced"]) {
      if (raw[key] !== undefined) fresh[key] = raw[key];
    }
  }
  return fresh as unknown as ResolvedChart;
}

function initialMode(value: ChartInput): SourceMode {
  if (isInlineSpec(value)) return "inline";
  if (isRefInput(value)) return "ref";
  return "dataSource";
}

export function ChartEditor({ value, onApply, onCancel, documentPath, documentContent, assetActions = true }: ChartEditorProps) {
  const { t } = useLocale();
  const uid = useId();
  const [mode, setMode] = useState<SourceMode>(() => initialMode(value));
  const [tab, setTab] = useState<EditorTab>("design");
  const [spec, setSpec] = useState<ResolvedChart>(() => seedInlineDraft(value));
  const [srcPath, setSrcPath] = useState(() => (isRefInput(value) ? value.src : ""));
  const [dataSourceText, setDataSourceText] = useState(() => {
    const raw = value as unknown as Record<string, unknown>;
    const ds = raw && typeof raw === "object" ? raw.dataSource : undefined;
    return ds !== undefined
      ? JSON.stringify(ds, null, 2)
      : JSON.stringify({ kind: "csv", path: "data.csv", bindings: { category: "name", value: "amount" } }, null, 2);
  });
  const [jsonText, setJsonText] = useState("");
  const [jsonDirty, setJsonDirty] = useState(false);
  const [errors, setErrors] = useState<ChartValidationError[]>([]);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [showTable, setShowTable] = useState(false);
  const [showSourcePreview, setShowSourcePreview] = useState(false);
  const [typeQuery, setTypeQuery] = useState("");
  const [pendingType, setPendingType] = useState<ChartType | null>(null);

  const chartForPreview = useMemo(() => resolvedInlineChart(spec), [spec]);
  const info = CHART_CATALOG[spec.type];
  const matchingTypes = filterChartTypes(typeQuery);
  const presets = CHART_PRESETS.filter((preset) => preset.type === spec.type);

  const adoptValue = (input: ChartInput) => {
    if (isRefInput(input)) {
      setMode("ref");
      setSrcPath(input.src);
      return;
    }
    if (isInlineSpec(input)) {
      setMode("inline");
      setSpec(JSON.parse(JSON.stringify(input)) as ResolvedChart);
      return;
    }
    setMode("dataSource");
    const raw = input as unknown as Record<string, unknown>;
    setDataSourceText(JSON.stringify(raw.dataSource, null, 2));
    setSpec(seedInlineDraft(input));
  };

  const syncJsonDraft = (): boolean => {
    if (tab !== "json" || !jsonDirty) return true;
    const parsed = parseJson(jsonText);
    if (!parsed.ok) {
      setErrors([{ path: "", code: "json", message: parsed.error ?? t("chartEditor:invalidJson") }]);
      return false;
    }
    const result = validateChart(compactDraft(parsed.value));
    if (!result.ok) {
      setErrors(result.errors);
      return false;
    }
    adoptValue(result.value);
    setJsonDirty(false);
    setErrors([]);
    return true;
  };

  const switchTab = (next: EditorTab) => {
    if (next === tab) return;
    if (draftError !== null) return;
    setPendingType(null);
    if (next === "json") {
      if (!jsonDirty) setJsonText(JSON.stringify(compactDraft(spec), null, 2));
      setTab("json");
      return;
    }
    if (!syncJsonDraft()) return;
    setTab("design");
  };

  const switchMode = (next: SourceMode) => {
    if (next === mode) return;
    if (draftError !== null) return;
    if (!syncJsonDraft()) return;
    setPendingType(null);
    setMode(next);
  };

  const patch = (partial: Partial<ResolvedChart>) => {
    setSpec((prev) => compactDraft({ ...prev, ...partial }) as ResolvedChart);
    setJsonDirty(false);
  };

  const patchOptions = (key: string, val: unknown) => {
    setSpec((prev) => {
      const options = { ...(prev.options ?? {}) } as Record<string, unknown>;
      if (val === undefined) delete options[key];
      else options[key] = val;
      if (key === "smooth" && val !== undefined) delete options.step;
      if (key === "step" && val !== undefined) delete options.smooth;
      return compactDraft({
        ...prev,
        options: Object.keys(options).length ? (options as ResolvedChart["options"]) : undefined,
      }) as ResolvedChart;
    });
    setJsonDirty(false);
  };

  const patchData = (data: ResolvedChart["data"]) => {
    setSpec((prev) => compactDraft({ ...prev, data }) as ResolvedChart);
    setJsonDirty(false);
  };

  const switchType = (next: ChartType, replaceData = false) => {
    if (draftError !== null) return;
    const change = changeChartType(spec, next);
    if (change.replacesData && !replaceData) {
      setPendingType(next);
      return;
    }
    setPendingType(null);
    setSpec(compactDraft(change.value) as ResolvedChart);
    setJsonDirty(false);
  };

  const getValidatedDraft = () => {
    if (tab === "json" && jsonDirty) {
      const parsed = parseJson(jsonText);
      if (!parsed.ok) {
        return {
          ok: false as const,
          errors: [{ path: "", code: "json", message: parsed.error ?? t("chartEditor:invalidJson") }],
        };
      }
      return validateChart(compactDraft(parsed.value));
    }
    let candidate: unknown;
    if (mode === "dataSource") {
      const parsed = parseJson(dataSourceText);
      if (!parsed.ok) {
        return {
          ok: false as const,
          errors: [{ path: "dataSource", code: "json", message: parsed.error ?? t("chartEditor:invalidJson") }],
        };
      }
      const meta = compactDraft(spec) as Record<string, unknown>;
      delete meta.data;
      delete meta.dataSource;
      candidate = { ...meta, dataSource: parsed.value };
    } else if (mode === "ref") {
      candidate = { version: 1, src: srcPath };
    } else {
      candidate = compactDraft(spec);
    }
    return validateChart(candidate);
  };

  const apply = () => {
    if (draftError) return;
    const result = getValidatedDraft();
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    if (tab === "json" && jsonDirty) {
      adoptValue(result.value);
      setJsonDirty(false);
    }
    setErrors([]);
    onApply(result.value);
  };

  const jsonPreview = useMemo(() => {
    if (tab !== "json" || !jsonDirty) return null;
    const parsed = parseJson(jsonText);
    if (!parsed.ok) return null;
    return resolvedInlineChart(parsed.value as ChartInput);
  }, [tab, jsonDirty, jsonText]);

  const [assetName, setAssetName] = useState("");
  const [assetBusy, setAssetBusy] = useState(false);
  const [assetError, setAssetError] = useState<string | null>(null);
  const [assetMessage, setAssetMessage] = useState<string | null>(null);
  const [assetConflict, setAssetConflict] = useState(false);
  const [previewTick, setPreviewTick] = useState(0);
  const [editingAsset, setEditingAsset] = useState<{
    key: number;
    path: string;
    spec: ChartInput;
    revision: string;
  } | null>(null);
  const [assetEditorKey, setAssetEditorKey] = useState(0);

  const canonicalDocumentPath = async (signal: AbortSignal): Promise<string> => {
    const info = await inspectChartTarget({ virtualPath: documentPath! }, signal);
    return info.virtualPath;
  };

  const saveAsAsset = async () => {
    const name = assetName.trim();
    if (!/^[^/\\]+\.chart\.json$/i.test(name)) {
      setAssetError(t("chartEditor:assetInvalidName"));
      return;
    }
    const result = getValidatedDraft();
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    if (!documentPath) return;
    setAssetBusy(true);
    setAssetError(null);
    setAssetMessage(null);
    const controller = new AbortController();
    try {
      const base = await canonicalDocumentPath(controller.signal);
      const dir = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
      const assetPath = dir ? `${dir}/${name}` : name;
      const created = await createChartAsset(
        { virtualPath: assetPath, spec: result.value },
        controller.signal,
      );
      onApply({ version: 1, src: `./${name}` });
      setAssetMessage(t("chartEditor:assetSaved", { path: created.virtualPath }));
    } catch (err) {
      setAssetError(err instanceof Error ? err.message : String(err));
    } finally {
      setAssetBusy(false);
    }
  };

  const openAssetEditor = async () => {
    if (!documentPath || !srcPath.trim()) return;
    setAssetBusy(true);
    setAssetError(null);
    const controller = new AbortController();
    try {
      const base = await canonicalDocumentPath(controller.signal);
      const dir = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
      const rel = srcPath.trim().replace(/^\.\//, "");
      const info = await inspectChartTarget(
        { virtualPath: dir ? `${dir}/${rel}` : rel, documentPath: base },
        controller.signal,
      );
      if (!info.spec) throw new Error(t("chartEditor:invalidSource"));
      setEditingAsset({ key: assetEditorKey + 1, path: info.virtualPath, spec: info.spec, revision: info.revision });
      setAssetEditorKey((k) => k + 1);
      setAssetConflict(false);
    } catch (err) {
      setAssetError(err instanceof Error ? err.message : String(err));
    } finally {
      setAssetBusy(false);
    }
  };

  const saveAssetEdit = async (next: ChartInput) => {
    if (!editingAsset) return;
    setAssetBusy(true);
    setAssetError(null);
    const controller = new AbortController();
    try {
      const saved = await updateChartAsset(
        { virtualPath: editingAsset.path, spec: next, baseRevision: editingAsset.revision },
        controller.signal,
      );
      setEditingAsset(null);
      setAssetConflict(false);
      setPreviewTick((k) => k + 1);
      setAssetMessage(t("chartEditor:assetSaved", { path: saved.virtualPath }));
    } catch (err) {
      const conflict =
        (err as { code?: string }).code === "conflict" || (err as { status?: number }).status === 409;
      if (conflict) {
        setAssetConflict(true);
      } else {
        setAssetError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setAssetBusy(false);
    }
  };

  const reloadAssetEdit = async () => {
    if (!editingAsset) return;
    setAssetBusy(true);
    const controller = new AbortController();
    try {
      const info = await inspectChartTarget(
        { virtualPath: editingAsset.path, documentPath },
        controller.signal,
      );
      if (!info.spec) throw new Error(t("chartEditor:invalidSource"));
      setEditingAsset({ key: assetEditorKey + 1, path: info.virtualPath, spec: info.spec, revision: info.revision });
      setAssetEditorKey((k) => k + 1);
      setAssetConflict(false);
    } catch (err) {
      setAssetError(err instanceof Error ? err.message : String(err));
    } finally {
      setAssetBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3" contentEditable={false}>
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-primary">
          <BarChart3 className="h-3.5 w-3.5" />
          {t("chartEditor:heading")}
        </span>
        <div className="inline-flex overflow-hidden rounded-md border border-border text-xs">
          {(["design", "json"] as const).map((name) => (
            <button
              key={name}
              type="button"
              onClick={() => switchTab(name)}
              className={`px-2 py-1 ${tab === name ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-accent"}`}
            >
              {t(`chartEditor:tab.${name}`)}
            </button>
          ))}
        </div>
      </div>

      <fieldset className="flex flex-wrap items-center gap-3 text-xs">
        <span className={sectionClass}>{t("chartEditor:sourceMode")}</span>
        {(["inline", "ref", "dataSource"] as const).map((m) => (
          <label key={m} className="inline-flex items-center gap-1">
            <input type="radio" name={`chart-source-${uid}`} checked={mode === m} onChange={() => switchMode(m)} />
            {t(`chartEditor:mode.${m}`)}
          </label>
        ))}
      </fieldset>

      {mode === "ref" && (
        <div className="flex flex-col gap-2">
          <label className={labelClass}>
            {t("chartEditor:refPath")}
            <input className={inputClass} value={srcPath} onChange={(e) => setSrcPath(e.target.value)} placeholder="charts/revenue.chart.json" />
          </label>
          <button
            type="button"
            className="self-start rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
            onClick={() => setShowSourcePreview((v) => !v)}
          >
            {showSourcePreview ? t("chartEditor:hidePreview") : t("chartEditor:previewSource")}
          </button>
          {showSourcePreview && documentPath ? (
            <ResolvedChartView
              key={`${srcPath}:${previewTick}`}
              input={{ version: 1, src: srcPath }}
              documentPath={documentPath}
              documentContent={documentContent}
              theme="light"
            />
          ) : !documentPath ? (
            <p className="text-xs text-muted-foreground">{t("chartEditor:sourcePreviewNote")}</p>
          ) : null}
        </div>
      )}

      {mode === "dataSource" && (
        <div className="flex flex-col gap-2">
          <label className={labelClass}>
            {t("chartEditor:dataSourceJson")}
            <textarea
              className={`${inputClass} font-mono`}
              rows={8}
              spellCheck={false}
              value={dataSourceText}
              onChange={(e) => setDataSourceText(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="self-start rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
            onClick={() => setShowSourcePreview((v) => !v)}
          >
            {showSourcePreview ? t("chartEditor:hidePreview") : t("chartEditor:previewSource")}
          </button>
          {showSourcePreview && documentPath ? (
            (() => {
              const parsed = parseJson(dataSourceText);
              if (!parsed.ok) {
                return <p className="text-xs text-destructive">{t("chartEditor:invalidJson")}</p>;
              }
              const meta = compactDraft(spec) as Record<string, unknown>;
              delete meta.data;
              delete meta.dataSource;
              return (
                <ResolvedChartView
                  input={{ ...meta, dataSource: parsed.value } as ChartInput}
                  documentPath={documentPath}
                  documentContent={documentContent}
                  theme="light"
                />
              );
            })()
          ) : !documentPath ? (
            <p className="text-xs text-muted-foreground">{t("chartEditor:sourcePreviewNote")}</p>
          ) : null}
        </div>
      )}

      {mode === "inline" && tab === "design" && (
        <div className="flex flex-col gap-3">
          <label className={labelClass}>
            {t("chartEditor:searchTypes")}
            <input
              className={inputClass}
              type="search"
              value={typeQuery}
              onChange={(e) => setTypeQuery(e.target.value)}
            />
          </label>
          <label className={labelClass}>
            {t("chartEditor:type")}
            <select className={inputClass} value={spec.type} onChange={(e) => switchType(e.target.value as ChartType)}>
              {CHART_GROUPS.map((group) => {
                const types = group.types.filter((type) => type === spec.type || matchingTypes.includes(type));
                return types.length ? (
                  <optgroup key={group.id} label={t(`chartEditor:groups.${group.id}`)}>
                    {types.map((type) => (
                      <option key={type} value={type}>{CHART_CATALOG[type].label}</option>
                    ))}
                  </optgroup>
                ) : null;
              })}
            </select>
          </label>
          {pendingType && (
            <div className="rounded-md border border-border bg-muted/30 p-3 text-xs">
              <p role="alert">
                {t("chartEditor:switchType", { type: CHART_CATALOG[pendingType].label })}
                {" "}{t("chartEditor:confirmReplaceData")}
              </p>
              <div className="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingType(null)}
                  className="rounded-md border border-border px-3 py-1.5 text-muted-foreground hover:bg-accent"
                >
                  {t("chartEditor:cancel")}
                </button>
                <button
                  type="button"
                  onClick={() => switchType(pendingType, true)}
                  disabled={draftError !== null}
                  className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {t("chartEditor:replaceData")}
                </button>
              </div>
            </div>
          )}
          {presets.length > 0 && (
            <label className={labelClass}>
              {t("chartEditor:preset")}
              <select
                className={inputClass}
                value=""
                onChange={(e) => {
                  if (draftError !== null || !e.target.value) return;
                  patch({ options: applyChartPreset(spec, e.target.value).options });
                }}
              >
                <option value="">{t("chartEditor:choosePreset")}</option>
                {presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>{t(`chartEditor:presets.${preset.id}`)}</option>
                ))}
              </select>
            </label>
          )}

          <div className="grid grid-cols-2 gap-2">
            <label className={labelClass}>
              {t("chartEditor:title")}
              <input className={inputClass} value={spec.title ?? ""} onChange={(e) => patch({ title: e.target.value || undefined })} />
            </label>
            <label className={labelClass}>
              {t("chartEditor:caption")}
              <input className={inputClass} value={spec.caption ?? ""} onChange={(e) => patch({ caption: e.target.value || undefined })} />
            </label>
            <label className={labelClass}>
              {t("chartEditor:description")}
              <input className={inputClass} value={spec.description ?? ""} onChange={(e) => patch({ description: e.target.value || undefined })} />
            </label>
            <label className={labelClass}>
              {t("chartEditor:altText")}
              <input className={inputClass} value={spec.altText ?? ""} onChange={(e) => patch({ altText: e.target.value || undefined })} />
            </label>
            <label className={labelClass}>
              {t("chartEditor:height")}
              <input
                className={inputClass}
                type="number"
                min={120}
                max={1600}
                value={spec.options?.height ?? ""}
                onChange={(e) => patchOptions("height", e.target.value === "" ? undefined : Number(e.target.value))}
              />
            </label>
            <label className={labelClass}>
              {t("chartEditor:currency")}
              <select
                className={inputClass}
                value={spec.options?.currency ?? ""}
                onChange={(e) => patchOptions("currency", e.target.value || undefined)}
              >
                <option value="">{t("chartEditor:none")}</option>
                {["USD", "EUR", "GBP", "CHF", "JPY"].map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            {info.supportsOrientation && (
              <label className="inline-flex items-center gap-1">
                {t("chartEditor:orientation")}
                <select
                  className="rounded border border-border bg-background px-1 py-0.5"
                  value={spec.options?.orientation ?? "vertical"}
                  onChange={(e) => patchOptions("orientation", e.target.value === "vertical" ? undefined : e.target.value)}
                >
                  <option value="vertical">{t("chartEditor:vertical")}</option>
                  <option value="horizontal">{t("chartEditor:horizontal")}</option>
                </select>
              </label>
            )}
            <label className="inline-flex items-center gap-1">
              {t("chartEditor:legend")}
              <select
                className="rounded border border-border bg-background px-1 py-0.5"
                value={spec.options?.legend ?? "bottom"}
                onChange={(e) => patchOptions("legend", e.target.value === "bottom" ? undefined : e.target.value)}
              >
                <option value="bottom">{t("chartEditor:legendBottom")}</option>
                <option value="right">{t("chartEditor:legendRight")}</option>
                <option value="none">{t("chartEditor:legendNone")}</option>
              </select>
            </label>
            {info.supportsStacked && (
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={spec.options?.stacked ?? false} onChange={(e) => patchOptions("stacked", e.target.checked || undefined)} />
                {t("chartEditor:stacked")}
              </label>
            )}
            {info.cartesian && (
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={spec.options?.grid ?? true} onChange={(e) => patchOptions("grid", e.target.checked ? undefined : false)} />
                {t("chartEditor:grid")}
              </label>
            )}
            <label className="inline-flex items-center gap-1">
              <input type="checkbox" checked={spec.options?.labels ?? false} onChange={(e) => patchOptions("labels", e.target.checked || undefined)} />
              {t("chartEditor:labels")}
            </label>
            {info.supportsZoom && (
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={spec.options?.zoom ?? false} onChange={(e) => patchOptions("zoom", e.target.checked || undefined)} />
                {t("chartEditor:zoom")}
              </label>
            )}
          </div>

          <FamilyOptions spec={spec} onChange={patchOptions} t={t} />
          <DataEditor spec={spec} onChange={patchData} onError={setDraftError} t={t} />
        </div>
      )}

      {mode === "inline" && tab === "json" && (
        <label className={labelClass}>
          {t("chartEditor:specJson")}
          <textarea
            className={`${inputClass} font-mono`}
            rows={16}
            spellCheck={false}
            value={jsonDirty ? jsonText : JSON.stringify(spec, null, 2)}
            onChange={(e) => {
              setJsonText(e.target.value);
              setJsonDirty(true);
            }}
          />
        </label>
      )}

      {errors.length > 0 && (
        <ul role="alert" className="max-h-32 overflow-auto rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {errors.map((e, i) => (
            <li key={i} className="font-mono">
              {e.path ? `${e.path}: ` : ""}{e.message}
            </li>
          ))}
        </ul>
      )}

      {mode === "inline" && (chartForPreview || jsonPreview) && (
        <div className="rounded-md border border-border bg-muted/20 p-2">
          <label className="mb-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
            <input type="checkbox" checked={showTable} onChange={(e) => setShowTable(e.target.checked)} />
            {t("chartEditor:dataTable")}
          </label>
          <Chart chart={(tab === "json" && jsonDirty ? jsonPreview : chartForPreview) ?? chartForPreview!} theme="light" showDataTable={showTable} onSaveView={(camera) => patchOptions("camera", camera)} />
        </div>
      )}

      {assetActions && documentPath && (
        <div className="flex flex-col gap-2 rounded-md border border-border p-2">
          <span className={sectionClass}>{t("chartEditor:assetActions")}</span>
          <div className="flex items-center gap-2">
            <input
              className={inputClass}
              value={assetName}
              onChange={(e) => setAssetName(e.target.value)}
              placeholder="name.chart.json"
            />
            <button
              type="button"
              disabled={assetBusy || draftError !== null}
              onClick={saveAsAsset}
              className="shrink-0 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-50"
            >
              {assetBusy ? t("chartEditor:assetBusy") : t("chartEditor:assetSave")}
            </button>
          </div>
          {mode === "ref" && srcPath.trim() && !editingAsset && (
            <button
              type="button"
              disabled={assetBusy}
              onClick={openAssetEditor}
              className="self-start rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-50"
            >
              {assetBusy ? t("chartEditor:assetBusy") : t("chartEditor:assetEdit")}
            </button>
          )}
          {editingAsset && (
            <div className="rounded-md border border-border p-2">
              <ChartEditor
                key={editingAsset.key}
                value={editingAsset.spec}
                documentPath={editingAsset.path}
                assetActions={false}
                onApply={saveAssetEdit}
                onCancel={() => {
                  setEditingAsset(null);
                  setAssetConflict(false);
                }}
              />
              {assetConflict && (
                <div className="mt-2 flex items-center gap-2">
                  <p className="text-xs text-destructive">{t("chartEditor:assetConflict")}</p>
                  <button
                    type="button"
                    disabled={assetBusy}
                    onClick={reloadAssetEdit}
                    className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-50"
                  >
                    {t("chartEditor:assetReload")}
                  </button>
                </div>
              )}
            </div>
          )}
          {assetError && <p className="text-xs text-destructive">{assetError}</p>}
          {assetMessage && <p className="text-xs text-muted-foreground">{assetMessage}</p>}
        </div>
      )}

      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent"
        >
          {t("chartEditor:cancel")}
        </button>
        <button
          type="button"
          onClick={apply}
          disabled={draftError !== null || assetBusy || pendingType !== null}
          className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground hover:opacity-90 disabled:opacity-50"
        >
          {t("chartEditor:apply")}
        </button>
      </div>
    </div>
  );
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

type TFn = (key: string) => string;

type ErrorSink = (message: string | null) => void;

function FamilyOptions({ spec, onChange, t }: {
  spec: ResolvedChart;
  onChange: (key: string, value: unknown) => void;
  t: TFn;
}) {
  const select = (key: "layout" | "treeLayout" | "symbol" | "step" | "rose" | "coordinate", values: readonly string[]) => (
    <label className={labelClass}>
      {t(`chartEditor:${key}`)}
      <select
        className={inputClass}
        value={spec.options?.[key] ?? ""}
        onChange={(e) => onChange(key, e.target.value || undefined)}
      >
        <option value="">{t("chartEditor:defaultOption")}</option>
        {values.map((value) => <option key={value} value={value}>{t(`chartEditor:optionValues.${value}`)}</option>)}
      </select>
    </label>
  );
  return (
    <div className="grid grid-cols-2 gap-2">
      {spec.type === "graph" && select("layout", ["circular", "none"])}
      {spec.type === "tree" && select("treeLayout", ["orthogonal", "radial"])}
      {["pictorialBar", "scatter", "effectScatter"].includes(spec.type)
        && select("symbol", ["circle", "rect", "roundRect", "triangle", "diamond", "pin", "arrow"])}
      {(spec.type === "line" || spec.type === "area") && (
        <>
          <label className="inline-flex items-center gap-1 text-xs">
            <input
              type="checkbox"
              checked={spec.options?.smooth ?? false}
              onChange={(e) => onChange("smooth", e.target.checked || undefined)}
            />
            {t("chartEditor:smooth")}
          </label>
          {select("step", ["start", "middle", "end"])}
        </>
      )}
      {(spec.type === "pie" || spec.type === "donut") && select("rose", ["radius", "area"])}
      {["bar", "line", "area", "scatter", "effectScatter", "pictorialBar", "bubble"].includes(spec.type)
        && select("coordinate", ["cartesian", "polar"])}
      <label className="inline-flex items-center gap-1 text-xs">
        <input type="checkbox" checked={spec.options?.toolbox ?? false} onChange={(e) => onChange("toolbox", e.target.checked || undefined)} />
        {t("chartEditor:toolbox")}
      </label>
      {["bar", "line", "area", "scatter", "effectScatter", "heatmap", "candlestick", "boxplot", "bubble"].includes(spec.type) && (
        <label className="inline-flex items-center gap-1 text-xs">
          <input type="checkbox" checked={spec.options?.brush ?? false} onChange={(e) => onChange("brush", e.target.checked || undefined)} />
          {t("chartEditor:brush")}
        </label>
      )}
      {CHART_CATALOG[spec.type].supportsCamera && (["alpha", "beta", "distance"] as const).map((key) => (
        <label key={key} className={labelClass}>{t(`chartEditor:camera.${key}`)}
          <input className={inputClass} type="number" value={spec.options?.camera?.[key] ?? ""}
            min={key === "distance" ? 30 : key === "alpha" ? -90 : -180}
            max={key === "distance" ? 600 : key === "alpha" ? 90 : 180}
            onChange={(e) => {
              const camera = { ...spec.options?.camera };
              if (e.target.value === "") delete camera[key]; else camera[key] = Number(e.target.value);
              onChange("camera", Object.keys(camera).length ? camera : undefined);
            }} />
        </label>
      ))}
    </div>
  );
}

function DataEditor({ spec, onChange, onError, t }: { spec: ResolvedChart; onChange: (data: ResolvedChart["data"]) => void; onError: ErrorSink; t: TFn }) {
  switch (spec.type) {
    case "bar": case "line": case "area": case "pie": case "donut":
    case "funnel": case "pictorialBar": case "waterfall":
      return <CategoryEditor data={spec.data as CategoryData} onChange={onChange} t={t} />;
    case "scatter": case "effectScatter": case "scatterGL":
      return <ScatterEditor data={spec.data as ScatterData} onChange={onChange} t={t} />;
    case "radar":
      return <RadarEditor data={spec.data as RadarData} onChange={onChange} t={t} />;
    case "heatmap": case "matrix":
      return <HeatmapEditor data={spec.data as HeatmapData} onChange={onChange} t={t} />;
    case "treemap": case "tree": case "sunburst":
      return <TreemapEditor data={spec.data as TreemapData} onChange={onChange} t={t} />;
    case "map": case "map3D":
      return <MapEditor data={spec.data as MapData} onChange={onChange} onError={onError} t={t} />;
    case "candlestick": case "boxplot": case "gauge": case "themeRiver":
      return <ChartRecordEditor key={spec.type} spec={spec} onChange={onChange} onError={onError} t={t} />;
    default:
      return <StructuredDataEditor key={spec.type} spec={spec} onChange={onChange} onError={onError} t={t} />;
  }
}

function StructuredDataEditor(props: Parameters<typeof DataEditor>[0]) {
  const [mode, setMode] = useState<"table" | "json">("table");
  const [error, setError] = useState<string | null>(null);
  const onError = (message: string | null) => { setError(message); props.onError(message); };
  return <div className="flex flex-col gap-2">
    <div className="flex gap-2 text-xs">
      <button type="button" className="rounded border border-border px-2 py-1" aria-pressed={mode === "table"}
        onClick={() => { if (!error) setMode("table"); }}>{props.t("chartEditor:structuredMode")}</button>
      <button type="button" className="rounded border border-border px-2 py-1" aria-pressed={mode === "json"}
        onClick={() => { if (!error) setMode("json"); }}>{props.t("chartEditor:dataJsonMode")}</button>
    </div>
    {mode === "table" ? <ChartStructuredEditor {...props} onError={onError} /> : <JsonDataEditor {...props} onError={onError} />}
  </div>;
}

function JsonDataEditor({ spec, onChange, onError, t }: { spec: ResolvedChart; onChange: (data: ResolvedChart["data"]) => void; onError: ErrorSink; t: TFn }) {
  const [draft, setDraft] = useState(() => JSON.stringify(spec.data, null, 2));
  const [localError, setLocalError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-1">
      <textarea
        className={`${inputClass} h-40 font-mono`}
        aria-label={t("chartEditor:specJson")}
        value={draft}
        spellCheck={false}
        onChange={(e) => {
          const text = e.target.value;
          setDraft(text);
          const parsed = parseJson(text);
          if (!parsed.ok) {
            setLocalError(parsed.error ?? t("chartEditor:invalidJson"));
            onError(parsed.error ?? t("chartEditor:invalidJson"));
            return;
          }
          setLocalError(null);
          onError(null);
          onChange(parsed.value as ResolvedChart["data"]);
        }}
      />
      {localError && <p className="text-xs text-destructive">{localError}</p>}
    </div>
  );
}

function numCell(value: number | null | undefined, onChange: (v: number | null) => void) {
  return (
    <input
      className={cellClass}
      value={value === null || value === undefined ? "" : String(value)}
      onChange={(e) => {
        const raw = e.target.value.trim();
        if (raw === "") return onChange(null);
        onChange(Number(raw));
      }}
    />
  );
}

function totalCategoryPoints(data: CategoryData): number {
  return data.series.reduce((sum, s) => sum + s.values.length, 0);
}

function CategoryEditor({ data, onChange, t }: { data: CategoryData; onChange: (d: ResolvedChart["data"]) => void; t: TFn }) {
  const setCategory = (i: number, name: string) => {
    const categories = [...data.categories];
    categories[i] = name;
    onChange({ ...data, categories });
  };
  const setValue = (s: number, i: number, v: number | null) => {
    const series = data.series.map((entry, j) => j === s ? { ...entry, values: entry.values.map((x, k) => (k === i ? v : x)) } : entry);
    onChange({ ...data, series });
  };
  const setSeriesName = (s: number, name: string) => {
    const series = data.series.map((entry, j) => (j === s ? { ...entry, name } : entry));
    onChange({ ...data, series });
  };
  const atSeriesCap = data.series.length >= CHART_LIMITS.maxSeries;
  const atPointCap = totalCategoryPoints(data) + data.series.length > CHART_LIMITS.maxPoints;
  const addCategory = () => {
    if (atPointCap) return;
    onChange({
      categories: [...data.categories, `item ${data.categories.length + 1}`],
      series: data.series.map((s) => ({ ...s, values: [...s.values, 0] })),
    });
  };
  const removeCategory = (i: number) => {
    if (data.categories.length <= 1) return;
    onChange({
      categories: data.categories.filter((_, j) => j !== i),
      series: data.series.map((s) => ({ ...s, values: s.values.filter((_, j) => j !== i) })),
    });
  };
  const addSeries = () => {
    if (atSeriesCap) return;
    onChange({
      ...data,
      series: [...data.series, { name: `series ${data.series.length + 1}`, values: data.categories.map(() => 0) }],
    });
  };
  const removeSeries = (s: number) => {
    if (data.series.length <= 1) return;
    onChange({ ...data, series: data.series.filter((_, j) => j !== s) });
  };

  return (
    <div className="flex flex-col gap-2">
      <span className={sectionClass}>{t("chartEditor:data")}</span>
      <div className="overflow-x-auto">
        <table className="text-xs">
          <thead>
            <tr>
              <th className="p-1 text-start font-normal text-muted-foreground">{t("chartEditor:category")}</th>
              {data.series.map((s, i) => (
                <th key={i} className="p-1 font-normal">
                  <span className="inline-flex items-center gap-1">
                    <input className={cellClass} value={s.name} onChange={(e) => setSeriesName(i, e.target.value)} />
                    <button type="button" aria-label={t("chartEditor:removeSeries")} className="text-muted-foreground hover:text-destructive" onClick={() => removeSeries(i)}>×</button>
                  </span>
                </th>
              ))}
              <th className="p-1">
                <button type="button" disabled={atSeriesCap} className="text-muted-foreground hover:text-foreground disabled:opacity-40" onClick={addSeries}>{t("chartEditor:addSeries")}</button>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.categories.map((category, i) => (
              <tr key={i}>
                <td className="p-1">
                  <span className="inline-flex items-center gap-1">
                    <input className={cellClass} value={category} onChange={(e) => setCategory(i, e.target.value)} />
                    <button type="button" aria-label={t("chartEditor:removeRow")} className="text-muted-foreground hover:text-destructive" onClick={() => removeCategory(i)}>×</button>
                  </span>
                </td>
                {data.series.map((s, j) => (
                  <td key={j} className="p-1">{numCell(s.values[i], (v) => setValue(j, i, v))}</td>
                ))}
                <td />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button type="button" disabled={atPointCap} className="self-start text-xs text-muted-foreground hover:text-foreground disabled:opacity-40" onClick={addCategory}>
        {t("chartEditor:addRow")}
      </button>
    </div>
  );
}

function ScatterEditor({ data, onChange, t }: { data: ScatterData; onChange: (d: ResolvedChart["data"]) => void; t: TFn }) {
  const patchSeries = (i: number, next: ScatterData["series"][number]) => {
    onChange({ series: data.series.map((s, j) => (j === i ? next : s)) });
  };
  const totalPoints = data.series.reduce((sum, s) => sum + s.points.length, 0);
  const atPointCap = totalPoints >= CHART_LIMITS.maxPoints;
  const atSeriesCap = data.series.length >= CHART_LIMITS.maxSeries;
  return (
    <div className="flex flex-col gap-3">
      <span className={sectionClass}>{t("chartEditor:data")}</span>
      {data.series.map((series, i) => (
        <div key={i} className="flex flex-col gap-1">
          <span className="inline-flex items-center gap-2">
            <input className={cellClass} value={series.name} onChange={(e) => patchSeries(i, { ...series, name: e.target.value })} />
            {data.series.length > 1 && (
              <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => onChange({ series: data.series.filter((_, j) => j !== i) })}>×</button>
            )}
          </span>
          {series.points.map((point, p) => (
            <span key={p} className="inline-flex items-center gap-1 text-xs">
              {numCell(point[0], (v) => patchSeries(i, { ...series, points: series.points.map((q, k) => (k === p ? [v, q[1]] : q) as [number, number]) }))}
              {numCell(point[1], (v) => patchSeries(i, { ...series, points: series.points.map((q, k) => (k === p ? [q[0], v] : q) as [number, number]) }))}
              <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => patchSeries(i, { ...series, points: series.points.filter((_, k) => k !== p) })}>×</button>
            </span>
          ))}
          <button type="button" disabled={atPointCap} className="self-start text-xs text-muted-foreground hover:text-foreground disabled:opacity-40" onClick={() => patchSeries(i, { ...series, points: [...series.points, [0, 0]] })}>
            {t("chartEditor:addRow")}
          </button>
        </div>
      ))}
      <button type="button" disabled={atSeriesCap} className="self-start text-xs text-muted-foreground hover:text-foreground disabled:opacity-40" onClick={() => onChange({ series: [...data.series, { name: `series ${data.series.length + 1}`, points: [[0, 0]] }] })}>
        {t("chartEditor:addSeries")}
      </button>
    </div>
  );
}

function RadarEditor({ data, onChange, t }: { data: RadarData; onChange: (d: ResolvedChart["data"]) => void; t: TFn }) {
  const totalPoints = data.series.reduce((sum, s) => sum + s.values.length, 0);
  const atPointCap = totalPoints + data.series.length > CHART_LIMITS.maxPoints;
  const setIndicator = (i: number, next: RadarData["indicators"][number]) => {
    onChange({ ...data, indicators: data.indicators.map((ind, j) => (j === i ? next : ind)) });
  };
  const setValue = (s: number, i: number, v: number | null) => {
    onChange({
      ...data,
      series: data.series.map((entry, j) => (j === s ? { ...entry, values: entry.values.map((x, k) => (k === i ? (v as number) : x)) } : entry)),
    });
  };
  return (
    <div className="flex flex-col gap-2">
      <span className={sectionClass}>{t("chartEditor:data")}</span>
      <div className="overflow-x-auto">
        <table className="text-xs">
          <thead>
            <tr>
              <th className="p-1 text-start font-normal text-muted-foreground">{t("chartEditor:indicator")}</th>
              <th className="p-1 text-start font-normal text-muted-foreground">{t("chartEditor:max")}</th>
              {data.series.map((s, i) => (
                <th key={i} className="p-1 font-normal">
                  <input
                    className={cellClass}
                    value={s.name}
                    onChange={(e) => onChange({ ...data, series: data.series.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })}
                  />
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {data.indicators.map((ind, i) => (
              <tr key={i}>
                <td className="p-1"><input className={cellClass} value={ind.name} onChange={(e) => setIndicator(i, { ...ind, name: e.target.value })} /></td>
                <td className="p-1">{numCell(ind.max, (v) => setIndicator(i, { ...ind, max: v as number }))}</td>
                {data.series.map((s, j) => (
                  <td key={j} className="p-1">{numCell(s.values[i], (v) => setValue(j, i, v))}</td>
                ))}
                <td className="p-1">
                  {data.indicators.length > 1 && (
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => onChange({
                        indicators: data.indicators.filter((_, j) => j !== i),
                        series: data.series.map((s) => ({ ...s, values: s.values.filter((_, j) => j !== i) })),
                      })}
                    >×</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button
        type="button"
        disabled={atPointCap}
        className="self-start text-xs text-muted-foreground hover:text-foreground disabled:opacity-40"
        onClick={() => onChange({
          indicators: [...data.indicators, { name: `axis ${data.indicators.length + 1}`, max: 10 }],
          series: data.series.map((s) => ({ ...s, values: [...s.values, 0] })),
        })}
      >
        {t("chartEditor:addRow")}
      </button>
    </div>
  );
}

function HeatmapEditor({ data, onChange, t }: { data: HeatmapData; onChange: (d: ResolvedChart["data"]) => void; t: TFn }) {
  const atPointCap = data.values.length >= CHART_LIMITS.maxPoints;
  const setValue = (i: number, tuple: [number, number, number]) => {
    onChange({ ...data, values: data.values.map((v, j) => (j === i ? tuple : v)) });
  };
  const listEditor = (key: "xCategories" | "yCategories", label: string) => (
    <label className={labelClass} key={key}>
      {label}
      <input
        className={inputClass}
        value={data[key].join(", ")}
        onChange={(e) => onChange({ ...data, [key]: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })}
      />
    </label>
  );
  return (
    <div className="flex flex-col gap-2">
      <span className={sectionClass}>{t("chartEditor:data")}</span>
      <div className="grid grid-cols-2 gap-2">
        {listEditor("xCategories", t("chartEditor:xCategories"))}
        {listEditor("yCategories", t("chartEditor:yCategories"))}
      </div>
      {data.values.map((tuple, i) => (
        <span key={i} className="inline-flex items-center gap-1 text-xs">
          {numCell(tuple[0], (v) => setValue(i, [v as number, tuple[1], tuple[2]]))}
          {numCell(tuple[1], (v) => setValue(i, [tuple[0], v as number, tuple[2]]))}
          {numCell(tuple[2], (v) => setValue(i, [tuple[0], tuple[1], v as number]))}
          <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => onChange({ ...data, values: data.values.filter((_, j) => j !== i) })}>×</button>
        </span>
      ))}
      <button type="button" disabled={atPointCap} className="self-start text-xs text-muted-foreground hover:text-foreground disabled:opacity-40" onClick={() => onChange({ ...data, values: [...data.values, [0, 0, 0]] })}>
        {t("chartEditor:addRow")}
      </button>
    </div>
  );
}

function TreemapEditor({ data, onChange, t }: { data: TreemapData; onChange: (d: ResolvedChart["data"]) => void; t: TFn }) {
  return (
    <div className="flex flex-col gap-2">
      <span className={sectionClass}>{t("chartEditor:data")}</span>
      <TreeNodes nodes={data.nodes} onChange={(nodes) => onChange({ nodes })} t={t} depth={1} />
    </div>
  );
}

function TreeNodes({ nodes, onChange, t, depth }: { nodes: TreeDatum[]; onChange: (n: TreeDatum[]) => void; t: TFn; depth: number }) {
  const patch = (i: number, next: TreeDatum) => onChange(nodes.map((n, j) => (j === i ? next : n)));
  return (
    <div className="flex flex-col gap-1 ps-3">
      {nodes.map((node, i) => (
        <div key={i} className="flex flex-col gap-1">
          <span className="inline-flex items-center gap-1 text-xs">
            <input className={cellClass} value={node.name} onChange={(e) => patch(i, { ...node, name: e.target.value })} />
            {numCell(node.value, (v) => patch(i, { ...node, value: v === null ? undefined : v }))}
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground disabled:opacity-40"
              title={t("chartEditor:addChild")}
              disabled={depth >= CHART_LIMITS.maxTreeDepth}
              onClick={() => patch(i, { ...node, children: [...(node.children ?? []), { name: "node", value: 1 }] })}
            >+</button>
            {nodes.length > 1 && (
              <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => onChange(nodes.filter((_, j) => j !== i))}>×</button>
            )}
          </span>
          {node.children && (
            <TreeNodes nodes={node.children} onChange={(children) => patch(i, { ...node, children })} t={t} depth={depth + 1} />
          )}
        </div>
      ))}
    </div>
  );
}

function MapEditor({ data, onChange, onError, t }: { data: MapData; onChange: (d: ResolvedChart["data"]) => void; onError: ErrorSink; t: TFn }) {
  const [geoText, setGeoText] = useState(() => JSON.stringify(data.geometry, null, 2));
  const [geoError, setGeoError] = useState("");
  const atRegionCap = data.regions.length >= CHART_LIMITS.maxPoints;
  useEffect(() => () => onError(null), [onError]);
  const setRegion = (i: number, next: MapData["regions"][number]) => {
    onChange({ ...data, regions: data.regions.map((r, j) => (j === i ? next : r)) });
  };
  return (
    <div className="flex flex-col gap-2">
      <span className={sectionClass}>{t("chartEditor:data")}</span>
      {data.regions.map((region, i) => (
        <span key={i} className="inline-flex items-center gap-1 text-xs">
          <input className={cellClass} value={region.name} onChange={(e) => setRegion(i, { ...region, name: e.target.value })} />
          {numCell(region.value, (v) => setRegion(i, { ...region, value: v }))}
          {data.regions.length > 1 && (
            <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => onChange({ ...data, regions: data.regions.filter((_, j) => j !== i) })}>×</button>
          )}
        </span>
      ))}
      <button type="button" disabled={atRegionCap} className="self-start text-xs text-muted-foreground hover:text-foreground disabled:opacity-40" onClick={() => onChange({ ...data, regions: [...data.regions, { name: `Region ${data.regions.length + 1}`, value: 0 }] })}>
        {t("chartEditor:addRow")}
      </button>
      <label className={labelClass}>
        {t("chartEditor:geometryJson")}
        <textarea
          className={`${inputClass} font-mono`}
          rows={8}
          spellCheck={false}
          value={geoText}
          onChange={(e) => {
            setGeoText(e.target.value);
            const parsed = parseJson(e.target.value);
            if (parsed.ok) {
              setGeoError("");
              onError(null);
              onChange({ ...data, geometry: parsed.value as Record<string, unknown> });
            } else {
              setGeoError(parsed.error);
              onError(parsed.error);
            }
          }}
        />
      </label>
      {geoError && <p className="text-xs text-destructive">{geoError}</p>}
    </div>
  );
}
