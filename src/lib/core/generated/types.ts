/* eslint-disable */
// AUTO-GENERATED from openapi/cabinet-core.openapi.json by scripts/generate-core-openapi.mjs.
// Do not edit manually; run `npm run core:openapi` after changing Rust core API schemas.

export interface AgentHit {
  department?: string | null;
  id: string;
  kind: string;
  matches: SearchMatch[];
  provider?: string | null;
  role?: string | null;
  slug: string;
  tags?: string[] | null;
  title: string;
}

export interface AgentOkResponse {
  id: string;
  ok: boolean;
}

export interface AgentRunInfo {
  agent: string;
  cabinet?: string | null;
  completedAt?: string | null;
  conversationId: string;
  errorHint?: string | null;
  errorKind?: string | null;
  exitCode?: number | null;
  id: string;
  provider: string;
  startedAt: string;
  status: string;
  stderr: string;
  stdout: string;
}

export interface AiManagerConfigFile {
  autoSelectEnabled?: boolean;
  customProviders?: AiProviderConfig[];
  disabledProviderIds?: string[];
  fallbackChains?: FallbackChain[];
  securityPolicy?: SecurityPolicy;
  selectionPreset?: null | SelectionPreset;
  taskProfileDefaults?: Record<string, unknown>;
  version?: number;
}

export interface AiManagerOverview {
  autoSelectEnabled: boolean;
  catalogModelsCount: number;
  localHardware: HardwareProfile;
  localRuntimesRunning: number;
  monthlyEstimatedCostUsd: number;
  monthlyTokens: number;
  privacyMode: PrivacyRoutingMode;
  readyProvidersCount: number;
  secretStore: SecretStoreStatus;
  selectionPreset: SelectionPreset;
  unacknowledgedAlerts: number;
}

export interface AiOkResponse {
  ok: boolean;
}

export interface AiProviderConfig {
  apiBaseUrl?: string | null;
  apiKeyEnvVar?: string | null;
  configured?: boolean;
  dataPolicy?: string | null;
  docsUrl?: string | null;
  enabled?: boolean;
  executionKind: ExecutionKind;
  id: string;
  isCustom?: boolean;
  modelCount?: number | null;
  name: string;
  protocol: string;
  reachable?: boolean;
  supportsQuotaSync?: boolean;
}

export interface AiUsageRecord {
  actualCostUsd?: number | null;
  agentSlug?: string | null;
  billingType: string;
  cabinetPath?: string | null;
  cachedInputTokens: number;
  createdAt: string;
  deploymentId: string;
  estimatedCostUsd?: number | null;
  fallbackFrom?: string | null;
  id: string;
  inputTokens: number;
  latencyMs?: number | null;
  modelId: string;
  outputTokens: number;
  providerId: string;
  requestId?: string | null;
  status: string;
  taskType?: string | null;
}

export interface AlertEvent {
  acknowledged: boolean;
  createdAt: string;
  id: string;
  message: string;
  policyId?: string | null;
  providerId?: string | null;
  severity: string;
  title: string;
}

export interface AnalysisArtifact {
  conclusions?: AnalysisConclusion[];
  conversationId?: string | null;
  createdAt: string;
  evidence?: EvidenceRef[];
  id: string;
  inputs?: AnalysisInput[];
  observations?: StructuralObservation[];
  prompts?: string[];
  question?: string | null;
  roomPath: string;
  schemaVersion: number;
  steps?: AnalysisStep[];
  title: string;
  updatedAt: string;
  visualizations?: AnalysisVisualization[];
}

export type AnalysisCell = null | boolean | number | number | string;

export interface AnalysisConclusion {
  evidenceIds?: string[];
  id: string;
  summary: string;
  supportingStepIds?: string[];
  uncertaintyNotes?: string | null;
}

export interface AnalysisInput {
  contentHash?: string | null;
  fingerprint?: string | null;
  format?: string | null;
  kind: string;
  overridesHash?: string | null;
  path: string;
  preservedPath?: string | null;
  snapshotId?: string | null;
  subgraphNodeIds?: string[];
}

export interface AnalysisOkResponse {
  ok: boolean;
}

export interface AnalysisSessionSummary {
  conversationId?: string | null;
  createdAt: string;
  evidenceCount: number;
  id: string;
  roomPath: string;
  stepCount: number;
  title: string;
  updatedAt: string;
}

export interface AnalysisStatusResponse {
  availableGraphEngines: string[];
  defaultGraphEngine: string;
  graphBudget: GraphBudgetConfig;
  ladybugCompiled: boolean;
  snapshotRetention: SnapshotRetentionPolicy;
  syncedIndexes?: GraphIndexMeta[];
  tabularEngine: string;
  toolCount: number;
}

export interface AnalysisStep {
  approximationReason?: string | null;
  caveats?: string[];
  data?: unknown;
  durationMs: number;
  engine: string;
  evidence?: EvidenceRef[];
  executedAt: string;
  id: string;
  observations?: StructuralObservation[];
  params: unknown;
  precision?: string | null;
  table?: null | AnalysisTable;
  tool: string;
}

export interface AnalysisTable {
  columnTypes?: string[];
  columns: string[];
  rows: AnalysisCell[][];
  totalRows: number;
  truncated: boolean;
}

export interface AnalysisVisualization {
  bindings?: unknown;
  chartType: string;
  echartsOption?: unknown;
  id: string;
  sourceStepId?: string | null;
  title: string;
}

export interface ApiErrorBody {
  code: string;
  error: string;
}

export interface AppendTurnRequest {
  awaitingInput?: boolean | null;
  cabinet?: string | null;
  content: string;
  error?: string | null;
  exitCode?: number | null;
  pending?: boolean | null;
  role: string;
  status?: string | null;
  summary?: string | null;
  turn?: number | null;
}

export interface ArtifactScanRequest {
  path: string;
  runModelscan?: boolean;
  sigstoreBundlePath?: string | null;
}

export interface ArtifactScanResult {
  fileSizeBytes: number;
  findings: string[];
  format: string;
  id: string;
  provenanceIdentity?: string | null;
  provenanceStatus: string;
  scannedAt: string;
  scanner: string;
  sha256: string;
  status: string;
  targetKey: string;
}

export interface AssetDeleteResponse {
  ok: boolean;
  path: string;
}

