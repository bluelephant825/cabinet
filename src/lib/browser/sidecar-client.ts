"use client";

import type {
  AgentApprovalRequest,
  AgentHumanInputResponse,
  AgentResumeResponse,
  AgentRunsResponse,
  AgentTabControlInfo,
  AgentTakeoverResponse,
  BrowserAutomationSettings,
  BrowserAutomationStatus,
} from "./automation-types";
import type {
  CreateSessionSnapshotInput,
  ResearchSessionSettings,
  ResearchSessionSnapshot,
  SessionSnapshotPreview,
} from "./session-snapshots";
import { extractOriginalUrlFromReaderUrl } from "./reader-mode";
import type { ReaderStylePayload } from "./reader-appearance";

/**
 * Client-side helpers for the Cabinet Browser sidecar, via the
 * /api/browser/[...op] proxy. Live updates arrive on the daemon "browser"
 * channel (useDaemonChannel) as browser:status / browser:download /
 * browser:tab / browser:extension events.
 */

export type SidecarStatusName =
  | "missing"
  | "downloading"
  | "stopped"
  | "starting"
  | "running"
  | "error";

export type SidecarStatus = {
  status: SidecarStatusName;
  available: boolean;
  /** Loopback client + not in error state — the sidecar may be used for
   * external URLs even before it is running (mutations launch it lazily). */
  eligible: boolean;
  version: string;
  executablePath: string | null;
  /** Running Chromium pid / macOS bundle id, used by the Electron shell's
   *  visibility IPC (daemon-issued Apple Events get dropped by TCC). */
  pid?: number | null;
  bundleId?: string | null;
  /** True when the fork hosts the shell UI in its own window (in-window tab
   *  layout; no floating-window bounds sync). */
  hostMode?: boolean;
  error?: string;
  download?: { downloadedBytes: number; totalBytes: number };
};

export type SidecarTab = {
  id: string;
  targetId: string;
  url: string;
  title: string;
  active: boolean;
  private?: boolean;
  incognito?: boolean;
  agentOwned?: boolean;
  agentControl?: AgentTabControlInfo;
};

export type TabNavigationEntry = {
  id: number;
  url: string;
  title: string;
};

export type TabNavigationHistory = {
  currentIndex: number;
  canGoBack: boolean;
  canGoForward: boolean;
  entries: TabNavigationEntry[];
};

export type ExtractedTabContent = {
  url: string;
  title: string;
  text: string;
  selection?: string;
  metaDescription?: string;
  html?: string;
};

export type BrowserHistoryRecord = {
  id: number;
  url: string;
  title: string;
  faviconUrl?: string;
  roomPath: string;
  visitCount: number;
  firstVisitedAt: string;
  lastVisitedAt: string;
};

export type BrowserFavoriteItem = {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  tabId?: string;
  targetId?: string;
  [key: string]: unknown;
};

export type BrowserFolderTabItem = {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  tabId?: string;
  targetId?: string;
  private?: boolean;
  incognito?: boolean;
  agentOwned?: boolean;
  [key: string]: unknown;
};

export type BrowserTabFolder = {
  id: string;
  name: string;
  collapsed: boolean;
  color?: string;
  items: BrowserFolderTabItem[];
  [key: string]: unknown;
};

export type BrowserRoomOpenTab = {
  id?: string;
  tabId?: string;
  targetId?: string;
  url: string;
  title: string;
  faviconUrl?: string;
  private?: boolean;
  incognito?: boolean;
  agentOwned?: boolean;
  [key: string]: unknown;
};

export type BrowserWorkspace = {
  version: 1;
  generation?: number;
  favorites: BrowserFavoriteItem[];
  folders: BrowserTabFolder[];
  openTabs: BrowserRoomOpenTab[];
  lastActiveUrl: string | null;
  lastActiveItemId?: string | null;
  windowId?: string;
  corrupted?: boolean;
  recoveryAvailable?: boolean;
  error?: string;
  [key: string]: unknown;
};

export type SaveBrowserWorkspaceResult = {
  ok: boolean;
  status: number;
  conflict?: boolean;
  corrupted?: boolean;
  generation?: number;
  currentGeneration?: number;
  workspace?: BrowserWorkspace;
  error?: string;
};

export type SidecarExtension = {
  id: string;
  name: string;
  version: string;
  path: string;
  description: string;
  iconDataUrl: string | null;
  popupHtml: string | null;
  optionsPage: string | null;
  contentScriptMatches: string[];
  enabled: boolean;
  pinned: boolean;
  runtimeId: string | null;
  /** True for folders loaded via "Load unpacked" — `path` is the user's own
   *  directory, kept in place (never copied or deleted by uninstall). */
  unpacked?: boolean;
};

