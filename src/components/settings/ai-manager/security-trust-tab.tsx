"use client";

import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileSearch,
  KeyRound,
  Loader2,
  Lock,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { showError, showSuccess } from "@/lib/ui/toast";
import type {
  ArtifactScanResult,
  CredentialEntry,
  GarakProbeResult,
  PrivacyRoutingMode,
  SecurityPolicy,
  SecurityPostureSummary,
} from "@/lib/ai-manager/types";

const PRIVACY_MODES: Array<{
  id: PrivacyRoutingMode;
  title: string;
  desc: string;
}> = [
  {
    id: "local_only",
    title: "Local Only",
    desc: "Strict fail-closed mode. Blocks all external cloud APIs; only loopback/approved local runtimes can execute.",
  },
  {
    id: "approved_providers",
    title: "Approved Providers",
    desc: "Allows local runtimes plus only the explicit cloud providers checked in your allowlist.",
  },
  {
    id: "cloud_enabled",
    title: "Cloud Enabled",
    desc: "All enabled CLI, direct API, and local providers may run according to room/agent defaults.",
  },
];

export function SecurityTrustTab({
  posture,
  credentials,
  allProviderIds,
  onReload,
}: {
  posture: SecurityPostureSummary | null;
  credentials: CredentialEntry[];
  allProviderIds: string[];
  onReload: () => Promise<void>;
}) {
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [artifactPath, setArtifactPath] = useState("");
  const [sigstorePath, setSigstorePath] = useState("");
  const [runModelscan, setRunModelscan] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [lastScan, setLastScan] = useState<ArtifactScanResult | null>(null);

  const [garakProvider, setGarakProvider] = useState("ollama");
  const [garakModel, setGarakModel] = useState("qwen3:8b");
  const [garakRunning, setGarakRunning] = useState(false);
  const [garakResult, setGarakResult] = useState<GarakProbeResult | null>(null);

  const policy = posture?.policy;

  const updatePolicy = async (patch: Partial<SecurityPolicy>) => {
    setSavingPolicy(true);
    try {
      const res = await fetch("/api/ai/manager/security/policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await onReload();
      showSuccess("Security policy updated");
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to save security policy");
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleScanArtifact = async () => {
    if (!artifactPath.trim()) {
      showError("Provide a path to a .safetensors, .gguf, or .pkl/.pt model file");
      return;
    }
    setScanning(true);
    try {
      const res = await fetch("/api/ai/manager/security/scan-artifact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: artifactPath.trim(),
          sigstoreBundlePath: sigstorePath.trim() || undefined,
          runModelscan,
        }),
      });
      const data = (await res.json()) as ArtifactScanResult & { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setLastScan(data);
      await onReload();
      if (data.status === "clean") showSuccess(`Artifact verified clean (${data.format})`);
      else showError(`Artifact status: ${data.status}`);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Artifact scan failed");
    } finally {
      setScanning(false);
    }
  };

  const handleRunGarak = async () => {
    setGarakRunning(true);
    try {
      const res = await fetch("/api/ai/manager/security/run-garak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: garakProvider,
          modelId: garakModel,
          probes: "promptinject",
        }),
      });
      const data = (await res.json()) as GarakProbeResult;
      setGarakResult(data);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Garak probe failed");
    } finally {
      setGarakRunning(false);
    }
  };

  const handleDeleteCred = async (key: string) => {
    await fetch(`/api/ai/manager/credentials/${encodeURIComponent(key)}`, { method: "DELETE" });
    await onReload();
    showSuccess(`Removed ${key}`);
  };

  return (
    <div className="space-y-5">
      {/* Privacy Routing Policy */}
      <section className="rounded-xl border border-border bg-card p-3.5 space-y-3">
        <div className="flex items-center gap-2">
          <Shield className="h-4 w-4 text-primary" />
          <div>
            <h4 className="text-[13px] font-semibold">Privacy &amp; Data-Locality Routing Policy</h4>
            <p className="text-[11px] text-muted-foreground">
              Enforced fail-closed inside Cabinet AI Gateway before any prompt leaves your machine.
            </p>
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {PRIVACY_MODES.map((m) => {
            const active = policy?.defaultMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                disabled={savingPolicy}
                onClick={() => void updatePolicy({ defaultMode: m.id })}
                className={cn(
                  "rounded-lg border p-2.5 text-left transition-colors",
                  active
                    ? "border-primary bg-primary/5 ring-1 ring-primary/20"
                    : "border-border hover:bg-muted/40",
                )}
              >
                <div className="text-[12px] font-semibold">{m.title}</div>
                <p className="text-[10.5px] text-muted-foreground mt-1 leading-relaxed">{m.desc}</p>
              </button>
            );
          })}
        </div>

        {policy?.defaultMode === "approved_providers" && (
          <div className="pt-2 border-t border-border/60 space-y-1.5">
            <div className="text-[10.5px] font-medium text-muted-foreground">
              Approved Cloud &amp; CLI Providers
            </div>
            <div className="flex flex-wrap gap-1.5">
              {allProviderIds.map((pid) => {
                const checked = policy.approvedProviderIds.includes(pid);
                return (
                  <button
                    key={pid}
                    type="button"
                    onClick={() => {
                      const next = checked
                        ? policy.approvedProviderIds.filter((x) => x !== pid)
                        : [...policy.approvedProviderIds, pid];
                      void updatePolicy({ approvedProviderIds: next });
                    }}
                    className={cn(
                      "rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium transition-colors",
                      checked
                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "border-border text-muted-foreground",
                    )}
                  >
                    {pid}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-border/60 text-[11px]">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={policy?.enforceLoopbackLocalRuntimes ?? true}
              onChange={(e) => void updatePolicy({ enforceLoopbackLocalRuntimes: e.target.checked })}
            />
            <span>Audit non-loopback local runtimes</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={policy?.blockUnscannedPickle ?? true}
              onChange={(e) => void updatePolicy({ blockUnscannedPickle: e.target.checked })}
            />
            <span>Flag Pickle / unsafe weight files</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={policy?.leastPrivilegeCliEnv ?? true}
              onChange={(e) => void updatePolicy({ leastPrivilegeCliEnv: e.target.checked })}
            />
            <span>Least-privilege CLI env scoping</span>
          </label>
        </div>
      </section>

      {/* Secret Store (OS Keychain + Fallback) */}
      <section className="rounded-xl border border-border bg-card p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-primary" />
            <div>
              <h4 className="text-[13px] font-semibold">Credential Store (OS Keychain Primary)</h4>
              <p className="text-[11px] text-muted-foreground">
                Active backend:{" "}
                <code className="rounded bg-muted px-1 py-px text-[10.5px]">
                  {posture?.secretStore.backend ?? "detecting"}
                </code>{" "}
                · Secrets are never stored in Markdown or exposed to unrelated CLI agents.
              </p>
            </div>
          </div>
          <span className="rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-2 py-0.5 text-[10px] font-medium">
            {posture?.secretStore.osKeychainAvailable ? "OS Keychain Active" : ".cabinet.env (0600) Fallback"}
          </span>
        </div>

        {credentials.length > 0 ? (
          <div className="space-y-1.5">
            {credentials.map((c) => (
              <div
                key={c.key}
                className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-1.5 text-[11px]"
              >
                <KeyRound className="h-3 w-3 text-muted-foreground shrink-0" />
                <code className="font-medium flex-1 truncate">{c.key}</code>
                <span className="font-mono text-muted-foreground">
                  {c.lastFour ? `••••${c.lastFour}` : "••••"}
                </span>
                <span className="rounded bg-muted px-1.5 py-px text-[9.5px] text-muted-foreground">
                  {c.backend}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 w-6 p-0 text-destructive"
                  onClick={() => void handleDeleteCred(c.key)}
                >
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-muted-foreground">
            No API credentials stored yet. Add keys in the Providers &amp; Connections tab.
          </p>
        )}
      </section>

      {/* Local Runtime Exposure Findings */}
      <section className="rounded-xl border border-border bg-card p-3.5 space-y-2">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-primary" />
          <h4 className="text-[13px] font-semibold">Local Runtime Exposure Audit</h4>
        </div>
        {(posture?.exposureFindings.length ?? 0) === 0 ? (
          <div className="rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 px-3 py-2 text-[11px] flex items-center gap-2">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            All detected local runtimes are bound safely to loopback (`127.0.0.1`).
          </div>
        ) : (
          posture?.exposureFindings.map((f, i) => (
            <div
              key={i}
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] space-y-1"
            >
              <div className="font-semibold text-amber-800 dark:text-amber-200 flex items-center gap-1.5">
                <ShieldAlert className="h-3.5 w-3.5" />
                {f.title}
              </div>
              <p className="text-muted-foreground">{f.detail}</p>
              <p className="text-[10.5px] font-medium">Remediation: {f.remediation}</p>
            </div>
          ))
        )}
      </section>

      {/* Native Rust Safetensors / GGUF / Pickle / Sigstore Scanner */}
      <section className="rounded-xl border border-border bg-card p-3.5 space-y-3">
        <div className="flex items-center gap-2">
          <FileSearch className="h-4 w-4 text-primary" />
          <div>
            <h4 className="text-[13px] font-semibold">
              Native Rust Artifact &amp; Sigstore Provenance Scanner
            </h4>
            <p className="text-[11px] text-muted-foreground">
              Inspects `.safetensors` &amp; `.gguf` headers, scans Pickle files for RCE opcodes, and verifies Sigstore bundles out of the box (zero Python required).
            </p>
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <Input
            value={artifactPath}
            onChange={(e) => setArtifactPath(e.target.value)}
            placeholder="Path to model file (.gguf, .safetensors, .pt, .pkl)"
            className="h-8 text-[12px] font-mono"
          />
          <Input
            value={sigstorePath}
            onChange={(e) => setSigstorePath(e.target.value)}
            placeholder="Optional Sigstore bundle (.sigstore.json)"
            className="h-8 text-[12px] font-mono"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={runModelscan}
              onChange={(e) => setRunModelscan(e.target.checked)}
            />
            <span>
              Also invoke `modelscan` CLI ({posture?.modelscanInstalled ? "installed" : "not installed"})
            </span>
          </label>
          <Button
            size="sm"
            className="h-7 text-[11px]"
            disabled={scanning}
            onClick={() => void handleScanArtifact()}
          >
            {scanning && <Loader2 className="h-3 w-3 animate-spin mr-1" />}
            Scan Artifact
          </Button>
        </div>

        {lastScan && (
          <div className="rounded-lg border border-border bg-muted/30 p-2.5 text-[11px] space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[10px] font-medium uppercase",
                  lastScan.status === "clean"
                    ? "bg-emerald-500/15 text-emerald-600"
                    : lastScan.status === "flagged"
                      ? "bg-rose-500/15 text-rose-600"
                      : "bg-amber-500/15 text-amber-600",
                )}
              >
                {lastScan.status}
              </span>
              <span className="font-mono text-[10px]">{lastScan.format}</span>
              <span className="text-[10px] text-muted-foreground">
                Provenance: {lastScan.provenanceStatus}
              </span>
            </div>
            <ul className="list-disc pl-4 space-y-0.5 text-muted-foreground">
              {lastScan.findings.map((f, idx) => (
                <li key={idx}>{f}</li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* Optional Behavioral Probing (NVIDIA Garak) */}
      <section className="rounded-xl border border-border bg-card p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-primary" />
            <div>
              <h4 className="text-[13px] font-semibold">Behavioral Security Probing (NVIDIA Garak · Opt-in)</h4>
              <p className="text-[11px] text-muted-foreground">
                Tests prompt-injection &amp; jailbreak resilience (behavioral audit — complements, never replaces, artifact scanning and OS sandboxing).
              </p>
            </div>
          </div>
          <span className="text-[10px] rounded-full bg-muted px-2 py-0.5 text-muted-foreground">
            {posture?.garakInstalled ? "garak installed" : "opt-in CLI"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={garakProvider}
            onChange={(e) => setGarakProvider(e.target.value)}
            placeholder="Provider (ollama, openai-api)"
            className="h-8 text-[11.5px] w-40"
          />
          <Input
            value={garakModel}
            onChange={(e) => setGarakModel(e.target.value)}
            placeholder="Model ID (e.g. qwen3:8b)"
            className="h-8 text-[11.5px] flex-1"
          />
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-[11px]"
            disabled={garakRunning}
            onClick={() => void handleRunGarak()}
          >
            {garakRunning && <Loader2 className="h-3 w-3 animate-spin mr-1" />}
            Run Probe
          </Button>
        </div>
        {garakResult && (
          <div className="rounded-lg border border-border bg-muted/30 p-2.5 text-[11px] space-y-1">
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
              Status: {garakResult.status}
            </div>
            <p className="text-muted-foreground whitespace-pre-wrap">{garakResult.summary}</p>
          </div>
        )}
      </section>
    </div>
  );
}