export interface AssetWriteResponse {
  bytesWritten: number;
  ok: boolean;
  path: string;
}

export interface AuthStatusResponse {
  cookieName: string;
  enabled: boolean;
  pbkdf2Iterations: number;
}

export interface AuthVerifyRequest {
  password?: string | null;
  token?: string | null;
}

export interface AuthVerifyResponse {
  enabled: boolean;
  valid: boolean;
}

export interface AutomationRunInfo {
  capabilityId: string;
  createdAt: string;
  hiddenOrigin?: string | null;
  ownedTargets: string[];
  runId: string;
}

export type BillingTier = "free_tier" | "prepaid" | "pay_as_you_go" | "subscription" | "local" | "unknown";

export interface BrowserAutomationCallRequest {
  arguments?: unknown;
  name: string;
  runId: string;
}

export interface BrowserAutomationReleaseRequest {
  runId: string;
}

export interface BrowserAutomationSettings {
  compactTools: boolean;
  enabled: boolean;
  maxObservationTokens: number;
}

export interface BrowserAutomationStatus {
  compactTools: boolean;
  enabled: boolean;
  error?: string | null;
  installed: boolean;
  installing: boolean;
  maxObservationTokens: number;
  platform: string;
  source?: string | null;
  supported: boolean;
  version: string;
}

export interface BrowserAutomationToolsResponse {
  tools: BrowserToolDescriptor[];
}

export interface BrowserExtensionRecord {
  contentScriptMatches?: string[];
  description: string;
  enabled: boolean;
  iconDataUrl?: string | null;
  id: string;
  name: string;
  optionsPage?: string | null;
  path: string;
  pinned: boolean;
  popupHtml?: string | null;
  runtimeId?: string | null;
  unpacked?: boolean | null;
  version: string;
}

export interface BrowserExtensionResponse {
  extension: BrowserExtensionRecord;
}

export interface BrowserExtensionsResponse {
  extensions: BrowserExtensionRecord[];
}

export interface BrowserOkResponse {
  ok: boolean;
}

export interface BrowserRunContextRequest {
  agentSlug?: string | null;
  cabinetPath?: string | null;
  runId: string;
}

export interface BrowserTab {
  active: boolean;
  id: string;
  targetId: string;
  title: string;
  url: string;
}

export interface BrowserTabResponse {
  tab: BrowserTab;
}

export interface BrowserTabsResponse {
  tabs: BrowserTab[];
}

export interface BrowserToolAnnotations {
  destructiveHint: boolean;
  openWorldHint: boolean;
  readOnlyHint: boolean;
}

export interface BrowserToolDescriptor {
  annotations: BrowserToolAnnotations;
  description: string;
  inputSchema: unknown;
  name: string;
}

export interface BrowserToolResult {
  content: unknown[];
  isError?: boolean | null;
  structuredContent?: unknown;
}

export interface BudgetPolicy {
  actionOnExhausted: string;
  createdAt: string;
  enabled: boolean;
  fallbackDeploymentId?: string | null;
  id: string;
  lowCreditThresholdUsd?: number | null;
  monthlyLimitUsd?: number | null;
  name: string;
  requireConfirmation: boolean;
  scopeId?: string | null;
  scopeType: string;
  updatedAt: string;
  warningPct: number;
}

export interface CanonicalModel {
  artifactFormat?: string | null;
  capabilities: ModelCapabilities;
  contextWindow: number;
  deployments: ModelDeployment[];
  family: string;
  headDim?: number | null;
  id: string;
  kvHeads?: number | null;
  license: string;
  maxOutputTokens?: number;
  name: string;
  numLayers?: number | null;
  openWeight?: boolean;
  parameterBillions?: number | null;
  vendor: string;
}

export interface CatalogResponse {
  models: CanonicalModel[];
  offlineFallback: boolean;
  providers: AiProviderConfig[];
  source: string;
  syncedAt: string;
}

export interface ChromiumHostStatus {
  chromiumPath?: string | null;
  hostMode: boolean;
  pid?: number | null;
  profileDir: string;
  running: boolean;
}

export interface ConversationDetail {
  agent?: string | null;
  archivedAt?: string | null;
  awaitingInput?: boolean | null;
  cabinet?: string | null;
  completedAt?: string | null;
  createdAt?: string | null;
  doneAt?: string | null;
  errorHint?: string | null;
  errorKind?: string | null;
  id: string;
  prompt: string;
  status?: string | null;
  summary?: string | null;
  title?: string | null;
  transcript?: string | null;
  trigger?: string | null;
  turnCount: number;
  turns: ConversationTurn[];
  updatedAt?: string | null;
}

export interface ConversationSummary {
  agent?: string | null;
  archivedAt?: string | null;
  cabinet?: string | null;
  createdAt?: string | null;
  doneAt?: string | null;
  id: string;
  status?: string | null;
  title?: string | null;
  turnCount: number;
  updatedAt?: string | null;
}

export interface ConversationTurn {
  awaitingInput?: boolean | null;
  content: string;
  error?: string | null;
  exitCode?: number | null;
  id: string;
  pending?: boolean | null;
  role: string;
  ts: string;
  turn: number;
}

export interface CoreEvent {
  channel: string;
  eventType: string;
  path?: string | null;
  timestamp: string;
}

export interface CreateAutomationRunRequest {
  hiddenOrigin?: string | null;
  runId: string;
}

export interface CreateConversationRequest {
  agent: string;
  cabinet?: string | null;
  id?: string | null;
  prompt: string;
  status?: string | null;
  title?: string | null;
  trigger?: string | null;
}

export interface CreateRoomRequest {
  color?: string | null;
  icon?: string | null;
  name?: string | null;
  slug: string;
  theme?: string | null;
}

export interface CredentialEntry {
  backend: string;
  hasValue: boolean;
  key: string;
  lastFour: string;
  providerId?: string | null;
}

export interface DbStatus {
  appliedVersions: number[];
  journalMode: string;
  path: string;
  schemaVersion: number;
  tableCount: number;
}

export interface DeletePageResponse {
  ok: boolean;
  path: string;
}

export interface DeleteRoomResponse {
  ok: boolean;
  path: string;
  trashedTo: string;
}

export interface DirectoryEntry {
  isDir: boolean;
  modified?: string | null;
  name: string;
  path: string;
  size: number;
}

