export type ExecutionKind = "cli" | "http_api" | "local_runtime";
export type BillingTier =
  | "free_tier"
  | "prepaid"
  | "pay_as_you_go"
  | "subscription"
  | "local"
  | "unknown";
export type FitStatus = "cannot_run" | "can_run" | "recommended" | "benchmarked";
export type PrivacyRoutingMode = "local_only" | "approved_providers" | "cloud_enabled";
export type QuotaVerificationState = "verified" | "estimated" | "unavailable";
export type QuotaScope = "account_total" | "cabinet_only";
export type TaskProfile =
  | "quick_classification"
  | "deep_research_writing"
  | "coding_and_tools"
  | "vision_and_documents"
  | "embeddings"
  | "private_sensitive";
export type SelectionPreset =
  | "balanced"
  | "lowest_cost"
  | "highest_quality"
  | "local_first"
  | "fastest";

export interface ModelCapabilities {
  text: boolean;
  vision: boolean;
  audio: boolean;
  tools: boolean;
  structuredOutput: boolean;
  reasoning: boolean;
  embeddings: boolean;
}

export interface ModelPricing {
  inputPer1m: number;
  outputPer1m: number;
  cacheReadPer1m?: number | null;
}

export interface ModelDeployment {
  id: string;
  providerId: string;
  upstreamModelId: string;
  executionKind: ExecutionKind;
  billingTier: BillingTier;
  pricing?: ModelPricing | null;
  verifiedOnAccount: boolean;
  available: boolean;
  endpointUrl?: string | null;
  dataPolicy?: string | null;
}

export interface CanonicalModel {
  id: string;
  name: string;
  family: string;
  vendor: string;
  license: string;
  openWeight: boolean;
  parameterBillions?: number | null;
  numLayers?: number | null;
  kvHeads?: number | null;
  headDim?: number | null;
  contextWindow: number;
  maxOutputTokens: number;
  artifactFormat?: string | null;
  capabilities: ModelCapabilities;
  deployments: ModelDeployment[];
}

export interface AiProviderConfig {
  id: string;
  name: string;
  executionKind: ExecutionKind;
  protocol: string;
  apiBaseUrl?: string | null;
  apiKeyEnvVar?: string | null;
  docsUrl?: string | null;
  dataPolicy?: string | null;
  supportsQuotaSync: boolean;
  enabled: boolean;
  configured: boolean;
  reachable: boolean;
  modelCount?: number | null;
  isCustom: boolean;
}

export interface CatalogResponse {
  source: string;
  syncedAt: string;
  offlineFallback: boolean;
  providers: AiProviderConfig[];
  models: CanonicalModel[];
}

export interface HardwareProfile {
  id: string;
  name: string;
  source: string;
  endpointUrl?: string | null;
  os: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  totalRamBytes: number;
  availableRamBytes: number;
  gpuVendor?: string | null;
  gpuName?: string | null;
  gpuVramBytes?: number | null;
  unifiedMemory: boolean;
  memoryBandwidthGbps?: number | null;
  backends: string[];
  lastProbedAt: string;
}

export interface ModelFitAssessment {
  modelId: string;
  modelName: string;
  profileId: string;
  status: FitStatus;
  recommendedQuantization: string;
  contextLength: number;
  estimatedWeightsGb: number;
  estimatedKvCacheGb: number;
  estimatedTotalMemoryGb: number;
  availableMemoryGb: number;
  estimatedToksPerSec: number;
  benchmarkedToksPerSec?: number | null;
  rationale: string;
}

export interface LocalRuntimeStatus {
  id: string;
  name: string;
  endpointUrl: string;
  running: boolean;
  loopbackOnly: boolean;
  version?: string | null;
  installedModels: string[];
  loadedModels: string[];
}

export interface HardwareFitResponse {
  profile: HardwareProfile;
  contextLength: number;
  llmfitCliInstalled: boolean;
  runtimes: LocalRuntimeStatus[];
  assessments: ModelFitAssessment[];
}

export interface SecurityPolicy {
  defaultMode: PrivacyRoutingMode;
  approvedProviderIds: string[];
  roomOverrides: Record<string, PrivacyRoutingMode>;
  enforceLoopbackLocalRuntimes: boolean;
  blockUnscannedPickle: boolean;
  leastPrivilegeCliEnv: boolean;
}

export interface LocalExposureFinding {
  runtimeId: string;
  severity: string;
  title: string;
  detail: string;
  remediation: string;
}

export interface SecretStoreStatus {
  backend: string;
  osKeychainAvailable: boolean;
  fallbackEnvPath: string;
  storedKeysCount: number;
}

