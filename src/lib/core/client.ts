import type {
  AgentOkResponse,
  AgentRunInfo,
  ApiErrorBody,
  AppendTurnRequest,
  AssetDeleteResponse,
  AssetWriteResponse,
  AuthStatusResponse,
  AuthVerifyRequest,
  AuthVerifyResponse,
  AutomationRunInfo,
  BrowserAutomationCallRequest,
  BrowserAutomationStatus,
  BrowserAutomationToolsResponse,
  BrowserExtensionResponse,
  BrowserExtensionsResponse,
  BrowserOkResponse,
  BrowserRunContextRequest,
  BrowserTabResponse,
  BrowserTabsResponse,
  BrowserToolResult,
  ChromiumHostStatus,
  ConversationDetail,
  ConversationSummary,
  ConversationTurn,
  CreateAutomationRunRequest,
  CreateConversationRequest,
  CreateRoomRequest,
  DbStatus,
  DeletePageResponse,
  DeleteRoomResponse,
  DirectoryListing,
  DocumentSidecarStatus,
  ExtractedTabContent,
  GitCommitEntry,
  GitCommitRequest,
  GitCommitResponse,
  GitDiffResponse,
  GitStatusResponse,
  HealthResponse,
  LaunchChromiumRequest,
  MovePageRequest,
  MovePageResponse,
  NavigateTabRequest,
  OcrRequest,
  OcrResponse,
  OpenTabRequest,
  PageDocument,
  PersonaDetail,
  PersonaSummary,
  ProviderInfo,
  PtyOkResponse,
  PtyOutputResponse,
  PtySessionInfo,
  ReindexStats,
  RoomMeta,
  RoomsListResponse,
  ScheduledJobInfo,
  SchedulerOkResponse,
  SearchResponse,
  SearchScope,
  SpawnPtyRequest,
  SsrfCheckResult,
  StartAgentRunRequest,
  SystemInfoResponse,
  TargetPolicyCheckResponse,
  TreeNode,
  UpdateBrowserAutomationSettingsRequest,
  UpdateBrowserAutomationSettingsResponse,
  UpdateConversationRequest,
  UpdateRoomRequest,
  UpsertScheduledJobRequest,
  ValidateTabUrlRequest,
  ValidateTabUrlResponse,
  WritePageRequest,
  WritePageResponse,
  WritePersonaRequest,
  XlsxSidecarRequest,
  XlsxSidecarResponse,
} from "./generated/types";

export type * from "./generated/types";

export class CabinetCoreClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CabinetCoreClientError";
  }
}

export interface CabinetCoreClientOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
}

export interface SearchParams {
  q: string;
  scope?: SearchScope;
  limit?: number;
  cabinet?: string;
  includeOtherRooms?: boolean;
}

export interface TreeParams {
  showHidden?: boolean;
  fresh?: boolean;
}

/**
 * Returns the configured Rust core (`cabinetd`) base URL when opt-in Strangler-Fig
 * routing is enabled (`CABINET_RUST_CORE_URL`), or `null` when unset.
 */
