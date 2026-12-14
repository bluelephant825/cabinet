"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  Bell,
  Check,
  Coins,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { showError, showSuccess } from "@/lib/ui/toast";
import type {
  AiUsageRecord,
  AlertEvent,
  BudgetPolicy,
  ProviderQuotaSnapshot,
  QuotaVerificationState,
  UsageGroupRow,
  UsageSummaryResponse,
} from "@/lib/ai-manager/types";

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

const VERIFICATION_BADGE: Record<QuotaVerificationState, { label: string; className: string }> = {
  verified: {
    label: "Verified",
    className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  },
  estimated: {
    label: "Estimated",
    className: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
  },
  unavailable: {
    label: "Unavailable",
    className: "bg-muted text-muted-foreground",
  },
};

export function UsageBudgetsTab() {
  const [range, setRange] = useState<"today" | "month" | "all">("month");
  const [groupBy, setGroupBy] = useState<"model" | "provider" | "agent" | "room">("model");
  const [summary, setSummary] = useState<UsageSummaryResponse | null>(null);
  const [records, setRecords] = useState<AiUsageRecord[]>([]);
  const [quotas, setQuotas] = useState<ProviderQuotaSnapshot[]>([]);
  const [budgets, setBudgets] = useState<BudgetPolicy[]>([]);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [syncingQuotas, setSyncingQuotas] = useState(false);

  // Add budget policy form
  const [addingBudget, setAddingBudget] = useState(false);
  const [budgetName, setBudgetName] = useState("Monthly Spend Cap");
  const [budgetScope, setBudgetScope] = useState<"global" | "provider" | "agent" | "room">("global");
  const [budgetScopeId, setBudgetScopeId] = useState("");
  const [budgetLimit, setBudgetLimit] = useState("20");
  const [budgetWarnPct, setBudgetWarnPct] = useState("80");
  const [budgetLowCredit, setBudgetLowCredit] = useState("5");
  const [budgetAction, setBudgetAction] = useState<"warn" | "pause" | "fallback">("warn");

  const loadAll = useCallback(async (selectedRange: "today" | "month" | "all") => {
    try {
      const [sumRes, recRes, qRes, bRes, aRes] = await Promise.all([
        fetch(`/api/ai/manager/usage/summary?range=${selectedRange}`, { cache: "no-store" }),
        fetch(`/api/ai/manager/usage/records?limit=25`, { cache: "no-store" }),
        fetch(`/api/ai/manager/quotas`, { cache: "no-store" }),
        fetch(`/api/ai/manager/budgets`, { cache: "no-store" }),
        fetch(`/api/ai/manager/alerts?limit=20`, { cache: "no-store" }),
      ]);
      if (sumRes.ok) setSummary((await sumRes.json()) as UsageSummaryResponse);
      if (recRes.ok) setRecords((await recRes.json()) as AiUsageRecord[]);
      if (qRes.ok) setQuotas((await qRes.json()) as ProviderQuotaSnapshot[]);
      if (bRes.ok) setBudgets((await bRes.json()) as BudgetPolicy[]);
      if (aRes.ok) setAlerts((await aRes.json()) as AlertEvent[]);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadAll(range);
  }, [range, loadAll]);

  const handleSyncQuotas = async () => {
    setSyncingQuotas(true);
    try {
      const res = await fetch("/api/ai/manager/quotas/sync", { method: "POST" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setQuotas((await res.json()) as ProviderQuotaSnapshot[]);
      await loadAll(range);
      showSuccess("Provider balances & quotas synced");
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to sync quotas");
    } finally {
      setSyncingQuotas(false);
    }
  };

  const handleCreateBudget = async () => {
    if (!budgetName.trim()) {
      showError("Policy name is required");
      return;
    }
    try {
      const res = await fetch("/api/ai/manager/budgets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: budgetName.trim(),
          scopeType: budgetScope,
          scopeId: budgetScope === "global" ? null : budgetScopeId.trim() || null,
          monthlyLimitUsd: Number(budgetLimit) > 0 ? Number(budgetLimit) : null,
          warningPct: Number(budgetWarnPct) || 80,
          lowCreditThresholdUsd: Number(budgetLowCredit) > 0 ? Number(budgetLowCredit) : null,
          actionOnExhausted: budgetAction,
          enabled: true,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setAddingBudget(false);
      await loadAll(range);
      showSuccess("Budget rule saved");
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to save budget rule");
    }
  };

  const handleDeleteBudget = async (id: string) => {
    await fetch(`/api/ai/manager/budgets/${encodeURIComponent(id)}`, { method: "DELETE" });
    await loadAll(range);
  };

  const handleAckAlert = async (id: string) => {
    await fetch(`/api/ai/manager/alerts/${encodeURIComponent(id)}/ack`, { method: "POST" });
    await loadAll(range);
  };

  const activeRows: UsageGroupRow[] =
    groupBy === "model"
      ? summary?.byModel ?? []
      : groupBy === "provider"
        ? summary?.byProvider ?? []
        : groupBy === "agent"
          ? summary?.byAgent ?? []
          : summary?.byRoom ?? [];
  const maxTokens = Math.max(1, ...activeRows.map((r) => r.totalTokens));

  return (
    <div className="space-y-5">
      {/* Header Controls & KPI Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-border bg-muted/30 p-0.5">
          {(
            [
              ["today", "Today"],
              ["month", "This month"],
              ["all", "All time"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setRange(id)}
              className={cn(
                "rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors",
                range === id
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <Button
          size="sm"
          variant="outline"
          className="h-7 text-[11px]"
          disabled={syncingQuotas}
          onClick={() => void handleSyncQuotas()}
        >
          <RefreshCw className={cn("h-3 w-3 mr-1.5", syncingQuotas && "animate-spin")} />
          Sync Provider Balances
        </Button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Total Tokens</div>
          <div className="text-lg font-semibold tabular-nums mt-0.5">
            {formatTokens(summary?.totalTokens ?? 0)}
          </div>
          <div className="text-[10px] text-muted-foreground">
            {formatTokens(summary?.totalInputTokens ?? 0)} in · {formatTokens(summary?.totalOutputTokens ?? 0)} out
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
            Estimated Spend
          </div>
          <div className="text-lg font-semibold tabular-nums mt-0.5">
            ${(summary?.totalEstimatedCostUsd ?? 0).toFixed(2)}
          </div>
          <div className="text-[10px] text-muted-foreground">Cabinet-tracked requests</div>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Requests</div>
          <div className="text-lg font-semibold tabular-nums mt-0.5">
            {summary?.totalRequests ?? 0}
          </div>
          <div className="text-[10px] text-muted-foreground">
            {formatTokens(summary?.totalCachedTokens ?? 0)} cached tokens
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Active Alerts</div>
          <div className="text-lg font-semibold tabular-nums mt-0.5">
            {alerts.filter((a) => !a.acknowledged).length}
          </div>
          <div className="text-[10px] text-muted-foreground">
            {budgets.filter((b) => b.enabled).length} budget rule(s)
          </div>
        </div>
      </div>

      {/* Unacknowledged Alerts */}
      {alerts.some((a) => !a.acknowledged) && (
        <section className="space-y-1.5">
          {alerts
            .filter((a) => !a.acknowledged)
            .map((a) => (
              <div
                key={a.id}
                className={cn(
                  "rounded-xl border px-3 py-2.5 flex items-center justify-between gap-2 text-[11.5px]",
                  a.severity === "critical"
                    ? "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200",
                )}
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">{a.title}</div>
                    <div className="text-[11px] opacity-90">{a.message}</div>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-[10.5px] shrink-0"
                  onClick={() => void handleAckAlert(a.id)}
                >
                  <Check className="h-3 w-3 mr-1" />
                  Acknowledge
                </Button>
              </div>
            ))}
        </section>
      )}

      {/* Provider Balances & Quotas */}
      <section className="rounded-xl border border-border bg-card p-3.5 space-y-2.5">
        <div className="flex items-center gap-2">
          <Coins className="h-4 w-4 text-primary" />
          <div>
            <h4 className="text-[13px] font-semibold">Provider Balances &amp; Quotas</h4>
            <p className="text-[11px] text-muted-foreground">
              Distinguishes verified provider-reported balances (account total) from Cabinet-estimated consumption.
            </p>
          </div>
        </div>
        {quotas.length === 0 ? (
          <p className="text-[11px] text-muted-foreground py-2">
            No synced provider balances yet. Click <strong>Sync Provider Balances</strong> after configuring a provider key.
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {quotas.map((q) => {
              const badge = VERIFICATION_BADGE[q.verificationState];
              return (
                <div
                  key={q.providerId}
                  className="rounded-lg border border-border/70 bg-muted/20 p-2.5 space-y-1 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{q.providerId}</span>
                    <div className="flex items-center gap-1">
                      <span className={cn("rounded-full px-2 py-px text-[9.5px] font-medium", badge.className)}>
                        {badge.label}
                      </span>
                      <span className="rounded-full bg-muted px-2 py-px text-[9.5px] text-muted-foreground">
                        {q.scope === "account_total" ? "Account total" : "Cabinet only"}
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-[11px]">
                    {q.remainingCreditsUsd !== null && q.remainingCreditsUsd !== undefined && (
                      <span className="font-medium text-emerald-600 dark:text-emerald-400">
                        ${q.remainingCreditsUsd.toFixed(2)} remaining
                      </span>
                    )}
                    {q.usedCreditsUsd !== null && q.usedCreditsUsd !== undefined && (
                      <span className="text-muted-foreground">
                        ${q.usedCreditsUsd.toFixed(2)} used
                      </span>
                    )}
                    {q.tokensUsed ? (
                      <span className="text-muted-foreground">{formatTokens(q.tokensUsed)} tokens</span>
                    ) : null}
                  </div>
                  {q.rawSummary && (
                    <p className="text-[10px] text-muted-foreground leading-relaxed">{q.rawSummary}</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Usage Breakdown Bar Chart */}
      <section className="rounded-xl border border-border bg-card p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-4 w-4 text-primary" />
            <h4 className="text-[13px] font-semibold">Consumption Breakdown</h4>
          </div>
          <div className="flex items-center gap-1">
            {(["model", "provider", "agent", "room"] as const).map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => setGroupBy(g)}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium capitalize transition-colors",
                  groupBy === g
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                By {g}
              </button>
            ))}
          </div>
        </div>

        {activeRows.length === 0 ? (
          <p className="text-[11px] text-muted-foreground py-3 text-center">
            No recorded token usage for this period yet. Runs through Cabinet AI Gateway and structured CLI agents appear here automatically.
          </p>
        ) : (
          <div className="space-y-2">
            {activeRows.map((row) => {
              const pct = Math.max(3, Math.round((row.totalTokens / maxTokens) * 100));
              return (
                <div key={row.key} className="space-y-1 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium truncate">{row.label}</span>
                    <span className="text-muted-foreground tabular-nums shrink-0">
                      {formatTokens(row.totalTokens)} tok · {row.requests} req · ${row.actualCostUsd.toFixed(3)}
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-muted overflow-hidden">
                    <div
                      className="h-full rounded-full bg-primary/80 transition-all"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Interactive Budgets & Alerts */}
      <section className="rounded-xl border border-border bg-card p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-primary" />
            <div>
              <h4 className="text-[13px] font-semibold">Budget Policies &amp; Guardrails</h4>
              <p className="text-[11px] text-muted-foreground">
                Configure monthly limits, warning thresholds, low-credit alerts, and automatic pause/fallback actions.
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-[11px]"
            onClick={() => setAddingBudget((v) => !v)}
          >
            <Plus className="h-3 w-3 mr-1" />
            Add rule
          </Button>
        </div>

        {addingBudget && (
          <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <Input
                value={budgetName}
                onChange={(e) => setBudgetName(e.target.value)}
                placeholder="Rule name"
                className="h-8 text-[12px]"
              />
              <select
                value={budgetScope}
                onChange={(e) =>
                  setBudgetScope(e.target.value as "global" | "provider" | "agent" | "room")
                }
                className="h-8 rounded-md border border-border bg-background px-2 text-[12px]"
              >
                <option value="global">Global workspace</option>
                <option value="provider">Specific provider</option>
                <option value="agent">Specific agent</option>
                <option value="room">Specific room</option>
              </select>
              {budgetScope !== "global" && (
                <Input
                  value={budgetScopeId}
                  onChange={(e) => setBudgetScopeId(e.target.value)}
                  placeholder="Provider / agent / room ID"
                  className="h-8 text-[12px]"
                />
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div>
                <label className="text-[10px] text-muted-foreground">Monthly Cap ($)</label>
                <Input
                  value={budgetLimit}
                  onChange={(e) => setBudgetLimit(e.target.value)}
                  className="h-8 text-[12px]"
                />
              </div>
              <div>
                <label className="text-[10px] text-muted-foreground">Warn at (%)</label>
                <Input
                  value={budgetWarnPct}
                  onChange={(e) => setBudgetWarnPct(e.target.value)}
                  className="h-8 text-[12px]"
                />
              </div>
              <div>
                <label className="text-[10px] text-muted-foreground">Low Credit Alert ($)</label>
                <Input
                  value={budgetLowCredit}
                  onChange={(e) => setBudgetLowCredit(e.target.value)}
                  className="h-8 text-[12px]"
                />
              </div>
              <div>
                <label className="text-[10px] text-muted-foreground">When Exhausted</label>
                <select
                  value={budgetAction}
                  onChange={(e) => setBudgetAction(e.target.value as "warn" | "pause" | "fallback")}
                  className="w-full h-8 rounded-md border border-border bg-background px-2 text-[12px]"
                >
                  <option value="warn">Notify only</option>
                  <option value="pause">Pause provider</option>
                  <option value="fallback">Switch to fallback</option>
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" className="h-7 text-[11px]" onClick={() => setAddingBudget(false)}>
                Cancel
              </Button>
              <Button size="sm" className="h-7 text-[11px]" onClick={() => void handleCreateBudget()}>
                Save Rule
              </Button>
            </div>
          </div>
        )}

        {budgets.length > 0 ? (
          <div className="space-y-1.5">
            {budgets.map((b) => (
              <div
                key={b.id}
                className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2 flex items-center justify-between gap-2 text-[11px]"
              >
                <div>
                  <span className="font-semibold">{b.name}</span>
                  <span className="ms-2 rounded bg-muted px-1.5 py-px text-[9.5px] uppercase text-muted-foreground">
                    {b.scopeType}
                    {b.scopeId ? `: ${b.scopeId}` : ""}
                  </span>
                  <div className="text-[10.5px] text-muted-foreground mt-0.5">
                    {b.monthlyLimitUsd ? `Cap $${b.monthlyLimitUsd}/mo` : "No cap"} · Warn at {b.warningPct}%
                    {b.lowCreditThresholdUsd ? ` · Low credit < $${b.lowCreditThresholdUsd}` : ""} · On limit: <strong>{b.actionOnExhausted}</strong>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0 text-destructive"
                  onClick={() => void handleDeleteBudget(b.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-muted-foreground">No budget guardrails configured yet.</p>
        )}
      </section>

      {/* Recent Request Drill-down */}
      {records.length > 0 && (
        <section className="rounded-xl border border-border bg-card p-3.5 space-y-2">
          <h4 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
            Recent Requests ({records.length})
          </h4>
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="border-b border-border text-left text-[10px] text-muted-foreground">
                  <th className="py-1.5 pr-2">Model</th>
                  <th className="py-1.5 pr-2">Provider</th>
                  <th className="py-1.5 pr-2">Agent</th>
                  <th className="py-1.5 pr-2 text-right">Tokens</th>
                  <th className="py-1.5 text-right">Est. Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {records.slice(0, 15).map((r) => (
                  <tr key={r.id}>
                    <td className="py-1.5 pr-2 font-mono text-[10.5px]">{r.modelId}</td>
                    <td className="py-1.5 pr-2">{r.providerId}</td>
                    <td className="py-1.5 pr-2 text-muted-foreground">{r.agentSlug || "direct"}</td>
                    <td className="py-1.5 pr-2 text-right tabular-nums">
                      {formatTokens(r.inputTokens + r.outputTokens)}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">
                      ${(r.actualCostUsd ?? r.estimatedCostUsd ?? 0).toFixed(4)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