export type SidecarWindowBounds = {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  visible?: boolean;
};

const JSON_HEADERS = { "content-type": "application/json" };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/browser/${path}`, init);
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {}
    throw new Error(message);
  }
  return (await res.json()) as T;
}

const post = <T>(path: string, body?: unknown) =>
  api<T>(path, {
    method: "POST",
    headers: body === undefined ? undefined : JSON_HEADERS,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

export const getStatus = () => api<SidecarStatus>("status");
export const launch = () => post<{ ok: boolean; status: SidecarStatusName }>("launch");
export const shutdown = () => post<{ ok: boolean; status: SidecarStatusName }>("shutdown");
export const relaunchBrowser = () => post<{ ok: boolean; status: SidecarStatusName }>("relaunch");
export const downloadBrowser = () => post<{ ok: boolean; status: SidecarStatusName }>("download");
export const getBrowserAutomationStatus = () => api<BrowserAutomationStatus>("automation/status");
export const updateBrowserAutomationSettings = (settings: Partial<BrowserAutomationSettings>) =>
  post<{ settings: BrowserAutomationSettings; status: BrowserAutomationStatus }>("automation/settings", settings);

export const fetchAutomationRuns = () => api<AgentRunsResponse>("automation/runs");
export const takeoverAutomationRun = (runId: string, reason?: string) =>
  post<AgentTakeoverResponse>(
    `automation/runs/${encodeURIComponent(runId)}/takeover`,
    reason ? { reason } : {},
  );
export const stopAutomationRun = (runId: string, reason?: string) =>
  post<AgentTakeoverResponse>(
    `automation/runs/${encodeURIComponent(runId)}/stop`,
    reason ? { reason } : {},
  );
export const resumeAutomationRun = (
  runId: string,
  payload?: {
    expectedTargetId?: string;
    expectedOrigin?: string;
    allowedOrigins?: string[];
  },
) =>
  post<AgentResumeResponse>(
    `automation/runs/${encodeURIComponent(runId)}/resume`,
    payload ?? {},
  );
export const notifyHumanInputOnTarget = (targetId: string, kind?: string) =>
  post<AgentHumanInputResponse>(
    `automation/targets/${encodeURIComponent(targetId)}/human-input`,
    kind ? { kind } : {},
  );
export const decideAutomationApproval = (
  requestId: string,
  approve: boolean,
  reason?: string,
) =>
  post<AgentApprovalRequest>(
    `automation/approvals/${encodeURIComponent(requestId)}/decide`,
    reason ? { approve, reason } : { approve },
  );

export const listTabs = async () => (await api<{ tabs: SidecarTab[] }>("tabs")).tabs;
export const openTab = async (url: string, room?: string) =>
  (await post<{ tab: SidecarTab }>("tabs", room ? { url, room } : { url })).tab;
export const activateTab = (id: string) =>
  post<{ tab: SidecarTab }>(`tabs/${encodeURIComponent(id)}/activate`);
export const closeTab = (id: string) =>
  post<{ ok: boolean }>(`tabs/${encodeURIComponent(id)}/close`);
export const navigateTab = (id: string, url: string, room?: string) =>
  post<{ tab: SidecarTab }>(
    `tabs/${encodeURIComponent(id)}/navigate`,
    room ? { url, room } : { url },
  );
export const backTab = (id: string) =>
  post<{ ok: boolean; skipped?: boolean; history?: TabNavigationHistory }>(
    `tabs/${encodeURIComponent(id)}/back`,
  );
export const forwardTab = (id: string) =>
  post<{ ok: boolean; skipped?: boolean; history?: TabNavigationHistory }>(
    `tabs/${encodeURIComponent(id)}/forward`,
  );
export const getTabHistory = (id: string) =>
  api<TabNavigationHistory>(`tabs/${encodeURIComponent(id)}/history`);
export const navigateTabHistoryEntry = (id: string, entryId: number) =>
  post<{ ok: boolean; history?: TabNavigationHistory }>(
    `tabs/${encodeURIComponent(id)}/history`,
    { entryId },
  );
export const extractTab = (id: string) =>
  api<ExtractedTabContent>(`tabs/${encodeURIComponent(id)}/extract`);
export const reloadTab = (id: string) =>
  post<{ ok: boolean }>(`tabs/${encodeURIComponent(id)}/reload`);

export async function fetchBrowserWorkspace(room?: string): Promise<BrowserWorkspace> {
  const qs = room ? `?room=${encodeURIComponent(room)}` : "";
  const res = await fetch(`/api/browser/workspace${qs}`, { cache: "no-store" });
  if (!res.ok) {
    return { version: 1, favorites: [], folders: [], openTabs: [], lastActiveUrl: null };
  }
  return (await res.json()) as BrowserWorkspace;
}

function omitTransientTabFields<T extends { tabId?: string; targetId?: string }>(item: T): T {
  const { tabId: _omittedTab, targetId: _omittedTarget, ...rest } = item;
  void _omittedTab;
  void _omittedTarget;
  return rest as T;
}

function isDurableHttpItem(item: {
  url?: unknown;
  private?: unknown;
  incognito?: unknown;
  agentOwned?: unknown;
}): boolean {
  if (item.private === true || item.incognito === true || item.agentOwned === true) {
    return false;
  }
  if (typeof item.url !== "string") return false;
  return /^https?:\/\//i.test(item.url.trim());
}

/**
 * Strip ephemeral CDP `tabId` / `targetId` fields and transient control flags
 * before writing a room `browser-workspace.json` snapshot to disk so durable
 * state never persists transient process identifiers, private tabs, or agent grants.
 * Preserves unknown additive fields, item order, and legitimate duplicate URLs.
 */
export function stripTransientTabIds(workspace: BrowserWorkspace): BrowserWorkspace {
  const {
    corrupted: _c,
    recoveryAvailable: _r,
    error: _e,
    expectedGeneration: _eg,
    room: _room,
    ...restWorkspace
  } = workspace as BrowserWorkspace & { expectedGeneration?: unknown; room?: unknown };
  void _c;
  void _r;
  void _e;
  void _eg;
  void _room;
  return {
    ...restWorkspace,
    favorites: (workspace.favorites ?? []).map(omitTransientTabFields),
    folders: (workspace.folders ?? []).map((folder) => ({
      ...folder,
      items: (folder.items ?? []).filter(isDurableHttpItem).map(omitTransientTabFields),
    })),
    openTabs: (workspace.openTabs ?? []).filter(isDurableHttpItem).map(omitTransientTabFields),
  };
}

export async function saveBrowserWorkspaceWithResult(
  workspace: BrowserWorkspace,
  room?: string,
  opts?: { keepalive?: boolean; expectedGeneration?: number; recover?: boolean },
): Promise<SaveBrowserWorkspaceResult> {
  const sanitized = stripTransientTabIds(workspace);
  const params = new URLSearchParams();
  if (room) params.set("room", room);
  if (opts?.recover) params.set("recover", "1");
  if (typeof opts?.expectedGeneration === "number") {
    params.set("expectedGeneration", String(opts.expectedGeneration));
  }
  const qs = params.toString();
  const payload = {
    ...sanitized,
    ...(room ? { room } : {}),
    ...(typeof opts?.expectedGeneration === "number"
      ? { expectedGeneration: opts.expectedGeneration }
      : {}),
  };
  const res = await fetch(`/api/browser/workspace${qs ? `?${qs}` : ""}`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
    ...(opts?.keepalive ? { keepalive: true } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as {
    workspace?: BrowserWorkspace;
    generation?: number;
    currentGeneration?: number;
    code?: string;
    corrupted?: boolean;
    error?: string;
  };
  if (res.status === 409) {
    const corrupted = data.code === "corrupted_workspace" || data.corrupted === true;
    return {
      ok: false,
      status: 409,
      conflict: !corrupted,
      corrupted,
      currentGeneration:
        typeof data.currentGeneration === "number" ? data.currentGeneration : undefined,
      workspace: data.workspace,
      error: data.error,
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: data.error ?? `Request failed (${res.status})`,
    };
  }
  return {
    ok: true,
    status: res.status,
    generation:
      typeof data.generation === "number"
        ? data.generation
        : typeof data.workspace?.generation === "number"
          ? data.workspace.generation
          : undefined,
    workspace: data.workspace ?? sanitized,
  };
}

export async function saveBrowserWorkspace(
  workspace: BrowserWorkspace,
  room?: string,
  opts?: { keepalive?: boolean; expectedGeneration?: number; recover?: boolean },
): Promise<BrowserWorkspace> {
  const result = await saveBrowserWorkspaceWithResult(workspace, room, opts);
  return result.workspace ?? stripTransientTabIds(workspace);
}

export async function fetchBrowserHistory(opts?: {
  q?: string;
  room?: string;
  limit?: number;
}): Promise<BrowserHistoryRecord[]> {
  const params = new URLSearchParams();
  if (opts?.q) params.set("q", opts.q);
  if (opts?.room) params.set("room", opts.room);
  if (opts?.limit) params.set("limit", String(opts.limit));
  const qs = params.toString();
  const res = await fetch(`/api/browser/history${qs ? `?${qs}` : ""}`, { cache: "no-store" });
  if (!res.ok) return [];
  const data = (await res.json()) as { entries?: BrowserHistoryRecord[] };
  return data.entries ?? [];
}

export async function recordBrowserHistory(payload: {
  url: string;
  title?: string;
  room?: string;
}): Promise<void> {
  if (!/^https?:\/\//i.test(payload.url)) return;
  await fetch("/api/browser/history", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  }).catch(() => {});
}

export async function deleteBrowserHistory(opts?: { url?: string; id?: number }): Promise<void> {
  const params = new URLSearchParams();
  if (opts?.url) params.set("url", opts.url);
  if (typeof opts?.id === "number") params.set("id", String(opts.id));
  const qs = params.toString();
  await fetch(`/api/browser/history${qs ? `?${qs}` : ""}`, { method: "DELETE" }).catch(() => {});
}

export const getResearchSessionSettings = () =>
  api<ResearchSessionSettings>("sessions/settings");

export const updateResearchSessionSettings = (patch: Partial<ResearchSessionSettings>) =>
  post<ResearchSessionSettings>("sessions/settings", patch);

export type ListResearchSessionsResponse = {
  snapshots: ResearchSessionSnapshot[];
  corrupted?: boolean;
  recoveryAvailable?: boolean;
  error?: string;
};

export async function listResearchSessionSnapshots(
  room?: string,
): Promise<ListResearchSessionsResponse> {
  const qs = room ? `?room=${encodeURIComponent(room)}` : "";
  const res = await fetch(`/api/browser/sessions${qs}`, { cache: "no-store" });
  if (!res.ok) return { snapshots: [] };
  return (await res.json()) as ListResearchSessionsResponse;
}

export async function saveResearchSessionSnapshot(
  input: CreateSessionSnapshotInput,
  room?: string,
  opts?: { recover?: boolean },
): Promise<{
  ok: boolean;
  status: number;
  snapshot?: ResearchSessionSnapshot;
  snapshots?: ResearchSessionSnapshot[];
  excludedCount?: number;
  corrupted?: boolean;
  code?: string;
  error?: string;
}> {
  const params = new URLSearchParams();
  if (room) params.set("room", room);
  if (opts?.recover) params.set("recover", "1");
  const qs = params.toString();
  const res = await fetch(`/api/browser/sessions${qs ? `?${qs}` : ""}`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...input, ...(room ? { room } : {}) }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    snapshot?: ResearchSessionSnapshot;
    snapshots?: ResearchSessionSnapshot[];
    excludedCount?: number;
    corrupted?: boolean;
    code?: string;
    error?: string;
  };
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      corrupted: data.corrupted === true || data.code === "corrupted_sessions",
      code: data.code,
      error: data.error ?? `Request failed (${res.status})`,
    };
  }
  return {
    ok: true,
    status: res.status,
    snapshot: data.snapshot,
    snapshots: data.snapshots,
    excludedCount: data.excludedCount,
  };
}

export const previewResearchSessionSnapshot = (
  snapshotId: string,
  opts?: { room?: string; openUrls?: string[] },
) => {
  const qs = opts?.room ? `?room=${encodeURIComponent(opts.room)}` : "";
  return post<SessionSnapshotPreview>(
    `sessions/${encodeURIComponent(snapshotId)}/preview${qs}`,
    {
      openUrls: opts?.openUrls ?? [],
      ...(opts?.room ? { room: opts.room } : {}),
    },
  );
};

export async function deleteResearchSessionSnapshot(
  snapshotId: string,
  room?: string,
): Promise<{ ok: boolean; snapshots?: ResearchSessionSnapshot[]; error?: string }> {
  const qs = room ? `?room=${encodeURIComponent(room)}` : "";
  const res = await fetch(`/api/browser/sessions/${encodeURIComponent(snapshotId)}${qs}`, {
    method: "DELETE",
  });
  const data = (await res.json().catch(() => ({}))) as {
    snapshots?: ResearchSessionSnapshot[];
    error?: string;
  };
  return res.ok ? { ok: true, snapshots: data.snapshots } : { ok: false, error: data.error };
}

export async function clearResearchSessionSnapshots(
  room?: string,
  opts?: { all?: boolean; recover?: boolean },
): Promise<{ ok: boolean; snapshots?: ResearchSessionSnapshot[]; error?: string }> {
  const params = new URLSearchParams();
  if (room) params.set("room", room);
  if (opts?.recover) params.set("recover", "1");
  else if (opts?.all !== false) params.set("all", "1");
  const res = await fetch(`/api/browser/sessions?${params.toString()}`, { method: "DELETE" });
  const data = (await res.json().catch(() => ({}))) as {
    snapshots?: ResearchSessionSnapshot[];
    error?: string;
  };
  return res.ok ? { ok: true, snapshots: data.snapshots } : { ok: false, error: data.error };
}

export function faviconUrlFor(rawUrl: string): string | null {
  try {
    const effective = extractOriginalUrlFromReaderUrl(rawUrl) ?? rawUrl;
    const parsed = new URL(effective);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.origin}/favicon.ico`;
  } catch {
    return null;
  }
}

