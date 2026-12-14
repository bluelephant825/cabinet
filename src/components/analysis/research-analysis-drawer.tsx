"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "next-themes";
import {
  BarChart3,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Database,
  FileCode2,
  FileDown,
  FilePlus2,
  FileSpreadsheet,
  History,
  Loader2,
  Lock,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { SideDrawer } from "@/components/ui/side-drawer";
import { useSideDrawer } from "@/hooks/use-side-drawer";
import { useVisiblePoller } from "@/hooks/use-visible-poller";
import { useAppStore } from "@/stores/app-store";
import { useTreeStore } from "@/stores/tree-store";
import { isExcelDatasetPath, useAnalysisStore } from "@/stores/analysis-store";
import { Chart } from "@/components/charts/chart";
import { ChartEditor } from "@/components/charts/chart-editor";
import type { ChartInput, ResolvedChart } from "@/lib/charts/types";
import type { TreeNode } from "@/types";
import type {
  AnalysisArtifact,
  AnalysisCell,
  AnalysisSessionSummary,
  AnalysisStep,
  AnalysisVisualization,
  EmbeddingJobStatus,
  EmbeddingStatusResponse,
  EvidenceRef,
  ExportNotebookResponse,
  ExportReportResponse,
  ResearchChatResponse,
  SaveChartToPageResponse,
  XlsxWorkbookInfo,
} from "@/lib/core/generated/types";

function collectMarkdownPages(nodes: TreeNode[], roomPrefix: string): string[] {
  const out: string[] = [];
  const prefix = roomPrefix ? `${roomPrefix.replace(/^\/+|\/+$/g, "")}/` : "";
  const walk = (list: TreeNode[]) => {
    for (const node of list) {
      if (node.type === "file") {
        const p = node.path.replace(/^\/+/, "");
        if (!prefix || p.startsWith(prefix)) {
          out.push(p.endsWith(".md") || p.endsWith(".mdx") ? p : `${p}.md`);
        }
      }
      if (node.children?.length) walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function chartSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "analysis-chart"
  );
}

function roomHref(path: string): string {
  return `/room/${path.split("/").map(encodeURIComponent).join("/")}`;
}

function formatCell(cell: AnalysisCell): string {
  if (cell === null || cell === undefined) return "—";
  if (typeof cell === "number") {
    return Number.isInteger(cell) ? String(cell) : cell.toFixed(4);
  }
  return String(cell);
}

function StepCard({ step }: { step: AnalysisStep }) {
  const [expanded, setExpanded] = useState(false);
  const table = step.table;
  return (
    <div className="rounded-md border border-border bg-muted/20 text-xs">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left hover:bg-muted/40"
        onClick={() => setExpanded((v) => !v)}
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="font-mono font-medium">{step.tool}</span>
        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
          {step.engine}
        </span>
        {step.precision === "approximate" ? (
          <span
            className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
            title={step.approximationReason ?? "Sampled / approximate algorithm result"}
          >
            Approximate
          </span>
        ) : step.precision === "truncated" ? (
          <span
            className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
            title={step.approximationReason ?? "Output truncated by budget/limit"}
          >
            Truncated
          </span>
        ) : (
          <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
            Exact
          </span>
        )}
        <span className="ml-auto text-[10px] text-muted-foreground">
          {table ? `${table.totalRows} rows · ` : ""}
          {step.durationMs} ms
        </span>
      </button>
      {expanded && (
        <div className="space-y-2 border-t border-border px-2.5 py-2">
          {step.approximationReason && (
            <p className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-300">
              <strong>Precision note:</strong> {step.approximationReason}
            </p>
          )}
          {!!step.caveats?.length && (
            <div className="space-y-1">
              {step.caveats.map((c, idx) => (
                <p key={idx} className="rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-300">
                  {c}
                </p>
              ))}
            </div>
          )}
          {table && table.columns.length > 0 && (
            <div className="max-h-56 overflow-auto rounded border border-border bg-background">
              <table className="w-full border-collapse text-[11px]">
                <thead className="sticky top-0 bg-muted/90">
                  <tr>
                    {table.columns.map((col) => (
                      <th key={col} className="border-b border-border px-2 py-1 text-left font-medium">
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.slice(0, 20).map((row, rIdx) => (
                    <tr key={rIdx} className="border-b border-border/50 last:border-b-0">
                      {row.map((cell, cIdx) => (
                        <td key={cIdx} className="max-w-44 truncate px-2 py-1">
                          {formatCell(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function humanCategoryLabel(cat: string): string {
  switch (cat) {
    case "graph_structure":
      return "Knowledge Graph";
    case "tabular":
      return "Dataset";
    case "document_match":
      return "Source Documents";
    case "caveat":
      return "Caveat";
    default:
      return cat;
  }
}

function pageStemTitle(pagePath: string): string {
  const stem = pagePath.split("/").pop()?.replace(/\.md$/i, "") ?? pagePath;
  return stem.replace(/[-_]+/g, " ");
}

function EvidenceItem({ ev }: { ev: EvidenceRef }) {
  return (
    <li className="rounded border border-border/70 bg-background p-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        {ev.pagePath ? (
          <a
            href={roomHref(ev.pagePath)}
            className="font-medium text-primary underline underline-offset-2"
            title={ev.pagePath}
          >
            {pageStemTitle(ev.pagePath)}
          </a>
        ) : ev.datasetPath ? (
          <span className="font-mono text-[11px] font-medium text-foreground">{ev.datasetPath}</span>
        ) : ev.nodeId ? (
          <span className="font-medium text-foreground">{ev.nodeId.split(":").pop()}</span>
        ) : (
          <span className="font-medium text-foreground">{ev.kind}</span>
        )}
        {ev.pagePath && (
          <span className="truncate font-mono text-[10px] text-muted-foreground max-w-52">
            {ev.pagePath}
          </span>
        )}
        {ev.provenance && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {ev.provenance}
          </span>
        )}
        {typeof ev.confidence === "number" && (
          <span className="text-[10px] text-muted-foreground">
            {Math.round(ev.confidence * 100)}% conf
          </span>
        )}
        {ev.validationStatus && (
          <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
            {ev.validationStatus}
          </span>
        )}
      </div>
      {ev.quote && (
        <blockquote className="mt-1.5 border-l-2 border-border pl-2 text-[11px] text-muted-foreground">
          {ev.quote.length > 240 ? `${ev.quote.slice(0, 240)}...` : ev.quote}
        </blockquote>
      )}
    </li>
  );
}

interface ProviderOption {
  id: string;
  label: string;
}

function ChartAppendTargetPicker({
  activeRoom,
  vizTitle,
  mode,
  path,
  onModeChange,
  onPathChange,
}: {
  activeRoom: string;
  vizTitle: string;
  mode: "create" | "append";
  path: string;
  onModeChange: (mode: "create" | "append") => void;
  onPathChange: (path: string) => void;
}) {
  const treeNodes = useTreeStore((s) => s.nodes);
  const roomMarkdownPages = useMemo(
    () => collectMarkdownPages(treeNodes, activeRoom),
    [treeNodes, activeRoom]
  );

  return (
    <>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className={`rounded px-2 py-0.5 text-[11px] font-medium ${
            mode === "create"
              ? "bg-primary text-primary-foreground"
              : "bg-background text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => {
            onModeChange("create");
            const prefix = activeRoom
              ? `${activeRoom.replace(/^\/+|\/+$/g, "")}/`
              : "";
            onPathChange(`${prefix}charts/${chartSlug(vizTitle)}.md`);
          }}
        >
          New Page
        </button>
        <button
          type="button"
          className={`rounded px-2 py-0.5 text-[11px] font-medium ${
            mode === "append"
              ? "bg-primary text-primary-foreground"
              : "bg-background text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => {
            onModeChange("append");
            if (roomMarkdownPages.length > 0) {
              onPathChange(roomMarkdownPages[0]);
            }
          }}
        >
          Append to Existing Page
        </button>
      </div>

      {mode === "append" && roomMarkdownPages.length > 0 ? (
        <label className="block space-y-1 text-[11px] text-muted-foreground">
          <span>Target Page</span>
          <select
            aria-label="Target existing page"
            value={path}
            onChange={(e) => onPathChange(e.target.value)}
            className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
          >
            {roomMarkdownPages.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <label className="block space-y-1 text-[11px] text-muted-foreground">
          <span>Page Path (.md)</span>
          <input
            type="text"
            aria-label="Target page path"
            value={path}
            onChange={(e) => onPathChange(e.target.value)}
            placeholder="charts/my-chart.md"
            className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs text-foreground"
          />
        </label>
      )}
    </>
  );
}

export function ResearchAnalysisDrawer() {
  const { resolvedTheme } = useTheme();
  const chartTheme: "light" | "dark" = resolvedTheme === "dark" ? "dark" : "light";

  const activeRoom = useAppStore((s) => {
    const p = s.section.cabinetPath;
    return !p || p === "." ? "" : p;
  });
  const isOpen = useAnalysisStore((s) => s.isOpen);
  const close = useAnalysisStore((s) => s.close);
  const activeSessionId = useAnalysisStore((s) => s.activeSessionId);
  const setActiveSessionId = useAnalysisStore((s) => s.setActiveSessionId);
  const datasets = useAnalysisStore((s) => s.datasets);
  const datasetSheets = useAnalysisStore((s) => s.datasetSheets);
  const setDatasetSheets = useAnalysisStore((s) => s.setDatasetSheets);
  const removeDataset = useAnalysisStore((s) => s.removeDataset);
  const graphScope = useAnalysisStore((s) => s.graphScope);
  const clearGraphScope = useAnalysisStore((s) => s.clearGraphScope);
  const draftQuestion = useAnalysisStore((s) => s.draftQuestion);
  const setDraftQuestion = useAnalysisStore((s) => s.setDraftQuestion);
  const resetSession = useAnalysisStore((s) => s.resetSession);
  const selectedTreePath = useTreeStore((s) => s.selectedPath);
  const loadTree = useTreeStore((s) => s.loadTree);

  const drawer = useSideDrawer({
    isOpen,
    storageKey: "cabinet-research-analysis-drawer-width",
    minWidth: 420,
    maxWidth: 860,
    defaultWidth: 560,
  });

  const [tab, setTab] = useState<"investigate" | "history">("investigate");
  const [artifact, setArtifact] = useState<AnalysisArtifact | null>(null);
  const [activePrompt, setActivePrompt] = useState<string | null>(null);
  const [lastAnswer, setLastAnswer] = useState<string | null>(null);
  const [aiMode, setAiMode] = useState<string | null>(null);
  const [aiModel, setAiModel] = useState<string | null>(null);
  const [aiNotice, setAiNotice] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedProvider, setSelectedProvider] = useState<string>("");
  const [providerOptions, setProviderOptions] = useState<ProviderOption[]>([]);

  const [sessions, setSessions] = useState<AnalysisSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);

  const [exporting, setExporting] = useState(false);
  const [exportedReport, setExportedReport] = useState<ExportReportResponse | null>(null);
  const [exportingNotebook, setExportingNotebook] = useState(false);
  const [exportedNotebook, setExportedNotebook] = useState<ExportNotebookResponse | null>(null);

  // Excel workbook sheet metadata cache (fetched via xlsx-sidecar without executing macros)
  const [workbookMeta, setWorkbookMeta] = useState<Record<string, XlsxWorkbookInfo>>({});

  // Open in Chart Editor modal state (reuses Cabinet's existing ChartEditor)
  const [editingViz, setEditingViz] = useState<AnalysisVisualization | null>(null);
  const [savingVizEdit, setSavingVizEdit] = useState(false);

  // Save Chart to Page inline panel state
  const [saveChartVizId, setSaveChartVizId] = useState<string | null>(null);
  const [saveChartMode, setSaveChartMode] = useState<"create" | "append">("create");
  const [saveChartPath, setSaveChartPath] = useState<string>("");
  const [saveChartHeading, setSaveChartHeading] = useState<string>("");
  const [savingChartToPage, setSavingChartToPage] = useState(false);
  const [savedCharts, setSavedCharts] = useState<Record<string, SaveChartToPageResponse>>({});

  // Local-first semantic embedding index status + background sync/cancel state
  const [embeddingStatus, setEmbeddingStatus] = useState<EmbeddingStatusResponse | null>(null);
  const [embeddingJob, setEmbeddingJob] = useState<EmbeddingJobStatus | null>(null);
  const [syncingEmbeddings, setSyncingEmbeddings] = useState(false);

  const effectiveGraphPath = useMemo(() => {
    if (graphScope?.graphPath) return graphScope.graphPath;
    const prefix = activeRoom ? `${activeRoom.replace(/^\/+|\/+$/g, "")}/` : "";
    return `${prefix}wiki/graph.json`;
  }, [graphScope?.graphPath, activeRoom]);

  const embeddingStatusAbortRef = useRef<AbortController | null>(null);
  const refreshEmbeddingStatus = useCallback(async () => {
    embeddingStatusAbortRef.current?.abort();
    const controller = new AbortController();
    embeddingStatusAbortRef.current = controller;
    try {
      const res = await fetch(
        `/api/analysis/embeddings/status?graphPath=${encodeURIComponent(effectiveGraphPath)}`,
        { signal: controller.signal }
      );
      if (controller.signal.aborted) return;
      if (res.ok) {
        const data = (await res.json()) as EmbeddingStatusResponse;
        if (!controller.signal.aborted) setEmbeddingStatus(data);
      }
    } catch {
      // Ignore transient/aborted embedding status errors
    }
  }, [effectiveGraphPath]);

  useEffect(() => {
    if (!isOpen) {
      embeddingStatusAbortRef.current?.abort();
      return;
    }
    void refreshEmbeddingStatus();
    return () => {
      embeddingStatusAbortRef.current?.abort();
    };
  }, [isOpen, refreshEmbeddingStatus]);

  const activeEmbeddingJobId =
    embeddingJob && (embeddingJob.state === "queued" || embeddingJob.state === "running")
      ? embeddingJob.jobId
      : null;

  useVisiblePoller({
    key: `${effectiveGraphPath}::${activeEmbeddingJobId ?? ""}`,
    intervalMs: 500,
    maxBackoffMs: 8000,
    enabled: isOpen && activeEmbeddingJobId !== null,
    fireImmediately: true,
    poll: async (signal) => {
      if (!activeEmbeddingJobId) return "stop";
      const res = await fetch(
        `/api/analysis/embeddings/jobs/${encodeURIComponent(activeEmbeddingJobId)}`,
        { signal }
      );
      if (res.status === 404) {
        setSyncingEmbeddings(false);
        setEmbeddingJob(null);
        void refreshEmbeddingStatus();
        return "stop";
      }
      if (!res.ok) return "error";
      const st = (await res.json()) as EmbeddingJobStatus;
      if (signal.aborted) return "continue";
      setEmbeddingJob((prev) => (prev && prev.jobId !== st.jobId ? prev : st));
      if (st.state !== "queued" && st.state !== "running") {
        setSyncingEmbeddings(false);
        void refreshEmbeddingStatus();
        return "stop";
      }
      return "continue";
    },
  });

  const handleSyncEmbeddings = async () => {
    if (syncingEmbeddings) return;
    setSyncingEmbeddings(true);
    setError(null);
    try {
      const res = await fetch("/api/analysis/embeddings/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          graphPath: effectiveGraphPath,
          background: true,
          selection: {
            roomPath: activeRoom || undefined,
            allowCloudEmbeddings: false,
          },
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errBody.error || `Embedding sync failed (${res.status})`);
      }
      const job = (await res.json()) as EmbeddingJobStatus;
      setEmbeddingJob(job);
      if (job.state !== "queued" && job.state !== "running") {
        setSyncingEmbeddings(false);
        void refreshEmbeddingStatus();
      }
    } catch (err) {
      setSyncingEmbeddings(false);
      setError(err instanceof Error ? err.message : "Failed to sync local embeddings");
    }
  };

  const handleCancelEmbeddingJob = async () => {
    if (!embeddingJob) return;
    try {
      await fetch(`/api/analysis/embeddings/jobs/${encodeURIComponent(embeddingJob.jobId)}/cancel`, {
        method: "POST",
      });
      setSyncingEmbeddings(false);
      setEmbeddingJob((prev) => (prev ? { ...prev, state: "cancelled" } : null));
    } catch {
      // Ignore
    }
  };

  // Inspect attached `.xlsx`/`.xlsm` workbooks via `xlsx-sidecar` for sheet selection
  useEffect(() => {
    if (!isOpen) return;
    const excelDatasets = datasets.filter(isExcelDatasetPath);
    if (excelDatasets.length === 0) return;
    let cancelled = false;
    for (const ds of excelDatasets) {
      if (workbookMeta[ds]) continue;
      void fetch(`/api/analysis/xlsx/sheets?path=${encodeURIComponent(ds)}`)
        .then((res) => (res.ok ? (res.json() as Promise<XlsxWorkbookInfo>) : null))
        .then((info) => {
          if (!cancelled && info) {
            setWorkbookMeta((prev) => ({ ...prev, [ds]: info }));
          }
        })
        .catch(() => {
          // Ignore transient metadata errors
        });
    }
    return () => {
      cancelled = true;
    };
  }, [isOpen, datasets, workbookMeta]);

  // Discover ready AI providers (configured API/Ollama + installed CLI agents)
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    void (async () => {
      const opts: ProviderOption[] = [];
      const seen = new Set<string>();
      try {
        const res = await fetch("/api/ai/manager/overview");
        if (res.ok) {
          const data = (await res.json()) as {
            catalog?: {
              providers?: Array<{
                id: string;
                name: string;
                executionKind?: string;
                enabled?: boolean;
                configured?: boolean;
                reachable?: boolean;
              }>;
            };
          };
          for (const p of data.catalog?.providers ?? []) {
            if (!p.enabled) continue;
            const ready =
              (p.executionKind === "http_api" && p.configured) ||
              (p.executionKind === "local_runtime" && p.reachable);
            if (ready && !seen.has(p.id)) {
              seen.add(p.id);
              opts.push({
                id: p.id,
                label:
                  p.executionKind === "local_runtime"
                    ? `${p.name} (Local)`
                    : `${p.name} (API)`,
              });
            }
          }
        }
      } catch {
        // Ignore
      }
      try {
        const res = await fetch("/api/agents/providers");
        if (res.ok) {
          const data = (await res.json()) as {
            providers?: Array<{
              id: string;
              name: string;
              enabled?: boolean;
              available?: boolean;
            }>;
          };
          for (const p of data.providers ?? []) {
            if (p.id === "ollama") continue;
            if (p.enabled && p.available && !seen.has(p.id)) {
              seen.add(p.id);
              opts.push({ id: p.id, label: `${p.name} (CLI)` });
            }
          }
        }
      } catch {
        // Ignore
      }
      if (!cancelled) {
        setProviderOptions(opts);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  const fetchSessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const qs = activeRoom ? `?roomPath=${encodeURIComponent(activeRoom)}&limit=50` : "?limit=50";
      const res = await fetch(`/api/analysis/sessions${qs}`);
      if (res.ok) {
        const list = (await res.json()) as AnalysisSessionSummary[];
        setSessions(list);
      }
    } catch {
      // Ignore transient network errors
    } finally {
      setLoadingSessions(false);
    }
  }, [activeRoom]);

  useEffect(() => {
    if (isOpen && tab === "history") {
      void fetchSessions();
    }
  }, [isOpen, tab, fetchSessions]);

  const loadSession = useCallback(
    async (id: string) => {
      setError(null);
      try {
        const res = await fetch(`/api/analysis/sessions/${encodeURIComponent(id)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const loaded = (await res.json()) as AnalysisArtifact;
        const loadedConclusions = loaded.conclusions ?? [];
        setArtifact(loaded);
        setActiveSessionId(loaded.id);
        setActivePrompt(loaded.question ?? loaded.prompts?.[0] ?? loaded.title ?? null);
        setLastAnswer(loadedConclusions[loadedConclusions.length - 1]?.summary ?? null);
        setAiMode(loadedConclusions.length > 0 ? "gateway" : "deterministic");
        setAiModel(null);
        setAiNotice(null);
        setExportedReport(null);
        setExportedNotebook(null);
        setTab("investigate");
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load session");
      }
    },
    [setActiveSessionId],
  );

  const deleteSession = useCallback(
    async (id: string) => {
      try {
        const res = await fetch(`/api/analysis/sessions/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        if (res.ok) {
          setSessions((prev) => prev.filter((s) => s.id !== id));
          if (activeSessionId === id) {
            setArtifact(null);
            setActiveSessionId(null);
          }
        }
      } catch {
        // Ignore
      }
    },
    [activeSessionId, setActiveSessionId],
  );

  const handleAsk = async (questionOverride?: string) => {
    const q = (questionOverride ?? draftQuestion).trim();
    if (!q || running) return;
    setRunning(true);
    setActivePrompt(q);
    setError(null);
    setExportedReport(null);
    setExportedNotebook(null);
    try {
      const filteredSheets: Record<string, string[]> = {};
      for (const ds of datasets) {
        const sel = datasetSheets[ds];
        if (sel && sel.length > 0) {
          filteredSheets[ds] = sel;
        }
      }
      const activePagePath =
        selectedTreePath && /\.(md|mdx)$/i.test(selectedTreePath) ? selectedTreePath : undefined;
      const res = await fetch("/api/analysis/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: q,
          sessionId: activeSessionId,
          roomPath: activeRoom || "",
          datasets,
          datasetSheets: Object.keys(filteredSheets).length > 0 ? filteredSheets : undefined,
          graphScope,
          activePagePath,
          providerId: selectedProvider || undefined,
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errBody.error || `Request failed (${res.status})`);
      }
      const data = (await res.json()) as ResearchChatResponse;
      setArtifact(data.artifact);
      setActiveSessionId(data.sessionId);
      setActivePrompt(data.artifact.question ?? q);
      setLastAnswer(data.answer);
      setAiMode(data.aiMode);
      setAiModel(data.aiModel ?? null);
      setAiNotice(data.aiNotice ?? null);
      setDraftQuestion("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Investigation failed");
    } finally {
      setRunning(false);
    }
  };

  const handleExportReport = async () => {
    if (!artifact || exporting) return;
    setExporting(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/analysis/sessions/${encodeURIComponent(artifact.id)}/export-report`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: artifact.title,
            includeTables: true,
            includeEvidence: true,
          }),
        },
      );
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errBody.error || `Export failed (${res.status})`);
      }
      const out = (await res.json()) as ExportReportResponse;
      setExportedReport(out);
      void loadTree({ fresh: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to export report");
    } finally {
      setExporting(false);
    }
  };

  const handleExportNotebook = async () => {
    if (!artifact || exportingNotebook) return;
    setExportingNotebook(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/analysis/sessions/${encodeURIComponent(artifact.id)}/export-ipynb`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: artifact.title,
            preserveInputs: true,
          }),
        },
      );
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errBody.error || `Notebook export failed (${res.status})`);
      }
      const out = (await res.json()) as ExportNotebookResponse;
      setExportedNotebook(out);
      void loadTree({ fresh: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to export notebook");
    } finally {
      setExportingNotebook(false);
    }
  };

  const openSaveChartPanel = (viz: AnalysisVisualization) => {
    const defaultSlug = chartSlug(viz.title || "chart");
    const prefix = activeRoom ? `${activeRoom.replace(/^\/+|\/+$/g, "")}/` : "";
    setSaveChartVizId(viz.id);
    setSaveChartMode("create");
    setSaveChartHeading(viz.title || "Analysis Visualization");
    setSaveChartPath(`${prefix}charts/${defaultSlug}.md`);
  };

  const handleSaveChartToPage = async (viz: AnalysisVisualization) => {
    if (!artifact || savingChartToPage) return;
    setSavingChartToPage(true);
    setError(null);
    try {
      const target = saveChartPath.trim();
      if (!target) {
        throw new Error("Please specify a target page path");
      }
      const res = await fetch(
        `/api/analysis/sessions/${encodeURIComponent(artifact.id)}/save-chart`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            visualizationId: viz.id,
            chartSpec: viz.echartsOption,
            targetPath: target,
            mode: saveChartMode,
            heading: saveChartHeading.trim() || viz.title,
          }),
        },
      );
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errBody.error || `Save chart failed (${res.status})`);
      }
      const out = (await res.json()) as SaveChartToPageResponse;
      setSavedCharts((prev) => ({ ...prev, [viz.id]: out }));
      setSaveChartVizId(null);
      void loadTree({ fresh: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save chart to page");
    } finally {
      setSavingChartToPage(false);
    }
  };

  const handleApplyChartEditor = async (updated: ChartInput) => {
    if (!artifact || !editingViz || savingVizEdit) return;
    setSavingVizEdit(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/analysis/sessions/${encodeURIComponent(artifact.id)}/visualizations/${encodeURIComponent(editingViz.id)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            echartsOption: updated,
            title:
              typeof (updated as { title?: unknown }).title === "string"
                ? (updated as { title: string }).title
                : editingViz.title,
            chartType:
              typeof (updated as { type?: unknown }).type === "string"
                ? (updated as { type: string }).type
                : editingViz.chartType,
          }),
        },
      );
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errBody.error || `Failed to save chart changes (${res.status})`);
      }
      const savedViz = (await res.json()) as AnalysisVisualization;
      setArtifact((prev) =>
        prev
          ? {
              ...prev,
              visualizations: (prev.visualizations ?? []).map((v) =>
                v.id === savedViz.id ? savedViz : v,
              ),
            }
          : prev,
      );
      setEditingViz(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to apply chart editor changes");
    } finally {
      setSavingVizEdit(false);
    }
  };

  if (!drawer.shouldRender) return null;

  const hasSubgraphSelection = (graphScope?.subgraphNodeIds?.length ?? 0) > 0;
  const starterPrompts = hasSubgraphSelection
    ? [
        "Which concepts are most central in this selection and what evidence supports them?",
        "Run Personalized PageRank from this selection to rank the most relevant related concepts.",
        "Find candidate semantic bridges between distant concepts in this selection.",
        "Trace contradiction and claim cascades depending on contested or superseded nodes.",
      ]
    : graphScope
      ? [
          "Find candidate semantic bridges between distant or disconnected concepts (with evidence).",
          "Cluster semantically related documents, entities, and claims across different terminology.",
          "Trace contradiction and claim cascades to find conclusions depending on contested sources.",
          "Run k-core decomposition to reveal the resilient backbone core vs periphery.",
        ]
      : datasets.length > 0
        ? [
            "Profile this dataset, summarize key distributions, and highlight anomalies.",
            "Compute correlations between numeric columns and chart the strongest pattern.",
            "Combine this dataset with relevant findings from my knowledge base.",
          ]
        : [
            "Find candidate semantic bridges between distant concepts in my Wiki.",
            "Run k-core decomposition and identify backbone concepts vs orphan pages.",
            "Trace contradiction and claim cascades across contested or superseded sources.",
          ];

  const steps = artifact?.steps ?? [];
  const evidence = artifact?.evidence ?? [];
  const evidenceById = new Map<string, EvidenceRef>(evidence.map((e) => [e.id, e]));
  const observations = (artifact?.observations ?? []).filter(
    (o) => !o.statement.includes("matched 0 pages"),
  );
  const deterministicObservations = observations.filter((o) => o.category !== "semantic_hypothesis");
  const semanticHypotheses = observations.filter((o) => o.category === "semantic_hypothesis");
  const visualizations = artifact?.visualizations ?? [];
  const conclusions = artifact?.conclusions ?? [];
  const displayedPrompts =
    artifact?.prompts && artifact.prompts.length > 0
      ? artifact.prompts
      : artifact?.question
        ? [artifact.question]
        : activePrompt
          ? [activePrompt]
          : [];
  const isLlmSynthesis = aiMode === "gateway" || aiMode === "cli_synthesis";

  return (
    <SideDrawer drawer={drawer} onScrimClick={close}>
      <div className="flex h-full flex-col">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="h-4 w-4 shrink-0 text-primary" />
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold">AI Research &amp; Knowledge Analysis</h2>
              <p className="truncate text-[11px] text-muted-foreground">
                Polars · petgraph · Source Documents (Read-Only)
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant={tab === "investigate" ? "secondary" : "ghost"}
              className="h-7 px-2 text-xs"
              onClick={() => setTab("investigate")}
            >
              Investigate
            </Button>
            <Button
              size="sm"
              variant={tab === "history" ? "secondary" : "ghost"}
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => setTab("history")}
            >
              <History className="h-3.5 w-3.5" />
              History
            </Button>
            {artifact && (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                title="New investigation"
                onClick={() => {
                  resetSession();
                  setArtifact(null);
                  setActivePrompt(null);
                  setLastAnswer(null);
                  setExportedReport(null);
                  setExportedNotebook(null);
                  setAiNotice(null);
                }}
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            )}
            <Button size="icon" variant="ghost" className="h-7 w-7" onClick={close} aria-label="Close research drawer">
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Active Scope Chips */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-4 py-2 text-xs">
          {datasets.map((ds) => {
            const isExcel = isExcelDatasetPath(ds);
            return (
              <span
                key={ds}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-[11px]"
              >
                {isExcel ? (
                  <FileSpreadsheet className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Database className="h-3 w-3 text-blue-500" />
                )}
                <span className="max-w-44 truncate">{ds}</span>
                <button
                  type="button"
                  aria-label={`Remove dataset ${ds}`}
                  className="text-muted-foreground hover:text-foreground"
                  onClick={() => removeDataset(ds)}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            );
          })}
          {graphScope && (
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-[11px]">
              <Network className="h-3 w-3 text-emerald-500" />
              <span>
                {graphScope.subgraphNodeIds && graphScope.subgraphNodeIds.length > 0
                  ? `Subgraph (${graphScope.subgraphNodeIds.length} nodes)`
                  : graphScope.graphPath || "Knowledge Graph"}
              </span>
              <button
                type="button"
                aria-label="Clear knowledge graph scope"
                className="text-muted-foreground hover:text-foreground"
                onClick={clearGraphScope}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          {datasets.length === 0 && !graphScope && (
            <span className="text-[11px] text-muted-foreground">
              Room scope: {activeRoom || "Root"} · Right-click any CSV/Excel/Parquet/JSON or select Graph nodes to attach sources.
            </span>
          )}
        </div>

        {/* Excel Workbook Sheet Selector (multi-sheet + read-only macro safety indicator) */}
        {datasets.filter(isExcelDatasetPath).map((ds) => {
          const info = workbookMeta[ds];
          if (!info || info.sheets.length === 0) return null;
          const selected = datasetSheets[ds] ?? [];
          const allSelected = selected.length === 1 && selected[0] === "*";
          const toggleSheet = (sheetName: string) => {
            if (allSelected) {
              setDatasetSheets(ds, [sheetName]);
              return;
            }
            if (selected.includes(sheetName)) {
              setDatasetSheets(
                ds,
                selected.filter((s) => s !== sheetName),
              );
            } else {
              setDatasetSheets(ds, [...selected, sheetName]);
            }
          };
          return (
            <div
              key={`sheets-${ds}`}
              className="border-b border-border bg-muted/10 px-4 py-2 text-[11px] space-y-1.5"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <FileSpreadsheet className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                <span className="font-medium text-foreground">
                  {ds.split("/").pop()} sheets:
                </span>
                {info.isMacroEnabled && (
                  <span
                    className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                    title="Workbook contains VBA macros; Cabinet reads cached worksheet values only and never executes macros."
                  >
                    <ShieldAlert className="h-2.5 w-2.5" />
                    Macros disabled (read-only)
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {info.sheets.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setDatasetSheets(ds, allSelected ? [] : ["*"])}
                    className={`rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                      allSelected
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    All sheets ({info.sheets.filter((s) => !s.hidden).length})
                  </button>
                )}
                {info.sheets.map((sheet) => {
                  const isActive =
                    allSelected ||
                    selected.includes(sheet.name) ||
                    (selected.length === 0 && sheet.index === info.activeTab);
                  return (
                    <button
                      key={sheet.id || sheet.name}
                      type="button"
                      onClick={() => toggleSheet(sheet.name)}
                      title={`${sheet.rowCount} rows × ${sheet.columnCount} cols${sheet.hidden ? " (hidden)" : ""}${sheet.pivotTableCount > 0 ? ` · ${sheet.pivotTableCount} PivotTable(s)` : ""}`}
                      className={`rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                        isActive
                          ? "border-emerald-600/60 bg-emerald-500/15 font-medium text-emerald-800 dark:text-emerald-200"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {sheet.name}
                      <span className="ml-1 opacity-65">({sheet.rowCount}×{sheet.columnCount})</span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}

        {/* Local-first Semantic Embedding Index Bar */}
        {embeddingStatus && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/10 px-4 py-1.5 text-[11px]">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                title="Private documents stay on-device. Cloud embeddings are disabled by default and require explicit opt-in."
              >
                <Lock className="h-2.5 w-2.5" />
                Local-only
              </span>
              <span className="truncate text-muted-foreground">
                Semantic index:{" "}
                <strong className="font-medium text-foreground">
                  {embeddingStatus.activeSpec
                    ? `${embeddingStatus.activeSpec.providerId}/${embeddingStatus.activeSpec.modelId} (${embeddingStatus.itemCount} items)`
                    : "Ready on demand (local-first)"}
                </strong>
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {syncingEmbeddings && embeddingJob ? (
                <>
                  <span className="text-[10px] text-muted-foreground">
                    {Math.round(embeddingJob.progressPct)}% ({embeddingJob.processedItems}/
                    {embeddingJob.totalItems})
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-1.5 text-[10px] text-destructive"
                    onClick={() => void handleCancelEmbeddingJob()}
                  >
                    Cancel
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 gap-1 px-1.5 text-[10px]"
                  onClick={() => void handleSyncEmbeddings()}
                  title="Incrementally update Cabinet's local rebuildable vector index"
                >
                  <RefreshCw className="h-2.5 w-2.5" />
                  Sync Index
                </Button>
              )}
            </div>
          </div>
        )}

        {/* Body */}
        {tab === "history" ? (
          <div className="flex-1 overflow-y-auto p-4 space-y-2">
            {loadingSessions && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading persisted investigations...
              </div>
            )}
            {!loadingSessions && sessions.length === 0 && (
              <p className="text-xs text-muted-foreground">
                No saved investigations yet. Ask a research question to create one.
              </p>
            )}
            {sessions.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between gap-2 rounded-md border border-border p-2.5 text-xs hover:bg-muted/30"
              >
                <button
                  type="button"
                  className="min-w-0 flex-1 text-left"
                  onClick={() => void loadSession(s.id)}
                >
                  <div className="truncate font-medium">{s.title}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {s.stepCount} steps · {s.evidenceCount} evidence refs ·{" "}
                    {new Date(s.updatedAt).toLocaleString()}
                  </div>
                </button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive"
                  onClick={() => void deleteSession(s.id)}
                  aria-label="Delete session"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {error && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                {error}
              </div>
            )}

            {aiNotice && (
              <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-800 dark:text-amber-200">
                {aiNotice}
              </div>
            )}

            {!artifact && !running && (
              <div className="space-y-3 py-4">
                <p className="text-xs text-muted-foreground">
                  Ask a research question combining structured datasets, your LLM Wiki knowledge graph, and source documents. Deterministic engine findings are always separated from AI interpretations.
                </p>
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium uppercase text-muted-foreground">
                    Suggested investigations
                  </div>
                  {starterPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="block w-full rounded-md border border-border bg-muted/20 px-3 py-2 text-left text-xs hover:bg-muted/50"
                      onClick={() => void handleAsk(prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {displayedPrompts.length > 0 && (
              <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {displayedPrompts.length > 1 ? "Research Questions" : "Research Question"}
                </div>
                <div className="mt-1 space-y-1">
                  {displayedPrompts.map((promptText, idx) => (
                    <p key={idx} className="whitespace-pre-wrap font-medium leading-snug text-foreground">
                      {promptText}
                    </p>
                  ))}
                </div>
              </div>
            )}

            {running && (
              <div className="flex items-center gap-2 rounded-md border border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin text-primary" />
                Planning and executing read-only investigation across Polars, petgraph, and source documents...
              </div>
            )}

            {artifact && (
              <>
                {/* Report Export Action Bar */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs">
                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <span>{steps.length} steps</span>
                    <span>·</span>
                    <span>{evidence.length} evidence refs</span>
                    {aiMode && (
                      <>
                        <span>·</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                          {aiModel || aiMode}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1.5 px-2.5 text-xs"
                      disabled={exporting}
                      onClick={() => void handleExportReport()}
                    >
                      {exporting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <FileDown className="h-3.5 w-3.5" />
                      )}
                      Report (.md)
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1.5 px-2.5 text-xs"
                      disabled={exportingNotebook}
                      onClick={() => void handleExportNotebook()}
                      title="Export reproducible Jupyter notebook with input hashes and preserved snapshots"
                    >
                      {exportingNotebook ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <FileCode2 className="h-3.5 w-3.5" />
                      )}
                      Jupyter (.ipynb)
                    </Button>
                  </div>
                </div>

                {exportedReport && (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs">
                    <span className="truncate">
                      Saved report to <code className="font-mono">{exportedReport.path}</code>
                    </span>
                    <a
                      href={roomHref(exportedReport.path)}
                      className="shrink-0 font-medium text-emerald-700 underline dark:text-emerald-300"
                    >
                      Open Report
                    </a>
                  </div>
                )}

                {exportedNotebook && (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs">
                    <span className="truncate">
                      Saved reproducible notebook to{" "}
                      <code className="font-mono">{exportedNotebook.path}</code> (
                      {exportedNotebook.provenance.inputs.length} hashed input
                      {exportedNotebook.provenance.inputs.length === 1 ? "" : "s"})
                    </span>
                    <a
                      href={roomHref(exportedNotebook.path)}
                      className="shrink-0 font-medium text-blue-700 underline dark:text-blue-300"
                    >
                      Open Notebook
                    </a>
                  </div>
                )}

                {/* 1. Executive Summary / AI Synthesis (Explicitly Separated) */}
                {(lastAnswer || conclusions.length > 0) && (
                  <section className="space-y-2 rounded-md border border-primary/25 bg-primary/5 p-3">
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <Sparkles className="h-3.5 w-3.5 text-primary" />
                      <span>
                        {isLlmSynthesis ? "AI Synthesis & Interpretations" : "Executive Summary"}
                      </span>
                      <span className="ml-auto rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-normal text-primary">
                        {isLlmSynthesis ? "LLM Interpretation" : "Deterministic Summary"}
                      </span>
                    </div>
                    {lastAnswer && (
                      <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">
                        {lastAnswer}
                      </p>
                    )}
                    {conclusions.length > 0 && (
                      <ul className="space-y-2 pt-1">
                        {conclusions.map((c) => (
                          <li key={c.id} className="rounded border border-border/60 bg-background/80 p-2 text-xs">
                            <p>{c.summary}</p>
                            <div className="mt-1 flex flex-wrap gap-1 text-[10px] text-muted-foreground">
                              {(c.supportingStepIds ?? []).map((sid) => (
                                <span key={sid} className="rounded bg-muted px-1 py-0.5 font-mono">
                                  {sid}
                                </span>
                              ))}
                              {(c.evidenceIds ?? []).slice(0, 6).map((eid) => {
                                const ev = evidenceById.get(eid);
                                if (ev?.pagePath) {
                                  return (
                                    <a
                                      key={eid}
                                      href={roomHref(ev.pagePath)}
                                      className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 underline underline-offset-2 dark:text-emerald-300"
                                      title={ev.pagePath}
                                    >
                                      {pageStemTitle(ev.pagePath)}
                                    </a>
                                  );
                                }
                                const cleanLabel =
                                  ev?.datasetPath ??
                                  ev?.nodeId?.split(":").pop() ??
                                  eid.split(":").pop() ??
                                  eid;
                                return (
                                  <span key={eid} className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">
                                    {cleanLabel}
                                  </span>
                                );
                              })}
                            </div>
                            {c.uncertaintyNotes && (
                              <p className="mt-1 text-[11px] italic text-muted-foreground">
                                Caveat: {c.uncertaintyNotes}
                              </p>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                )}

                {/* 2. Deterministic Findings & Structural Observations */}
                {deterministicObservations.length > 0 && (
                  <section className="space-y-2 rounded-md border border-border p-3">
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span>Deterministic Engine Findings</span>
                      <span className="ml-auto rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-normal text-emerald-700 dark:text-emerald-300">
                        Verified Structure / Data
                      </span>
                    </div>
                    <ul className="space-y-1.5 text-xs">
                      {deterministicObservations.map((obs) => (
                        <li key={obs.id} className="flex items-start gap-2">
                          <span className="mt-0.5 shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {humanCategoryLabel(obs.category)}
                          </span>
                          <span className="text-foreground/90">{obs.statement}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {/* 2b. Semantic Candidate Hypotheses (Explicitly Separated from Factual Proof) */}
                {semanticHypotheses.length > 0 && (
                  <section className="space-y-2 rounded-md border border-violet-500/30 bg-violet-500/5 p-3">
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <Sparkles className="h-3.5 w-3.5 text-violet-600 dark:text-violet-400" />
                      <span>Candidate Semantic Hypotheses</span>
                      <span className="ml-auto rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-normal text-violet-700 dark:text-violet-300">
                        Review Required · Not Factual Proof
                      </span>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Suggested via local embedding similarity. Verify supporting source evidence below before adding links to the canonical knowledge graph.
                    </p>
                    <ul className="space-y-1.5 text-xs">
                      {semanticHypotheses.map((obs) => (
                        <li key={obs.id} className="flex items-start gap-2">
                          <span className="mt-0.5 shrink-0 rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                            Hypothesis
                          </span>
                          <span className="text-foreground/90">{obs.statement}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {/* 3. Interactive ECharts Visualizations */}
                {visualizations.length > 0 && (
                  <section className="space-y-2.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <BarChart3 className="h-3.5 w-3.5 text-blue-500" />
                      <span>Interactive Visualizations</span>
                    </div>
                    {visualizations.map((viz) =>
                      viz.echartsOption ? (
                        <div key={viz.id} className="space-y-2 rounded-md border border-border bg-background p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="truncate text-xs font-medium text-foreground">
                              {viz.title}
                            </span>
                            <div className="flex items-center gap-1">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-6 gap-1 px-2 text-[11px]"
                                onClick={() => setEditingViz(viz)}
                                title="Refine this chart in Cabinet's Chart Editor"
                              >
                                <Pencil className="h-3 w-3" />
                                Open in Chart Editor
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-6 gap-1 px-2 text-[11px]"
                                onClick={() =>
                                  saveChartVizId === viz.id
                                    ? setSaveChartVizId(null)
                                    : openSaveChartPanel(viz)
                                }
                                title="Save chart data, config, and analysis provenance into a Cabinet page"
                              >
                                <FilePlus2 className="h-3 w-3" />
                                Save to Page
                              </Button>
                            </div>
                          </div>

                          <Chart
                            chart={viz.echartsOption as unknown as ResolvedChart}
                            height={260}
                            theme={chartTheme}
                          />

                          {saveChartVizId === viz.id && (
                            <div className="space-y-2 rounded border border-border bg-muted/30 p-2.5 text-xs">
                              <ChartAppendTargetPicker
                                activeRoom={activeRoom}
                                vizTitle={viz.title}
                                mode={saveChartMode}
                                path={saveChartPath}
                                onModeChange={setSaveChartMode}
                                onPathChange={setSaveChartPath}
                              />

                              <label className="block space-y-1 text-[11px] text-muted-foreground">
                                <span>Section Heading</span>
                                <input
                                  type="text"
                                  aria-label="Chart section heading"
                                  value={saveChartHeading}
                                  onChange={(e) => setSaveChartHeading(e.target.value)}
                                  className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                                />
                              </label>

                              <div className="flex items-center justify-end gap-1.5">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 px-2 text-xs"
                                  onClick={() => setSaveChartVizId(null)}
                                >
                                  Cancel
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  className="h-7 px-2.5 text-xs"
                                  disabled={savingChartToPage || !saveChartPath.trim()}
                                  onClick={() => void handleSaveChartToPage(viz)}
                                >
                                  {savingChartToPage && (
                                    <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                                  )}
                                  {saveChartMode === "append" ? "Append Chart" : "Create Page"}
                                </Button>
                              </div>
                            </div>
                          )}

                          {savedCharts[viz.id] && (
                            <div className="flex items-center justify-between gap-2 rounded border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px]">
                              <span className="truncate">
                                {savedCharts[viz.id].mode === "append" ? "Appended to" : "Saved to"}{" "}
                                <code className="font-mono">{savedCharts[viz.id].path}</code>
                              </span>
                              <a
                                href={roomHref(savedCharts[viz.id].path)}
                                className="shrink-0 font-medium text-emerald-700 underline dark:text-emerald-300"
                              >
                                Open Page
                              </a>
                            </div>
                          )}
                        </div>
                      ) : null,
                    )}
                  </section>
                )}

                {/* 4. Collapsible Multi-Step Execution Trace */}
                {steps.length > 0 && (
                  <section className="space-y-1.5">
                    <div className="text-xs font-semibold text-muted-foreground uppercase">
                      Execution Trace ({steps.length})
                    </div>
                    {steps.map((step) => (
                      <StepCard key={step.id} step={step} />
                    ))}
                  </section>
                )}

                {/* 5. Traceable Evidence & Provenance Register */}
                {evidence.length > 0 && (
                  <section className="space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold uppercase text-muted-foreground">
                      <BookOpen className="h-3.5 w-3.5" />
                      <span>Traceable Evidence ({evidence.length})</span>
                    </div>
                    <ul className="space-y-1.5">
                      {evidence.slice(0, 25).map((ev) => (
                        <EvidenceItem key={ev.id} ev={ev} />
                      ))}
                    </ul>
                  </section>
                )}
              </>
            )}
          </div>
        )}

        {/* Composer */}
        <form
          className="space-y-2 border-t border-border bg-background p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void handleAsk();
          }}
        >
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <label htmlFor="research-provider-select" className="shrink-0">
              AI Synthesis:
            </label>
            <select
              id="research-provider-select"
              value={selectedProvider}
              onChange={(e) => setSelectedProvider(e.target.value)}
              className="h-6 max-w-64 truncate rounded border border-border bg-muted/30 px-2 text-[11px] text-foreground focus:border-primary focus:outline-none"
            >
              <option value="">Auto (Best Ready Provider)</option>
              {providerOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
              <option value="deterministic">Deterministic Only (Fast, No LLM)</option>
            </select>
          </div>
          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              value={draftQuestion}
              onChange={(e) => setDraftQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleAsk();
                }
              }}
              placeholder="Ask a research question across datasets, knowledge graph, and source documents..."
              className="flex-1 resize-none rounded-md border border-border bg-muted/20 px-3 py-2 text-xs focus:border-primary focus:outline-none"
            />
            <Button
              type="submit"
              size="sm"
              disabled={running || !draftQuestion.trim()}
              className="h-9 gap-1.5 px-3 text-xs"
            >
              {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              Analyze
            </Button>
          </div>
        </form>
      </div>

      {/* Reuse Cabinet's existing ChartEditor inside a clean modal dialog */}
      {editingViz && Boolean(editingViz.echartsOption) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Chart Editor"
        >
          <div className="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-lg border border-border bg-background shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold">
                <BarChart3 className="h-4 w-4 text-primary" />
                <span>Chart Editor — {editingViz.title}</span>
              </div>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                onClick={() => setEditingViz(null)}
                aria-label="Close Chart Editor"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <ChartEditor
                value={editingViz.echartsOption as unknown as ChartInput}
                onApply={(updated) => void handleApplyChartEditor(updated)}
                onCancel={() => setEditingViz(null)}
                assetActions={true}
              />
            </div>
          </div>
        </div>
      )}
    </SideDrawer>
  );
}
