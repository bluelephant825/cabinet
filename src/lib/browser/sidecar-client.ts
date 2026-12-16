"use client";

import type { BrowserAutomationSettings, BrowserAutomationStatus } from "./automation-types";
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
};

export type BrowserFolderTabItem = {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  tabId?: string;
};

export type BrowserTabFolder = {
  id: string;
  name: string;
  collapsed: boolean;
  color?: string;
  items: BrowserFolderTabItem[];
};

export type BrowserRoomOpenTab = {
  tabId?: string;
  url: string;
  title: string;
  faviconUrl?: string;
};

export type BrowserWorkspace = {
  version: 1;
  favorites: BrowserFavoriteItem[];
  folders: BrowserTabFolder[];
  openTabs: BrowserRoomOpenTab[];
  lastActiveUrl: string | null;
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

function omitTabId<T extends { tabId?: string }>(item: T): Omit<T, "tabId"> {
  const { tabId: _omitted, ...rest } = item;
  void _omitted;
  return rest;
}

/**
 * Strip ephemeral CDP `tabId` / `targetId` fields before writing a room
 * `browser-workspace.json` snapshot to disk so durable state never persists
 * transient process target identifiers.
 */
export function stripTransientTabIds(workspace: BrowserWorkspace): BrowserWorkspace {
  return {
    ...workspace,
    favorites: (workspace.favorites ?? []).map(omitTabId),
    folders: (workspace.folders ?? []).map((folder) => ({
      ...folder,
      items: (folder.items ?? []).map(omitTabId),
    })),
    openTabs: (workspace.openTabs ?? []).map(omitTabId),
  };
}

export async function saveBrowserWorkspace(
  workspace: BrowserWorkspace,
  room?: string,
  opts?: { keepalive?: boolean },
): Promise<BrowserWorkspace> {
  const sanitized = stripTransientTabIds(workspace);
  const qs = room ? `?room=${encodeURIComponent(room)}` : "";
  const res = await fetch(`/api/browser/workspace${qs}`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(room ? { ...sanitized, room } : sanitized),
    ...(opts?.keepalive ? { keepalive: true } : {}),
  });
  if (!res.ok) return sanitized;
  const data = (await res.json()) as { workspace?: BrowserWorkspace };
  return data.workspace ?? sanitized;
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
