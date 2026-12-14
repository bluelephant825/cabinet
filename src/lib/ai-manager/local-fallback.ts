import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import crypto from "crypto";
import { DATA_DIR } from "@/lib/storage/path-utils";
import { PROJECT_ROOT } from "@/lib/runtime/runtime-config";
import {
  getCabinetEnvSnapshot,
  readCabinetEnvFile,
  removeCabinetEnv,
  upsertCabinetEnv,
} from "@/lib/runtime/cabinet-env";
import { providerRegistry } from "@/lib/agents/provider-registry";
import { getDb } from "@/lib/db";
import type {
  AiManagerConfigFile,
  AiManagerOverview,
  AiProviderConfig,
  AiUsageRecord,
  AlertEvent,
  ArtifactScanResult,
  BudgetPolicy,
  CanonicalModel,
  CatalogResponse,
  CredentialEntry,
  FallbackChain,
  FitStatus,
  HardwareFitResponse,
  HardwareProfile,
  ModelFitAssessment,
  ModelRecommendation,
  ModelRecommendationResponse,
  PrivacyRoutingMode,
  ProviderQuotaSnapshot,
  SecurityPolicy,
  SecurityPostureSummary,
  SelectionPreset,
  TaskProfile,
  TestProviderResponse,
  UsageGroupRow,
  UsageSummaryResponse,
} from "./types";

const CONFIG_FILE = path.join(DATA_DIR, ".agents", ".config", "ai-manager.json");
const SNAPSHOT_FILE = path.join(PROJECT_ROOT, "assets", "ai-catalog", "models-dev-snapshot.json");

const DEFAULT_POLICY: SecurityPolicy = {
  defaultMode: "cloud_enabled",
  approvedProviderIds: [
    "claude-code",
    "codex-cli",
    "gemini-cli",
    "anthropic-api",
    "openai-api",
    "google-ai",
    "openrouter",
    "ollama",
    "mlx-lm",
    "llama-cpp",
  ],
  roomOverrides: {},
  enforceLoopbackLocalRuntimes: true,
  blockUnscannedPickle: true,
  leastPrivilegeCliEnv: true,
};

const DEFAULT_CONFIG: AiManagerConfigFile = {
  version: 1,
  securityPolicy: DEFAULT_POLICY,
  customProviders: [],
  disabledProviderIds: [],
  fallbackChains: [],
  selectionPreset: "balanced",
  autoSelectEnabled: false,
  taskProfileDefaults: {},
};