export interface DirectoryListing {
  entries: DirectoryEntry[];
  path: string;
}

export interface DocumentSidecarStatus {
  genofficeAvailable: boolean;
  genofficeEntry?: string | null;
  ocrAvailable: boolean;
  ocrBinary?: string | null;
  xlsxAvailable: boolean;
  xlsxBinary?: string | null;
}

export interface EmbeddingBudgetConfig {
  batchDelayMs?: number;
  httpTimeoutSecs?: number;
  maxBatchSize?: number;
  maxItems?: number;
  maxMemoryBytes?: number;
}

export interface EmbeddingIndexSpec {
  dimensions: number;
  embeddingKind: EmbeddingProviderKind;
  indexSchemaVersion: number;
  indexStrategy: string;
  modelId: string;
  modelVersion: string;
  preprocessingVersion: string;
  providerId: string;
}

export interface EmbeddingJobStatus {
  dimensions: number;
  embeddedItems: number;
  embeddingKind: EmbeddingProviderKind;
  error?: string | null;
  estimatedMemoryBytes: number;
  finishedAt?: string | null;
  graphPath: string;
  indexStrategy: string;
  jobId: string;
  modelId: string;
  notes?: string[];
  processedItems: number;
  progressPct: number;
  providerId: string;
  rebuiltFromScratch: boolean;
  removedItems: number;
  reusedItems: number;
  startedAt: string;
  state: string;
  tookMs: number;
  totalItems: number;
}

export interface EmbeddingProviderInfo {
  available: boolean;
  dimensions: number;
  embeddingKind: EmbeddingProviderKind;
  localOnly: boolean;
  modelId: string;
  modelVersion: string;
  note: string;
  providerId: string;
}

export type EmbeddingProviderKind = "local_neural" | "local_lexical_projection" | "cloud_opt_in";

export interface EmbeddingProviderSelection {
  allowCloudEmbeddings?: boolean;
  dimensions?: number | null;
  modelId?: string | null;
  providerId?: string | null;
  roomPath?: string | null;
}

export interface EmbeddingStatusResponse {
  activeJobs: EmbeddingJobStatus[];
  activeSpec?: null | EmbeddingIndexSpec;
  availableProviders: EmbeddingProviderInfo[];
  budget: EmbeddingBudgetConfig;
  cloudEmbeddingsEnabledByDefault: boolean;
  estimatedMemoryBytes: number;
  graphFingerprint?: string | null;
  indexExists: boolean;
  indexPath?: string | null;
  indexSizeBytes: number;
  itemCount: number;
}

export interface EmbeddingSyncRequest {
  background?: boolean;
  budget?: null | EmbeddingBudgetConfig;
  forceRebuild?: boolean;
  graphPath?: string;
  selection?: EmbeddingProviderSelection;
}

export interface EntityTypeOverrideEntry {
  entityType: string;
  name?: string | null;
  nodeId: string;
}

export interface ErrorClassification {
  hint: string;
  kind: string;
  retryAfterSec?: number | null;
}

export interface EvidenceRef {
  confidence?: number | null;
  datasetPath?: string | null;
  edgeKey?: string | null;
  extractor?: string | null;
  id: string;
  kind: string;
  nodeId?: string | null;
  pagePath?: string | null;
  provenance?: string | null;
  quote?: string | null;
  sourceId?: string | null;
  timestamp?: string | null;
  validationStatus?: string | null;
  versionId?: string | null;
}

export interface ExecuteToolRequest {
  graphBackend?: string | null;
  maxExecutionMs?: number | null;
  params?: unknown;
  roomPath?: string | null;
  runId?: string | null;
  sessionId?: string | null;
  stepId?: string | null;
  tool: string;
}

export interface ExecuteToolResponse {
  sessionId?: string | null;
  step: AnalysisStep;
}

export type ExecutionKind = "cli" | "http_api" | "local_runtime";

export interface ExportNotebookRequest {
  preserveInputs?: boolean;
  targetPath?: string | null;
  title?: string | null;
}

export interface ExportNotebookResponse {
  artifactId: string;
  bytesWritten: number;
  cellCount: number;
  path: string;
  provenance: NotebookProvenanceMetadata;
}

export interface ExportReportRequest {
  includeEvidence?: boolean;
  includeTables?: boolean;
  targetPath?: string | null;
  title?: string | null;
}

export interface ExportReportResponse {
  bytesWritten: number;
  markdown: string;
  path: string;
}

export interface ExtractedTabContent {
  metaDescription?: string | null;
  selection?: string | null;
  text: string;
  title: string;
  url: string;
}

export interface FallbackChain {
  deploymentIds: string[];
  id: string;
  name: string;
  requireCapabilityMatch?: boolean;
  taskProfile?: string | null;
}

export type FitStatus = "cannot_run" | "can_run" | "recommended" | "benchmarked";

export interface FrontmatterData {
  department?: string | null;
  displayName?: string | null;
  icon?: string | null;
  modified?: string | null;
  order?: number | null;
  provider?: string | null;
  public?: boolean | null;
  role?: string | null;
  slug?: string | null;
  tags?: string[];
  title?: string | null;
}

export interface GarakProbeRequest {
  modelId: string;
  probes?: string | null;
  providerId: string;
}

export interface GarakProbeResult {
  available: boolean;
  command: string;
  scannedAt: string;
  status: string;
  summary: string;
}

export interface GatewayCompleteRequest {
  agentSlug?: string | null;
  allowFallback?: boolean;
  cabinetPath?: string | null;
  maxTokens?: number | null;
  modelId?: string | null;
  prompt: string;
  providerId?: string | null;
  requireStructuredOutput?: boolean;
  requireTools?: boolean;
  requireVision?: boolean;
  systemPrompt?: string | null;
  taskProfile?: string | null;
  temperature?: number | null;
}

export interface GatewayCompleteResponse {
  cachedInputTokens: number;
  content: string;
  deploymentId: string;
  estimatedCostUsd?: number | null;
  fallbackFrom?: string | null;
  fallbackReason?: string | null;
  fallbackUsed: boolean;
  inputTokens: number;
  latencyMs: number;
  modelId: string;
  outputTokens: number;
  providerId: string;
  requestId: string;
}

export interface GitCommitEntry {
  authorName: string;
  date: string;
  hash: string;
  message: string;
}

