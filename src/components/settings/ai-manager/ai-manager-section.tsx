"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Cpu,
  LayoutDashboard,
  Loader2,
  Plug,
  Shield,
  Sparkles,
  Stethoscope,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { showError } from "@/lib/ui/toast";
import type {
  AiManagerOverview,
  CatalogResponse,
  CredentialEntry,
  FallbackChain,
  ModelRecommendationResponse,
  SecurityPostureSummary,
  SelectionPreset,
  TaskProfile,
} from "@/lib/ai-manager/types";
import { CatalogueHardwareTab } from "./catalogue-hardware-tab";
import { ProvidersConnectionsTab } from "./providers-connections-tab";
import { SecurityTrustTab } from "./security-trust-tab";
import { UsageBudgetsTab } from "./usage-budgets-tab";

type SubTab = "overview" | "catalogue" | "providers" | "security" | "usage";

const TASK_PROFILES: Array<{ id: TaskProfile; label: string }> = [
  { id: "coding_and_tools", label: "Coding & Tools" },
  { id: "deep_research_writing", label: "Deep Research & Writing" },
  { id: "quick_classification", label: "Quick Classification / Triage" },
  { id: "vision_and_documents", label: "Vision & Documents" },
  { id: "embeddings", label: "Embeddings / Search" },
  { id: "private_sensitive", label: "Private / Local-Only" },
];

const PRESETS: Array<{ id: SelectionPreset; label: string }> = [
  { id: "balanced", label: "Balanced" },
  { id: "lowest_cost", label: "Lowest Cost" },
  { id: "highest_quality", label: "Highest Quality" },
  { id: "local_first", label: "Local First" },
  { id: "fastest", label: "Fastest" },
];