export function getRustCoreUrl(): string | null {
  const raw = process.env.CABINET_RUST_CORE_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

export class CabinetCoreClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly timeoutMs: number;

  constructor(options: CabinetCoreClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      let body: Partial<ApiErrorBody> | null = null;
      try {
        body = (await res.json()) as Partial<ApiErrorBody>;
      } catch {
        // non-JSON error body
      }
      throw new CabinetCoreClientError(
        res.status,
        body?.code ?? `http_${res.status}`,
        body?.error ?? `cabinetd returned HTTP ${res.status}`,
      );
    }

    return (await res.json()) as T;
  }

  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>("/health");
  }

  systemInfo(): Promise<SystemInfoResponse> {
    return this.request<SystemInfoResponse>("/v1/system/info");
  }

  dbStatus(): Promise<DbStatus> {
    return this.request<DbStatus>("/v1/db/status");
  }

  search(params: SearchParams): Promise<SearchResponse> {
    const qs = new URLSearchParams();
    qs.set("q", params.q);
    if (params.scope) qs.set("scope", params.scope);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.cabinet) qs.set("cabinet", params.cabinet);
    if (params.includeOtherRooms) qs.set("includeOtherRooms", "1");
    return this.request<SearchResponse>(`/v1/search?${qs.toString()}`);
  }

  reindex(): Promise<ReindexStats> {
    return this.request<ReindexStats>("/v1/search/reindex", { method: "POST" });
  }

  tree(params: TreeParams = {}): Promise<TreeNode[]> {
    const qs = new URLSearchParams();
    if (params.showHidden) qs.set("showHidden", "1");
    if (params.fresh) qs.set("fresh", "1");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<TreeNode[]>(`/v1/tree${suffix}`);
  }

  listFiles(dirPath = "", showHidden = false): Promise<DirectoryListing> {
    const qs = new URLSearchParams();
    if (dirPath) qs.set("path", dirPath);
    if (showHidden) qs.set("showHidden", "1");
    return this.request<DirectoryListing>(`/v1/files/list?${qs.toString()}`);
  }

  readPage(pagePath: string): Promise<PageDocument> {
    const qs = new URLSearchParams({ path: pagePath });
    return this.request<PageDocument>(`/v1/files/page?${qs.toString()}`);
  }

  writePage(payload: WritePageRequest): Promise<WritePageResponse> {
    return this.request<WritePageResponse>("/v1/files/page", {
      method: "PUT",
      body: JSON.stringify(payload),
    });
  }

  deletePage(pagePath: string): Promise<DeletePageResponse> {
    const qs = new URLSearchParams({ path: pagePath });
    return this.request<DeletePageResponse>(`/v1/files/page?${qs.toString()}`, {
      method: "DELETE",
    });
  }

  movePage(payload: MovePageRequest): Promise<MovePageResponse> {
    return this.request<MovePageResponse>("/v1/files/page/move", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  ssrfCheck(url: string): Promise<SsrfCheckResult> {
    return this.request<SsrfCheckResult>("/v1/security/ssrf-check", {
      method: "POST",
      body: JSON.stringify({ url }),
    });
  }

  listPtySessions(): Promise<PtySessionInfo[]> {
    return this.request<PtySessionInfo[]>("/v1/pty/sessions");
  }

  spawnPty(payload: SpawnPtyRequest = {}): Promise<PtySessionInfo> {
    return this.request<PtySessionInfo>("/v1/pty/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  sendPtyInput(id: string, data: string): Promise<PtyOkResponse> {
    return this.request<PtyOkResponse>(
      `/v1/pty/sessions/${encodeURIComponent(id)}/input`,
      {
        method: "POST",
        body: JSON.stringify({ data }),
      },
    );
  }

  resizePty(id: string, cols: number, rows: number): Promise<PtyOkResponse> {
    return this.request<PtyOkResponse>(
      `/v1/pty/sessions/${encodeURIComponent(id)}/resize`,
      {
        method: "POST",
        body: JSON.stringify({ cols, rows }),
      },
    );
  }

  readPtyOutput(id: string, offset = 0): Promise<PtyOutputResponse> {
    const qs = new URLSearchParams({ offset: String(offset) });
    return this.request<PtyOutputResponse>(
      `/v1/pty/sessions/${encodeURIComponent(id)}/output?${qs.toString()}`,
    );
  }

  killPty(id: string): Promise<PtyOkResponse> {
    return this.request<PtyOkResponse>(
      `/v1/pty/sessions/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }

  /**
   * Build the authenticated WebSocket URL for attaching to a live Rust PTY session.
   */
  ptyWsUrl(id: string): string {
    const wsBase = this.baseUrl.replace(/^http/i, "ws");
    const qs = new URLSearchParams();
    if (this.token) qs.set("token", this.token);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return `${wsBase}/v1/pty/sessions/${encodeURIComponent(id)}/ws${suffix}`;
  }

  /**
   * Build the drop-in `WebTerminal`-compatible WebSocket URL (`/api/daemon/pty`).
   */
  daemonPtyWsUrl(opts: {
    id: string;
    cwd?: string;
    reconnect?: boolean;
  }): string {
    const wsBase = this.baseUrl.replace(/^http/i, "ws");
    const qs = new URLSearchParams({ id: opts.id });
    if (this.token) qs.set("token", this.token);
    if (opts.cwd) qs.set("cwd", opts.cwd);
    if (opts.reconnect) qs.set("reconnect", "1");
    return `${wsBase}/api/daemon/pty?${qs.toString()}`;
  }

  listScheduledJobs(): Promise<ScheduledJobInfo[]> {
    return this.request<ScheduledJobInfo[]>("/v1/scheduler/jobs");
  }

  upsertScheduledJob(
    payload: UpsertScheduledJobRequest,
  ): Promise<ScheduledJobInfo> {
    return this.request<ScheduledJobInfo>("/v1/scheduler/jobs", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  deleteScheduledJob(id: string): Promise<SchedulerOkResponse> {
    return this.request<SchedulerOkResponse>(
      `/v1/scheduler/jobs/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }

  triggerScheduledJob(id: string): Promise<ScheduledJobInfo> {
    return this.request<ScheduledJobInfo>(
      `/v1/scheduler/jobs/${encodeURIComponent(id)}/trigger`,
      { method: "POST" },
    );
  }

  private encodeAssetPath(assetPath: string): string {
    return assetPath
      .split("/")
      .filter(Boolean)
      .map(encodeURIComponent)
      .join("/");
  }

  readAssetResponse(
    assetPath: string,
    opts?: { range?: string; ifNoneMatch?: string },
  ): Promise<Response> {
    const headers = new Headers();
    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    if (opts?.range) headers.set("Range", opts.range);
    if (opts?.ifNoneMatch) headers.set("If-None-Match", opts.ifNoneMatch);
    return fetch(`${this.baseUrl}/v1/assets/${this.encodeAssetPath(assetPath)}`, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  writeAsset(
    assetPath: string,
    body: string | Uint8Array | ArrayBuffer,
    contentType = "application/octet-stream",
  ): Promise<AssetWriteResponse> {
    return this.request<AssetWriteResponse>(
      `/v1/assets/${this.encodeAssetPath(assetPath)}`,
      {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: body as BodyInit,
      },
    );
  }

  deleteAsset(assetPath: string): Promise<AssetDeleteResponse> {
    return this.request<AssetDeleteResponse>(
      `/v1/assets/${this.encodeAssetPath(assetPath)}`,
      { method: "DELETE" },
    );
  }

  gitStatus(): Promise<GitStatusResponse> {
    return this.request<GitStatusResponse>("/v1/git/status");
  }

  gitLog(opts?: { path?: string; limit?: number }): Promise<GitCommitEntry[]> {
    const qs = new URLSearchParams();
    if (opts?.path) qs.set("path", opts.path);
    if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<GitCommitEntry[]>(`/v1/git/log${suffix}`);
  }

  gitDiff(hash: string, filePath?: string): Promise<GitDiffResponse> {
    const qs = new URLSearchParams({ hash });
    if (filePath) qs.set("path", filePath);
    return this.request<GitDiffResponse>(`/v1/git/diff?${qs.toString()}`);
  }

  gitCommit(payload: GitCommitRequest): Promise<GitCommitResponse> {
    return this.request<GitCommitResponse>("/v1/git/commit", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  authStatus(): Promise<AuthStatusResponse> {
    return this.request<AuthStatusResponse>("/v1/auth/status");
  }

  authVerify(payload: AuthVerifyRequest): Promise<AuthVerifyResponse> {
    return this.request<AuthVerifyResponse>("/v1/auth/verify", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  validateBrowserTabUrl(
    payload: ValidateTabUrlRequest,
  ): Promise<ValidateTabUrlResponse> {
    return this.request<ValidateTabUrlResponse>(
      "/v1/browser/policy/validate-url",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  }

  listBrowserRuns(): Promise<AutomationRunInfo[]> {
    return this.request<AutomationRunInfo[]>("/v1/browser/automation/runs");
  }

  createBrowserRun(
    payload: CreateAutomationRunRequest,
  ): Promise<AutomationRunInfo> {
    return this.request<AutomationRunInfo>("/v1/browser/automation/runs", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  registerBrowserRunTarget(
    runId: string,
    targetId: string,
  ): Promise<AutomationRunInfo> {
    return this.request<AutomationRunInfo>(
      `/v1/browser/automation/runs/${encodeURIComponent(runId)}/targets`,
      {
        method: "POST",
        body: JSON.stringify({ targetId }),
      },
    );
  }

  canCloseBrowserRunTarget(
    runId: string,
    targetId: string,
  ): Promise<TargetPolicyCheckResponse> {
    return this.request<TargetPolicyCheckResponse>(
      `/v1/browser/automation/runs/${encodeURIComponent(runId)}/targets/${encodeURIComponent(targetId)}/can-close`,
    );
  }

  releaseBrowserRun(runId: string): Promise<SchedulerOkResponse> {
    return this.request<SchedulerOkResponse>(
      `/v1/browser/automation/runs/${encodeURIComponent(runId)}`,
      { method: "DELETE" },
    );
  }

  listRooms(): Promise<RoomsListResponse> {
    return this.request<RoomsListResponse>("/v1/rooms");
  }

  createRoom(payload: CreateRoomRequest): Promise<RoomMeta> {
    return this.request<RoomMeta>("/v1/rooms", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  updateRoom(payload: UpdateRoomRequest): Promise<RoomMeta> {
    return this.request<RoomMeta>("/v1/rooms", {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  }

  deleteRoom(roomPath: string): Promise<DeleteRoomResponse> {
    const qs = new URLSearchParams({ path: roomPath });
    return this.request<DeleteRoomResponse>(`/v1/rooms?${qs.toString()}`, {
      method: "DELETE",
    });
  }

  listPersonas(opts?: {
    cabinet?: string;
    includeOtherRooms?: boolean;
  }): Promise<PersonaSummary[]> {
    const qs = new URLSearchParams();
    if (opts?.cabinet) qs.set("cabinet", opts.cabinet);
    if (opts?.includeOtherRooms) qs.set("includeOtherRooms", "1");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<PersonaSummary[]>(`/v1/agents/personas${suffix}`);
  }

  listConversations(opts?: {
    cabinet?: string;
    includeOtherRooms?: boolean;
    limit?: number;
  }): Promise<ConversationSummary[]> {
    const qs = new URLSearchParams();
    if (opts?.cabinet) qs.set("cabinet", opts.cabinet);
    if (opts?.includeOtherRooms) qs.set("includeOtherRooms", "1");
    if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<ConversationSummary[]>(
      `/v1/agents/conversations${suffix}`,
    );
  }

  readPersona(slug: string, cabinet?: string): Promise<PersonaDetail> {
    const qs = new URLSearchParams();
    if (cabinet) qs.set("cabinet", cabinet);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<PersonaDetail>(
      `/v1/agents/personas/${encodeURIComponent(slug)}${suffix}`,
    );
  }

  writePersona(
    slug: string,
    payload: WritePersonaRequest,
  ): Promise<PersonaDetail> {
    return this.request<PersonaDetail>(
      `/v1/agents/personas/${encodeURIComponent(slug)}`,
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    );
  }

  deletePersona(slug: string, cabinet?: string): Promise<AgentOkResponse> {
    const qs = new URLSearchParams();
    if (cabinet) qs.set("cabinet", cabinet);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<AgentOkResponse>(
      `/v1/agents/personas/${encodeURIComponent(slug)}${suffix}`,
      { method: "DELETE" },
    );
  }

  createConversation(
    payload: CreateConversationRequest,
  ): Promise<ConversationDetail> {
    return this.request<ConversationDetail>("/v1/agents/conversations", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  getConversation(id: string, cabinet?: string): Promise<ConversationDetail> {
    const qs = new URLSearchParams();
    if (cabinet) qs.set("cabinet", cabinet);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<ConversationDetail>(
      `/v1/agents/conversations/${encodeURIComponent(id)}${suffix}`,
    );
  }

  updateConversation(
    id: string,
    payload: UpdateConversationRequest,
  ): Promise<ConversationDetail> {
    return this.request<ConversationDetail>(
      `/v1/agents/conversations/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(payload),
      },
    );
  }

  appendConversationTurn(
    id: string,
    payload: AppendTurnRequest,
  ): Promise<ConversationTurn> {
    return this.request<ConversationTurn>(
      `/v1/agents/conversations/${encodeURIComponent(id)}/turns`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  }

  deleteConversation(id: string, cabinet?: string): Promise<AgentOkResponse> {
    const qs = new URLSearchParams();
    if (cabinet) qs.set("cabinet", cabinet);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request<AgentOkResponse>(
      `/v1/agents/conversations/${encodeURIComponent(id)}${suffix}`,
      { method: "DELETE" },
    );
  }

  listAgentProviders(): Promise<ProviderInfo[]> {
    return this.request<ProviderInfo[]>("/v1/agents/providers");
  }

  listAgentRuns(): Promise<AgentRunInfo[]> {
    return this.request<AgentRunInfo[]>("/v1/agents/runs");
  }

  startAgentRun(payload: StartAgentRunRequest): Promise<AgentRunInfo> {
    return this.request<AgentRunInfo>("/v1/agents/runs", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  getAgentRun(id: string): Promise<AgentRunInfo> {
    return this.request<AgentRunInfo>(
      `/v1/agents/runs/${encodeURIComponent(id)}`,
    );
  }

  cancelAgentRun(id: string): Promise<AgentRunInfo> {
    return this.request<AgentRunInfo>(
      `/v1/agents/runs/${encodeURIComponent(id)}/cancel`,
      { method: "POST" },
    );
  }

  documentsStatus(): Promise<DocumentSidecarStatus> {
    return this.request<DocumentSidecarStatus>("/v1/documents/status");
  }

  runOcr(payload: OcrRequest): Promise<OcrResponse> {
    return this.request<OcrResponse>("/v1/documents/ocr", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  runXlsxSidecar(payload: XlsxSidecarRequest): Promise<XlsxSidecarResponse> {
    return this.request<XlsxSidecarResponse>("/v1/documents/xlsx", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  browserHostStatus(): Promise<ChromiumHostStatus> {
    return this.request<ChromiumHostStatus>("/v1/browser/host/status");
  }

  launchBrowserHost(
    payload: LaunchChromiumRequest = {},
  ): Promise<ChromiumHostStatus> {
    return this.request<ChromiumHostStatus>("/v1/browser/host/launch", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  listBrowserTabs(): Promise<BrowserTabsResponse> {
    return this.request<BrowserTabsResponse>("/v1/browser/tabs");
  }

  openBrowserTab(payload: OpenTabRequest): Promise<BrowserTabResponse> {
    return this.request<BrowserTabResponse>("/v1/browser/tabs", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  activateBrowserTab(id: string): Promise<BrowserTabResponse> {
    return this.request<BrowserTabResponse>(
      `/v1/browser/tabs/${encodeURIComponent(id)}/activate`,
      { method: "POST" },
    );
  }

  closeBrowserTab(id: string): Promise<BrowserOkResponse> {
    return this.request<BrowserOkResponse>(
      `/v1/browser/tabs/${encodeURIComponent(id)}/close`,
      { method: "POST" },
    );
  }

  navigateBrowserTab(
    id: string,
    payload: NavigateTabRequest,
  ): Promise<BrowserTabResponse> {
    return this.request<BrowserTabResponse>(
      `/v1/browser/tabs/${encodeURIComponent(id)}/navigate`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  }

  extractBrowserTab(id: string): Promise<ExtractedTabContent> {
    return this.request<ExtractedTabContent>(
      `/v1/browser/tabs/${encodeURIComponent(id)}/extract`,
    );
  }

  listBrowserExtensions(): Promise<BrowserExtensionsResponse> {
    return this.request<BrowserExtensionsResponse>("/v1/browser/extensions");
  }

  installBrowserExtension(idOrUrl: string): Promise<BrowserExtensionResponse> {
    return this.request<BrowserExtensionResponse>("/v1/browser/extensions", {
      method: "POST",
      body: JSON.stringify({ idOrUrl }),
    });
  }

  loadUnpackedBrowserExtension(path: string): Promise<BrowserExtensionResponse> {
    return this.request<BrowserExtensionResponse>(
      "/v1/browser/extensions/unpacked",
      {
        method: "POST",
        body: JSON.stringify({ path }),
      },
    );
  }

  uninstallBrowserExtension(id: string): Promise<BrowserOkResponse> {
    return this.request<BrowserOkResponse>(
      `/v1/browser/extensions/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }

  enableBrowserExtension(id: string): Promise<BrowserExtensionResponse> {
    return this.request<BrowserExtensionResponse>(
      `/v1/browser/extensions/${encodeURIComponent(id)}/enable`,
      { method: "POST" },
    );
  }

  disableBrowserExtension(id: string): Promise<BrowserExtensionResponse> {
    return this.request<BrowserExtensionResponse>(
      `/v1/browser/extensions/${encodeURIComponent(id)}/disable`,
      { method: "POST" },
    );
  }

  reloadBrowserExtension(id: string): Promise<BrowserExtensionResponse> {
    return this.request<BrowserExtensionResponse>(
      `/v1/browser/extensions/${encodeURIComponent(id)}/reload`,
      { method: "POST" },
    );
  }

  pinBrowserExtension(
    id: string,
    pinned: boolean,
  ): Promise<BrowserExtensionResponse> {
    return this.request<BrowserExtensionResponse>(
      `/v1/browser/extensions/${encodeURIComponent(id)}/${pinned ? "pin" : "unpin"}`,
      { method: "POST" },
    );
  }

  browserAutomationStatus(): Promise<BrowserAutomationStatus> {
    return this.request<BrowserAutomationStatus>("/v1/browser/automation/status");
  }

  updateBrowserAutomationSettings(
    payload: UpdateBrowserAutomationSettingsRequest,
  ): Promise<UpdateBrowserAutomationSettingsResponse> {
    return this.request<UpdateBrowserAutomationSettingsResponse>(
      "/v1/browser/automation/settings",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  }

  listBrowserAutomationTools(): Promise<BrowserAutomationToolsResponse> {
    return this.request<BrowserAutomationToolsResponse>(
      "/v1/browser/automation/tools",
    );
  }

  registerBrowserAutomationContext(
    payload: BrowserRunContextRequest,
  ): Promise<BrowserOkResponse> {
    return this.request<BrowserOkResponse>("/v1/browser/automation/context", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  callBrowserAutomationTool(
    payload: BrowserAutomationCallRequest,
  ): Promise<BrowserToolResult> {
    return this.request<BrowserToolResult>("/v1/browser/automation/call", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  releaseBrowserAutomationRun(runId: string): Promise<BrowserOkResponse> {
    return this.request<BrowserOkResponse>("/v1/browser/automation/release", {
      method: "POST",
      body: JSON.stringify({ runId }),
    });
  }

  // ===== Cabinet AI Manager (`/v1/ai/*`) =====

  aiOverview(): Promise<import("./generated/types").AiManagerOverview> {
    return this.request("/v1/ai/overview");
  }

  aiCatalog(refresh = false): Promise<import("./generated/types").CatalogResponse> {
    return this.request(`/v1/ai/catalog${refresh ? "?refresh=1" : ""}`);
  }

  aiHardwareFit(
    profileId = "local",
    contextLength = 16384,
  ): Promise<import("./generated/types").HardwareFitResponse> {
    const qs = new URLSearchParams({
      profileId,
      contextLength: String(contextLength),
    });
    return this.request(`/v1/ai/hardware/fit?${qs.toString()}`);
  }

  aiSecurityPosture(): Promise<import("./generated/types").SecurityPostureSummary> {
    return this.request("/v1/ai/security/posture");
  }

  aiUsageSummary(
    range: "today" | "month" | "all" = "month",
  ): Promise<import("./generated/types").UsageSummaryResponse> {
    return this.request(`/v1/ai/usage/summary?range=${encodeURIComponent(range)}`);
  }

  aiRecommend(
    payload: import("./generated/types").ModelRecommendationRequest,
  ): Promise<import("./generated/types").ModelRecommendationResponse> {
    return this.request("/v1/ai/recommend", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  /**
   * Open an authenticated SSE response stream against `/v1/events`.
   */
  openEventsStream(channel = "*", signal?: AbortSignal): Promise<Response> {
    const qs = new URLSearchParams({ channel });
    const headers = new Headers({ Accept: "text/event-stream" });
    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    return fetch(`${this.baseUrl}/v1/events?${qs.toString()}`, {
      headers,
      cache: "no-store",
      signal,
    });
  }
}