export interface GitCommitRequest {
  message: string;
  paths?: string[];
}

export interface GitCommitResponse {
  hash?: string | null;
  nothingToCommit: boolean;
  ok: boolean;
}

export interface GitDiffResponse {
  diff: string;
  hash: string;
}

export interface GitStatusEntry {
  code: string;
  path: string;
}

export interface GitStatusResponse {
  branch?: string | null;
  dirtyCount: number;
  entries: GitStatusEntry[];
  isRepo: boolean;
}

export interface GraphBudgetConfig {
  betweennessMaxNodes?: number;
  betweennessMaxPivots?: number;
  comentionMaxDegree?: number;
  comentionMaxPairs?: number;
  maxExecutionMs?: number;
  maxMemoryBytes?: number;
  maxVisitedNodes?: number;
}

export interface GraphContradictionCascadeRequest {
  graphPath?: string;
  maxDepth?: number;
  scope?: GraphScopeFilter;
  seedNodeIds?: string[];
  topK?: number;
}

export interface GraphEdge {
  confidence?: number;
  description?: string | null;
  direction?: string;
  evidence?: GraphEvidence[] | null;
  extractedAt?: string | null;
  extractor?: string;
  promptVersion?: string | null;
  provenance?: string;
  source: string;
  sourceDate?: string | null;
  target: string;
  type: string;
  validationStatus?: string | null;
}

export interface GraphEvidence {
  end?: number | null;
  pagePath?: string | null;
  quote: string;
  sourceId?: string | null;
  start?: number | null;
  versionId?: string | null;
}

export interface GraphIndexMeta {
  backend: string;
  cabinetId: string;
  canonicalSchemaVersion: number;
  edgeCount: number;
  graphGeneratedAt: string;
  indexSchemaVersion: number;
  inventoryFingerprint: string;
  lastSyncMode: string;
  nodeCount: number;
  overridesHash: string;
  syncedAt: string;
}

export interface GraphKCoreRequest {
  graphPath?: string;
  minCore?: number | null;
  scope?: GraphScopeFilter;
  topK?: number;
}

export interface GraphLayer {
  id: string;
  name: string;
  nodeIds: string[];
}

export interface GraphNode {
  aliases?: string[] | null;
  category?: string | null;
  community?: number | null;
  confidence?: number | null;
  createdAt?: string | null;
  degree?: number | null;
  entityType?: string | null;
  entityTypeOverride?: string | null;
  evidence?: GraphEvidence[] | null;
  extractedAt?: string | null;
  extractor?: string | null;
  id: string;
  name: string;
  pageKind?: string | null;
  pagePath?: string | null;
  promptVersion?: string | null;
  provenance?: string | null;
  sourceId?: string | null;
  sourceVersionId?: string | null;
  summary?: string;
  tags?: string[];
  type: string;
  updatedAt?: string | null;
  validationStatus?: string | null;
}

export interface GraphPersonalizedPageRankRequest {
  damping?: number;
  excludeSeeds?: boolean;
  graphPath?: string;
  maxIterations?: number;
  scope?: GraphScopeFilter;
  seedNodeIds?: string[];
  seedPagePath?: string | null;
  topK?: number;
}

export interface GraphScopeFilter {
  edgeTypes?: string[];
  graphPath?: string | null;
  includeInferred?: boolean;
  minConfidence?: number;
  nodeTypes?: string[];
  subgraphNodeIds?: string[];
}

export interface GraphSemanticBridgesRequest {
  embeddingSelection?: EmbeddingProviderSelection;
  graphPath?: string;
  minGraphDistance?: number;
  minSimilarity?: number;
  scope?: GraphScopeFilter;
  topK?: number;
}

export interface GraphSemanticClustersRequest {
  embeddingSelection?: EmbeddingProviderSelection;
  graphPath?: string;
  maxClusters?: number;
  minClusterSize?: number;
  scope?: GraphScopeFilter;
  similarityThreshold?: number;
}

export interface GraphSnapshotDiff {
  addedEdges: number;
  addedNodeIds: string[];
  addedNodes: number;
  edgeTypeDelta: Record<string, unknown>;
  fromCapturedAt: string;
  fromSnapshotId: string;
  nodeTypeDelta: Record<string, unknown>;
  overridesChanged?: boolean;
  removedEdges: number;
  removedNodeIds: string[];
  removedNodes: number;
  toCapturedAt: string;
  toSnapshotId: string;
  updatedEdges: number;
  updatedNodes: number;
}

export interface GraphSnapshotDiffRequest {
  fromSnapshotId: string;
  graphPath?: string;
  toSnapshotId: string;
}

export interface GraphSnapshotEntry {
  cabinetId: string;
  canonicalSchemaVersion: number;
  capturedAt: string;
  compressedBytes: number;
  edgeCount: number;
  explicitEdges: number;
  fileName: string;
  graphGeneratedAt: string;
  inferredEdges: number;
  inventoryFingerprint: string;
  isBaseline?: boolean;
  nodeCount: number;
  overrideCount?: number;
  overridesHash: string;
  snapshotId: string;
  snapshotSchemaVersion: number;
}

export interface GraphSyncReport {
  addedEdges: number;
  addedNodes: number;
  durationMs: number;
  meta: GraphIndexMeta;
  removedEdges: number;
  removedNodes: number;
  updatedEdges: number;
  updatedNodes: number;
}

export interface GraphSyncRequest {
  backend?: string | null;
  graphPath?: string;
}

export interface HardwareBenchmarkRecord {
  contextLength: number;
  createdAt: string;
  decodeToksPerSec: number;
  id: string;
  memoryBytes?: number | null;
  modelId: string;
  profileId: string;
  promptToksPerSec?: number | null;
  quantization?: string | null;
  runtime: string;
}

export interface HardwareBenchmarkRequest {
  contextLength?: number;
  modelId: string;
  profileId?: string;
  quantization?: string | null;
  runtime?: string;
}

export interface HardwareFitResponse {
  assessments: ModelFitAssessment[];
  contextLength: number;
  llmfitCliInstalled: boolean;
  profile: HardwareProfile;
  runtimes: LocalRuntimeStatus[];
}

