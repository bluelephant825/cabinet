"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Cpu,
  HardDrive,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Zap,
  CheckCircle2,
  AlertTriangle,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { showError, showSuccess } from "@/lib/ui/toast";
import type {
  CanonicalModel,
  CatalogResponse,
  FitStatus,
  HardwareFitResponse,
  HardwareProfile,
} from "@/lib/ai-manager/types";

const CONTEXT_PRESETS = [4096, 8192, 16384, 32768, 65536, 131072];

const FIT_BADGE: Record<FitStatus, { label: string; className: string }> = {
  benchmarked: {
    label: "Benchmarked",
    className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30",
  },
  recommended: {
    label: "Recommended",
    className: "bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30",
  },
  can_run: {
    label: "Can run",
    className: "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30",
  },
  cannot_run: {
    label: "Cannot run",
    className: "bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30",
  },
};

function formatGb(bytes?: number | null): string {
  if (!bytes) return "—";
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function CatalogueHardwareTab({
  catalog,
  onCatalogUpdated,
}: {
  catalog: CatalogResponse | null;
  onCatalogUpdated: (next: CatalogResponse) => void;
}) {
  const [profiles, setProfiles] = useState<HardwareProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState("local");
  const [contextLength, setContextLength] = useState(16384);
  const [fitData, setFitData] = useState<HardwareFitResponse | null>(null);
  const [loadingFit, setLoadingFit] = useState(false);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [benchmarkingModel, setBenchmarkingModel] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [filterKind, setFilterKind] = useState<
    "all" | "open_weight" | "fits" | "free" | "vision" | "tools" | "reasoning" | "embeddings"
  >("all");
  const [expandedModelId, setExpandedModelId] = useState<string | null>(null);

  // Add remote hardware node form
  const [addingNode, setAddingNode] = useState(false);
  const [nodeName, setNodeName] = useState("");
  const [nodeSource, setNodeSource] = useState<"remote_llmfit" | "manual">("remote_llmfit");
  const [nodeEndpoint, setNodeEndpoint] = useState("http://192.168.1.50:8787");
  const [nodeRamGb, setNodeRamGb] = useState("64");
  const [nodeVramGb, setNodeVramGb] = useState("24");
  const [nodeGpuName, setNodeGpuName] = useState("NVIDIA RTX 4090");

  const loadProfiles = useCallback(async () => {
    try {
      const res = await fetch("/api/ai/manager/hardware/profiles", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as HardwareProfile[];
        setProfiles(data);
      }
    } catch {
      // ignore
    }
  }, []);

  const loadFit = useCallback(async (profileId: string, ctx: number) => {
    setLoadingFit(true);
    try {
      const res = await fetch(
        `/api/ai/manager/hardware/fit?profileId=${encodeURIComponent(profileId)}&contextLength=${ctx}`,
        { cache: "no-store" },
      );
      if (res.ok) {
        setFitData((await res.json()) as HardwareFitResponse);
      }
    } catch {
      // ignore
    } finally {
      setLoadingFit(false);
    }
  }, []);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  useEffect(() => {
    void loadFit(selectedProfileId, contextLength);
  }, [selectedProfileId, contextLength, loadFit]);

  const fitByModelId = useMemo(() => {
    const map = new Map<string, HardwareFitResponse["assessments"][number]>();
    for (const a of fitData?.assessments ?? []) {
      map.set(a.modelId, a);
    }
    return map;
  }, [fitData]);

  const filteredModels = useMemo(() => {
    const models = catalog?.models ?? [];
    const q = query.trim().toLowerCase();
    return models.filter((m: CanonicalModel) => {
      if (q) {
        const hay = `${m.id} ${m.name} ${m.vendor} ${m.license} ${m.deployments.map((d) => d.providerId).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (filterKind === "open_weight" && !m.openWeight) return false;
      if (filterKind === "fits") {
        const fit = fitByModelId.get(m.id);
        if (!fit || fit.status === "cannot_run") return false;
      }
      if (filterKind === "free") {
        if (!m.deployments.some((d) => d.billingTier === "free_tier" || d.billingTier === "local")) {
          return false;
        }
      }
      if (filterKind === "vision" && !m.capabilities.vision) return false;
      if (filterKind === "tools" && !m.capabilities.tools) return false;
      if (filterKind === "reasoning" && !m.capabilities.reasoning) return false;
      if (filterKind === "embeddings" && !m.capabilities.embeddings) return false;
      return true;
    });
  }, [catalog, query, filterKind, fitByModelId]);

  const handleRefreshCatalog = async () => {
    setRefreshingCatalog(true);
    try {
      const res = await fetch("/api/ai/manager/catalog/refresh", { method: "POST" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = (await res.json()) as CatalogResponse;
      onCatalogUpdated(next);
      showSuccess(`Catalog synced (${next.models.length} models · ${next.source})`);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to refresh model catalog");
    } finally {
      setRefreshingCatalog(false);
    }
  };

  const handleAddNode = async () => {
    if (!nodeName.trim()) {
      showError("Node name is required");
      return;
    }
    try {
      const res = await fetch("/api/ai/manager/hardware/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: nodeName.trim(),
          source: nodeSource,
          endpointUrl: nodeSource === "remote_llmfit" ? nodeEndpoint.trim() : undefined,
          totalRamGb: Number(nodeRamGb) || 32,
          gpuVramGb: Number(nodeVramGb) || undefined,
          gpuName: nodeGpuName.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(err?.error || `HTTP ${res.status}`);
      }
      const created = (await res.json()) as HardwareProfile;
      await loadProfiles();
      setSelectedProfileId(created.id);
      setAddingNode(false);
      setNodeName("");
      showSuccess(`Added hardware profile "${created.name}"`);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to add hardware profile");
    }
  };

  const handleDeleteNode = async (id: string) => {
    try {
      await fetch(`/api/ai/manager/hardware/profiles/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (selectedProfileId === id) setSelectedProfileId("local");
      await loadProfiles();
    } catch {
      // ignore
    }
  };

  const handleBenchmark = async (ollamaTag: string) => {
    setBenchmarkingModel(ollamaTag);
    try {
      const res = await fetch("/api/ai/manager/hardware/benchmark", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profileId: selectedProfileId,
          modelId: ollamaTag,
          runtime: "ollama",
          contextLength,
        }),
      });
      const data = (await res.json()) as { decodeToksPerSec?: number; error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      showSuccess(`Benchmarked ${ollamaTag}: ${data.decodeToksPerSec} tok/s`);
      await loadFit(selectedProfileId, contextLength);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Benchmark failed");
    } finally {
      setBenchmarkingModel(null);
    }
  };

  const activeProfile = fitData?.profile ?? profiles.find((p) => p.id === selectedProfileId) ?? null;

  return (
    <div className="space-y-4">
      {/* Hardware Compatibility Bar */}
      <div className="rounded-xl border border-border bg-card p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-primary" />
            <div>
              <h4 className="text-[13px] font-semibold">Hardware Compatibility Engine</h4>
              <p className="text-[11px] text-muted-foreground">
                Dynamic quantization &amp; KV-cache memory sizing across local &amp; remote LAN nodes.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <select
              value={selectedProfileId}
              onChange={(e) => setSelectedProfileId(e.target.value)}
              className="h-7 rounded-md border border-border bg-background px-2 text-[11px]"
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            {selectedProfileId !== "local" && (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 w-7 p-0 text-destructive"
                onClick={() => void handleDeleteNode(selectedProfileId)}
                title="Remove remote node"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-[11px]"
              onClick={() => setAddingNode((v) => !v)}
            >
              <Plus className="h-3 w-3 mr-1" />
              Add node
            </Button>
          </div>
        </div>

        {activeProfile && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
            <div className="rounded-lg bg-muted/40 px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wide text-muted-foreground">CPU</div>
              <div className="font-medium truncate" title={activeProfile.cpuModel}>
                {activeProfile.cpuModel}
              </div>
              <div className="text-[10px] text-muted-foreground">{activeProfile.cpuCores} cores</div>
            </div>
            <div className="rounded-lg bg-muted/40 px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                {activeProfile.unifiedMemory ? "Unified Memory" : "System RAM"}
              </div>
              <div className="font-medium">{formatGb(activeProfile.totalRamBytes)}</div>
              <div className="text-[10px] text-muted-foreground">
                {formatGb(activeProfile.availableRamBytes)} usable
              </div>
            </div>
            <div className="rounded-lg bg-muted/40 px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wide text-muted-foreground">GPU / VRAM</div>
              <div className="font-medium truncate">
                {activeProfile.gpuName || "CPU only"}
              </div>
              <div className="text-[10px] text-muted-foreground">
                {activeProfile.gpuVramBytes
                  ? `${formatGb(activeProfile.gpuVramBytes)} · ${activeProfile.memoryBandwidthGbps ?? "—"} GB/s`
                  : "No discrete VRAM"}
              </div>
            </div>
            <div className="rounded-lg bg-muted/40 px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Backends</div>
              <div className="font-medium truncate">
                {activeProfile.backends.join(", ") || "cpu"}
              </div>
              <div className="text-[10px] text-muted-foreground">
                {fitData?.llmfitCliInstalled ? "llmfit CLI detected" : "Native Rust fit engine"}
              </div>
            </div>
          </div>
        )}

        {/* Context Length selector */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-border/60">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[10px] uppercase tracking-wide text-muted-foreground font-medium">
              Target Context:
            </span>
            {CONTEXT_PRESETS.map((ctx) => (
              <button
                key={ctx}
                type="button"
                onClick={() => setContextLength(ctx)}
                className={cn(
                  "rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors",
                  contextLength === ctx
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {ctx / 1024}K
              </button>
            ))}
            {loadingFit && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
          </div>
          <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
            {(fitData?.runtimes ?? []).map((rt) => (
              <span key={rt.id} className="inline-flex items-center gap-1">
                <span
                  className={cn(
                    "inline-block h-1.5 w-1.5 rounded-full",
                    rt.running ? "bg-emerald-500" : "bg-muted-foreground/40",
                  )}
                />
                {rt.name}
                {rt.running && rt.installedModels.length > 0 ? ` (${rt.installedModels.length})` : ""}
              </span>
            ))}
          </div>
        </div>

        {/* Add remote node drawer */}
        {addingNode && (
          <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium">Register Remote Hardware Node</span>
              <span className="text-[10px] text-muted-foreground">
                Supports `llmfit serve` HTTP endpoints or manual specs
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <Input
                value={nodeName}
                onChange={(e) => setNodeName(e.target.value)}
                placeholder="e.g. Studio Mac / Linux RTX Node"
                className="h-8 text-[12px]"
              />
              <select
                value={nodeSource}
                onChange={(e) => setNodeSource(e.target.value as "remote_llmfit" | "manual")}
                className="h-8 rounded-md border border-border bg-background px-2 text-[12px]"
              >
                <option value="remote_llmfit">Remote `llmfit serve` endpoint</option>
                <option value="manual">Manual hardware profile</option>
              </select>
            </div>
            {nodeSource === "remote_llmfit" ? (
              <Input
                value={nodeEndpoint}
                onChange={(e) => setNodeEndpoint(e.target.value)}
                placeholder="http://192.168.1.50:8787"
                className="h-8 text-[12px] font-mono"
              />
            ) : (
              <div className="grid grid-cols-3 gap-2">
                <Input
                  value={nodeRamGb}
                  onChange={(e) => setNodeRamGb(e.target.value)}
                  placeholder="RAM GB"
                  className="h-8 text-[12px]"
                />
                <Input
                  value={nodeVramGb}
                  onChange={(e) => setNodeVramGb(e.target.value)}
                  placeholder="VRAM GB"
                  className="h-8 text-[12px]"
                />
                <Input
                  value={nodeGpuName}
                  onChange={(e) => setNodeGpuName(e.target.value)}
                  placeholder="GPU model"
                  className="h-8 text-[12px]"
                />
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" className="h-7 text-[11px]" onClick={() => setAddingNode(false)}>
                Cancel
              </Button>
              <Button size="sm" className="h-7 text-[11px]" onClick={() => void handleAddNode()}>
                Save Node
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Catalogue Search & Filter Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search canonical models, vendors, licenses, providers…"
            className="h-8 pl-8 text-[12px]"
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          className="h-8 text-[11px]"
          disabled={refreshingCatalog}
          onClick={() => void handleRefreshCatalog()}
        >
          <RefreshCw className={cn("h-3 w-3 mr-1.5", refreshingCatalog && "animate-spin")} />
          Sync models.dev
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ["all", "All"],
            ["fits", "Fits Hardware"],
            ["open_weight", "Open Weight"],
            ["free", "Free / Local"],
            ["tools", "Tools"],
            ["vision", "Vision"],
            ["reasoning", "Reasoning"],
            ["embeddings", "Embeddings"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setFilterKind(id)}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
              filterKind === id
                ? "border-primary bg-primary/10 text-primary"
                : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
          </button>
        ))}
        <span className="ms-auto text-[10px] text-muted-foreground">
          {filteredModels.length} models · source: {catalog?.source ?? "loading"}
          {catalog?.offlineFallback ? " (offline snapshot)" : ""}
        </span>
      </div>

      {/* Model Cards */}
      <div className="space-y-2">
        {filteredModels.map((model) => {
          const fit = fitByModelId.get(model.id);
          const fitMeta = fit ? FIT_BADGE[fit.status] : null;
          const isOpen = expandedModelId === model.id;
          return (
            <div
              key={model.id}
              className="rounded-xl border border-border bg-card overflow-hidden"
            >
              <button
                type="button"
                onClick={() => setExpandedModelId(isOpen ? null : model.id)}
                className="w-full p-3 text-left flex flex-wrap items-center justify-between gap-2 hover:bg-muted/30 transition-colors"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13px] font-semibold">{model.name}</span>
                    <code className="text-[10px] rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                      {model.id}
                    </code>
                    <span className="text-[10px] rounded-full border border-border px-1.5 py-0.5 text-muted-foreground">
                      {model.license}
                    </span>
                    {fitMeta && (
                      <span
                        className={cn(
                          "text-[10px] rounded-full border px-2 py-0.5 font-medium",
                          fitMeta.className,
                        )}
                      >
                        {fitMeta.label}
                        {fit?.benchmarkedToksPerSec
                          ? ` · ${fit.benchmarkedToksPerSec} tok/s`
                          : fit
                            ? ` · ~${fit.estimatedToksPerSec} tok/s`
                            : ""}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[10.5px] text-muted-foreground">
                    <span>{Math.round(model.contextWindow / 1024)}K ctx</span>
                    {model.parameterBillions ? <span>· {model.parameterBillions}B params</span> : null}
                    <span>· {model.deployments.length} deployment{model.deployments.length === 1 ? "" : "s"}</span>
                    {model.capabilities.tools && <span className="text-foreground/80">Tools</span>}
                    {model.capabilities.vision && <span className="text-foreground/80">Vision</span>}
                    {model.capabilities.reasoning && <span className="text-foreground/80">Reasoning</span>}
                    {model.capabilities.embeddings && <span className="text-foreground/80">Embeddings</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {model.deployments.some((d) => d.available) ? (
                    <span className="inline-flex items-center gap-1 text-[10.5px] text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 className="h-3.5 w-3.5" /> Ready
                    </span>
                  ) : (
                    <span className="text-[10.5px] text-muted-foreground">Configure provider</span>
                  )}
                </div>
              </button>

              {isOpen && (
                <div className="border-t border-border/70 bg-muted/20 p-3 space-y-2.5">
                  {fit && (
                    <div className="rounded-lg border border-border/60 bg-background p-2.5 text-[11px] flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-medium flex items-center gap-1.5">
                          <HardDrive className="h-3.5 w-3.5 text-muted-foreground" />
                          {fit.rationale}
                        </div>
                        <div className="text-[10px] text-muted-foreground mt-0.5">
                          Quant: {fit.recommendedQuantization} · Weights {fit.estimatedWeightsGb} GB + KV Cache {fit.estimatedKvCacheGb} GB = {fit.estimatedTotalMemoryGb} GB / {fit.availableMemoryGb} GB
                        </div>
                      </div>
                      {model.deployments.find((d) => d.providerId === "ollama") && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-[10.5px]"
                          disabled={benchmarkingModel !== null}
                          onClick={() => {
                            const dep = model.deployments.find((d) => d.providerId === "ollama");
                            if (dep) void handleBenchmark(dep.upstreamModelId);
                          }}
                        >
                          {benchmarkingModel ? (
                            <Loader2 className="h-3 w-3 animate-spin mr-1" />
                          ) : (
                            <Zap className="h-3 w-3 mr-1" />
                          )}
                          Benchmark on Ollama
                        </Button>
                      )}
                    </div>
                  )}

                  <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Model Deployments (Route &amp; Pricing)
                  </div>
                  <div className="space-y-1.5">
                    {model.deployments.map((dep) => (
                      <div
                        key={dep.id}
                        className="rounded-lg border border-border/60 bg-background px-2.5 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                      >
                        <div>
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium">{dep.providerId}</span>
                            <code className="text-[10px] text-muted-foreground">
                              {dep.upstreamModelId}
                            </code>
                            <span className="rounded bg-muted px-1.5 py-px text-[9.5px] uppercase text-muted-foreground">
                              {dep.executionKind.replace("_", " ")}
                            </span>
                            <span className="rounded bg-muted px-1.5 py-px text-[9.5px] text-muted-foreground">
                              {dep.billingTier.replace(/_/g, " ")}
                            </span>
                          </div>
                          {dep.dataPolicy && (
                            <div className="text-[10px] text-muted-foreground mt-0.5">
                              {dep.dataPolicy}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-3">
                          {dep.pricing && (
                            <span className="font-mono text-[10.5px] text-muted-foreground">
                              ${dep.pricing.inputPer1m}/1M in · ${dep.pricing.outputPer1m}/1M out
                            </span>
                          )}
                          {dep.available ? (
                            <span className="inline-flex items-center gap-1 text-[10px] text-emerald-600 dark:text-emerald-400">
                              <CheckCircle2 className="h-3 w-3" /> Available
                            </span>
                          ) : dep.verifiedOnAccount ? (
                            <span className="inline-flex items-center gap-1 text-[10px] text-amber-600">
                              <AlertTriangle className="h-3 w-3" /> Disabled
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                              <XCircle className="h-3 w-3" /> Not configured
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {filteredModels.length === 0 && (
          <div className="rounded-xl border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
            <Sparkles className="h-5 w-5 mx-auto mb-2 opacity-50" />
            No models match the current search and hardware filter.
          </div>
        )}
      </div>
    </div>
  );
}
