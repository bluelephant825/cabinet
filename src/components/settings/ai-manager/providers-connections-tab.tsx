"use client";

import { useState } from "react";
import {
  CheckCircle2,
  KeyRound,
  Loader2,
  Plus,
  Server,
  ShieldCheck,
  Trash2,
  XCircle,
  GitBranch,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { showError, showSuccess } from "@/lib/ui/toast";
import type {
  AiProviderConfig,
  CatalogResponse,
  CredentialEntry,
  FallbackChain,
  TestProviderResponse,
} from "@/lib/ai-manager/types";

export function ProvidersConnectionsTab({
  catalog,
  credentials,
  fallbacks,
  cliAgentsSlot,
  onReload,
}: {
  catalog: CatalogResponse | null;
  credentials: CredentialEntry[];
  fallbacks: FallbackChain[];
  cliAgentsSlot: React.ReactNode;
  onReload: () => Promise<void>;
}) {
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestProviderResponse>>({});
  const [editingCredFor, setEditingCredFor] = useState<string | null>(null);
  const [credInput, setCredInput] = useState("");
  const [savingCred, setSavingCred] = useState(false);

  // Add custom OpenAI-compatible provider
  const [addingProvider, setAddingProvider] = useState(false);
  const [customId, setCustomId] = useState("");
  const [customName, setCustomName] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("https://api.together.xyz/v1");
  const [customProtocol, setCustomProtocol] = useState("openai_compatible");
  const [customApiKey, setCustomApiKey] = useState("");

  // Fallback chain editor
  const [newChainName, setNewChainName] = useState("");
  const [newChainDeployments, setNewChainDeployments] = useState(
    "google-ai::gemini-2.5-flash, groq::llama-3.3-70b-versatile, ollama::qwen3:8b",
  );

  const apiProviders = (catalog?.providers ?? []).filter((p) => p.executionKind === "http_api");
  const localRuntimes = (catalog?.providers ?? []).filter(
    (p) => p.executionKind === "local_runtime",
  );

  const handleTest = async (providerId: string) => {
    setTestingId(providerId);
    try {
      const res = await fetch(
        `/api/ai/manager/providers/${encodeURIComponent(providerId)}/test`,
        { method: "POST" },
      );
      const data = (await res.json()) as TestProviderResponse;
      setTestResults((prev) => ({ ...prev, [providerId]: data }));
      if (data.ok) showSuccess(`${providerId}: ${data.message}`);
      else showError(`${providerId}: ${data.message}`);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Test failed");
    } finally {
      setTestingId(null);
    }
  };

  const handleToggle = async (provider: AiProviderConfig) => {
    try {
      const res = await fetch(
        `/api/ai/manager/providers/${encodeURIComponent(provider.id)}/toggle`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: !provider.enabled }),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await onReload();
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to toggle provider");
    }
  };

  const handleSaveKey = async (envVar: string, providerId: string) => {
    if (!credInput.trim()) return;
    setSavingCred(true);
    try {
      const res = await fetch("/api/ai/manager/credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: envVar, value: credInput.trim(), providerId }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(err?.error || `HTTP ${res.status}`);
      }
      setCredInput("");
      setEditingCredFor(null);
      await onReload();
      showSuccess(`Saved ${envVar} securely`);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to save credential");
    } finally {
      setSavingCred(false);
    }
  };

  const handleAddCustomProvider = async () => {
    const id = customId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    if (!id || !customName.trim() || !customBaseUrl.trim()) {
      showError("ID, name, and base URL are required");
      return;
    }
    try {
      const res = await fetch("/api/ai/manager/providers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id,
          name: customName.trim(),
          protocol: customProtocol,
          apiBaseUrl: customBaseUrl.trim(),
          apiKey: customApiKey.trim() || undefined,
          enabled: true,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(err?.error || `HTTP ${res.status}`);
      }
      setAddingProvider(false);
      setCustomId("");
      setCustomName("");
      setCustomApiKey("");
      await onReload();
      showSuccess(`Added provider "${customName.trim()}"`);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to add provider");
    }
  };

  const handleAddFallbackChain = async () => {
    if (!newChainName.trim()) {
      showError("Fallback chain name is required");
      return;
    }
    const deploymentIds = newChainDeployments
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (deploymentIds.length < 2) {
      showError("Provide at least 2 comma-separated deployment IDs");
      return;
    }
    const nextChains: FallbackChain[] = [
      ...fallbacks,
      {
        id: `chain-${Date.now()}`,
        name: newChainName.trim(),
        taskProfile: null,
        deploymentIds,
        requireCapabilityMatch: true,
      },
    ];
    try {
      const res = await fetch("/api/ai/manager/routing/fallbacks", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chains: nextChains }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setNewChainName("");
      await onReload();
      showSuccess("Fallback chain saved");
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to save fallback chain");
    }
  };

  const handleDeleteChain = async (id: string) => {
    const nextChains = fallbacks.filter((c) => c.id !== id);
    await fetch("/api/ai/manager/routing/fallbacks", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chains: nextChains }),
    });
    await onReload();
  };

  return (
    <div className="space-y-6">
      {/* Direct HTTP API Providers (replaces old "API Agents — Coming soon" stub!) */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Direct API Providers
            </h4>
            <p className="text-[11px] text-muted-foreground">
              Routed through Cabinet AI Gateway with OS Keychain credentials, usage accounting, and failover.
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-[11px]"
            onClick={() => setAddingProvider((v) => !v)}
          >
            <Plus className="h-3 w-3 mr-1" />
            Add API provider
          </Button>
        </div>

        {addingProvider && (
          <div className="rounded-xl border border-border bg-muted/30 p-3.5 space-y-2.5">
            <div className="text-[12px] font-semibold">Add Custom OpenAI-Compatible / API Provider</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <Input
                value={customId}
                onChange={(e) => setCustomId(e.target.value)}
                placeholder="ID (e.g. together-ai)"
                className="h-8 text-[12px] font-mono"
              />
              <Input
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="Display name (e.g. Together AI)"
                className="h-8 text-[12px]"
              />
              <Input
                value={customBaseUrl}
                onChange={(e) => setCustomBaseUrl(e.target.value)}
                placeholder="https://api.example.com/v1"
                className="h-8 text-[12px] font-mono"
              />
              <select
                value={customProtocol}
                onChange={(e) => setCustomProtocol(e.target.value)}
                className="h-8 rounded-md border border-border bg-background px-2 text-[12px]"
              >
                <option value="openai_compatible">OpenAI-Compatible (/chat/completions)</option>
                <option value="anthropic">Anthropic Messages API</option>
                <option value="gemini">Google Gemini API</option>
              </select>
            </div>
            <Input
              type="password"
              value={customApiKey}
              onChange={(e) => setCustomApiKey(e.target.value)}
              placeholder="API Key (stored in OS Keychain / .cabinet.env)"
              className="h-8 text-[12px] font-mono"
              autoComplete="off"
            />
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" className="h-7 text-[11px]" onClick={() => setAddingProvider(false)}>
                Cancel
              </Button>
              <Button size="sm" className="h-7 text-[11px]" onClick={() => void handleAddCustomProvider()}>
                Save Provider
              </Button>
            </div>
          </div>
        )}

        <div className="space-y-2">
          {apiProviders.map((provider) => {
            const cred = provider.apiKeyEnvVar
              ? credentials.find((c) => c.key === provider.apiKeyEnvVar)
              : null;
            const test = testResults[provider.id];
            const isEditingKey = editingCredFor === provider.id;

            return (
              <div key={provider.id} className="rounded-xl border border-border bg-card p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium">{provider.name}</span>
                      <code className="text-[10px] rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                        {provider.id}
                      </code>
                      <span
                        className={cn(
                          "text-[10px] px-2 py-0.5 rounded-full font-medium",
                          provider.configured
                            ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        {provider.configured
                          ? cred?.lastFour
                            ? `Key ••••${cred.lastFour} (${cred.backend})`
                            : "Configured"
                          : "Key required"}
                      </span>
                    </div>
                    <p className="text-[10.5px] text-muted-foreground mt-0.5">
                      {provider.apiBaseUrl}
                      {provider.dataPolicy ? ` · ${provider.dataPolicy}` : ""}
                    </p>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {provider.apiKeyEnvVar && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-[11px]"
                        onClick={() => {
                          setEditingCredFor(isEditingKey ? null : provider.id);
                          setCredInput("");
                        }}
                      >
                        <KeyRound className="h-3 w-3 mr-1" />
                        {provider.configured ? "Update key" : "Set key"}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-[11px]"
                      disabled={testingId === provider.id}
                      onClick={() => void handleTest(provider.id)}
                    >
                      {testingId === provider.id ? (
                        <Loader2 className="h-3 w-3 animate-spin mr-1" />
                      ) : (
                        <ShieldCheck className="h-3 w-3 mr-1" />
                      )}
                      Test
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-[11px]"
                      onClick={() => void handleToggle(provider)}
                    >
                      {provider.enabled ? "Disable" : "Enable"}
                    </Button>
                  </div>
                </div>

                {isEditingKey && provider.apiKeyEnvVar && (
                  <div className="flex items-center gap-2 pt-2 border-t border-border/60">
                    <code className="text-[11px] font-mono text-muted-foreground shrink-0">
                      {provider.apiKeyEnvVar}
                    </code>
                    <Input
                      type="password"
                      value={credInput}
                      onChange={(e) => setCredInput(e.target.value)}
                      placeholder="Paste API key…"
                      className="h-7 text-[12px] font-mono flex-1"
                      autoFocus
                      autoComplete="off"
                    />
                    <Button
                      size="sm"
                      className="h-7 text-[11px]"
                      disabled={savingCred || !credInput.trim()}
                      onClick={() => void handleSaveKey(provider.apiKeyEnvVar!, provider.id)}
                    >
                      Save
                    </Button>
                  </div>
                )}

                {test && (
                  <div
                    className={cn(
                      "rounded-lg px-2.5 py-1.5 text-[11px] flex items-center gap-2",
                      test.ok
                        ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "bg-amber-500/10 text-amber-700 dark:text-amber-300",
                    )}
                  >
                    {test.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                    <span>{test.message}</span>
                    <span className="ms-auto font-mono text-[10px] opacity-75">{test.latencyMs}ms</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Local Inference Runtimes */}
      <section className="space-y-2.5">
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Local Inference Runtimes
          </h4>
          <p className="text-[11px] text-muted-foreground">
            On-device open-weight servers. Ollama, MLX LM, and llama.cpp are MIT-licensed; LM Studio is supported strictly as an optional user-installed localhost endpoint.
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {localRuntimes.map((rt) => (
            <div
              key={rt.id}
              className="rounded-xl border border-border bg-card p-3 flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <Server className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span className="text-[12.5px] font-medium truncate">{rt.name}</span>
                  <span
                    className={cn(
                      "h-2 w-2 rounded-full shrink-0",
                      rt.reachable ? "bg-emerald-500" : "bg-muted-foreground/40",
                    )}
                  />
                </div>
                <p className="text-[10.5px] font-mono text-muted-foreground truncate mt-0.5">
                  {rt.apiBaseUrl}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-[11px] shrink-0"
                disabled={testingId === rt.id}
                onClick={() => void handleTest(rt.id)}
              >
                {testingId === rt.id ? <Loader2 className="h-3 w-3 animate-spin" /> : "Probe"}
              </Button>
            </div>
          ))}
        </div>
      </section>

      {/* Capability-Safe Failover Chains */}
      <section className="rounded-xl border border-border bg-card p-3.5 space-y-3">
        <div className="flex items-center gap-2">
          <GitBranch className="h-4 w-4 text-primary" />
          <div>
            <h4 className="text-[13px] font-semibold">Capability-Safe Fallback Chains</h4>
            <p className="text-[11px] text-muted-foreground">
              Only falls back on rate-limit/quota/transport errors to deployments matching required capabilities and privacy policy.
            </p>
          </div>
        </div>
        {fallbacks.length > 0 && (
          <div className="space-y-1.5">
            {fallbacks.map((chain) => (
              <div
                key={chain.id}
                className="rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2 flex items-center justify-between gap-2 text-[11px]"
              >
                <div>
                  <span className="font-medium">{chain.name}</span>
                  <div className="text-[10px] font-mono text-muted-foreground mt-0.5">
                    {chain.deploymentIds.join(" → ")}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0 text-destructive"
                  onClick={() => void handleDeleteChain(chain.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-[180px_1fr_auto] gap-2">
          <Input
            value={newChainName}
            onChange={(e) => setNewChainName(e.target.value)}
            placeholder="Chain name (e.g. Free Tier)"
            className="h-8 text-[11.5px]"
          />
          <Input
            value={newChainDeployments}
            onChange={(e) => setNewChainDeployments(e.target.value)}
            placeholder="provider::model, provider2::model2"
            className="h-8 text-[11.5px] font-mono"
          />
          <Button size="sm" className="h-8 text-[11px]" onClick={() => void handleAddFallbackChain()}>
            Add chain
          </Button>
        </div>
      </section>

      {/* Existing CLI Agents section (guided setup, verify, migration preserved!) */}
      <section>{cliAgentsSlot}</section>
    </div>
  );
}