export interface HardwareProfile {
  arch: string;
  availableRamBytes: number;
  backends: string[];
  cpuCores: number;
  cpuModel: string;
  endpointUrl?: string | null;
  gpuName?: string | null;
  gpuVendor?: string | null;
  gpuVramBytes?: number | null;
  id: string;
  lastProbedAt: string;
  memoryBandwidthGbps?: number | null;
  name: string;
  os: string;
  source: string;
  totalRamBytes: number;
  unifiedMemory: boolean;
}

export interface HealthResponse {
  dbSchemaVersion: number;
  eventSubscribers: number;
  indexReady: boolean;
  indexedPages: number;
  ptySessions: number;
  scheduledJobs: number;
  status: string;
  version: string;
  watcher: WatcherStatus;
}

export interface HomeConfig {
  activeCabinet?: string | null;
  defaultRoom?: string | null;
  lastActivePath?: string | null;
  lastActiveRoom?: string | null;
}

export interface InstallExtensionRequest {
  idOrUrl: string;
}

export interface LaunchChromiumRequest {
  height?: number | null;
  initialUrl?: string | null;
  uiUrl?: string | null;
  width?: number | null;
}

export interface LoadUnpackedExtensionRequest {
  path: string;
}

export interface LocalExposureFinding {
  detail: string;
  remediation: string;
  runtimeId: string;
  severity: string;
  title: string;
}

export interface LocalRuntimeStatus {
  endpointUrl: string;
  id: string;
  installedModels: string[];
  loadedModels: string[];
  loopbackOnly: boolean;
  name: string;
  running: boolean;
  version?: string | null;
}

export interface ModelCapabilities {
  audio?: boolean;
  embeddings?: boolean;
  reasoning?: boolean;
  structuredOutput?: boolean;
  text?: boolean;
  tools?: boolean;
  vision?: boolean;
}

export interface ModelDeployment {
  available?: boolean;
  billingTier: BillingTier;
  dataPolicy?: string | null;
  endpointUrl?: string | null;
  executionKind: ExecutionKind;
  id: string;
  pricing?: null | ModelPricing;
  providerId: string;
  upstreamModelId: string;
  verifiedOnAccount?: boolean;
}

export interface ModelFitAssessment {
  availableMemoryGb: number;
  benchmarkedToksPerSec?: number | null;
  contextLength: number;
  estimatedKvCacheGb: number;
  estimatedToksPerSec: number;
  estimatedTotalMemoryGb: number;
  estimatedWeightsGb: number;
  modelId: string;
  modelName: string;
  profileId: string;
  rationale: string;
  recommendedQuantization: string;
  status: FitStatus;
}

export interface ModelPricing {
  cacheReadPer1m?: number | null;
  inputPer1m?: number;
  outputPer1m?: number;
}

export interface ModelRecommendation {
  deploymentId: string;
  estimatedCostPer1mInput?: number | null;
  executionKind: ExecutionKind;
  hardwareFit?: null | FitStatus;
  modelId: string;
  modelName: string;
  providerId: string;
  reasons: string[];
  score: number;
}

export interface ModelRecommendationRequest {
  cabinetPath?: string | null;
  hardwareProfileId?: string | null;
  minContextTokens?: number | null;
  preset?: null | SelectionPreset;
  requireStructuredOutput?: boolean | null;
  requireTools?: boolean | null;
  requireVision?: boolean | null;
  taskProfile: TaskProfile;
}

export interface ModelRecommendationResponse {
  alternatives: ModelRecommendation[];
  effectivePrivacyMode: PrivacyRoutingMode;
  excludedCount: number;
  preset: SelectionPreset;
  recommended?: null | ModelRecommendation;
  taskProfile: TaskProfile;
}

export interface MovePageRequest {
  fromPath: string;
  toPath: string;
}

export interface MovePageResponse {
  fromPath: string;
  ok: boolean;
  toPath: string;
}

export interface NavigateTabRequest {
  room?: string | null;
  url: string;
}

export interface NotebookDriftCheckRequest {
  path: string;
}

export interface NotebookDriftReport {
  artifactId?: string | null;
  canReproduceFromPreserved: boolean;
  drifted: boolean;
  exportedAt?: string | null;
  inputs: NotebookInputDriftStatus[];
  isCabinetAnalysisNotebook: boolean;
  path: string;
}

export interface NotebookInputDriftStatus {
  currentHash?: string | null;
  detail?: string | null;
  kind: string;
  originalHash: string;
  path: string;
  preservedAvailable: boolean;
  preservedPath?: string | null;
  snapshotId?: string | null;
  status: string;
}

export interface NotebookInputProvenance {
  format?: string | null;
  inventoryFingerprint?: string | null;
  kind: string;
  originalHash: string;
  overridesHash?: string | null;
  path: string;
  preservedPath?: string | null;
  snapshotId?: string | null;
  subgraphNodeIds?: string[];
}

export interface NotebookProvenanceMetadata {
  artifactId: string;
  exportedAt: string;
  inputs: NotebookInputProvenance[];
  roomPath: string;
  schemaVersion: number;
  stepCount: number;
  steps: unknown[];
  title: string;
}

export interface OcrRequest {
  language?: string | null;
  path: string;
}

export interface OcrResponse {
  path: string;
  text: string;
  tookMs: number;
}

export interface OpenTabRequest {
  room?: string | null;
  url: string;
}

export interface PageDocument {
  assetBase: string;
  content: string;
  frontmatter: FrontmatterData;
  modified?: string | null;
  path: string;
  raw: string;
  size: number;
}

export interface PageHit {
  icon?: string | null;
  id: string;
  kind: string;
  matchCount: number;
  matchedFields: string[];
  matches: SearchMatch[];
  modified?: string | null;
  path: string;
  tags: string[];
  title: string;
}

export interface PersonaDetail {
  cabinet?: string | null;
  content: string;
  department?: string | null;
  provider?: string | null;
  role?: string | null;
  slug: string;
  tags: string[];
  title: string;
}

export interface PersonaSummary {
  cabinet?: string | null;
  department?: string | null;
  provider?: string | null;
  role?: string | null;
  slug: string;
  tags: string[];
  title: string;
}

export interface PlannedStep {
  id?: string | null;
  params?: unknown;
  tool: string;
}

export type PrivacyRoutingMode = "local_only" | "approved_providers" | "cloud_enabled";

export interface ProviderInfo {
  command: string;
  displayName: string;
  id: string;
  installed: boolean;
  resolvedPath?: string | null;
}