export function AiManagerSection({
  defaultRuntimeSlot,
  agentRuntimeSlot,
  cliAgentsSlot,
}: {
  defaultRuntimeSlot: React.ReactNode;
  agentRuntimeSlot: React.ReactNode;
  cliAgentsSlot: React.ReactNode;
}) {
  const [subTab, setSubTab] = useState<SubTab>("overview");
  const [overview, setOverview] = useState<AiManagerOverview | null>(null);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [posture, setPosture] = useState<SecurityPostureSummary | null>(null);
  const [credentials, setCredentials] = useState<CredentialEntry[]>([]);
  const [fallbacks, setFallbacks] = useState<FallbackChain[]>([]);

  // Intelligent model selector interactive widget
  const [taskProfile, setTaskProfile] = useState<TaskProfile>("coding_and_tools");
  const [preset, setPreset] = useState<SelectionPreset>("balanced");
  const [recommending, setRecommending] = useState(false);
  const [recommendation, setRecommendation] = useState<ModelRecommendationResponse | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [ovRes, catRes, secRes, credRes, fbRes] = await Promise.all([
        fetch("/api/ai/manager/overview", { cache: "no-store" }),
        fetch("/api/ai/manager/catalog", { cache: "no-store" }),
        fetch("/api/ai/manager/security/posture", { cache: "no-store" }),
        fetch("/api/ai/manager/credentials", { cache: "no-store" }),
        fetch("/api/ai/manager/routing/fallbacks", { cache: "no-store" }),
      ]);
      if (ovRes.ok) setOverview((await ovRes.json()) as AiManagerOverview);
      if (catRes.ok) setCatalog((await catRes.json()) as CatalogResponse);
      if (secRes.ok) setPosture((await secRes.json()) as SecurityPostureSummary);
      if (credRes.ok) setCredentials((await credRes.json()) as CredentialEntry[]);
      if (fbRes.ok) setFallbacks((await fbRes.json()) as FallbackChain[]);
    } catch {
      // ignore initial offline load failures
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const runRecommend = useCallback(async (tp: TaskProfile, pr: SelectionPreset) => {
    setRecommending(true);
    try {
      const res = await fetch("/api/ai/manager/recommend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskProfile: tp, preset: pr }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setRecommendation((await res.json()) as ModelRecommendationResponse);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to compute recommendation");
    } finally {
      setRecommending(false);
    }
  }, []);

  useEffect(() => {
    if (subTab === "overview") {
      void runRecommend(taskProfile, preset);
    }
  }, [subTab, taskProfile, preset, runRecommend]);

  const allProviderIds = (catalog?.providers ?? []).map((p) => p.id);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[15px] font-semibold">Cabinet AI Manager</h3>
          <p className="text-xs text-muted-foreground">
            Unified control plane for model discovery, hardware compatibility, trust &amp; privacy, usage budgets, and execution routing.
          </p>
        </div>
        <a
          href="/providers-demo"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
        >
          <Stethoscope className="h-3 w-3" />
          Troubleshoot
        </a>
      </div>

      {/* Sub-navigation bar */}
      <div className="flex flex-wrap gap-1 border-b border-border pb-2">
        {(
          [
            ["overview", "Overview & Routing", LayoutDashboard],
            ["catalogue", "Catalogue & Hardware", Cpu],
            ["providers", "Providers & Connections", Plug],
            ["security", "Security & Trust", Shield],
            ["usage", "Usage & Budgets", Activity],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => setSubTab(id)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium transition-colors",
              subTab === id
                ? "bg-primary/10 text-primary"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
            {id === "usage" && (overview?.unacknowledgedAlerts ?? 0) > 0 && (
              <span className="rounded-full bg-rose-500 text-white px-1.5 py-px text-[9px] font-bold">
                {overview?.unacknowledgedAlerts}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* 1. Overview & Smart Routing */}
      {subTab === "overview" && (
        <div className="space-y-5">
          {overview && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="rounded-xl border border-border bg-card p-3">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                  Privacy Mode
                </div>
                <div className="text-[13px] font-semibold mt-0.5 capitalize">
                  {overview.privacyMode.replace(/_/g, " ")}
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {overview.secretStore.osKeychainAvailable ? "OS Keychain active" : ".cabinet.env fallback"}
                </div>
              </div>
              <div className="rounded-xl border border-border bg-card p-3">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                  Local Hardware
                </div>
                <div className="text-[13px] font-semibold mt-0.5 truncate">
                  {(overview.localHardware.totalRamBytes / 1024 ** 3).toFixed(0)} GB{" "}
                  {overview.localHardware.unifiedMemory ? "Unified" : "RAM"}
                </div>
                <div className="text-[10px] text-muted-foreground truncate">
                  {overview.localHardware.cpuCores} cores · {overview.localRuntimesRunning} local runtime(s)
                </div>
              </div>
              <div className="rounded-xl border border-border bg-card p-3">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                  Catalogue
                </div>
                <div className="text-[13px] font-semibold mt-0.5">
                  {overview.catalogModelsCount} models
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {overview.readyProvidersCount} provider(s) ready
                </div>
              </div>
              <div className="rounded-xl border border-border bg-card p-3">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                  Monthly Spend
                </div>
                <div className="text-[13px] font-semibold mt-0.5 tabular-nums">
                  ${overview.monthlyEstimatedCostUsd.toFixed(2)}
                </div>
                <div className="text-[10px] text-muted-foreground tabular-nums">
                  {overview.monthlyTokens.toLocaleString()} tokens
                </div>
              </div>
            </div>
          )}

          {/* Existing Global Default Runtime Picker */}
          {defaultRuntimeSlot}

          {/* Intelligent Model Selector Widget */}
          <section className="rounded-xl border border-border bg-card p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-primary" />
                <div>
                  <h4 className="text-[13px] font-semibold">Intelligent Model Selector</h4>
                  <p className="text-[11px] text-muted-foreground">
                    Ranks deployments by task capabilities, local hardware fit, privacy policy, and cost.
                  </p>
                </div>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-[11px]"
                disabled={recommending}
                onClick={() => void runRecommend(taskProfile, preset)}
              >
                {recommending && <Loader2 className="h-3 w-3 animate-spin mr-1" />}
                Re-evaluate
              </Button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label className="text-[10px] uppercase tracking-wide text-muted-foreground block mb-1">
                  Task Profile
                </label>
                <select
                  value={taskProfile}
                  onChange={(e) => setTaskProfile(e.target.value as TaskProfile)}
                  className="w-full h-8 rounded-md border border-border bg-background px-2 text-[12px]"
                >
                  {TASK_PROFILES.map((tp) => (
                    <option key={tp.id} value={tp.id}>
                      {tp.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-[10px] uppercase tracking-wide text-muted-foreground block mb-1">
                  Optimization Preset
                </label>
                <select
                  value={preset}
                  onChange={(e) => setPreset(e.target.value as SelectionPreset)}
                  className="w-full h-8 rounded-md border border-border bg-background px-2 text-[12px]"
                >
                  {PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {recommendation?.recommended ? (
              <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-primary text-primary-foreground px-2 py-0.5 text-[10px] font-semibold">
                      Top Pick
                    </span>
                    <span className="text-[13px] font-semibold">
                      {recommendation.recommended.modelName}
                    </span>
                    <code className="text-[10px] text-muted-foreground">
                      {recommendation.recommended.deploymentId}
                    </code>
                  </div>
                  <span className="text-[11px] font-mono text-muted-foreground">
                    score {recommendation.recommended.score}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5 text-[10.5px] text-muted-foreground">
                  {recommendation.recommended.reasons.map((r, i) => (
                    <span key={i} className="rounded bg-background/80 border border-border/60 px-2 py-0.5">
                      {r}
                    </span>
                  ))}
                </div>
                {recommendation.alternatives.length > 0 && (
                  <div className="pt-1.5 border-t border-border/50 text-[10.5px] text-muted-foreground">
                    Alternatives:{" "}
                    {recommendation.alternatives
                      .slice(0, 3)
                      .map((alt) => `${alt.modelName} (${alt.providerId})`)
                      .join(" · ")}
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-border p-3 text-[11px] text-muted-foreground">
                No deployments matched the current privacy mode and capability requirements.
              </div>
            )}
          </section>

          {/* Existing Per-Agent Runtime overrides */}
          {agentRuntimeSlot}
        </div>
      )}

      {/* 2. Catalogue & Hardware */}
      {subTab === "catalogue" && (
        <CatalogueHardwareTab
          catalog={catalog}
          onCatalogUpdated={(next) => setCatalog(next)}
        />
      )}

      {/* 3. Providers & Connections */}
      {subTab === "providers" && (
        <ProvidersConnectionsTab
          catalog={catalog}
          credentials={credentials}
          fallbacks={fallbacks}
          cliAgentsSlot={cliAgentsSlot}
          onReload={loadAll}
        />
      )}

      {/* 4. Security & Trust */}
      {subTab === "security" && (
        <SecurityTrustTab
          posture={posture}
          credentials={credentials}
          allProviderIds={allProviderIds}
          onReload={loadAll}
        />
      )}

      {/* 5. Usage & Budgets */}
      {subTab === "usage" && <UsageBudgetsTab />}
    </div>
  );
}