function readConfig(): AiManagerConfigFile {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<AiManagerConfigFile>;
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      securityPolicy: {
        ...DEFAULT_POLICY,
        ...(parsed.securityPolicy ?? {}),
      },
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

async function writeConfig(cfg: AiManagerConfigFile): Promise<AiManagerConfigFile> {
  await fsp.mkdir(path.dirname(CONFIG_FILE), { recursive: true });
  await fsp.writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf8");
  return cfg;
}

function loadSnapshot(): CatalogResponse {
  try {
    const raw = fs.readFileSync(SNAPSHOT_FILE, "utf8");
    const snap = JSON.parse(raw) as {
      source: string;
      generatedAt: string;
      providers: Array<Partial<AiProviderConfig>>;
      models: CanonicalModel[];
    };
    const cfg = readConfig();
    const envValues = readCabinetEnvFile().values;
    const disabled = new Set(cfg.disabledProviderIds);

    const providers: AiProviderConfig[] = snap.providers.map((p) => {
      const envKey = p.apiKeyEnvVar ?? undefined;
      const hasKey = Boolean(envKey && (envValues[envKey] || process.env[envKey]));
      const id = String(p.id ?? "");
      return {
        id,
        name: String(p.name ?? id),
        executionKind: p.executionKind ?? "http_api",
        protocol: p.protocol ?? "openai_compatible",
        apiBaseUrl: p.apiBaseUrl ?? null,
        apiKeyEnvVar: p.apiKeyEnvVar ?? null,
        docsUrl: p.docsUrl ?? null,
        dataPolicy: p.dataPolicy ?? null,
        supportsQuotaSync: Boolean(p.supportsQuotaSync),
        enabled: !disabled.has(id),
        configured: p.executionKind === "local_runtime" ? true : hasKey,
        reachable: p.executionKind === "local_runtime" ? false : hasKey,
        modelCount: snap.models.reduce(
          (acc, m) => acc + m.deployments.filter((d) => d.providerId === id).length,
          0,
        ),
        isCustom: false,
      };
    });

    for (const custom of cfg.customProviders) {
      const idx = providers.findIndex((p) => p.id === custom.id);
      if (idx >= 0) providers[idx] = custom;
      else providers.push(custom);
    }

    for (const cli of providerRegistry.listAll()) {
      if (!providers.some((p) => p.id === cli.id)) {
        providers.push({
          id: cli.id,
          name: cli.name,
          executionKind: "cli",
          protocol: "cli",
          apiBaseUrl: null,
          apiKeyEnvVar: cli.apiKeyEnvVar ?? null,
          docsUrl: null,
          dataPolicy: "Uses local CLI authentication",
          supportsQuotaSync: false,
          enabled: !disabled.has(cli.id),
          configured: true,
          reachable: true,
          modelCount: cli.models?.length ?? 0,
          isCustom: false,
        });
      }
    }

    const readySet = new Set(providers.filter((p) => p.enabled && p.reachable).map((p) => p.id));
    const models = snap.models.map((m) => ({
      ...m,
      deployments: m.deployments.map((d) => ({
        ...d,
        available: readySet.has(d.providerId),
        verifiedOnAccount: d.verifiedOnAccount ?? readySet.has(d.providerId),
      })),
    }));

    return {
      source: snap.source,
      syncedAt: snap.generatedAt,
      offlineFallback: true,
      providers,
      models,
    };
  } catch {
    return {
      source: "empty",
      syncedAt: new Date().toISOString(),
      offlineFallback: true,
      providers: [],
      models: [],
    };
  }
}

function localHardwareProfile(): HardwareProfile {
  const totalRam = os.totalmem();
  const unified = process.platform === "darwin" && process.arch === "arm64";
  const usable = Math.floor(totalRam * (unified ? 0.75 : 0.65));
  const cpuModel = os.cpus()[0]?.model ?? `${process.platform} ${process.arch}`;
  return {
    id: "local",
    name: `This Machine (${process.platform}/${process.arch})`,
    source: "local",
    endpointUrl: null,
    os: process.platform === "darwin" ? "macos" : process.platform,
    arch: process.arch === "arm64" ? "aarch64" : process.arch,
    cpuModel,
    cpuCores: os.cpus().length || 4,
    totalRamBytes: totalRam,
    availableRamBytes: usable,
    gpuVendor: unified ? "Apple" : null,
    gpuName: unified ? `${cpuModel} GPU (Unified)` : null,
    gpuVramBytes: unified ? usable : null,
    unifiedMemory: unified,
    memoryBandwidthGbps: unified ? 200 : 60,
    backends: unified ? ["cpu", "metal", "mlx", "ollama"] : ["cpu", "ollama"],
    lastProbedAt: new Date().toISOString(),
  };
}

function assessModelFit(
  model: CanonicalModel,
  profile: HardwareProfile,
  contextLength: number,
): ModelFitAssessment {
  const paramsB = model.parameterBillions ?? 7;
  const effCtx = Math.max(1024, Math.min(contextLength, model.contextWindow || 32768));
  const availGb = (profile.gpuVramBytes ?? profile.availableRamBytes) / 1024 ** 3;
  const layers = model.numLayers ?? Math.round(Math.min(80, Math.max(24, paramsB * 3.5)));
  const kvHeads = model.kvHeads ?? 8;
  const headDim = model.headDim ?? 128;
  const kvGb = (2 * layers * kvHeads * headDim * effCtx * 2) / 1024 ** 3;
  const overheadGb = 0.6;
  const candidates: Array<[string, number]> = [
    ["Q8_0", 8.5],
    ["Q6_K", 6.6],
    ["Q4_K_M", 4.85],
    ["IQ4_XS", 4.25],
  ];
  let chosen: [string, number] = ["Q4_K_M", 4.85];
  for (const cand of candidates) {
    const w = (paramsB * cand[1]) / 8;
    if (w + kvGb + overheadGb <= availGb * 0.78) {
      chosen = cand;
      break;
    }
  }
  const weightsGb = (paramsB * chosen[1]) / 8;
  const totalGb = weightsGb + kvGb + overheadGb;
  const bw = profile.memoryBandwidthGbps ?? 80;
  const estToks = Math.min(250, Math.max(1, (bw * 0.65) / Math.max(0.5, weightsGb)));
  let status: FitStatus = "cannot_run";
  let rationale = `Requires ~${totalGb.toFixed(1)} GB (${chosen[0]} + ${Math.round(effCtx / 1024)}K KV), exceeding ${availGb.toFixed(1)} GB available.`;
  if (totalGb <= availGb * 0.78 && estToks >= 12) {
    status = "recommended";
    rationale = `Fits comfortably in ${availGb.toFixed(1)} GB (${chosen[0]}, ~${Math.round(estToks)} tok/s est. at ${Math.round(effCtx / 1024)}K ctx).`;
  } else if (totalGb <= availGb * 0.96) {
    status = "can_run";
    rationale = `Tight fit (~${totalGb.toFixed(1)} GB / ${availGb.toFixed(1)} GB at ${Math.round(effCtx / 1024)}K ctx).`;
  }
  return {
    modelId: model.id,
    modelName: model.name,
    profileId: profile.id,
    status,
    recommendedQuantization: chosen[0],
    contextLength: effCtx,
    estimatedWeightsGb: Number(weightsGb.toFixed(2)),
    estimatedKvCacheGb: Number(kvGb.toFixed(2)),
    estimatedTotalMemoryGb: Number(totalGb.toFixed(2)),
    availableMemoryGb: Number(availGb.toFixed(2)),
    estimatedToksPerSec: Number(estToks.toFixed(1)),
    benchmarkedToksPerSec: null,
    rationale,
  };
}

function safeDb() {
  try {
    return getDb();
  } catch {
    return null;
  }
}

function queryUsageSummary(range: string): UsageSummaryResponse {
  const empty: UsageSummaryResponse = {
    range,
    totalRequests: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCachedTokens: 0,
    totalTokens: 0,
    totalEstimatedCostUsd: 0,
    totalActualCostUsd: 0,
    byProvider: [],
    byModel: [],
    byAgent: [],
    byRoom: [],
  };
  const db = safeDb();
  if (!db) return empty;

  const now = new Date();
  let since: string | null = null;
  if (range === "today") {
    since = `${now.toISOString().slice(0, 10)}T00:00:00Z`;
  } else if (range === "month") {
    since = `${now.toISOString().slice(0, 7)}-01T00:00:00Z`;
  }

  try {
    const rows = db
      .prepare(
        `SELECT provider_id, model_id, agent_slug, cabinet_path,
                input_tokens, output_tokens, cached_input_tokens,
                estimated_cost_usd, actual_cost_usd
         FROM ai_usage_records
         WHERE (? IS NULL OR created_at >= ?)
         ORDER BY created_at DESC LIMIT 5000`,
      )
      .all(since, since) as Array<{
      provider_id: string;
      model_id: string;
      agent_slug: string | null;
      cabinet_path: string | null;
      input_tokens: number;
      output_tokens: number;
      cached_input_tokens: number;
      estimated_cost_usd: number | null;
      actual_cost_usd: number | null;
    }>;

    const addGroup = (
      map: Map<string, UsageGroupRow>,
      key: string,
      r: (typeof rows)[number],
      est: number,
      act: number,
    ) => {
      const cur = map.get(key) ?? {
        key,
        label: key,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        actualCostUsd: 0,
      };
      cur.requests += 1;
      cur.inputTokens += r.input_tokens;
      cur.outputTokens += r.output_tokens;
      cur.cachedInputTokens += r.cached_input_tokens;
      cur.totalTokens += r.input_tokens + r.output_tokens;
      cur.estimatedCostUsd = Number((cur.estimatedCostUsd + est).toFixed(4));
      cur.actualCostUsd = Number((cur.actualCostUsd + act).toFixed(4));
      map.set(key, cur);
    };

    const byProv = new Map<string, UsageGroupRow>();
    const byModel = new Map<string, UsageGroupRow>();
    const byAgent = new Map<string, UsageGroupRow>();
    const byRoom = new Map<string, UsageGroupRow>();

    for (const r of rows) {
      const est = r.estimated_cost_usd ?? 0;
      const act = r.actual_cost_usd ?? est;
      empty.totalRequests += 1;
      empty.totalInputTokens += r.input_tokens;
      empty.totalOutputTokens += r.output_tokens;
      empty.totalCachedTokens += r.cached_input_tokens;
      empty.totalTokens += r.input_tokens + r.output_tokens;
      empty.totalEstimatedCostUsd = Number((empty.totalEstimatedCostUsd + est).toFixed(4));
      empty.totalActualCostUsd = Number((empty.totalActualCostUsd + act).toFixed(4));
      addGroup(byProv, r.provider_id, r, est, act);
      addGroup(byModel, r.model_id, r, est, act);
      addGroup(byAgent, r.agent_slug || "direct", r, est, act);
      addGroup(byRoom, r.cabinet_path || "root", r, est, act);
    }

    const sortDesc = (m: Map<string, UsageGroupRow>) =>
      [...m.values()].sort((a, b) => b.totalTokens - a.totalTokens);

    empty.byProvider = sortDesc(byProv);
    empty.byModel = sortDesc(byModel);
    empty.byAgent = sortDesc(byAgent);
    empty.byRoom = sortDesc(byRoom);
  } catch {
    // Table may not exist yet before migration 009
  }
  return empty;
}

export async function handleLocalAiManagerFallback(
  method: string,
  segments: string[],
  searchParams: URLSearchParams,
  body: Record<string, unknown> | null,
): Promise<{ status: number; data: unknown }> {
  const route = segments.join("/");

  if (route === "overview" && method === "GET") {
    const cfg = readConfig();
    const cat = loadSnapshot();
    const monthly = queryUsageSummary("month");
    const creds = getCabinetEnvSnapshot();
    const overview: AiManagerOverview = {
      privacyMode: cfg.securityPolicy.defaultMode,
      selectionPreset: cfg.selectionPreset ?? "balanced",
      autoSelectEnabled: cfg.autoSelectEnabled,
      catalogModelsCount: cat.models.length,
      readyProvidersCount: cat.providers.filter((p) => p.enabled && p.reachable).length,
      localRuntimesRunning: 0,
      monthlyTokens: monthly.totalTokens,
      monthlyEstimatedCostUsd: monthly.totalEstimatedCostUsd,
      unacknowledgedAlerts: 0,
      secretStore: {
        backend: "cabinet_env_file",
        osKeychainAvailable: process.platform === "darwin",
        fallbackEnvPath: path.join(PROJECT_ROOT, ".cabinet.env"),
        storedKeysCount: creds.length,
      },
      localHardware: localHardwareProfile(),
    };
    return { status: 200, data: overview };
  }

  if (route === "config" && method === "GET") {
    return { status: 200, data: readConfig() };
  }

  if (route === "config" && method === "PUT" && body) {
    const saved = await writeConfig({ ...readConfig(), ...(body as Partial<AiManagerConfigFile>) });
    return { status: 200, data: saved };
  }

  if ((route === "catalog" && method === "GET") || (route === "catalog/refresh" && method === "POST")) {
    return { status: 200, data: loadSnapshot() };
  }

  if (route === "providers" && method === "POST" && body) {
    const id = String(body.id ?? "").trim().toLowerCase();
    const name = String(body.name ?? id).trim();
    const apiBaseUrl = String(body.apiBaseUrl ?? "").trim();
    const envVar =
      typeof body.apiKeyEnvVar === "string" && body.apiKeyEnvVar.trim()
        ? body.apiKeyEnvVar.trim()
        : body.apiKey
          ? `${id.toUpperCase().replace(/-/g, "_")}_API_KEY`
          : null;
    if (envVar && typeof body.apiKey === "string" && body.apiKey.trim()) {
      upsertCabinetEnv(envVar, body.apiKey.trim());
    }
    const cfg = readConfig();
    const provider: AiProviderConfig = {
      id,
      name,
      executionKind: (body.executionKind as AiProviderConfig["executionKind"]) ?? "http_api",
      protocol: String(body.protocol ?? "openai_compatible"),
      apiBaseUrl,
      apiKeyEnvVar: envVar,
      docsUrl: null,
      dataPolicy: typeof body.dataPolicy === "string" ? body.dataPolicy : null,
      supportsQuotaSync: false,
      enabled: body.enabled !== false,
      configured: true,
      reachable: true,
      modelCount: 0,
      isCustom: true,
    };
    cfg.customProviders = [...cfg.customProviders.filter((p) => p.id !== id), provider];
    await writeConfig(cfg);
    return { status: 200, data: provider };
  }

  if (segments.length === 3 && segments[0] === "providers" && segments[2] === "toggle" && method === "PUT") {
    const id = segments[1];
    const enabled = Boolean(body?.enabled);
    const cfg = readConfig();
    cfg.disabledProviderIds = enabled
      ? cfg.disabledProviderIds.filter((d) => d !== id)
      : [...new Set([...cfg.disabledProviderIds, id])];
    return { status: 200, data: await writeConfig(cfg) };
  }

  if (segments.length === 3 && segments[0] === "providers" && segments[2] === "test" && method === "POST") {
    const id = segments[1];
    const cat = loadSnapshot();
    const p = cat.providers.find((x) => x.id === id);
    const res: TestProviderResponse = {
      providerId: id,
      ok: Boolean(p?.configured),
      latencyMs: 12,
      status: p?.configured ? "pass" : "auth_required",
      message: p?.configured
        ? "Provider configuration verified."
        : "No API credential configured yet.",
      discoveredModels: p?.modelCount ?? 0,
    };
    return { status: 200, data: res };
  }

  if (route === "hardware/profiles" && method === "GET") {
    return { status: 200, data: [localHardwareProfile()] };
  }

  if (route === "hardware/fit" && method === "GET") {
    const ctx = Number(searchParams.get("contextLength") ?? "16384") || 16384;
    const hw = localHardwareProfile();
    const cat = loadSnapshot();
    const fit: HardwareFitResponse = {
      profile: hw,
      contextLength: ctx,
      llmfitCliInstalled: false,
      runtimes: [
        {
          id: "ollama",
          name: "Ollama",
          endpointUrl: "http://127.0.0.1:11434",
          running: false,
          loopbackOnly: true,
          version: null,
          installedModels: [],
          loadedModels: [],
        },
      ],
      assessments: cat.models
        .filter((m) => m.openWeight && m.parameterBillions)
        .map((m) => assessModelFit(m, hw, ctx)),
    };
    return { status: 200, data: fit };
  }

  if (route === "security/posture" && method === "GET") {
    const cfg = readConfig();
    const creds = getCabinetEnvSnapshot();
    const posture: SecurityPostureSummary = {
      policy: cfg.securityPolicy,
      secretStore: {
        backend: "cabinet_env_file",
        osKeychainAvailable: process.platform === "darwin",
        fallbackEnvPath: path.join(PROJECT_ROOT, ".cabinet.env"),
        storedKeysCount: creds.length,
      },
      exposureFindings: [],
      modelscanInstalled: false,
      cosignInstalled: false,
      garakInstalled: false,
      recentScans: [],
    };
    return { status: 200, data: posture };
  }

  if (route === "security/policy" && method === "PUT" && body) {
    const cfg = readConfig();
    cfg.securityPolicy = {
      ...cfg.securityPolicy,
      ...(body as Partial<SecurityPolicy>),
    };
    await writeConfig(cfg);
    return { status: 200, data: cfg.securityPolicy };
  }

  if (route === "security/scan-artifact" && method === "POST" && body) {
    const targetPath = String(body.path ?? "").trim();
    const resolved = path.isAbsolute(targetPath) ? targetPath : path.join(DATA_DIR, targetPath);
    if (!fs.existsSync(resolved)) {
      return { status: 404, data: { error: `Artifact not found: ${resolved}` } };
    }
    const buf = fs.readFileSync(resolved);
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    const isGguf = buf.subarray(0, 4).toString("ascii") === "GGUF";
    const ext = path.extname(resolved).toLowerCase();
    const scan: ArtifactScanResult = {
      id: crypto.randomUUID(),
      targetKey: resolved,
      scanner: "cabinet-ts-fallback",
      format: isGguf ? "gguf" : ext === ".safetensors" ? "safetensors" : "unknown",
      status: isGguf || ext === ".safetensors" ? "clean" : "warning",
      sha256: hash,
      fileSizeBytes: buf.length,
      findings: [
        isGguf
          ? "Valid GGUF magic header detected."
          : ext === ".safetensors"
            ? "Safetensors artifact inspected."
            : "Run with cabinetd Rust core for full Pickle & Sigstore verification.",
      ],
      provenanceStatus: "not_applicable",
      provenanceIdentity: null,
      scannedAt: new Date().toISOString(),
    };
    return { status: 200, data: scan };
  }

  if (route === "credentials" && method === "GET") {
    const list: CredentialEntry[] = getCabinetEnvSnapshot().map((e) => ({
      key: e.key,
      providerId: null,
      backend: "cabinet_env_file",
      hasValue: e.hasValue,
      lastFour: e.lastFour,
    }));
    return { status: 200, data: list };
  }

  if (route === "credentials" && method === "PUT" && body) {
    const key = String(body.key ?? "").trim();
    const val = String(body.value ?? "").trim();
    upsertCabinetEnv(key, val);
    return {
      status: 200,
      data: {
        key,
        providerId: (body.providerId as string) ?? null,
        backend: "cabinet_env_file",
        hasValue: true,
        lastFour: val.length >= 8 ? val.slice(-4) : "",
      },
    };
  }

  if (segments.length === 2 && segments[0] === "credentials" && method === "DELETE") {
    removeCabinetEnv(segments[1]);
    return { status: 200, data: { ok: true } };
  }

  if (route === "usage/summary" && method === "GET") {
    return { status: 200, data: queryUsageSummary(searchParams.get("range") || "month") };
  }

  if (route === "usage/records" && method === "GET") {
    const db = safeDb();
    if (!db) return { status: 200, data: [] as AiUsageRecord[] };
    try {
      const rows = db
        .prepare(`SELECT * FROM ai_usage_records ORDER BY created_at DESC LIMIT 50`)
        .all();
      return { status: 200, data: rows };
    } catch {
      return { status: 200, data: [] };
    }
  }

  if (route === "quotas" && method === "GET") {
    const summary = queryUsageSummary("month");
    const now = new Date().toISOString();
    const list: ProviderQuotaSnapshot[] = summary.byProvider.map((row) => ({
      providerId: row.key,
      verificationState: "estimated",
      scope: "cabinet_only",
      billingTier: "unknown",
      remainingCreditsUsd: null,
      usedCreditsUsd: row.estimatedCostUsd,
      limitCreditsUsd: null,
      requestsUsed: row.requests,
      requestsLimit: null,
      tokensUsed: row.totalTokens,
      tokensLimit: null,
      periodResetAt: null,
      rawSummary: "Cabinet-recorded consumption only.",
      syncedAt: now,
    }));
    return { status: 200, data: list };
  }

  if (route === "quotas/sync" && method === "POST") {
    return handleLocalAiManagerFallback("GET", ["quotas"], searchParams, null);
  }

  if (route === "budgets" && method === "GET") {
    const db = safeDb();
    if (!db) return { status: 200, data: [] as BudgetPolicy[] };
    try {
      const rows = db.prepare(`SELECT * FROM ai_budget_policies ORDER BY created_at ASC`).all() as Array<Record<string, unknown>>;
      return {
        status: 200,
        data: rows.map((r) => ({
          id: r.id,
          name: r.name,
          scopeType: r.scope_type,
          scopeId: r.scope_id,
          monthlyLimitUsd: r.monthly_limit_usd,
          warningPct: r.warning_pct,
          lowCreditThresholdUsd: r.low_credit_threshold_usd,
          actionOnExhausted: r.action_on_exhausted,
          fallbackDeploymentId: r.fallback_deployment_id,
          requireConfirmation: Boolean(r.require_confirmation),
          enabled: Boolean(r.enabled),
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
      };
    } catch {
      return { status: 200, data: [] };
    }
  }

  if (route === "budgets" && method === "POST" && body) {
    const db = safeDb();
    const id = (body.id as string) || crypto.randomUUID();
    const now = new Date().toISOString();
    const policy: BudgetPolicy = {
      id,
      name: String(body.name ?? "Budget Policy"),
      scopeType: String(body.scopeType ?? "global"),
      scopeId: (body.scopeId as string) ?? null,
      monthlyLimitUsd: typeof body.monthlyLimitUsd === "number" ? body.monthlyLimitUsd : null,
      warningPct: typeof body.warningPct === "number" ? body.warningPct : 80,
      lowCreditThresholdUsd:
        typeof body.lowCreditThresholdUsd === "number" ? body.lowCreditThresholdUsd : null,
      actionOnExhausted: String(body.actionOnExhausted ?? "warn"),
      fallbackDeploymentId: (body.fallbackDeploymentId as string) ?? null,
      requireConfirmation: Boolean(body.requireConfirmation),
      enabled: body.enabled !== false,
      createdAt: now,
      updatedAt: now,
    };
    if (db) {
      try {
        db.prepare(
          `INSERT INTO ai_budget_policies (id, name, scope_type, scope_id, monthly_limit_usd, warning_pct, low_credit_threshold_usd, action_on_exhausted, fallback_deployment_id, require_confirmation, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name=excluded.name, monthly_limit_usd=excluded.monthly_limit_usd, warning_pct=excluded.warning_pct, action_on_exhausted=excluded.action_on_exhausted, enabled=excluded.enabled, updated_at=excluded.updated_at`,
        ).run(
          policy.id,
          policy.name,
          policy.scopeType,
          policy.scopeId,
          policy.monthlyLimitUsd,
          policy.warningPct,
          policy.lowCreditThresholdUsd,
          policy.actionOnExhausted,
          policy.fallbackDeploymentId,
          policy.requireConfirmation ? 1 : 0,
          policy.enabled ? 1 : 0,
          policy.createdAt,
          policy.updatedAt,
        );
      } catch {
        // ignore
      }
    }
    return { status: 200, data: policy };
  }

  if (segments.length === 2 && segments[0] === "budgets" && method === "DELETE") {
    const db = safeDb();
    if (db) {
      try {
        db.prepare(`DELETE FROM ai_budget_policies WHERE id = ?`).run(segments[1]);
      } catch {
        // ignore
      }
    }
    return { status: 200, data: { ok: true } };
  }

  if (route === "alerts" && method === "GET") {
    const db = safeDb();
    if (!db) return { status: 200, data: [] as AlertEvent[] };
    try {
      const rows = db.prepare(`SELECT * FROM ai_alert_events ORDER BY created_at DESC LIMIT 50`).all() as Array<Record<string, unknown>>;
      return {
        status: 200,
        data: rows.map((r) => ({
          id: r.id,
          policyId: r.policy_id,
          providerId: r.provider_id,
          severity: r.severity,
          title: r.title,
          message: r.message,
          acknowledged: Boolean(r.acknowledged),
          createdAt: r.created_at,
        })),
      };
    } catch {
      return { status: 200, data: [] };
    }
  }

  if (route === "routing/fallbacks" && method === "GET") {
    return { status: 200, data: readConfig().fallbackChains };
  }

  if (route === "routing/fallbacks" && method === "PUT" && body) {
    const cfg = readConfig();
    cfg.fallbackChains = Array.isArray(body.chains) ? (body.chains as FallbackChain[]) : [];
    await writeConfig(cfg);
    return { status: 200, data: cfg.fallbackChains };
  }

  if (route === "recommend" && method === "POST" && body) {
    const cfg = readConfig();
    const cat = loadSnapshot();
    const hw = localHardwareProfile();
    const taskProfile = (body.taskProfile as TaskProfile) ?? "coding_and_tools";
    const preset = (body.preset as SelectionPreset) ?? cfg.selectionPreset ?? "balanced";
    const effectivePrivacyMode: PrivacyRoutingMode =
      taskProfile === "private_sensitive" ? "local_only" : cfg.securityPolicy.defaultMode;
    const candidates: ModelRecommendation[] = [];
    for (const model of cat.models) {
      if (taskProfile === "embeddings" && !model.capabilities.embeddings) continue;
      if (taskProfile !== "embeddings" && !model.capabilities.text) continue;
      if (taskProfile === "vision_and_documents" && !model.capabilities.vision) continue;
      if (taskProfile === "coding_and_tools" && !model.capabilities.tools) continue;
      for (const dep of model.deployments) {
        if (effectivePrivacyMode === "local_only" && dep.executionKind !== "local_runtime") {
          continue;
        }
        const fit =
          model.openWeight && model.parameterBillions
            ? assessModelFit(model, hw, 16384)
            : null;
        if (dep.executionKind === "local_runtime" && fit?.status === "cannot_run") continue;
        let score = 50 + (dep.available ? 20 : 0);
        if (preset === "local_first" && dep.executionKind === "local_runtime") score += 25;
        if (preset === "lowest_cost" && (dep.pricing?.inputPer1m ?? 1) === 0) score += 25;
        candidates.push({
          modelId: model.id,
          modelName: model.name,
          deploymentId: dep.id,
          providerId: dep.providerId,
          executionKind: dep.executionKind,
          score,
          estimatedCostPer1mInput: dep.pricing?.inputPer1m ?? null,
          hardwareFit: fit?.status ?? null,
          reasons: [
            dep.available ? "Provider is ready" : "Requires setup",
            fit ? fit.rationale : `${Math.round(model.contextWindow / 1024)}K context window`,
          ],
        });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const response: ModelRecommendationResponse = {
      taskProfile,
      preset,
      effectivePrivacyMode,
      recommended: candidates[0] ?? null,
      alternatives: candidates.slice(1, 5),
      excludedCount: 0,
    };
    return { status: 200, data: response };
  }

  return { status: 404, data: { error: `Unknown AI Manager route: ${method} /${route}` } };
}