export interface ProviderQuotaSnapshot {
  billingTier: string;
  limitCreditsUsd?: number | null;
  periodResetAt?: string | null;
  providerId: string;
  rawSummary?: string | null;
  remainingCreditsUsd?: number | null;
  requestsLimit?: number | null;
  requestsUsed?: number | null;
  scope: QuotaScope;
  syncedAt: string;
  tokensLimit?: number | null;
  tokensUsed?: number | null;
  usedCreditsUsd?: number | null;
  verificationState: QuotaVerificationState;
}

export interface PtyInputRequest {
  data: string;
}

export interface PtyOkResponse {
  id: string;
  ok: boolean;
}

export interface PtyOutputResponse {
  exitCode?: number | null;
  exited: boolean;
  id: string;
  nextOffset: number;
  output: string;
}

export interface PtyResizeRequest {
  cols: number;
  rows: number;
}

export interface PtySessionInfo {
  cols: number;
  command: string;
  createdAt: string;
  cwd: string;
  exitCode?: number | null;
  exited: boolean;
  id: string;
  outputBytes: number;
  rows: number;
}

export type QuotaScope = "account_total" | "cabinet_only";

export type QuotaVerificationState = "verified" | "estimated" | "unavailable";

export interface RecordUsageRequest {
  actualCostUsd?: number | null;
  agentSlug?: string | null;
  billingType?: string | null;
  cabinetPath?: string | null;
  cachedInputTokens?: number;
  deploymentId?: string | null;
  fallbackFrom?: string | null;
  inputTokens: number;
  latencyMs?: number | null;
  modelId: string;
  outputTokens: number;
  providerId: string;
  requestId?: string | null;
  status?: string | null;
  taskType?: string | null;
}

export interface RecoveredGraphSnapshot {
  capturedAt: string;
  entityOverrides?: EntityTypeOverrideEntry[];
  graph: WikiGraph;
  overridesHash: string;
  snapshotId: string;
  snapshotSchemaVersion: number;
}

export interface RegisterHardwareProfileRequest {
  arch?: string | null;
  backends?: string[] | null;
  cpuCores?: number | null;
  cpuModel?: string | null;
  endpointUrl?: string | null;
  gpuName?: string | null;
  gpuVramGb?: number | null;
  memoryBandwidthGbps?: number | null;
  name: string;
  os?: string | null;
  source?: string;
  totalRamGb?: number | null;
  unifiedMemory?: boolean | null;
}

export interface RegisterOwnedTargetRequest {
  targetId: string;
}

export interface ReindexStats {
  indexedPages: number;
  removedPages: number;
  tookMs: number;
  updatedPages: number;
}

export interface ResearchChatRequest {
  activePagePath?: string | null;
  conversationId?: string | null;
  datasetSheets?: Record<string, unknown>;
  datasets?: string[];
  graphBackend?: string | null;
  graphScope?: null | GraphScopeFilter;
  modelId?: string | null;
  providerId?: string | null;
  question: string;
  roomPath?: string;
  sessionId?: string | null;
}

export interface ResearchChatResponse {
  aiMode: string;
  aiModel?: string | null;
  aiNotice?: string | null;
  answer: string;
  artifact: AnalysisArtifact;
  executedSteps: AnalysisStep[];
  sessionId: string;
}

export interface RoomMeta {
  color?: string | null;
  icon?: string | null;
  isRoot: boolean;
  name: string;
  path: string;
  theme?: string | null;
}

export interface RoomsListResponse {
  defaultRoom?: string | null;
  home: HomeConfig;
  rooms: RoomMeta[];
}

export interface RunInvestigationRequest {
  conclusions?: AnalysisConclusion[];
  conversationId?: string | null;
  graphBackend?: string | null;
  inputs?: AnalysisInput[];
  maxExecutionMs?: number | null;
  roomPath?: string;
  runId?: string | null;
  steps: PlannedStep[];
  title: string;
  visualizations?: AnalysisVisualization[];
}

export interface SaveChartToPageRequest {
  chartSpec?: unknown;
  heading?: string | null;
  mode?: string;
  targetPath?: string | null;
  visualizationId?: string | null;
}

export interface SaveChartToPageResponse {
  bytesWritten: number;
  chartTitle: string;
  mode: string;
  path: string;
}

export interface ScheduledJobInfo {
  agent: string;
  args?: string[];
  cabinet?: string | null;
  command?: string | null;
  cron: string;
  enabled: boolean;
  id: string;
  lastRunId?: string | null;
  lastTriggeredAt?: string | null;
  model?: string | null;
  nextRunAt?: string | null;
  prompt?: string | null;
  provider?: string | null;
  timeoutSecs?: number | null;
  triggerCount: number;
}

export interface SchedulerOkResponse {
  id: string;
  ok: boolean;
}

export interface SearchMatch {
  column: number;
  context: string;
  length: number;
  line: number;
}

export interface SearchResponse {
  agents: AgentHit[];
  indexReady: boolean;
  pages: PageHit[];
  query: string;
  scope: SearchScope;
  tasks: TaskHit[];
  tookMs: number;
}

export type SearchScope = "all" | "pages" | "agents" | "tasks";

export interface SecretStoreStatus {
  backend: string;
  fallbackEnvPath: string;
  osKeychainAvailable: boolean;
  storedKeysCount: number;
}

export interface SecurityPolicy {
  approvedProviderIds: string[];
  blockUnscannedPickle?: boolean;
  defaultMode: PrivacyRoutingMode;
  enforceLoopbackLocalRuntimes?: boolean;
  leastPrivilegeCliEnv?: boolean;
  roomOverrides?: Record<string, unknown>;
}

export interface SecurityPostureSummary {
  cosignInstalled: boolean;
  exposureFindings: LocalExposureFinding[];
  garakInstalled: boolean;
  modelscanInstalled: boolean;
  policy: SecurityPolicy;
  recentScans: ArtifactScanResult[];
  secretStore: SecretStoreStatus;
}

export type SelectionPreset = "balanced" | "lowest_cost" | "highest_quality" | "local_first" | "fastest";

export interface SetCredentialRequest {
  key: string;
  providerId?: string | null;
  value: string;
}

export interface SnapshotRetentionPolicy {
  maxSnapshots: number;
  maxTotalBytes: number;
}

