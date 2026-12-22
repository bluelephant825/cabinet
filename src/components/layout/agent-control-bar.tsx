"use client";

import { useEffect, useMemo } from "react";
import { Bot, Check, Hand, Play, ShieldAlert, Square, X } from "lucide-react";
import {
  EMPTY_AGENT_APPROVALS,
  EMPTY_AGENT_RUNS,
  useBrowserStore,
} from "@/stores/browser-store";
import type { AgentRunSummary } from "@/lib/browser/automation-types";
import type { SidecarTab } from "@/lib/browser/sidecar-client";
import { cn } from "@/lib/utils";

function formatScope(allowedOrigins: string[]): string {
  if (allowedOrigins.length === 0) return "unrestricted public web";
  if (allowedOrigins.length === 1) return allowedOrigins[0];
  return `${allowedOrigins[0]} +${allowedOrigins.length - 1}`;
}

function stateBadge(state: AgentRunSummary["state"]): {
  label: string;
  className: string;
  dotClass: string;
} {
  switch (state) {
    case "active":
      return {
        label: "Active",
        className: "border-emerald-600/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
        dotClass: "bg-emerald-500 animate-pulse",
      };
    case "paused":
      return {
        label: "Paused — You have control",
        className: "border-amber-600/35 bg-amber-500/15 text-amber-900 dark:text-amber-200",
        dotClass: "bg-amber-500",
      };
    case "revoked":
      return {
        label: "Revoked",
        className: "border-rose-600/35 bg-rose-500/12 text-rose-800 dark:text-rose-300",
        dotClass: "bg-rose-500",
      };
    case "failed":
      return {
        label: "Failed",
        className: "border-rose-600/30 bg-rose-500/10 text-rose-800 dark:text-rose-300",
        dotClass: "bg-rose-500",
      };
    default:
      return {
        label: "Completed",
        className: "border-border bg-muted/60 text-muted-foreground",
        dotClass: "bg-muted-foreground/60",
      };
  }
}