export interface CredentialEntry {
  key: string;
  providerId?: string | null;
  backend: string;
  hasValue: boolean;
  lastFour: string;
}

export interface ArtifactScanResult {
  id: string;
  targetKey: string;
  scanner: string;
  format: string;
  status: string;
  sha256: string;
  fileSizeBytes: number;
  findings: string[];
  provenanceStatus: string;
  provenanceIdentity?: string | null;
  scannedAt: string;
}

export interface GarakProbeResult {
  available: boolean;
  status: string;
  command: string;
  summary: string;
  scannedAt: string;
}

export interface SecurityPostureSummary {
  policy: SecurityPolicy;
  secretStore: SecretStoreStatus;
  exposureFindings: LocalExposureFinding[];
  modelscanInstalled: boolean;
  cosignInstalled: boolean;
  garakInstalled: boolean;
  recentScans: ArtifactScanResult[];
}

export interface AiUsageRecord {
  id: string;
  providerId: string;
  deploymentId: string;
  modelId: string;
  agentSlug?: string | null;
  cabinetPath?: string | null;
  taskType?: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  estimatedCostUsd?: number | null;
  actualCostUsd?: number | null;
  billingType: string;
  latencyMs?: number | null;
  status: string;
  fallbackFrom?: string | null;
  requestId?: string | null;
  createdAt: string;
}

export interface UsageGroupRow {
  key: string;
  label: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  actualCostUsd: number;
}

export interface UsageSummaryResponse {
  range: string;
  totalRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  totalActualCostUsd: number;
  byProvider: UsageGroupRow[];
  byModel: UsageGroupRow[];
  byAgent: UsageGroupRow[];
  byRoom: UsageGroupRow[];
}

export interface ProviderQuotaSnapshot {
  providerId: string;
  verificationState: QuotaVerificationState;
  scope: QuotaScope;
  billingTier: string;
  remainingCreditsUsd?: number | null;
  usedCreditsUsd?: number | null;
  limitCreditsUsd?: number | null;
  requestsUsed?: number | null;
  requestsLimit?: number | null;
  tokensUsed?: number | null;
  tokensLimit?: number | null;
  periodResetAt?: string | null;
  rawSummary?: string | null;
  syncedAt: string;
}

export interface FallbackChain {
  id: string;
  name: string;
  taskProfile?: string | null;
  deploymentIds: string[];
  requireCapabilityMatch: boolean;
}

export interface ModelRecommendation {
  modelId: string;
  modelName: string;
  deploymentId: string;
  providerId: string;
  executionKind: ExecutionKind;
  score: number;
  estimatedCostPer1mInput?: number | null;
  hardwareFit?: FitStatus | null;
  reasons: string[];
}

export interface ModelRecommendationResponse {
  taskProfile: TaskProfile;
  preset: SelectionPreset;
  effectivePrivacyMode: PrivacyRoutingMode;
  recommended?: ModelRecommendation | null;
  alternatives: ModelRecommendation[];
  excludedCount: number;
}

export interface BudgetPolicy {
  id: string;
  name: string;
  scopeType: string;
  scopeId?: string | null;
  monthlyLimitUsd?: number | null;
  warningPct: number;
  lowCreditThresholdUsd?: number | null;
  actionOnExhausted: string;
  fallbackDeploymentId?: string | null;
  requireConfirmation: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AlertEvent {
  id: string;
  policyId?: string | null;
  providerId?: string | null;
  severity: string;
  title: string;
  message: string;
  acknowledged: boolean;
  createdAt: string;
}

export interface AiManagerConfigFile {
  version: number;
  securityPolicy: SecurityPolicy;
  customProviders: AiProviderConfig[];
  disabledProviderIds: string[];
  fallbackChains: FallbackChain[];
  selectionPreset?: SelectionPreset | null;
  autoSelectEnabled: boolean;
  taskProfileDefaults: Record<string, string>;
}

export interface AiManagerOverview {
  privacyMode: PrivacyRoutingMode;
  selectionPreset: SelectionPreset;
  autoSelectEnabled: boolean;
  catalogModelsCount: number;
  readyProvidersCount: number;
  localRuntimesRunning: number;
  monthlyTokens: number;
  monthlyEstimatedCostUsd: number;
  unacknowledgedAlerts: number;
  secretStore: SecretStoreStatus;
  localHardware: HardwareProfile;
}

export interface TestProviderResponse {
  providerId: string;
  ok: boolean;
  latencyMs: number;
  status: string;
  message: string;
  discoveredModels: number;
}