export interface SpawnPtyRequest {
  args?: string[];
  cols?: number | null;
  command?: string | null;
  cwd?: string | null;
  env?: Record<string, unknown>;
  id?: string | null;
  rows?: number | null;
}

export interface SsrfCheckRequest {
  url: string;
}

export interface SsrfCheckResult {
  allowed: boolean;
  reason?: string | null;
  resolvedIps: string[];
}

export interface StartAgentRunRequest {
  agent: string;
  args?: string[];
  cabinet?: string | null;
  command?: string | null;
  conversationId?: string | null;
  env?: Record<string, unknown>;
  model?: string | null;
  prompt: string;
  provider: string;
  timeoutSecs?: number | null;
  title?: string | null;
  trigger?: string | null;
}

export interface StructuralObservation {
  category: string;
  evidenceIds?: string[];
  id: string;
  metrics?: unknown;
  statement: string;
}

export interface SystemInfoResponse {
  arch: string;
  os: string;
  pid: number;
  staticSpaEnabled: boolean;
  uptimeSeconds: number;
  version: string;
  watcherBackend: string;
}

export interface TabNavigationEntry {
  id: number;
  title: string;
  url: string;
}

export interface TabNavigationHistory {
  canGoBack: boolean;
  canGoForward: boolean;
  currentIndex: number;
  entries: TabNavigationEntry[];
}

export interface TargetPolicyCheckResponse {
  canClose: boolean;
  runId: string;
  targetId: string;
}

export interface TaskHit {
  agent?: string | null;
  createdAt?: string | null;
  id: string;
  kind: string;
  matches: SearchMatch[];
  status?: string | null;
  title: string;
  trigger?: string | null;
}

export type TaskProfile = "quick_classification" | "deep_research_writing" | "coding_and_tools" | "vision_and_documents" | "embeddings" | "private_sensitive";

export interface TestProviderResponse {
  discoveredModels: number;
  latencyMs: number;
  message: string;
  ok: boolean;
  providerId: string;
  status: string;
}

export interface ToggleProviderRequest {
  enabled: boolean;
}

export interface ToolDescriptor {
  category: string;
  description: string;
  inputSchema: unknown;
  name: string;
  readOnly: boolean;
}

export interface TreeFrontmatter {
  google?: null | TreeGoogleFrontmatter;
  hasSiblingPage?: boolean | null;
  icon?: string | null;
  order?: number | null;
  public?: boolean | null;
  title?: string | null;
}

export interface TreeGoogleFrontmatter {
  embedUrl?: string | null;
  kind?: string | null;
  url: string;
}

export interface TreeNode {
  children?: TreeNode[] | null;
  frontmatter?: null | TreeFrontmatter;
  hasRepo?: boolean | null;
  isLinked?: boolean | null;
  name: string;
  path: string;
  type: string;
}

export interface UpdateBrowserAutomationSettingsRequest {
  compactTools?: boolean | null;
  enabled?: boolean | null;
  maxObservationTokens?: number | null;
}

export interface UpdateBrowserAutomationSettingsResponse {
  settings: BrowserAutomationSettings;
  status: BrowserAutomationStatus;
}

export interface UpdateConversationRequest {
  archivedAt?: string | null;
  awaitingInput?: boolean | null;
  cabinet?: string | null;
  clearArchivedAt?: boolean;
  clearDoneAt?: boolean;
  clearError?: boolean;
  completedAt?: string | null;
  doneAt?: string | null;
  errorHint?: string | null;
  errorKind?: string | null;
  status?: string | null;
  summary?: string | null;
  title?: string | null;
}

export interface UpdateFallbacksRequest {
  chains: FallbackChain[];
}

export interface UpdateRoomRequest {
  color?: string | null;
  icon?: string | null;
  name?: string | null;
  path: string;
  theme?: string | null;
}

export interface UpdateSecurityPolicyRequest {
  approvedProviderIds?: string[] | null;
  blockUnscannedPickle?: boolean | null;
  defaultMode?: null | PrivacyRoutingMode;
  enforceLoopbackLocalRuntimes?: boolean | null;
  leastPrivilegeCliEnv?: boolean | null;
  roomOverrides?: Record<string, unknown> | null;
}

export interface UpdateVisualizationRequest {
  chartType?: string | null;
  echartsOption: unknown;
  title?: string | null;
}

export interface UpsertApiProviderRequest {
  apiBaseUrl: string;
  apiKey?: string | null;
  apiKeyEnvVar?: string | null;
  dataPolicy?: string | null;
  enabled?: boolean;
  executionKind?: null | ExecutionKind;
  id: string;
  name: string;
  protocol?: string;
}

export interface UpsertBudgetPolicyRequest {
  actionOnExhausted?: string;
  enabled?: boolean;
  fallbackDeploymentId?: string | null;
  id?: string | null;
  lowCreditThresholdUsd?: number | null;
  monthlyLimitUsd?: number | null;
  name: string;
  requireConfirmation?: boolean;
  scopeId?: string | null;
  scopeType?: string;
  warningPct?: number;
}

export interface UpsertScheduledJobRequest {
  agent: string;
  args?: string[];
  cabinet?: string | null;
  command?: string | null;
  cron: string;
  enabled?: boolean;
  id: string;
  model?: string | null;
  prompt?: string | null;
  provider?: string | null;
  timeoutSecs?: number | null;
}

export interface UsageGroupRow {
  actualCostUsd: number;
  cachedInputTokens: number;
  estimatedCostUsd: number;
  inputTokens: number;
  key: string;
  label: string;
  outputTokens: number;
  requests: number;
  totalTokens: number;
}

export interface UsageSummaryResponse {
  byAgent: UsageGroupRow[];
  byModel: UsageGroupRow[];
  byProvider: UsageGroupRow[];
  byRoom: UsageGroupRow[];
  range: string;
  totalActualCostUsd: number;
  totalCachedTokens: number;
  totalEstimatedCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalRequests: number;
  totalTokens: number;
}

export interface ValidateTabUrlRequest {
  clientOrigin?: string | null;
  url: string;
}

export interface ValidateTabUrlResponse {
  allowed: boolean;
  loopbackEligible: boolean;
  reason?: string | null;
}

export type Value = unknown;

export interface WatcherStatus {
  active: boolean;
  backend: string;
  eventsProcessed: number;
}