export function AgentControlBar({ activeTab }: { activeTab: SidecarTab | null }) {
  const runs = useBrowserStore((s) => s.automationRuns ?? EMPTY_AGENT_RUNS);
  const approvals = useBrowserStore((s) => s.automationApprovals ?? EMPTY_AGENT_APPROVALS);
  const lastControlNotice = useBrowserStore((s) => s.lastControlNotice);
  const clearControlNotice = useBrowserStore((s) => s.clearControlNotice);
  const takeoverAutomationRun = useBrowserStore((s) => s.takeoverAutomationRun);
  const stopAutomationRun = useBrowserStore((s) => s.stopAutomationRun);
  const resumeAutomationRun = useBrowserStore((s) => s.resumeAutomationRun);
  const decideAutomationApproval = useBrowserStore((s) => s.decideAutomationApproval);

  const primaryRun = useMemo<AgentRunSummary | null>(() => {
    if (activeTab?.agentControl) {
      const match = runs.find((r) => r.runId === activeTab.agentControl?.runId);
      if (match) return match;
      return {
        runId: activeTab.agentControl.runId,
        agentSlug: activeTab.agentControl.agentSlug,
        room: activeTab.agentControl.room,
        state: activeTab.agentControl.state,
        grantGeneration: activeTab.agentControl.grantGeneration,
        createdAtMs: 0,
        updatedAtMs: 0,
        expiresAtMs: 0,
        allowedOrigins: activeTab.agentControl.allowedOrigins,
        ownedTargets: [activeTab.id],
        inFlightAction: activeTab.agentControl.inFlightAction,
        dispatchedCount: 0,
        canceledQueuedCount: 0,
      };
    }
    const active = runs.find((r) => r.state === "active");
    if (active) return active;
    const paused = runs.find((r) => r.state === "paused");
    if (paused) return paused;
    return null;
  }, [activeTab, runs]);

  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.status === "pending"),
    [approvals],
  );

  // Global keyboard stop shortcut (Cmd+Shift+Escape on macOS, Ctrl+Shift+Escape elsewhere)
  // active only while a controllable active/paused run is visible.
  useEffect(() => {
    const controllable = runs.find((r) => r.state === "active" || r.state === "paused");
    if (!controllable) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        event.shiftKey &&
        (event.metaKey || event.ctrlKey)
      ) {
        event.preventDefault();
        void stopAutomationRun(controllable.runId, "keyboard_stop_shortcut");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [runs, stopAutomationRun]);

  // Zero chrome during normal browsing when no agent run, approval, or control notice exists.
  if (!primaryRun && pendingApprovals.length === 0 && !lastControlNotice) {
    return null;
  }

  const badge = primaryRun ? stateBadge(primaryRun.state) : null;
  const scopeLabel = primaryRun ? formatScope(primaryRun.allowedOrigins) : null;

  const statusAnnouncement = lastControlNotice
    ? lastControlNotice
    : primaryRun
      ? `Agent ${primaryRun.agentSlug} is ${badge?.label ?? primaryRun.state} (${scopeLabel}).`
      : pendingApprovals.length > 0
        ? `${pendingApprovals.length} agent approval request${pendingApprovals.length === 1 ? "" : "s"} pending.`
        : "";

  return (
    <div
      role="region"
      aria-label="Agent browser control"
      className="flex flex-col gap-1.5 border-b border-border/80 bg-[#EFE0CC]/95 px-4 py-2 text-xs text-foreground"
    >
      <div className="sr-only" aria-live="polite">
        {statusAnnouncement}
      </div>

      {primaryRun && badge && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <Bot className="h-3.5 w-3.5 shrink-0 text-foreground/80" />
              <span className="truncate">{primaryRun.agentSlug}</span>
            </span>
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                badge.className,
              )}
            >
              <span className={cn("h-1.5 w-1.5 rounded-full", badge.dotClass)} />
              <span>{badge.label}</span>
            </span>
            <span className="truncate text-[11px] text-muted-foreground" title={`Allowed scope: ${scopeLabel}`}>
              Scope: {scopeLabel}
            </span>
            {primaryRun.inFlightAction && primaryRun.state === "active" && (
              <span className="truncate text-[11px] text-muted-foreground">
                Action: {primaryRun.inFlightAction}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {primaryRun.state === "active" && (
              <button
                type="button"
                onClick={() => void takeoverAutomationRun(primaryRun.runId, "user_takeover")}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-amber-700/35 bg-amber-500/15 px-2.5 text-[11px] font-medium text-amber-950 hover:bg-amber-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Hand className="h-3 w-3" />
                <span>Take Control</span>
              </button>
            )}
            {primaryRun.state === "paused" && (
              <button
                type="button"
                onClick={() => void resumeAutomationRun(primaryRun.runId)}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-emerald-700/35 bg-emerald-500/15 px-2.5 text-[11px] font-medium text-emerald-950 hover:bg-emerald-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Play className="h-3 w-3" />
                <span>Resume</span>
              </button>
            )}
            {(primaryRun.state === "active" || primaryRun.state === "paused") && (
              <button
                type="button"
                onClick={() => void stopAutomationRun(primaryRun.runId, "user_stop")}
                title="Stop and revoke agent (Cmd+Shift+Escape / Ctrl+Shift+Escape)"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-rose-700/35 bg-rose-500/15 px-2.5 text-[11px] font-medium text-rose-950 hover:bg-rose-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Square className="h-3 w-3 fill-current" />
                <span>Stop</span>
              </button>
            )}
          </div>
        </div>
      )}

      {pendingApprovals.map((approval) => (
        <div
          key={approval.requestId}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-700/30 bg-background/85 px-3 py-2"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-700" />
            <span className="font-medium text-foreground">{approval.agentSlug}</span>
            <span className="text-muted-foreground">requests</span>
            <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground">
              {approval.action}
            </code>
            <span className="text-muted-foreground">on</span>
            <span className="truncate font-medium text-foreground" title={approval.sanitizedUrl}>
              {approval.destinationOrigin}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void decideAutomationApproval(approval.requestId, true)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-emerald-700/40 bg-emerald-600/15 px-2.5 text-[11px] font-medium text-emerald-950 hover:bg-emerald-600/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Check className="h-3 w-3" />
              <span>Approve</span>
            </button>
            <button
              type="button"
              onClick={() => void decideAutomationApproval(approval.requestId, false)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-rose-700/40 bg-rose-600/15 px-2.5 text-[11px] font-medium text-rose-950 hover:bg-rose-600/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3 w-3" />
              <span>Deny</span>
            </button>
          </div>
        </div>
      ))}

      {lastControlNotice && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span className="min-w-0 truncate">{lastControlNotice}</span>
          <button
            type="button"
            onClick={clearControlNotice}
            aria-label="Dismiss control notice"
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
}