export function displayDomainFor(rawUrl: string): string {
  try {
    const effective = extractOriginalUrlFromReaderUrl(rawUrl) ?? rawUrl;
    const parsed = new URL(effective);
    return parsed.hostname.replace(/^www\./i, "") || effective;
  } catch {
    return rawUrl;
  }
}
/** Ask the daemon to scale the tab's page to fit the viewport when its
 * content is wider (or clear such an override once it fits again). */
export const fitWidthTab = (id: string, viewport?: { width: number; height: number }) =>
  post<{ ok: boolean; applied: boolean }>(
    `tabs/${encodeURIComponent(id)}/fit-width`,
    viewport ? { viewport } : undefined,
  );

export const setWindowBounds = (bounds: SidecarWindowBounds) =>
  post<{ ok: boolean }>("window/bounds", bounds);
export const focusWindow = () => post<{ ok: boolean }>("window/focus");

export const listLocalFonts = async (): Promise<string[]> => {
  try {
    const res = await api<{ families?: string[] }>("fonts");
    return Array.isArray(res.families) ? res.families : [];
  } catch {
    return [];
  }
};

export const applyReaderStyle = (style: ReaderStylePayload) =>
  post<{ ok: boolean; appliedTabs?: number }>("reader-style", style);

export const listExtensions = async () =>
  (await api<{ extensions: SidecarExtension[] }>("extensions")).extensions;