export interface WikiGraph {
  cabinetId: string;
  edges: GraphEdge[];
  generatedAt: string;
  inventoryFingerprint: string;
  jobId: string;
  kind: string;
  layers?: GraphLayer[];
  nodes: GraphNode[];
  schemaVersion: number;
  stats?: WikiGraphStats;
  warnings?: string[];
}

export interface WikiGraphStats {
  byEdgeType?: Record<string, unknown>;
  byNodeType?: Record<string, unknown>;
  edges?: number;
  explicitEdges?: number;
  inferredEdges?: number;
  nodes?: number;
  unresolvedLinks?: number;
}

export interface WritePageRequest {
  content: string;
  expectedModified?: string | null;
  path: string;
}

export interface WritePageResponse {
  bytesWritten: number;
  modified?: string | null;
  ok: boolean;
  path: string;
}

export interface WritePersonaRequest {
  cabinet?: string | null;
  content: string;
}

export interface XlsxSheetInfo {
  cellImageCount: number;
  columnCount: number;
  hidden: boolean;
  id: string;
  index: number;
  name: string;
  pivotTableCount: number;
  rowCount: number;
  sparklineCount: number;
  tableCount: number;
}

export interface XlsxSidecarRequest {
  path?: string | null;
  payload: Value;
}

export interface XlsxSidecarResponse {
  ok: boolean;
  result: Value;
  tookMs: number;
}

export interface XlsxWorkbookInfo {
  activeTab: number;
  caveats?: string[];
  date1904: boolean;
  hasVbaProject: boolean;
  isMacroEnabled: boolean;
  path: string;
  sheets: XlsxSheetInfo[];
  visualCount: number;
}

export type CoreApiPath = "/health" | "/v1/agents/conversations" | "/v1/agents/conversations/{id}" | "/v1/agents/conversations/{id}/turns" | "/v1/agents/personas" | "/v1/agents/personas/{slug}" | "/v1/agents/providers" | "/v1/agents/runs" | "/v1/agents/runs/{id}" | "/v1/agents/runs/{id}/cancel" | "/v1/ai/alerts" | "/v1/ai/alerts/{id}/ack" | "/v1/ai/budgets" | "/v1/ai/budgets/{id}" | "/v1/ai/catalog" | "/v1/ai/catalog/refresh" | "/v1/ai/config" | "/v1/ai/credentials" | "/v1/ai/credentials/{key}" | "/v1/ai/gateway/complete" | "/v1/ai/hardware/benchmark" | "/v1/ai/hardware/fit" | "/v1/ai/hardware/profiles" | "/v1/ai/hardware/profiles/{id}" | "/v1/ai/overview" | "/v1/ai/providers" | "/v1/ai/providers/{id}/test" | "/v1/ai/providers/{id}/toggle" | "/v1/ai/quotas" | "/v1/ai/quotas/sync" | "/v1/ai/recommend" | "/v1/ai/routing/fallbacks" | "/v1/ai/security/policy" | "/v1/ai/security/posture" | "/v1/ai/security/run-garak" | "/v1/ai/security/scan-artifact" | "/v1/ai/usage/records" | "/v1/ai/usage/summary" | "/v1/analysis/chat" | "/v1/analysis/embeddings/jobs/{id}" | "/v1/analysis/embeddings/jobs/{id}/cancel" | "/v1/analysis/embeddings/status" | "/v1/analysis/embeddings/sync" | "/v1/analysis/execute" | "/v1/analysis/graph/snapshots" | "/v1/analysis/graph/snapshots/diff" | "/v1/analysis/graph/snapshots/{id}" | "/v1/analysis/graph/sync" | "/v1/analysis/investigations" | "/v1/analysis/notebooks/check-drift" | "/v1/analysis/runs/{id}/cancel" | "/v1/analysis/sessions" | "/v1/analysis/sessions/{id}" | "/v1/analysis/sessions/{id}/export-ipynb" | "/v1/analysis/sessions/{id}/export-report" | "/v1/analysis/sessions/{id}/save-chart" | "/v1/analysis/sessions/{id}/visualizations/{viz_id}" | "/v1/analysis/status" | "/v1/analysis/tools" | "/v1/analysis/xlsx/sheets" | "/v1/assets/{path}" | "/v1/auth/status" | "/v1/auth/verify" | "/v1/browser/automation/call" | "/v1/browser/automation/context" | "/v1/browser/automation/release" | "/v1/browser/automation/runs" | "/v1/browser/automation/runs/{run_id}" | "/v1/browser/automation/runs/{run_id}/targets" | "/v1/browser/automation/runs/{run_id}/targets/{target_id}/can-close" | "/v1/browser/automation/settings" | "/v1/browser/automation/status" | "/v1/browser/automation/tools" | "/v1/browser/extensions" | "/v1/browser/extensions/unpacked" | "/v1/browser/extensions/{id}" | "/v1/browser/extensions/{id}/disable" | "/v1/browser/extensions/{id}/enable" | "/v1/browser/extensions/{id}/pin" | "/v1/browser/extensions/{id}/reload" | "/v1/browser/extensions/{id}/unpin" | "/v1/browser/host/launch" | "/v1/browser/host/status" | "/v1/browser/policy/validate-url" | "/v1/browser/tabs" | "/v1/browser/tabs/{id}/activate" | "/v1/browser/tabs/{id}/close" | "/v1/browser/tabs/{id}/extract" | "/v1/browser/tabs/{id}/navigate" | "/v1/db/status" | "/v1/documents/ocr" | "/v1/documents/status" | "/v1/documents/xlsx" | "/v1/files/list" | "/v1/files/page" | "/v1/files/page/move" | "/v1/git/commit" | "/v1/git/diff" | "/v1/git/log" | "/v1/git/status" | "/v1/pty/sessions" | "/v1/pty/sessions/{id}" | "/v1/pty/sessions/{id}/input" | "/v1/pty/sessions/{id}/output" | "/v1/pty/sessions/{id}/resize" | "/v1/rooms" | "/v1/scheduler/jobs" | "/v1/scheduler/jobs/{id}" | "/v1/scheduler/jobs/{id}/trigger" | "/v1/search" | "/v1/search/reindex" | "/v1/security/ssrf-check" | "/v1/system/info" | "/v1/tree";
