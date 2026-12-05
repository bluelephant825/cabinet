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

export interface ChromiumHostStatus {
  chromiumPath?: string | null;
  hostMode: boolean;
  pid?: number | null;
  profileDir: string;
  running: boolean;
}

export interface ConversationDetail {
  agent?: string | null;
  awaitingInput?: boolean | null;
  cabinet?: string | null;
  completedAt?: string | null;
  createdAt?: string | null;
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
  cabinet?: string | null;
  createdAt?: string | null;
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

export interface ErrorClassification {
  hint: string;
  kind: string;
  retryAfterSec?: number | null;
}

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

export interface LaunchChromiumRequest {
  height?: number | null;
  initialUrl?: string | null;
  uiUrl?: string | null;
  width?: number | null;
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

export interface OcrRequest {
  language?: string | null;
  path: string;
}

export interface OcrResponse {
  path: string;
  text: string;
  tookMs: number;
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

export interface ProviderInfo {
  command: string;
  displayName: string;
  id: string;
  installed: boolean;
  resolvedPath?: string | null;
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

export interface RegisterOwnedTargetRequest {
  targetId: string;
}

export interface ReindexStats {
  indexedPages: number;
  removedPages: number;
  tookMs: number;
  updatedPages: number;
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

export interface SystemInfoResponse {
  arch: string;
  os: string;
  pid: number;
  staticSpaEnabled: boolean;
  uptimeSeconds: number;
  version: string;
  watcherBackend: string;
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

export interface UpdateConversationRequest {
  awaitingInput?: boolean | null;
  cabinet?: string | null;
  completedAt?: string | null;
  errorHint?: string | null;
  errorKind?: string | null;
  status?: string | null;
  summary?: string | null;
  title?: string | null;
}

export interface UpdateRoomRequest {
  color?: string | null;
  icon?: string | null;
  name?: string | null;
  path: string;
  theme?: string | null;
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

export interface WritePageRequest {
  content: string;
  path: string;
}

export interface WritePageResponse {
  bytesWritten: number;
  ok: boolean;
  path: string;
}

export interface WritePersonaRequest {
  cabinet?: string | null;
  content: string;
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

export type CoreApiPath = "/health" | "/v1/agents/conversations" | "/v1/agents/conversations/{id}" | "/v1/agents/conversations/{id}/turns" | "/v1/agents/personas" | "/v1/agents/personas/{slug}" | "/v1/agents/providers" | "/v1/agents/runs" | "/v1/agents/runs/{id}" | "/v1/agents/runs/{id}/cancel" | "/v1/assets/{path}" | "/v1/auth/status" | "/v1/auth/verify" | "/v1/browser/automation/runs" | "/v1/browser/automation/runs/{run_id}" | "/v1/browser/automation/runs/{run_id}/targets" | "/v1/browser/automation/runs/{run_id}/targets/{target_id}/can-close" | "/v1/browser/host/launch" | "/v1/browser/host/status" | "/v1/browser/policy/validate-url" | "/v1/db/status" | "/v1/documents/ocr" | "/v1/documents/status" | "/v1/documents/xlsx" | "/v1/files/list" | "/v1/files/page" | "/v1/files/page/move" | "/v1/git/commit" | "/v1/git/diff" | "/v1/git/log" | "/v1/git/status" | "/v1/pty/sessions" | "/v1/pty/sessions/{id}" | "/v1/pty/sessions/{id}/input" | "/v1/pty/sessions/{id}/output" | "/v1/pty/sessions/{id}/resize" | "/v1/rooms" | "/v1/scheduler/jobs" | "/v1/scheduler/jobs/{id}" | "/v1/scheduler/jobs/{id}/trigger" | "/v1/search" | "/v1/search/reindex" | "/v1/security/ssrf-check" | "/v1/system/info" | "/v1/tree";