export const installExtension = async (idOrUrl: string) =>
  (await post<{ extension: SidecarExtension }>("extensions", { idOrUrl })).extension;
export const loadUnpackedExtension = async (dirPath: string) =>
  (await post<{ extension: SidecarExtension }>("extensions/unpacked", { path: dirPath })).extension;
export const uninstallExtension = (id: string) =>
  api<{ ok: boolean }>(`extensions/${encodeURIComponent(id)}`, { method: "DELETE" });
export const enableExtension = async (id: string) =>
  (await post<{ extension: SidecarExtension }>(`extensions/${encodeURIComponent(id)}/enable`)).extension;
export const disableExtension = async (id: string) =>
  (await post<{ extension: SidecarExtension }>(`extensions/${encodeURIComponent(id)}/disable`)).extension;
export const reloadExtension = async (id: string) =>
  (await post<{ extension: SidecarExtension }>(`extensions/${encodeURIComponent(id)}/reload`)).extension;
export const pinExtension = async (id: string, pinned: boolean) =>
  (await post<{ extension: SidecarExtension }>(
    `extensions/${encodeURIComponent(id)}/${pinned ? "pin" : "unpin"}`,
  )).extension;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

/**
 * Should this URL be handed to the Chromium sidecar? External http(s) pages
 * and chrome-extension:// pages go there; same-origin/loopback content
 * (/api/assets, the three.js editor) plus data:/about:/file:/relative URLs
 * stay on the WebContentsView/iframe path.
 */
export function isSidecarUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const value = raw.trim();
  if (value.startsWith("chrome-extension://")) return true;
  const effective = extractOriginalUrlFromReaderUrl(value) ?? value;
  try {
    const parsed = new URL(effective);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host)) return false;
    if (
      typeof window !== "undefined" &&
      host === window.location.hostname.toLowerCase()
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
