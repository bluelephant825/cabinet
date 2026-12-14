"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Blocks,
  Bookmark,
  BookMarked,
  ChevronLeft,
  Pencil,
  ChevronRight,
  Clock,
  ExternalLink,
  Folder,
  Icon,
  Loader2,
  PackagePlus,
  Pin,
  PinOff,
  Plus,
  Puzzle,
  RefreshCw,
  Sparkles,
  Tags,
  Trash2,
} from "lucide-react";
import type { IconNode } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Header } from "@/components/layout/header";
import { useAppStore } from "@/stores/app-store";
import { useLocale } from "@/i18n/use-locale";
import { useTreeStore } from "@/stores/tree-store";
import { useBrowserStore } from "@/stores/browser-store";
import { findBookmarkByUrl } from "@/lib/browser/bookmarks-types";
import { openExternalUrl } from "@/lib/runtime/open-url";
import { useDaemonChannel } from "@/hooks/use-daemon-channel";
import {
  activateTab as activateSidecarTabRequest,
  backTab as backSidecarTab,
  displayDomainFor,
  fetchBrowserHistory,
  fitWidthTab as fitWidthSidecarTab,
  focusWindow as focusSidecarWindow,
  forwardTab as forwardSidecarTab,
  getStatus as getSidecarStatus,
  getTabHistory as getSidecarTabHistory,
  isSidecarUrl,
  listTabs as listSidecarTabs,
  navigateTab as navigateSidecarTab,
  navigateTabHistoryEntry,
  openTab as openSidecarTab,
  recordBrowserHistory,
  reloadTab as reloadSidecarTab,
  setWindowBounds as setSidecarWindowBounds,
  type BrowserHistoryRecord,
  type SidecarExtension,
  type SidecarStatus,
  type SidecarTab,
} from "@/lib/browser/sidecar-client";
import {
  getHost,
  type HostContentBounds,
  type HostExclusion,
} from "@/lib/host";

type ThreeJsEditorWindow = Window & {
  __lastImportedFile?: string;
  editor?: {
    clear?: () => void;
    loader?: {
      loadFiles?: (files: File[]) => void;
    };
  };
};

type BrowserSessionState = {
  history: string[];
  index: number;
  url: string | null;
};

type BookmarkUrlNode = {
  id: string;
  name: string;
  type: "url";
  url: string;
  date_added: string;
  date_last_used: string;
  tags: string[];
};

type BookmarkFolderNode = {
  id: string;
  name: string;
  type: "folder";
  date_added: string;
  date_modified: string;
  children: BookmarkNode[];
};

type BookmarkNode = BookmarkUrlNode | BookmarkFolderNode;

type BookmarkFile = {
  checksum: string;
  roots: {
    bookmark_bar: BookmarkFolderNode;
    other: BookmarkFolderNode;
  };
  version: 1;
};

type BookmarkFolderOption = {
  id: string;
  label: string;
};

const BROWSER_SESSION_STORAGE_KEY = "cabinet.browser.session";

function normalizeBookmarkNodes(nodes: BookmarkNode[]): BookmarkNode[] {
  return [...nodes].sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === "folder" ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function normalizeBookmarkUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "about:blank";
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed) || trimmed.startsWith("//")) return trimmed;
  return `https://${trimmed}`;
}

const TAG_CLOUD_DATA_URL_PREFIX = "data:text/html;cabinet-tag-cloud=1;charset=utf-8,";

// Chrome Web Store detail pages end with the extension's 32-char id; the
// daemon installer extracts it with the same regex, so matching here keeps
// the toolbar button visible exactly when an install would resolve.
const CHROME_WEB_STORE_ID_RE = /[a-p]{32}/;

function chromeWebStoreExtensionUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    if (host !== "chromewebstore.google.com" && host !== "chrome.google.com") {
      return null;
    }
    if (!parsed.pathname.includes("/detail/")) return null;
    return CHROME_WEB_STORE_ID_RE.test(parsed.pathname) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function isTagCloudDataUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  return value.startsWith(TAG_CLOUD_DATA_URL_PREFIX);
}

function normalizeEnteredUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    if (typeof window !== "undefined") {
      try {
        return new URL(trimmed, window.location.origin).toString();
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed) || trimmed.startsWith("//")) return trimmed;
  return `https://${trimmed}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

type TagBookmarkEntry = {
  name: string;
  url: string;
};

type TagCloudEntry = {
  key: string;
  label: string;
  bookmarks: TagBookmarkEntry[];
};

function collectBookmarkTagEntries(nodes: BookmarkNode[]): TagCloudEntry[] {
  const tagsMap = new Map<string, TagCloudEntry>();
  const walk = (items: BookmarkNode[]) => {
    for (const node of items) {
      if (node.type === "folder") {
        walk(node.children);
        continue;
      }
      const bookmarkName = node.name.trim() || node.url;
      const bookmarkUrl = node.url.trim();
      if (!bookmarkUrl) continue;
      for (const rawTag of node.tags) {
        const label = rawTag.trim();
        if (!label) continue;
        const key = label.toLocaleLowerCase();
        const existing = tagsMap.get(key);
        if (!existing) {
          tagsMap.set(key, {
            key,
            label,
            bookmarks: [{ name: bookmarkName, url: bookmarkUrl }],
          });
          continue;
        }
        const duplicate = existing.bookmarks.some((bookmark) => bookmark.url === bookmarkUrl && bookmark.name === bookmarkName);
        if (!duplicate) {
          existing.bookmarks.push({ name: bookmarkName, url: bookmarkUrl });
        }
      }
    }
  };
  walk(nodes);
  const entries = Array.from(tagsMap.values()).map((entry) => ({
    ...entry,
    bookmarks: [...entry.bookmarks].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
  }));
  return entries.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}

function buildTagCloudHtml(entries: TagCloudEntry[]): string {
  const tagAnchors = entries
    .map((entry) => `  <a class="tag" href="#" data-tag-key="${escapeHtml(entry.key)}">${escapeHtml(entry.label)}</a>`)
    .join("\n");
  const tagsPayload = JSON.stringify(
    entries.map((entry) => ({
      key: entry.key,
      label: entry.label,
      bookmarks: entry.bookmarks,
    }))
  ).replaceAll("</", "<\\/");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Bookmark Tags</title>
<style>
:root {
  --tag-bg-sat: 72%;
  --tag-bg-light: 68%;
  --tag-text: rgba(255,255,255,0.92);
  --tag-shadow:
    0 2px 6px rgba(72, 76, 160, 0.18),
    0 10px 18px rgba(72, 76, 160, 0.08);
  --tag-highlight:
    inset 0 1px 1px rgba(255,255,255,0.45),
    inset 0 -1px 1px rgba(255,255,255,0.08);
  --tag-blur: blur(10px);
  --cloud-bg: #efedf7;
}
body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  padding: 24px;
  background: var(--cloud-bg);
  box-sizing: border-box;
}
.tag-cloud {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  width: min(95%, 1200px);
  padding: 32px;
  border-radius: 28px;
  background:
    radial-gradient(
      circle at top left,
      rgba(248, 238, 255, 0.9),
      rgb(224, 216, 255)
    );
  font-family:
    Inter,
    SF Pro Display,
    system-ui,
    sans-serif;
}
.tag {
  --hue: 240;
  --sat-multiplier: 1;
  --lightness: var(--tag-bg-light);
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 10px 22px;
  border: 2px solid transparent;
  border-radius: 999px;
  color: var(--tag-text);
  text-decoration: none;
  white-space: nowrap;
  font-size: 0.95rem;
  font-weight: 500;
  letter-spacing: 0.01em;
  backdrop-filter: var(--tag-blur);
  background:
    linear-gradient(
      145deg,
      hsla(
        var(--hue),
        calc(var(--tag-bg-sat) * var(--sat-multiplier)),
        calc(var(--lightness) + 6%),
        0.92
      ),
      hsla(
        var(--hue),
        calc(var(--tag-bg-sat) * var(--sat-multiplier)),
        var(--lightness),
        0.95
      )
    );
  box-shadow:
    var(--tag-shadow),
    var(--tag-highlight);
  transition:
    transform 160ms ease,
    box-shadow 160ms ease,
    filter 160ms ease;
}
.tag::before {
  content: "";
  position: absolute;
  inset: 1px;
  border-radius: inherit;
  background:
    linear-gradient(
      to bottom,
      rgba(255,255,255,0.22),
      rgba(255,255,255,0.02)
    );
  pointer-events: none;
}
.tag:hover {
  transform: translateY(-2px);
  filter: saturate(1.08);
  box-shadow:
    0 6px 16px rgba(72, 76, 160, 0.22),
    0 14px 30px rgba(72, 76, 160, 0.14),
    var(--tag-highlight);
}
.tag:nth-child(8n + 1) { --hue: 225; }
.tag:nth-child(8n + 2) { --hue: 232; }
.tag:nth-child(8n + 3) { --hue: 238; }
.tag:nth-child(8n + 4) { --hue: 245; }
.tag:nth-child(8n + 5) { --hue: 252; }
.tag:nth-child(8n + 6) { --hue: 258; }
.tag:nth-child(8n + 7) { --hue: 235; }
.tag:nth-child(8n + 8) { --hue: 248; }
.tag:nth-child(3n) {
  --sat-multiplier: 0.92;
}
.tag:nth-child(5n) {
  --lightness: 72%;
}
.tag:nth-child(7n) {
  --lightness: 64%;
}
.tag[data-weight="high"] {
  font-weight: 600;
  padding-inline: 26px;
  --lightness: 60%;
}
.tag[data-weight="low"] {
  opacity: 0.72;
  --sat-multiplier: 0.72;
}
.tag.is-selected {
  border: 2px solid #6d28d9;
}
.tag-cloud.is-filtering {
  opacity: 0.55;
}
.tag-results {
  margin-top: 16px;
  width: min(95%, 1200px);
  padding: 20px;
  border-radius: 20px;
  background: rgba(255,255,255,0.7);
  backdrop-filter: blur(6px);
  font-family:
    Inter,
    SF Pro Display,
    system-ui,
    sans-serif;
}
.tag-results-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  font-size: 0.95rem;
  color: rgba(50, 54, 110, 0.95);
}
.tag-results-close {
  border: 0;
  border-radius: 999px;
  padding: 8px 14px;
  background: rgba(72, 76, 160, 0.12);
  color: rgba(36, 38, 93, 0.95);
  cursor: pointer;
}
.tag-results-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tag-result-link {
  color: rgba(48, 52, 128, 0.96);
  text-decoration: none;
  font-size: 0.92rem;
  padding: 8px 10px;
  border-radius: 10px;
  background: rgba(255,255,255,0.62);
}
.tag-result-link:hover {
  background: rgba(255,255,255,0.88);
}
.tag-results-empty {
  color: rgba(70, 74, 138, 0.7);
  font-size: 0.9rem;
}
</style>
</head>
<body>
<div class="tag-cloud" id="tagCloud">
${tagAnchors}
</div>
<div class="tag-results" id="tagResults" hidden>
  <div class="tag-results-header">
    <span id="tagResultsTitle"></span>
    <button type="button" id="tagResultsClose" class="tag-results-close">Close</button>
  </div>
  <div id="tagResultsBody" class="tag-results-body"></div>
</div>
<script id="tag-data" type="application/json">${tagsPayload}</script>
<script>
function stringToHue(str) {
  let hash = 0;

  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }

  return 220 + (Math.abs(hash) % 40);
}

const tagsData = (() => {
  const el = document.getElementById("tag-data");
  if (!el) return [];
  try {
    return JSON.parse(el.textContent || "[]");
  } catch {
    return [];
  }
})();

const tagCloud = document.getElementById("tagCloud");
const resultsPanel = document.getElementById("tagResults");
const resultsTitle = document.getElementById("tagResultsTitle");
const resultsBody = document.getElementById("tagResultsBody");
const resultsClose = document.getElementById("tagResultsClose");
let selectedTag = null;

document.querySelectorAll(".tag").forEach((element) => {
  const text = (element.textContent || "").trim();
  element.style.setProperty("--hue", String(stringToHue(text)));
  element.addEventListener("click", (event) => {
    event.preventDefault();
    if (selectedTag) {
      selectedTag.classList.remove("is-selected");
    }
    element.classList.add("is-selected");
    selectedTag = element;
    const tagKey = element.getAttribute("data-tag-key") || "";
    const match = tagsData.find((entry) => String(entry.key || "") === tagKey);
    if (!match) return;
    const bookmarks = Array.isArray(match.bookmarks) ? match.bookmarks : [];
    resultsTitle.textContent = String(match.label || "Tag") + " (" + String(bookmarks.length) + ")";
    resultsBody.innerHTML = "";
    if (bookmarks.length === 0) {
      const empty = document.createElement("div");
      empty.className = "tag-results-empty";
      empty.textContent = "No bookmarks";
      resultsBody.appendChild(empty);
    } else {
      bookmarks.forEach((bookmark) => {
        const link = document.createElement("a");
        link.className = "tag-result-link";
        link.href = String(bookmark.url || "about:blank");
        link.textContent = String(bookmark.name || bookmark.url || "Untitled");
        link.title = String(bookmark.url || "");
        resultsBody.appendChild(link);
      });
    }
    resultsPanel.hidden = false;
    tagCloud.classList.add("is-filtering");
  });
});

resultsClose.addEventListener("click", () => {
  resultsPanel.hidden = true;
  tagCloud.classList.remove("is-filtering");
  if (selectedTag) {
    selectedTag.classList.remove("is-selected");
    selectedTag = null;
  }
});
</script>
</body>
</html>`;
}

const folderBookmarkIconNode: IconNode = [
  ["path", { d: "M12 6v8l3-3 3 3V6", key: "v0froi" }],
  [
    "path",
    {
      d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z",
      key: "1wvlfi",
    },
  ],
];

function normalizeSessionUrl(value: string | null | undefined): string {
  const trimmed = (value || "about:blank").trim();
  return trimmed || "about:blank";
}

function toAddressBarValue(value: string | null | undefined): string {
  const normalized = normalizeSessionUrl(value);
  return isTagCloudDataUrl(normalized) ? "" : normalized;
}

function loadBrowserSessionState(): BrowserSessionState {
  if (typeof window === "undefined") {
    return { history: ["about:blank"], index: 0, url: "about:blank" };
  }
  try {
    const raw = window.sessionStorage.getItem(BROWSER_SESSION_STORAGE_KEY);
    if (!raw) {
      return { history: ["about:blank"], index: 0, url: "about:blank" };
    }
    const parsed = JSON.parse(raw) as {
      history?: unknown;
      index?: unknown;
      url?: unknown;
    };
    const history = Array.isArray(parsed.history)
      ? parsed.history.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      : [];
    const cleanedHistory = history.length > 0 ? history.map((entry) => normalizeSessionUrl(entry)) : ["about:blank"];
    const nextIndex =
      typeof parsed.index === "number" && Number.isFinite(parsed.index)
        ? Math.max(0, Math.min(cleanedHistory.length - 1, Math.floor(parsed.index)))
        : cleanedHistory.length - 1;
    const nextUrl =
      typeof parsed.url === "string" && parsed.url.trim().length > 0
        ? normalizeSessionUrl(parsed.url)
        : cleanedHistory[nextIndex] || "about:blank";
    return {
      history: cleanedHistory,
      index: nextIndex,
      url: nextUrl,
    };
  } catch {
    return { history: ["about:blank"], index: 0, url: "about:blank" };
  }
}

function persistBrowserSessionState(state: BrowserSessionState): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(BROWSER_SESSION_STORAGE_KEY, JSON.stringify(state));
  } catch {}
}

export function BrowserView() {
  const { t } = useLocale();
  const host = getHost();
  // The chromium fork hosts the app inside the browser window itself: real
  // tabs are positioned in-window via host.layout.
  const isChromiumHost = host.kind === "chromium";
  const url = useAppStore((s) => s.browseUrl);
  const setAppMode = useAppStore((s) => s.setAppMode);
  const navigationRequest = useAppStore((s) => s.browseNavigationRequest);
  const completeBrowseNavigation = useAppStore((s) => s.completeBrowseNavigation);
  const syncBrowseUrl = useAppStore((s) => s.syncBrowseUrl);
  const restoreSidecarSessionRef = useRef(!navigationRequest);
  const selectedPath = useTreeStore((s) => s.selectedPath);
  const openTaskPanelCompose = useAppStore((s) => s.openTaskPanelCompose);
  const activeRoom = useBrowserStore((s) => s.activeRoom);
  const storeBookmarks = useBrowserStore((s) => s.bookmarksByRoom[s.activeRoom] ?? null);
  const loadRoomBookmarks = useBrowserStore((s) => s.loadBookmarks);
  const setRoomBookmarks = useBrowserStore((s) => s.setRoomBookmarks);
  const storeSyncTabs = useBrowserStore((s) => s.setTabs);
  const storeSyncStatus = useBrowserStore((s) => s.setSidecarStatus);
  const activeTabHistory = useBrowserStore((s) => s.activeTabHistory);
  const setActiveTabHistory = useBrowserStore((s) => s.setActiveTabHistory);
  const bookmarkDialogRequest = useBrowserStore((s) => s.bookmarkDialogRequest);
  const setBookmarkDialogRequest = useBrowserStore((s) => s.setBookmarkDialogRequest);

  const initialSessionRef = useRef<BrowserSessionState>(loadBrowserSessionState());
  const [addressValue, setAddressValue] = useState(toAddressBarValue(url ?? initialSessionRef.current.url ?? ""));
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const [addressFocused, setAddressFocused] = useState(false);
  const [historySuggestions, setHistorySuggestions] = useState<BrowserHistoryRecord[]>([]);
  const [historyMenu, setHistoryMenu] = useState<{
    direction: "back" | "forward";
    top: number;
    left: number;
  } | null>(null);
  const historyMenuRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const bookmarksMenuRef = useRef<HTMLDivElement | null>(null);
  const bookmarksTriggerRef = useRef<HTMLButtonElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const iframeLoadTokenRef = useRef(0);
  const iframeLoadedTokenRef = useRef(0);
  const [iframeLoadedToken, setIframeLoadedToken] = useState(0);
  const iframeHistoryRef = useRef<string[]>(initialSessionRef.current.history);
  const iframeHistoryIndexRef = useRef<number>(initialSessionRef.current.index);
  const iframeNavActionRef = useRef<"back" | "forward" | null>(null);
  const [iframeReloadKey, setIframeReloadKey] = useState(0);
  const [iframeFailure, setIframeFailure] = useState<string | null>(null);
  const [iframePolicyBlocked, setIframePolicyBlocked] = useState(false);
  const bookmarks = storeBookmarks;
  const setBookmarks = useCallback(
    (next: BookmarkFile) => setRoomBookmarks(activeRoom, next),
    [activeRoom, setRoomBookmarks],
  );
  const [bookmarksLoading, setBookmarksLoading] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const [bookmarksMenuOpen, setBookmarksMenuOpen] = useState(false);
  const [bookmarksMenuPosition, setBookmarksMenuPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const [managerEditDialogOpen, setManagerEditDialogOpen] = useState(false);
  const [managerEditNodeId, setManagerEditNodeId] = useState<string | null>(null);
  const [managerEditNodeType, setManagerEditNodeType] = useState<"url" | "folder">("url");
  const [managerEditTitle, setManagerEditTitle] = useState("");
  const [managerEditUrl, setManagerEditUrl] = useState("");
  const [managerEditTags, setManagerEditTags] = useState("");
  const [managerEditParentId, setManagerEditParentId] = useState("1");
  const [bookmarkDialogOpen, setBookmarkDialogOpen] = useState(false);
  const [bookmarkTitle, setBookmarkTitle] = useState("");
  const [bookmarkUrl, setBookmarkUrl] = useState("");
  const [bookmarkTags, setBookmarkTags] = useState("");
  const [bookmarkParentId, setBookmarkParentId] = useState("1");
  const bookmarkTitleRequestRef = useRef(0);

  // ----- Toolbar extensions -----
  const [toolbarExtensions, setToolbarExtensions] = useState<SidecarExtension[]>([]);
  const [extensionsMenuOpen, setExtensionsMenuOpen] = useState(false);
  const [extensionsMenuPosition, setExtensionsMenuPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const extensionsMenuRef = useRef<HTMLDivElement | null>(null);
  const extensionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [installingStoreExtension, setInstallingStoreExtension] = useState(false);

  // ----- Cabinet Browser sidecar -----
  const [sidecarStatus, setSidecarStatus] = useState<SidecarStatus | null>(null);
  const [sidecarStatusLoaded, setSidecarStatusLoaded] = useState(false);
  const [sidecarFailedUrl, setSidecarFailedUrl] = useState<string | null>(null);
  const [sidecarTabs, setSidecarTabs] = useState<SidecarTab[]>([]);
  const sidecarPaneRef = useRef<HTMLDivElement | null>(null);
  // The content region inside the sidecar pane, below the in-app tab strip.
  // On the chromium host this is the rect the tab's WebContents is
  // positioned at, so the strip (shell UI) stays uncovered.
  const sidecarContentRef = useRef<HTMLDivElement | null>(null);
  const sidecarStatusRef = useRef<SidecarStatus | null>(null);
  const sidecarTabsRef = useRef<SidecarTab[]>([]);
  // True once listTabs() has completed for the current running session; until
  // then the nav effect must not trust the empty ref and open a duplicate tab.
  const sidecarTabsLoadedRef = useRef(false);
  const sidecarTabLoadRef = useRef<Promise<SidecarTab[]> | null>(null);
  const sidecarTabsDirtyRef = useRef(false);
  const sidecarNavigationRef = useRef<{ version: number; promise: Promise<SidecarTab> } | null>(null);
  const syncActiveSidecarTabRef = useRef<(url: string) => void>(() => {});
  // Last url we sent openTab() for while the browser was not yet running, so a
  // status flicker cannot fire the lazy launch twice for the same url.
  const pendingSidecarOpenRef = useRef<string | null>(null);
  // Pending "park the sidecar window" timeout from the unmount cleanup.
  // Deferring the park lets a dev StrictMode remount cancel it instead of
  // hiding Chromium mid-browse.
  const sidecarParkTimerRef = useRef<number | null>(null);
  const boundsThrottleRef = useRef<number | null>(null);
  const fitWidthTimersRef = useRef<number[]>([]);
  const boundsTrailingRef = useRef(false);
  const forceResendBoundsRef = useRef<(() => void) | null>(null);
  sidecarStatusRef.current = sidecarStatus;
  sidecarTabsRef.current = sidecarTabs;

  const activeEngine: "sidecar" | "native" =
    (isSidecarUrl(url) || sidecarTabs.some((tab) => tab.active && tab.url === url)) &&
    sidecarStatus?.eligible === true &&
    sidecarFailedUrl !== url
      ? "sidecar"
      : "native";
  const activeEngineRef = useRef(activeEngine);
  activeEngineRef.current = activeEngine;
  useEffect(() => {
    if (navigationRequest && activeEngine === "native" && (!isSidecarUrl(navigationRequest.url) || sidecarStatusLoaded)) completeBrowseNavigation(navigationRequest.version);
  }, [navigationRequest, activeEngine, sidecarStatusLoaded, completeBrowseNavigation]);

  // When the current page is a Chrome Web Store extension detail page, the
  // toolbar offers a one-click install that goes through the same daemon
  // op as the Settings → Extensions URL field.
  const storeExtensionUrl = chromeWebStoreExtensionUrl(url);
  const storeExtensionId = storeExtensionUrl?.match(CHROME_WEB_STORE_ID_RE)?.[0] ?? null;
  const storeExtensionInstalled = storeExtensionId
    ? toolbarExtensions.some((extension) => extension.id === storeExtensionId)
    : false;

  useEffect(() => {
    if (url == null) return;
    setAddressValue(toAddressBarValue(url));
  }, [url]);

  const fetchBookmarks = useCallback(async () => {
    setBookmarksLoading(true);
    try {
      await loadRoomBookmarks(activeRoom);
    } finally {
      setBookmarksLoading(false);
    }
  }, [activeRoom, loadRoomBookmarks]);

  const existingBookmarkMatch = useMemo(
    () => findBookmarkByUrl(bookmarks, url),
    [bookmarks, url],
  );

  // Focus URL bar when "+ New Tab" is triggered from the left sidebar
  useEffect(() => {
    const onFocusAddress = () => {
      window.setTimeout(() => {
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
      }, 40);
    };
    window.addEventListener("cabinet:focus-browser-address", onFocusAddress);
    return () => window.removeEventListener("cabinet:focus-browser-address", onFocusAddress);
  }, []);

  // Close Back/Forward history dropdown on outside click or Escape
  useEffect(() => {
    if (!historyMenu) return;
    const onDown = (e: PointerEvent) => {
      if (historyMenuRef.current?.contains(e.target as Node | null)) return;
      setHistoryMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setHistoryMenu(null);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [historyMenu]);

  // Fetch persistent browsing history suggestions when address bar is focused
  useEffect(() => {
    if (!addressFocused) {
      setHistorySuggestions([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void fetchBrowserHistory({
        q: addressValue.trim() || undefined,
        room: activeRoom,
        limit: 8,
      }).then((entries) => {
        if (!cancelled) setHistorySuggestions(entries);
      });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [addressFocused, addressValue, activeRoom]);

  const refreshToolbarExtensions = useCallback(async () => {
    try {
      setToolbarExtensions(await getHost().extensions.list());
    } catch {
      // Daemon/browser not reachable yet; leave the strip as-is.
    }
  }, []);

  // Runs the extension's toolbar action: on the chromium host this shows the
  // real extension popup anchored to the clicked button; other hosts report
  // { ok: false }.
  const triggerExtensionAction = (extension: SidecarExtension, anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect();
    // The daemon's `id` is the install-dir id; Chromium resolves extensions by
    // their runtime id, which differs for unpacked/CWS-installed extensions.
    const runtimeId = extension.runtimeId ?? extension.id;
    void getHost()
      .extensions.triggerAction(runtimeId, {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      })
      .then((result) => {
        if (!result?.ok && result?.error) {
          console.warn("extensions.triggerAction failed:", result.error);
        }
      })
      .catch(() => {});
  };

  // Installs the Chrome Web Store extension shown in the current tab — the
  // same daemon op as pasting its URL into Settings → Extensions.
  const handleInstallStoreExtension = () => {
    const targetUrl = storeExtensionUrl;
    if (!targetUrl || installingStoreExtension) return;
    setInstallingStoreExtension(true);
    void getHost()
      .extensions.install(targetUrl)
      .then((extension) => {
        window.dispatchEvent(
          new CustomEvent("cabinet:toast", {
            detail: { kind: "success", message: `Extension installed: ${extension.name}` },
          }),
        );
        void refreshToolbarExtensions();
      })
      .catch((e) => {
        window.dispatchEvent(
          new CustomEvent("cabinet:toast", {
            detail: {
              kind: "error",
              message: e instanceof Error && e.message ? e.message : "Failed to install extension",
            },
          }),
        );
      })
      .finally(() => setInstallingStoreExtension(false));
  };

  const toggleExtensionPinned = (extension: SidecarExtension) => {
    void getHost()
      .extensions.setPinned(extension.id, !extension.pinned)
      .then((updated) => {
        setToolbarExtensions((list) =>
          list.map((item) => (item.id === updated.id ? updated : item)),
        );
      })
      .catch(() => {});
  };

  const resolveCurrentPageTitle = async (currentUrl: string): Promise<string> => {
    const activeTabTitle = sidecarTabsRef.current
      .find((t) => t.active && t.url === currentUrl)
      ?.title?.trim();
    if (activeTabTitle) return activeTabTitle;
    try {
      const iframeTitle = iframeRef.current?.contentDocument?.title?.trim();
      if (iframeTitle) return iframeTitle;
    } catch {}
    try {
      const response = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(activeRoom)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolveTitle", url: currentUrl, room: activeRoom }),
      });
      if (!response.ok) return "";
      const data = (await response.json()) as { title?: string | null };
      return typeof data.title === "string" ? data.title : "";
    } catch {
      return "";
    }
  };

  const openBookmarkDialog = async (override?: { url?: string; title?: string; parentId?: string }) => {
    const targetUrl = override?.url ?? (addressValue || url || "");
    if (!targetUrl || targetUrl === "about:blank") return;
    if (!override?.url && existingBookmarkMatch) {
      openManagerEditDialog(existingBookmarkMatch.node, existingBookmarkMatch.parentId);
      return;
    }
    const requestId = bookmarkTitleRequestRef.current + 1;
    bookmarkTitleRequestRef.current = requestId;
    setBookmarkUrl(targetUrl);
    setBookmarkTitle(override?.title ?? "");
    setBookmarkTags("");
    setBookmarkParentId(override?.parentId ?? bookmarks?.roots.bookmark_bar.id ?? "1");
    setBookmarkDialogOpen(true);
    if (!override?.title) {
      const nextTitle = await resolveCurrentPageTitle(targetUrl);
      if (bookmarkTitleRequestRef.current !== requestId) return;
      setBookmarkTitle(nextTitle);
    }
  };

  const saveBookmarkFromDialog = async () => {
    const normalizedUrl = normalizeBookmarkUrl(bookmarkUrl);
    const tags = bookmarkTags
      .split(",")
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
    const response = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(activeRoom)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "addBookmark",
        name: bookmarkTitle,
        url: normalizedUrl,
        parentId: bookmarkParentId,
        tags,
        room: activeRoom,
      }),
    });
    if (!response.ok) return;
    const data = (await response.json()) as { bookmarks?: BookmarkFile };
    if (data.bookmarks) setBookmarks(data.bookmarks);
    setBookmarkDialogOpen(false);
  };

  const openManagerEditDialog = (node: BookmarkNode, parentId: string) => {
    setManagerEditNodeId(node.id);
    setManagerEditNodeType(node.type);
    setManagerEditTitle(node.name);
    setManagerEditUrl(node.type === "url" ? node.url : "");
    setManagerEditTags(node.type === "url" ? node.tags.join(", ") : "");
    setManagerEditParentId(parentId);
    setManagerOpen(false);
    setManagerEditDialogOpen(true);
  };

  // Honor bookmark dialog requests dispatched from the left sidebar Tabs/Bookmarks drawers
  useEffect(() => {
    if (!bookmarkDialogRequest) return;
    const req = bookmarkDialogRequest;
    setBookmarkDialogRequest(null);
    if (req.kind === "add") {
      void openBookmarkDialog({ url: req.url, title: req.title, parentId: req.parentId });
    } else if (req.kind === "edit") {
      openManagerEditDialog(req.node, req.parentId);
    } else if (req.kind === "manager") {
      setManagerOpen(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookmarkDialogRequest]);

  const saveManagerEditDialog = async () => {
    if (!managerEditNodeId) return;
    const response = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(activeRoom)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: managerEditNodeId,
        name: managerEditTitle,
        room: activeRoom,
        ...(managerEditNodeType === "url"
          ? {
              url: normalizeBookmarkUrl(managerEditUrl),
              tags: managerEditTags
                .split(",")
                .map((tag) => tag.trim())
                .filter((tag) => tag.length > 0),
              parentId: managerEditParentId,
            }
          : {}),
      }),
    });
    if (!response.ok) return;
    const data = (await response.json()) as { bookmarks?: BookmarkFile };
    if (data.bookmarks) setBookmarks(data.bookmarks);
    setManagerEditDialogOpen(false);
    setManagerEditNodeId(null);
  };

  const markBookmarkUsed = async (id: string) => {
    const response = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(activeRoom)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "markUsed", id, room: activeRoom }),
    });
    if (!response.ok) return;
    const data = (await response.json()) as { bookmarks?: BookmarkFile };
    if (data.bookmarks) setBookmarks(data.bookmarks);
  };

  const openBookmarkUrl = async (node: BookmarkUrlNode) => {
    await markBookmarkUsed(node.id);
    setBookmarksMenuOpen(false);
    setAppMode("browse", node.url);
    setAddressValue(toAddressBarValue(node.url));
  };

  const openTagsCloud = () => {
    const entries = bookmarks
      ? collectBookmarkTagEntries([
          bookmarks.roots.bookmark_bar,
          bookmarks.roots.other,
        ])
      : [];
    const html = buildTagCloudHtml(entries);
    const dataUrl = `${TAG_CLOUD_DATA_URL_PREFIX}${encodeURIComponent(html)}`;
    setAppMode("browse", dataUrl);
    setAddressValue("");
  };

  const createFolder = async () => {
    const response = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(activeRoom)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "createFolder", name: "New Folder", room: activeRoom }),
    });
    if (!response.ok) return;
    const data = (await response.json()) as { bookmarks?: BookmarkFile };
    if (data.bookmarks) setBookmarks(data.bookmarks);
  };

  const deleteNode = async (id: string) => {
    const response = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(activeRoom)}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, room: activeRoom }),
    });
    if (!response.ok) return;
    const data = (await response.json()) as { bookmarks?: BookmarkFile };
    if (data.bookmarks) setBookmarks(data.bookmarks);
  };

  const historyNavPendingUntilRef = useRef<number>(0);
  const historyConfirmTimerRef = useRef<number | null>(null);

  const refreshActiveTabHistoryNow = useCallback(
    async (tabId?: string, opts?: { force?: boolean }) => {
      const targetId = tabId ?? sidecarTabsRef.current.find((tab) => tab.active)?.id;
      if (!targetId || sidecarStatusRef.current?.status !== "running") {
        setActiveTabHistory(null, null);
        return;
      }
      if (!opts?.force && Date.now() < historyNavPendingUntilRef.current) {
        return;
      }
      try {
        const hist = await getSidecarTabHistory(targetId);
        if (!opts?.force && Date.now() < historyNavPendingUntilRef.current) {
          return;
        }
        setActiveTabHistory(targetId, hist);
      } catch {
        // non-fatal
      }
    },
    [setActiveTabHistory],
  );

  const scheduleHistoryConfirm = useCallback(
    (tabId: string) => {
      historyNavPendingUntilRef.current = Date.now() + 500;
      if (historyConfirmTimerRef.current !== null) {
        window.clearTimeout(historyConfirmTimerRef.current);
      }
      historyConfirmTimerRef.current = window.setTimeout(() => {
        historyConfirmTimerRef.current = null;
        void refreshActiveTabHistoryNow(tabId, { force: true });
      }, 550);
    },
    [refreshActiveTabHistoryNow],
  );

  useEffect(() => {
    return () => {
      if (historyConfirmTimerRef.current !== null) {
        window.clearTimeout(historyConfirmTimerRef.current);
      }
    };
  }, []);

  const applySidecarHistoryResult = (
    tabId: string,
    history: NonNullable<Awaited<ReturnType<typeof backSidecarTab>>["history"]>,
    skipped?: boolean,
  ) => {
    setActiveTabHistory(tabId, history);
    if (skipped) return;
    scheduleHistoryConfirm(tabId);
    const currentEntry = history.entries[history.currentIndex];
    if (currentEntry?.url && isSidecarUrl(currentEntry.url)) {
      setAddressValue(toAddressBarValue(currentEntry.url));
      const normalized = normalizeSessionUrl(currentEntry.url);
      if (useAppStore.getState().browseUrl !== normalized) {
        syncBrowseUrl(normalized);
      }
    }
  };

  const navigateBack = () => {
    if (activeEngine === "sidecar") {
      const active = sidecarTabsRef.current.find((tab) => tab.active);
      if (!active) return;
      void backSidecarTab(active.id)
        .then((result) => {
          if (result?.history) {
            applySidecarHistoryResult(active.id, result.history, result.skipped);
          } else {
            void refreshActiveTabHistoryNow(active.id, { force: true });
          }
          if (!result?.skipped) refreshSidecarTabs();
        })
        .catch(() => {});
      return;
    }
    const nextIndex = iframeHistoryIndexRef.current - 1;
    if (nextIndex < 0) return;
    iframeHistoryIndexRef.current = nextIndex;
    iframeNavActionRef.current = "back";
    setAppMode("browse", iframeHistoryRef.current[nextIndex] || "about:blank");
  };

  const navigateForward = () => {
    if (activeEngine === "sidecar") {
      const active = sidecarTabsRef.current.find((tab) => tab.active);
      if (!active) return;
      void forwardSidecarTab(active.id)
        .then((result) => {
          if (result?.history) {
            applySidecarHistoryResult(active.id, result.history, result.skipped);
          } else {
            void refreshActiveTabHistoryNow(active.id, { force: true });
          }
          if (!result?.skipped) refreshSidecarTabs();
        })
        .catch(() => {});
      return;
    }
    const nextIndex = iframeHistoryIndexRef.current + 1;
    if (nextIndex >= iframeHistoryRef.current.length) return;
    iframeHistoryIndexRef.current = nextIndex;
    iframeNavActionRef.current = "forward";
    setAppMode("browse", iframeHistoryRef.current[nextIndex] || "about:blank");
  };

  const jumpToHistoryEntry = async (entryId: number) => {
    const active = sidecarTabsRef.current.find((tab) => tab.active);
    setHistoryMenu(null);
    if (!active) return;
    try {
      const res = await navigateTabHistoryEntry(active.id, entryId);
      if (res.history) {
        applySidecarHistoryResult(active.id, res.history);
      }
      refreshSidecarTabs();
    } catch {
      // non-fatal
    }
  };

  const handleAskAiAboutActiveTab = () => {
    const active = sidecarTabsRef.current.find((tab) => tab.active);
    const tabUrl = active?.url || url || "";
    if (!tabUrl || tabUrl === "about:blank") return;
    openTaskPanelCompose({
      source: "browser",
      browserTab: {
        tabId: active?.id ?? "",
        url: tabUrl,
        title: active?.title?.trim() || displayDomainFor(tabUrl),
      },
      greeting: "Ask me anything about this web page.",
    });
  };

  const reloadPage = () => {
    if (activeEngine === "sidecar") {
      const active = sidecarTabsRef.current.find((tab) => tab.active);
      if (active) {
        void reloadSidecarTab(active.id).catch(() => {});
        return;
      }
    }
    setIframeReloadKey((k) => k + 1);
  };

  useEffect(() => {
    if (sidecarParkTimerRef.current !== null) {
      window.clearTimeout(sidecarParkTimerRef.current);
      sidecarParkTimerRef.current = null;
    }

    return () => {
      const host = getHost();
      // Leaving browse mode: hide the browser surface if it is up. On the
      // chromium host the tab content shares this window, so dropping the
      // in-window bounds is enough and no deferred park is needed. On web the
      // sidecar window park is deferred so a dev StrictMode remount cancels it
      // instead of hiding Chromium mid-browse.
      if (sidecarStatusRef.current?.status === "running") {
        if (host.kind === "chromium") {
          void host.layout.setContentBounds(null).catch(() => {});
        } else {
          sidecarParkTimerRef.current = window.setTimeout(() => {
            sidecarParkTimerRef.current = null;
            if (sidecarStatusRef.current?.status !== "running") return;
            void setSidecarWindowBounds({ visible: false }).catch(() => {});
            void host.windows.focus().catch(() => {});
          }, 400);
        }
      }
    };
  }, []);

  const handleIframeAutoImportGlb = async (iframe: HTMLIFrameElement, filePath: string) => {
    if (!filePath) return;
    try {
      const response = await fetch(`/api/assets/${filePath.split("/").map(encodeURIComponent).join("/")}`);
      if (!response.ok) return;

      const blob = await response.blob();
      const filename = filePath.split("/").pop() || "model.glb";

      const win = iframe.contentWindow as ThreeJsEditorWindow | null;
      if (!win) return;

      const checkReady = () => {
        return typeof win.editor?.loader?.loadFiles === 'function';
      };

      const run = async () => {
        try {
          if (win.__lastImportedFile === filename) {
            return;
          }
          win.__lastImportedFile = filename;

          const file = new File([blob], filename, { type: "model/gltf-binary" });
          
          if (typeof win.editor?.clear === 'function') {
            win.editor.clear();
          }
          win.editor?.loader?.loadFiles?.([file]);
        } catch (err) {
          console.error("Iframe auto-import failed:", err);
        }
      };

      if (checkReady()) {
        run();
      } else {
        const interval = setInterval(() => {
          if (checkReady()) {
            clearInterval(interval);
            run();
          }
        }, 100);
      }
    } catch (err) {
      console.error("Failed to read/encode GLB file for iframe auto-import", err);
    }
  };

  /**
   * Session-history bookkeeping for the sidecar's browser:tab echoes. Records
   * the URL in the app-level history (consuming any pending back/forward
   * action), persists it, and mirrors it into the address bar. Callers decide
   * whether to also push the URL into the app store.
   */
  const recordNavigation = (nextUrl: string) => {
    const history = iframeHistoryRef.current;
    const currentIndex = iframeHistoryIndexRef.current;
    const navAction = iframeNavActionRef.current;
    if (navAction === "back" || navAction === "forward") {
      iframeNavActionRef.current = null;
      let nextIndex = navAction === "back" ? Math.max(0, currentIndex - 1) : Math.min(history.length - 1, currentIndex + 1);
      if (history[nextIndex] !== nextUrl) {
        const start = navAction === "back" ? Math.max(0, currentIndex - 1) : Math.min(history.length - 1, currentIndex + 1);
        const end = navAction === "back" ? 0 : history.length - 1;
        const step = navAction === "back" ? -1 : 1;
        let matchedIndex = -1;
        for (let i = start; navAction === "back" ? i >= end : i <= end; i += step) {
          if (history[i] === nextUrl) {
            matchedIndex = i;
            break;
          }
        }
        if (matchedIndex >= 0) {
          nextIndex = matchedIndex;
        } else {
          const nextHistory = currentIndex >= 0 ? history.slice(0, currentIndex + 1) : [];
          nextHistory.push(nextUrl);
          iframeHistoryRef.current = nextHistory;
          nextIndex = nextHistory.length - 1;
        }
      }
      iframeHistoryIndexRef.current = nextIndex;
      const nextHistory = iframeHistoryRef.current;
      persistBrowserSessionState({ history: nextHistory, index: nextIndex, url: nextUrl });
      setAddressValue(toAddressBarValue(nextUrl));
      return;
    }
    if (currentIndex >= 0 && history[currentIndex] === nextUrl) {
      persistBrowserSessionState({ history, index: currentIndex, url: nextUrl });
      setAddressValue(toAddressBarValue(nextUrl));
      return;
    }
    const nextHistory = currentIndex >= 0 ? history.slice(0, currentIndex + 1) : [];
    nextHistory.push(nextUrl);
    iframeHistoryRef.current = nextHistory;
    iframeHistoryIndexRef.current = nextHistory.length - 1;
    persistBrowserSessionState({
      history: nextHistory,
      index: iframeHistoryIndexRef.current,
      url: nextUrl,
    });
    setAddressValue(toAddressBarValue(nextUrl));
  };

  // Load model when selectedPath changes while Three.js editor is active
  useEffect(() => {
    const is3dModel = selectedPath && (selectedPath.toLowerCase().endsWith(".glb") || selectedPath.toLowerCase().endsWith(".gltf"));
    if (!is3dModel || !url?.includes("/threejs-editor/")) return;

    const iframe = iframeRef.current;
    if (iframe) {
      handleIframeAutoImportGlb(iframe, selectedPath);
    }
  }, [selectedPath, url]);

  // ----- Cabinet Browser sidecar wiring -----
  // Status comes from GET /api/browser/status once and then the "browser"
  // daemon channel; tab echoes keep the address bar, history and app-mode URL
  // in sync with what the user does inside the Chromium window.

  const loadSidecarTabs = useCallback(function loadTabs(): Promise<SidecarTab[]> {
    if (sidecarTabLoadRef.current) return sidecarTabLoadRef.current;
    sidecarTabsDirtyRef.current = false;
    const version = useAppStore.getState().browseNavigationVersion;
    const loading: Promise<SidecarTab[]> = listSidecarTabs().then((tabs) => {
      if (version !== useAppStore.getState().browseNavigationVersion) {
        if (sidecarTabLoadRef.current === loading) sidecarTabLoadRef.current = null;
        return loadTabs();
      }
      sidecarTabsRef.current = tabs;
      sidecarTabsLoadedRef.current = true;
      setSidecarTabs(tabs);
      storeSyncTabs(tabs);
      return tabs;
    });
    sidecarTabLoadRef.current = loading;
    void loading.finally(() => { if (sidecarTabLoadRef.current === loading) sidecarTabLoadRef.current = null; }).catch(() => {});
    return loading;
  }, [storeSyncTabs]);
  const refreshSidecarTabs = useCallback(function refreshTabs() {
    if (sidecarStatusRef.current?.status !== "running") return;
    sidecarTabsDirtyRef.current = true;
    if (useAppStore.getState().browseNavigationRequest) return;
    void loadSidecarTabs().then((tabs) => {
      if (useAppStore.getState().browseNavigationRequest) { sidecarTabsDirtyRef.current = true; return; }
      const active = tabs.find((tab) => tab.active);
      if (active && active.url && active.url !== "about:blank") {
        syncActiveSidecarTabRef.current(active.url);
      } else {
        setAddressValue("");
        if (useAppStore.getState().browseUrl) syncBrowseUrl("");
      }
      if (sidecarTabsDirtyRef.current) refreshTabs();
    }).catch(() => {});
  }, [loadSidecarTabs, syncBrowseUrl]);

  // Ask the daemon to scale the active sidecar page to its viewport when the
  // content is wider (fit-width emulation). Two passes: late-loading
  // resources can still widen the page after the first check.
  // The pane size lets the daemon skip re-fitting an already-fitted page.
  const sidecarPaneViewport = () => {
    const rect = (
      sidecarContentRef.current ?? sidecarPaneRef.current ?? containerRef.current
    )?.getBoundingClientRect();
    return rect ? { width: Math.round(rect.width), height: Math.round(rect.height) } : undefined;
  };

  const scheduleFitWidthCheck = useCallback(() => {
    for (const timer of fitWidthTimersRef.current) window.clearTimeout(timer);
    const run = () => {
      if (sidecarStatusRef.current?.status !== "running") return;
      const active = sidecarTabsRef.current.find((tab) => tab.active);
      if (active) void fitWidthSidecarTab(active.id, sidecarPaneViewport()).catch(() => {});
    };
    fitWidthTimersRef.current = [
      window.setTimeout(run, 350),
      window.setTimeout(run, 1400),
    ];
  }, []);

  useEffect(() => {
    return () => {
      for (const timer of fitWidthTimersRef.current) window.clearTimeout(timer);
      fitWidthTimersRef.current = [];
    };
  }, []);

  // Tab-list changes cover navigation, activation and new tabs; a resize of
  // the content area is handled where the new bounds are sent.
  useEffect(() => {
    if (activeEngine !== "sidecar") return;
    const active = sidecarTabs.find((tab) => tab.active);
    if (!active) {
      if (!useAppStore.getState().browseNavigationRequest) {
        setAddressValue("");
      }
      return;
    }
    if (active.url && active.url !== "about:blank") {
      syncActiveSidecarTabRef.current(active.url);
    } else if (!useAppStore.getState().browseNavigationRequest) {
      setAddressValue("");
      if (useAppStore.getState().browseUrl) syncBrowseUrl("");
    }
    void refreshActiveTabHistoryNow(active.id);
    if (/^https?:\/\//i.test(active.url)) {
      void recordBrowserHistory({
        url: active.url,
        title: active.title,
        room: activeRoom,
      });
    }
    forceResendBoundsRef.current?.();
    scheduleFitWidthCheck();
  }, [sidecarTabs, activeEngine, activeRoom, refreshActiveTabHistoryNow, scheduleFitWidthCheck, syncBrowseUrl]);

  // Immediately refresh sidecar tabs and re-sync host bounds when the left
  // sidebar Tabs/Bookmarks drawers open or activate a tab directly.
  useEffect(() => {
    const onTabsChanged = () => {
      refreshSidecarTabs();
      forceResendBoundsRef.current?.();
    };
    window.addEventListener("cabinet:browser-tabs-changed", onTabsChanged);
    return () => window.removeEventListener("cabinet:browser-tabs-changed", onTabsChanged);
  }, [refreshSidecarTabs]);

  const syncActiveSidecarTab = (tabUrl: string) => {
    if (activeEngineRef.current !== "sidecar" || useAppStore.getState().browseNavigationRequest) return;
    const normalized = normalizeSessionUrl(tabUrl);
    recordNavigation(normalized);
    if (useAppStore.getState().browseUrl !== normalized) syncBrowseUrl(normalized);
  };
  syncActiveSidecarTabRef.current = syncActiveSidecarTab;

  const handleBrowserEventRef = useRef<(data: Record<string, unknown>) => void>(() => {});
  handleBrowserEventRef.current = (data) => {
    const type = typeof data.type === "string" ? data.type : "";
    if (type === "browser:status") {
      // Refetch rather than patching: the event carries only the status name,
      // so error text / eligible would go stale.
      void getSidecarStatus()
        .then((s) => {
          setSidecarStatus(s);
          setSidecarStatusLoaded(true);
          storeSyncStatus(s, true);
        })
        .catch(() => setSidecarStatusLoaded(true));
      return;
    }
    if (type === "browser:download") {
      const downloadedBytes = Number(data.downloadedBytes) || 0;
      const totalBytes = Number(data.totalBytes) || 0;
      setSidecarStatus((prev) =>
        prev
          ? { ...prev, status: "downloading", download: { downloadedBytes, totalBytes } }
          : prev,
      );
      return;
    }
    if (type === "browser:tab") refreshSidecarTabs();
  };
  const browserChannelHandler = useCallback(
    (data: Record<string, unknown>) => handleBrowserEventRef.current(data),
    [],
  );
  useDaemonChannel("browser", browserChannelHandler);

  useEffect(() => {
    let cancelled = false;
    void getSidecarStatus()
      .then((status) => {
        if (cancelled) return;
        setSidecarStatus(status);
        setSidecarStatusLoaded(true);
        storeSyncStatus(status, true);
      })
      .catch(() => {
        if (!cancelled) setSidecarStatusLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [storeSyncStatus]);

  // Refresh the tab list whenever the sidecar (re)enters running state.
  useEffect(() => {
    if (sidecarStatus?.status !== "running") {
      sidecarTabsRef.current = [];
      setSidecarTabs([]);
      sidecarTabsLoadedRef.current = false;
      return;
    }
    let cancelled = false;
    void loadSidecarTabs()
      .then((tabs) => {
        if (cancelled || !sidecarStatus.eligible || !restoreSidecarSessionRef.current || useAppStore.getState().browseNavigationRequest) return;
        const active = tabs.find((tab) => tab.active);
        if (active) {
          restoreSidecarSessionRef.current = false;
          syncBrowseUrl(active.url);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sidecarStatus?.status, sidecarStatus?.eligible, loadSidecarTabs, syncBrowseUrl]);

  useEffect(() => {
    if (!restoreSidecarSessionRef.current || !sidecarStatusLoaded || useAppStore.getState().browseNavigationRequest) return;
    if (sidecarStatus?.status === "running" && (!sidecarTabsLoadedRef.current || sidecarTabs.some((tab) => tab.active))) return;
    restoreSidecarSessionRef.current = false;
    const savedUrl = url || initialSessionRef.current.url;
    if (savedUrl && savedUrl !== "about:blank") setAppMode("browse", savedUrl);
  }, [sidecarStatusLoaded, sidecarStatus?.status, sidecarTabs, url, setAppMode]);

  // Sidecar navigation: the app-store URL is the intent; in sidecar mode we
  // drive the active Chromium tab (or open one, which lazily downloads and
  // launches the browser) instead of loading into the WebContentsView/iframe.
  useEffect(() => {
    if (activeEngine !== "sidecar" || !navigationRequest) return;
    restoreSidecarSessionRef.current = false;
    const request = navigationRequest;
    let cancelled = false;
    let command = sidecarNavigationRef.current;
    if (!command || command.version !== request.version) {
      const promise = (async () => {
        // The pane can mount while Chromium is already running but before the
        // tab list has been fetched: fetch it first or we open a duplicate tab.
        if (sidecarStatusRef.current?.status === "running" && !sidecarTabsLoadedRef.current) {
          try {
            await loadSidecarTabs();
          } catch {
            // Fall through and open: a transient list failure should not block.
          }
        }
        if (useAppStore.getState().browseNavigationRequest?.version !== request.version) throw new Error("Navigation superseded");
        const active = sidecarTabsRef.current.find((tab) => tab.active);
        if (active) return active.url === request.url ? active : (await navigateSidecarTab(active.id, request.url, activeRoom)).tab;
        pendingSidecarOpenRef.current = request.url;
        try {
          return await openSidecarTab(request.url, activeRoom);
        } finally {
          if (pendingSidecarOpenRef.current === request.url) pendingSidecarOpenRef.current = null;
        }
      })();
      command = { version: request.version, promise };
      sidecarNavigationRef.current = command;
    }
    void command.promise.then((tab) => {
      if (cancelled || useAppStore.getState().browseNavigationRequest?.version !== request.version) return;
      const settledUrl = tab.url && tab.url !== "about:blank" ? tab.url : request.url;
      const tabs = sidecarTabsRef.current.map((entry) => entry.id === tab.id ? { ...entry, ...tab, url: settledUrl, active: true } : { ...entry, active: false });
      if (!tabs.some((entry) => entry.id === tab.id)) tabs.push({ ...tab, url: settledUrl, active: true });
      sidecarTabsRef.current = tabs;
      sidecarTabsLoadedRef.current = true;
      setSidecarTabs(tabs);
      storeSyncTabs(tabs);
      completeBrowseNavigation(request.version);
      syncBrowseUrl(settledUrl);
      void refreshActiveTabHistoryNow(tab.id);
      refreshSidecarTabs();
      // Follow-up title refresh passes so newly created/navigated tabs pick up
      // late-arriving document.title updates without waiting for another action.
      window.setTimeout(() => {
        if (!cancelled) refreshSidecarTabs();
      }, 650);
      window.setTimeout(() => {
        if (!cancelled) refreshSidecarTabs();
      }, 1800);
    }).catch(() => {
      if (cancelled || useAppStore.getState().browseNavigationRequest?.version !== request.version) return;
      completeBrowseNavigation(request.version);
      setSidecarFailedUrl(request.url);
    });
    return () => {
      cancelled = true;
    };
  }, [navigationRequest, activeEngine, activeRoom, loadSidecarTabs, completeBrowseNavigation, syncBrowseUrl, refreshSidecarTabs, refreshActiveTabHistoryNow, storeSyncTabs]);

  // Sidecar failure: toast once per URL and fall back to the native engine.
  useEffect(() => {
    if (
      sidecarStatus?.status === "error" &&
      sidecarStatus.eligible &&
      isSidecarUrl(url) &&
      sidecarFailedUrl !== url
    ) {
      window.dispatchEvent(
        new CustomEvent("cabinet:toast", {
          detail: {
            kind: "error",
            message: sidecarStatus.error || "Cabinet Browser failed to start",
          },
        }),
      );
      setSidecarFailedUrl(url ?? null);
    }
  }, [sidecarStatus, url, sidecarFailedUrl]);

  // Leaving sidecar for a native URL: park the browser surface but keep the
  // engine alive so the next external page restores instantly. On the
  // chromium host the tab shares this window, so it is a single in-window
  // layout call.
  const prevEngineRef = useRef<"sidecar" | "native">(activeEngine);
  useEffect(() => {
    const prev = prevEngineRef.current;
    prevEngineRef.current = activeEngine;
    if (
      prev === "sidecar" &&
      activeEngine === "native" &&
      sidecarStatusRef.current?.status === "running"
    ) {
      const host = getHost();
      if (host.kind === "chromium") {
        void host.layout.setContentBounds(null).catch(() => {});
      } else {
        void setSidecarWindowBounds({ visible: false }).catch(() => {});
        void host.windows.focus().catch(() => {});
      }
    }
  }, [activeEngine]);

  // Bounds sync. On the chromium host the app IS the browser window: the
  // fork positions the active tab's WebContents at the pane's
  // viewport-relative CSS-px rect via host.layout.setContentBounds.
  useEffect(() => {
    const host = getHost();
    if (activeEngine !== "sidecar") return;

    if (host.kind === "chromium") {
      // The P1 extension host injects window.cabinetHost but cannot position
      // tab content (Chrome owns the window chrome), so capabilities.layout
      // is false there — no bounds traffic, the pane renders a pointer
      // surface instead.
      if (!host.capabilities.layout) return;

      const paneEl = () =>
        sidecarContentRef.current ?? sidecarPaneRef.current ?? containerRef.current;

      // Detect shell-drawn floating UI (dropdowns, dialogs, popovers)
      // intersecting the content rect: the overlay is a native sibling
      // invisible to DOM hit-testing and always paints above the shell, so
      // the covered rects are reported via `exclude` and the fork clips
      // them out — the page stays visible around the floating UI and its
      // pixels show through the holes. When coverage can't be attributed
      // to a specific element rect (unknown overlay shape) or the pane is
      // fully covered, null bounds hide the overlay entirely.
      const OVERLAY_SELECTOR =
        '[role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"], ' +
        '[data-radix-popper-content-wrapper], [class*="z-"]';
      const positioned = (el: Element) => {
        const style = getComputedStyle(el);
        return (
          (style.position === "fixed" || style.position === "absolute") &&
          style.display !== "none" &&
          style.visibility !== "hidden"
        );
      };
      // Whether the element paints any pixels of its own. Transparent
      // click-blockers (e.g. Base UI's modal-menu data-base-ui-inert layer:
      // position:fixed; inset:0, no background) must NOT become exclusions —
      // clipping the page out under them blanks the pane for no visual gain,
      // and presses there already dismiss the UI via OverlayClicked.
      const paints = (el: Element) => {
        if (el.hasAttribute("data-closed") || el.getAttribute("aria-hidden") === "true") {
          return false;
        }
        const s = getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) < 0.01) {
          return false;
        }
        if (
          s.backgroundColor !== "rgba(0, 0, 0, 0)" &&
          s.backgroundColor !== "transparent"
        )
          return true;
        if (s.backgroundImage !== "none") return true;
        if (s.boxShadow !== "none") return true;
        if (s.backdropFilter !== "none") return true;
        if (
          parseFloat(s.borderTopWidth) > 0 ||
          parseFloat(s.borderRightWidth) > 0 ||
          parseFloat(s.borderBottomWidth) > 0 ||
          parseFloat(s.borderLeftWidth) > 0
        )
          return true;
        if (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0)
          return true;
        // Transparent pointer-events-none full-viewport wrappers (e.g. toast
        // portals, drag overlays) don't themselves paint pixels — let their
        // painting child elements be detected individually instead.
        if (s.pointerEvents === "none") return false;
        for (const node of el.childNodes) {
          if (node.nodeType === Node.TEXT_NODE && (node.textContent || "").trim()) {
            return true;
          }
        }
        return false;
      };
      // How far the element's drop shadow extends past its border-box. The
      // exclusion hole is padded by this much so the shadow paints over the
      // shell instead of being clipped square at the hole's edge.
      const shadowPad = (shadow: string) => {
        if (!shadow || shadow === "none") return 0;
        // Split on top-level commas only (rgba() lists contain commas).
        const parts: string[] = [];
        let depth = 0;
        let cur = "";
        for (const ch of shadow) {
          if (ch === "(") depth += 1;
          if (ch === ")") depth -= 1;
          if (ch === "," && depth === 0) {
            parts.push(cur);
            cur = "";
          } else {
            cur += ch;
          }
        }
        parts.push(cur);
        let pad = 0;
        for (const part of parts) {
          const nums = part
            .replace(/\([^)]*\)/g, " ")
            .split(/\s+/)
            .map(parseFloat)
            .filter(Number.isFinite);
          const [dx = 0, dy = 0, blur = 0, spread = 0] = nums;
          const reach = blur + Math.max(spread, 0);
          pad = Math.max(pad, Math.abs(dx) + reach, Math.abs(dy) + reach);
        }
        return pad;
      };
      // Max corner radius and shadow extent across the cover and its direct
      // children (popper wrappers are transparent; the child paints).
      const visuals = (el: Element) => {
        let radius = 0;
        let pad = 0;
        for (const cand of [el, ...el.children]) {
          const s = getComputedStyle(cand);
          radius = Math.max(
            radius,
            parseFloat(s.borderTopLeftRadius) || 0,
            parseFloat(s.borderTopRightRadius) || 0,
            parseFloat(s.borderBottomLeftRadius) || 0,
            parseFloat(s.borderBottomRightRadius) || 0,
          );
          pad = Math.max(pad, shadowPad(s.boxShadow));
        }
        return { radius, pad };
      };
      // Returns the covered rects intersected with the pane, or null when a
      // covering element can't be identified (hide rather than paint over it).
      const collectExclusions = (
        pane: Element,
        rect: DOMRect,
      ): HostExclusion[] | null => {
        const covers = new Set<Element>();
        for (const el of document.querySelectorAll(OVERLAY_SELECTOR)) {
          if (
            !pane.contains(el) &&
            !el.contains(pane) &&
            positioned(el) &&
            paints(el)
          ) {
            covers.add(el);
          }
        }
        // Point-grid fallback for floating UI without recognizable markup:
        // elementsFromPoint only sees shell DOM, so a topmost element
        // outside the pane means something covers that spot — attribute it
        // to its outermost positioned ancestor. Elements containing the
        // pane are ancestors (layout wrappers), never covers — modal menus
        // set pointer-events:none on <body>, which makes ancestors the
        // topmost hit at every sample point. Non-painting elements are
        // skipped for the same reason as above.
        for (let ix = 1; ix <= 7; ix += 1) {
          for (let iy = 1; iy <= 5; iy += 1) {
            const stack = document.elementsFromPoint(
              rect.left + (rect.width * ix) / 8,
              rect.top + (rect.height * iy) / 6,
            );
            let el: Element | null = null;
            for (const cand of stack) {
              if (pane.contains(cand) || cand.contains(pane) || !paints(cand)) {
                continue;
              }
              el = cand;
              break;
            }
            if (!el) continue;
            while (
              el &&
              !pane.contains(el) &&
              !el.contains(pane) &&
              !positioned(el)
            ) {
              el = el.parentElement;
            }
            if (!el || pane.contains(el) || el.contains(pane)) continue;
            covers.add(el);
          }
        }
        const exclude: HostExclusion[] = [];
        for (const el of covers) {
          const r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) continue;
          const { radius, pad } = visuals(el);
          const x = Math.max(r.left - pad, rect.left);
          const y = Math.max(r.top - pad, rect.top);
          const right = Math.min(r.right + pad, rect.right);
          const bottom = Math.min(r.bottom + pad, rect.bottom);
          if (right - x >= 1 && bottom - y >= 1) {
            exclude.push({
              x: Math.round(x),
              y: Math.round(y),
              width: Math.round(right - x),
              height: Math.round(bottom - y),
              // Radius + pad approximates the corner's offset curve.
              ...(radius > 0 ? { radius: Math.round(radius + pad) } : {}),
            });
          }
        }
        return exclude;
      };

      // The overlay is a square native view; always round its four outer corners
      // to match the shell container's rounded frame so every site renders with
      // rounded corners regardless of subpixel layout variance or site compositing.
      const cornerRadii = (): HostContentBounds["corners"] => {
        const fallback = 20;
        const container = containerRef.current;
        if (!container) {
          return { tl: fallback, tr: fallback, br: fallback, bl: fallback };
        }
        const cs = getComputedStyle(container);
        return {
          tl: parseFloat(cs.borderTopLeftRadius) || fallback,
          tr: parseFloat(cs.borderTopRightRadius) || fallback,
          br: parseFloat(cs.borderBottomRightRadius) || fallback,
          bl: parseFloat(cs.borderBottomLeftRadius) || fallback,
        };
      };

      let lastBoundsJson = "";
      const sendBounds = (force = false) => {
        if (sidecarStatusRef.current?.status !== "running") return;
        const pane = paneEl();
        if (!pane) return;
        const rect = pane.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) return;
        const excluded = collectExclusions(pane, rect);
        const corners = cornerRadii();
        let payload: HostContentBounds | null;
        if (excluded === null) {
          payload = null;
        } else {
          // Exclusions summing to the whole pane = fully covered = hidden.
          const covered = excluded.reduce(
            (sum, r) => sum + r.width * r.height,
            0,
          );
          payload =
            covered >= rect.width * rect.height * 0.98
              ? null
              : {
                  x: Math.round(rect.left),
                  y: Math.round(rect.top),
                  width: Math.round(rect.width),
                  height: Math.round(rect.height),
                  ...(corners ? { corners } : {}),
                  ...(excluded.length ? { exclude: excluded } : {}),
                };
        }
        const json = JSON.stringify(payload);
        if (!force && json === lastBoundsJson) return;
        lastBoundsJson = json;
        void host.layout.setContentBounds(payload).catch(() => {});
        // The tab's viewport just changed — re-evaluate fit-width scaling.
        scheduleFitWidthCheck();
      };
      forceResendBoundsRef.current = () => {
        lastBoundsJson = "";
        sendBounds(true);
      };

      const scheduleSendBounds = () => {
        if (boundsThrottleRef.current !== null) {
          boundsTrailingRef.current = true;
          return;
        }
        sendBounds();
        boundsThrottleRef.current = window.setTimeout(() => {
          boundsThrottleRef.current = null;
          if (boundsTrailingRef.current) {
            boundsTrailingRef.current = false;
            scheduleSendBounds();
          }
        }, 50);
      };

      const pane =
        sidecarContentRef.current ?? sidecarPaneRef.current ?? containerRef.current;
      const observer = new ResizeObserver(scheduleSendBounds);
      if (pane) observer.observe(pane);
      scheduleSendBounds();

      // Re-evaluate coverage on overlay-relevant DOM changes (portals, menus,
      // dialogs, popovers, moving panels) and transitions, with a conservative
      // visible-only fallback so hidden/idle tabs avoid repeated layout reads.
      const OVERLAY_MUTATION_SELECTOR =
        '[role="menu"],[role="dialog"],[role="alertdialog"],[role="listbox"],[data-base-ui-portal],[data-radix-portal],[data-floating-ui-portal],[data-slot="popover-content"],[data-slot="dropdown-menu-content"]';
      const isOverlayNode = (node: Node): boolean => {
        if (!(node instanceof HTMLElement)) return false;
        if (pane && pane.contains(node)) return false;
        if (node.parentElement === document.body) return true;
        if (node.matches(OVERLAY_MUTATION_SELECTOR)) return true;
        return Boolean(node.querySelector(OVERLAY_MUTATION_SELECTOR));
      };
      let exclusionCheckQueued = false;
      const scheduleExclusionCheck = () => {
        if (exclusionCheckQueued) return;
        exclusionCheckQueued = true;
        requestAnimationFrame(() => {
          exclusionCheckQueued = false;
          sendBounds();
        });
      };
      const domObserver = new MutationObserver((records) => {
        for (const rec of records) {
          if (rec.target === document.body) {
            scheduleExclusionCheck();
            return;
          }
          for (const n of rec.addedNodes) {
            if (isOverlayNode(n)) {
              scheduleExclusionCheck();
              return;
            }
          }
          for (const n of rec.removedNodes) {
            if (isOverlayNode(n)) {
              scheduleExclusionCheck();
              return;
            }
          }
        }
      });
      domObserver.observe(document.body, { childList: true, subtree: true });
      const onTransitionOrAnimationEnd = (e: Event) => {
        if (e.target instanceof HTMLElement && (!pane || !pane.contains(e.target))) {
          scheduleExclusionCheck();
        }
      };
      document.body.addEventListener("transitionend", onTransitionOrAnimationEnd, true);
      document.body.addEventListener("animationend", onTransitionOrAnimationEnd, true);
      const exclusionPoll = window.setInterval(() => {
        if (document.visibilityState === "visible") {
          scheduleExclusionCheck();
        }
      }, 1200);

      return () => {
        forceResendBoundsRef.current = null;
        observer.disconnect();
        domObserver.disconnect();
        document.body.removeEventListener("transitionend", onTransitionOrAnimationEnd, true);
        document.body.removeEventListener("animationend", onTransitionOrAnimationEnd, true);
        window.clearInterval(exclusionPoll);
        if (boundsThrottleRef.current !== null) {
          window.clearTimeout(boundsThrottleRef.current);
          boundsThrottleRef.current = null;
        }
        boundsTrailingRef.current = false;
        // Leaving the sidecar engine (or unmounting): drop the in-window
        // content bounds immediately.
        void host.layout.setContentBounds(null).catch(() => {});
      };
    }
  }, [activeEngine, sidecarStatus?.status, scheduleFitWidthCheck]);

  const focusSidecar = () => {
    if (isChromiumHost) {
      // Fork: tab content shares this window, nothing to raise.
      // P1 extension host: "focus" means activating the real Chrome tab
      // this page opened in.
      if (host.capabilities.layout) return;
      const match =
        sidecarTabsRef.current.find((tab) => tab.url === url) ??
        sidecarTabsRef.current.find((tab) => tab.active);
      if (match) void activateSidecarTabRequest(match.id).catch(() => {});
      return;
    }
    if (sidecarStatusRef.current?.status !== "running") return;
    void focusSidecarWindow().catch(() => {});
  };

  useEffect(() => {
    if (!url || url === "about:blank") {
      setIframePolicyBlocked(false);
      return;
    }
    const isInternalRoute = url.startsWith("/") || (typeof window !== "undefined" && url.startsWith(window.location.origin));
    // Frame-policy checks only apply to real http(s) pages — internal routes,
    // data: (the bookmark tag cloud), file:, about:blank etc. can't carry
    // XFO/CSP headers, and the endpoint 400s on them anyway.
    if (isInternalRoute || !/^https?:/i.test(url)) {
      setIframePolicyBlocked(false);
      return;
    }
    let cancelled = false;
    const check = async () => {
      try {
        const res = await fetch(`/api/browser/frame-check?url=${encodeURIComponent(url)}`, {
          method: "GET",
          cache: "no-store",
        });
        if (!res.ok) {
          if (!cancelled) setIframePolicyBlocked(false);
          return;
        }
        const data = await res.json();
        if (!cancelled) {
          setIframePolicyBlocked(data?.blocked === true);
        }
      } catch {
        if (!cancelled) {
          setIframePolicyBlocked(false);
        }
      }
    };
    void check();
    return () => {
      cancelled = true;
    };
  }, [url]);

  useEffect(() => {
    if (!url || url === "about:blank") {
      setIframeFailure(null);
      return;
    }
    const isInternalRoute = url.startsWith("/") || (typeof window !== "undefined" && url.startsWith(window.location.origin));
    // Same gate as the frame-check: data:/file:/about: documents have no
    // headers to inspect and their cross-origin DOM can't be probed, so the
    // failure heuristic would only produce false positives.
    if (isInternalRoute || !/^https?:/i.test(url)) {
      setIframeFailure(null);
      return;
    }
    const loadToken = iframeLoadTokenRef.current;
    const timer = window.setTimeout(() => {
      if (iframePolicyBlocked) {
        setIframeFailure("blocked-or-failed");
        return;
      }
      if (iframeLoadedTokenRef.current < loadToken) {
        setIframeFailure("blocked-or-failed");
        return;
      }
      const iframe = iframeRef.current;
      if (!iframe) {
        setIframeFailure("blocked-or-failed");
        return;
      }
      try {
        const href = iframe.contentWindow?.location?.href || "";
        const doc = iframe.contentDocument;
        const title = (doc?.title || "").toLowerCase();
        const bodyText = (doc?.body?.innerText || "").toLowerCase();
        const hasConnectionErrorText =
          bodyText.includes("refused to connect") ||
          bodyText.includes("can't be reached") ||
          bodyText.includes("cannot be reached") ||
          bodyText.includes("connection") && bodyText.includes("failed");
        if (
          href === "about:blank" ||
          href.startsWith("chrome-error://") ||
          title.includes("error") ||
          hasConnectionErrorText
        ) {
          setIframeFailure("blocked-or-failed");
          return;
        }
      } catch {
        setIframeFailure(null);
        return;
      }
      setIframeFailure(null);
    }, 2500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [url, iframeLoadedToken, iframePolicyBlocked]);

  useEffect(() => {
    void fetchBookmarks();
  }, [fetchBookmarks]);

  useEffect(() => {
    if (!bookmarksMenuOpen) {
      setBookmarksMenuPosition(null);
      return;
    }
    const updatePosition = () => {
      const trigger = bookmarksTriggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const menuWidth = 320;
      const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
      const top = Math.max(8, rect.bottom + 6);
      const maxHeight = Math.max(120, window.innerHeight - top - 8);
      setBookmarksMenuPosition({ top, left, maxHeight });
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      const menu = bookmarksMenuRef.current;
      const trigger = bookmarksTriggerRef.current;
      if (menu?.contains(target) || trigger?.contains(target)) return;
      setBookmarksMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setBookmarksMenuOpen(false);
      }
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [bookmarksMenuOpen]);

  // Extension toolbar/menu data lives in the managed browser; refresh once it
  // reports running and whenever the extensions menu opens.
  useEffect(() => {
    if (sidecarStatus?.status === "running") {
      void refreshToolbarExtensions();
    }
  }, [sidecarStatus?.status, refreshToolbarExtensions]);

  useEffect(() => {
    if (!extensionsMenuOpen) {
      setExtensionsMenuPosition(null);
      return;
    }
    void refreshToolbarExtensions();
    const updatePosition = () => {
      const trigger = extensionsTriggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const menuWidth = 320;
      const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
      const top = Math.max(8, rect.bottom + 6);
      const maxHeight = Math.max(120, window.innerHeight - top - 8);
      setExtensionsMenuPosition({ top, left, maxHeight });
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      const menu = extensionsMenuRef.current;
      const trigger = extensionsTriggerRef.current;
      if (menu?.contains(target) || trigger?.contains(target)) return;
      setExtensionsMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setExtensionsMenuOpen(false);
      }
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [extensionsMenuOpen, refreshToolbarExtensions]);

  const allTopLevelNodes = bookmarks
    ? normalizeBookmarkNodes([
        ...bookmarks.roots.bookmark_bar.children,
        ...bookmarks.roots.other.children,
      ])
    : [];

  const bookmarkFolderOptions: BookmarkFolderOption[] = (() => {
    if (!bookmarks) return [];
    const options: BookmarkFolderOption[] = [];
    const pushFolderOptions = (nodes: BookmarkNode[], parentLabel: string) => {
      for (const node of normalizeBookmarkNodes(nodes)) {
        if (node.type !== "folder") continue;
        const label = `${parentLabel} / ${node.name}`;
        options.push({ id: node.id, label });
        pushFolderOptions(node.children, label);
      }
    };
    options.push({ id: bookmarks.roots.bookmark_bar.id, label: bookmarks.roots.bookmark_bar.name });
    pushFolderOptions(bookmarks.roots.bookmark_bar.children, bookmarks.roots.bookmark_bar.name);
    options.push({ id: bookmarks.roots.other.id, label: bookmarks.roots.other.name });
    pushFolderOptions(bookmarks.roots.other.children, bookmarks.roots.other.name);
    return options;
  })();

  const renderDropdownNodes = (nodes: BookmarkNode[], depth = 0): ReactNode => {
    return normalizeBookmarkNodes(nodes).map((node) => {
      if (node.type === "folder") {
        return (
          <div key={node.id} className="space-y-1">
            <div
              className="flex items-center gap-2 px-2 py-1 text-xs font-medium text-muted-foreground"
              style={{ marginLeft: `${depth * 10}px` }}
            >
              <Folder className="h-3.5 w-3.5" />
              <span className="truncate">{node.name}</span>
            </div>
            {node.children.length > 0 ? (
              renderDropdownNodes(node.children, depth + 1)
            ) : (
              <div className="px-2 py-1 text-xs text-muted-foreground" style={{ marginLeft: `${(depth + 1) * 10}px` }}>
                Empty
              </div>
            )}
          </div>
        );
      }
      return (
        <button
          key={node.id}
          type="button"
          onClick={() => {
            void openBookmarkUrl(node);
          }}
          className="flex w-full items-center rounded px-2 py-1.5 text-left text-sm text-foreground hover:bg-muted"
          style={{ marginLeft: `${depth * 10}px` }}
        >
          <span className="truncate">{node.name}</span>
        </button>
      );
    });
  };

  const renderManagerNodes = (nodes: BookmarkNode[], parentId: string, depth = 0): ReactNode => {
    return normalizeBookmarkNodes(nodes).map((node) => {
      return (
        <div key={node.id} className="space-y-1">
          <div className="flex items-center gap-2 rounded border border-border/70 px-2 py-1">
            <div style={{ marginLeft: `${depth * 14}px` }} className="flex items-center gap-1.5 min-w-0 flex-1">
              <span className="truncate text-xs text-foreground">{node.name}</span>
            </div>
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded border border-border hover:bg-muted"
              onClick={() => {
                openManagerEditDialog(node, parentId);
              }}
              title="Edit"
              aria-label="Edit"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded border border-border text-destructive hover:bg-destructive/10"
              onClick={() => {
                void deleteNode(node.id);
              }}
              title="Delete"
              aria-label="Delete"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
          {node.type === "folder" && node.children.length > 0 ? renderManagerNodes(node.children, node.id, depth + 1) : null}
        </div>
      );
    });
  };

  const canGoBack =
    activeEngine === "sidecar"
      ? Boolean(activeTabHistory?.canGoBack)
      : iframeHistoryIndexRef.current > 0;
  const canGoForward =
    activeEngine === "sidecar"
      ? Boolean(activeTabHistory?.canGoForward)
      : iframeHistoryIndexRef.current >= 0 &&
        iframeHistoryIndexRef.current < iframeHistoryRef.current.length - 1;

  const backHistoryEntries = useMemo(() => {
    if (!activeTabHistory || activeTabHistory.currentIndex <= 0) return [];
    return activeTabHistory.entries.slice(0, activeTabHistory.currentIndex).reverse();
  }, [activeTabHistory]);

  const forwardHistoryEntries = useMemo(() => {
    if (!activeTabHistory) return [];
    return activeTabHistory.entries.slice(activeTabHistory.currentIndex + 1);
  }, [activeTabHistory]);

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <Header />
      <div className="flex flex-1 min-h-0 flex-col overflow-hidden bg-(--gutter)">
        <div className="grid grid-cols-1 items-center gap-3 border-b border-border/70 bg-[#F1E4D3] px-4 py-2 text-sm text-muted-foreground lg:grid-cols-[auto_minmax(0,1fr)_auto]">
          <div className="flex items-center gap-1.5 truncate">
            <button
              type="button"
              onClick={navigateBack}
              onContextMenu={(event) => {
                if (activeEngine !== "sidecar" || backHistoryEntries.length === 0) return;
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                setHistoryMenu({ direction: "back", top: rect.bottom + 6, left: rect.left });
              }}
              disabled={!canGoBack}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-transparent text-foreground hover:border-border hover:bg-muted disabled:opacity-35 disabled:pointer-events-none"
              aria-label={t("editor:browser.back")}
              title={
                backHistoryEntries.length > 0
                  ? `${t("editor:browser.back")} (right-click for history)`
                  : t("editor:browser.back")
              }
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={navigateForward}
              onContextMenu={(event) => {
                if (activeEngine !== "sidecar" || forwardHistoryEntries.length === 0) return;
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                setHistoryMenu({ direction: "forward", top: rect.bottom + 6, left: rect.left });
              }}
              disabled={!canGoForward}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-transparent text-foreground hover:border-border hover:bg-muted disabled:opacity-35 disabled:pointer-events-none"
              aria-label={t("editor:browser.forward")}
              title={
                forwardHistoryEntries.length > 0
                  ? `${t("editor:browser.forward")} (right-click for history)`
                  : t("editor:browser.forward")
              }
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={reloadPage}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-transparent text-foreground hover:border-border hover:bg-muted"
              aria-label={t("editor:browser.reload")}
              title={t("editor:browser.reload")}
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <input
                ref={addressInputRef}
                type="text"
                value={addressValue}
                onFocus={() => setAddressFocused(true)}
                onBlur={() => {
                  window.setTimeout(() => setAddressFocused(false), 160);
                }}
                onChange={(event) => setAddressValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setAddressFocused(false);
                    addressInputRef.current?.blur();
                    return;
                  }
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  setAddressFocused(false);
                  const nextUrl = normalizeEnteredUrl(addressValue);
                  const activeSidecar = sidecarTabsRef.current.find((tab) => tab.active);
                  if (activeSidecar && nextUrl) {
                    useBrowserStore
                      .getState()
                      .updateFavoriteForLiveTab(activeSidecar.id, activeSidecar.url, nextUrl, activeRoom);
                  }
                  setAppMode("browse", nextUrl);
                  setAddressValue(toAddressBarValue(nextUrl));
                  if (activeEngine === "sidecar") {
                    focusSidecar();
                  }
                }}
                placeholder={t("editor:browser.noUrl")}
                className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-3 text-sm text-foreground shadow-sm outline-none ring-offset-background focus:ring-2 focus:ring-ring"
              />
              {addressFocused && historySuggestions.length > 0 && (
                <div
                  role="listbox"
                  aria-label="Browsing history suggestions"
                  className="absolute inset-x-0 top-full z-50 mt-1 max-h-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg"
                >
                  {historySuggestions.map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      role="option"
                      aria-selected={false}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        setAddressFocused(false);
                        const activeSidecar = sidecarTabsRef.current.find((tab) => tab.active);
                        if (activeSidecar) {
                          useBrowserStore
                            .getState()
                            .updateFavoriteForLiveTab(activeSidecar.id, activeSidecar.url, entry.url, activeRoom);
                        }
                        setAppMode("browse", entry.url);
                        setAddressValue(toAddressBarValue(entry.url));
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-muted"
                    >
                      <Clock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-foreground">
                          {entry.title || displayDomainFor(entry.url)}
                        </div>
                        <div className="truncate text-[11px] text-muted-foreground">
                          {entry.url}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => void openBookmarkDialog()}
              className={`inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent hover:border-border hover:bg-muted ${
                existingBookmarkMatch ? "text-amber-700 dark:text-amber-400" : "text-foreground"
              }`}
              title={existingBookmarkMatch ? "Edit bookmark" : "Save bookmark"}
              aria-label={existingBookmarkMatch ? "Edit bookmark" : "Save bookmark"}
            >
              <Bookmark
                className={`h-4 w-4 ${existingBookmarkMatch ? "fill-current" : ""}`}
              />
            </button>
            <button
              type="button"
              onClick={() => {
                setManagerOpen(true);
              }}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-foreground hover:border-border hover:bg-muted"
              title="Bookmark manager"
              aria-label="Bookmark manager"
            >
              <BookMarked className="h-4 w-4" />
            </button>
            <button
              ref={bookmarksTriggerRef}
              type="button"
              onClick={() => {
                setBookmarksMenuOpen((open) => !open);
              }}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-foreground hover:border-border hover:bg-muted"
              title="Bookmarks"
              aria-label="Bookmarks"
              aria-expanded={bookmarksMenuOpen}
            >
              <Icon iconNode={folderBookmarkIconNode} className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={openTagsCloud}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-foreground hover:border-border hover:bg-muted"
              title="Tags"
              aria-label="Tags"
            >
              <Tags className="h-4 w-4" />
            </button>
            {toolbarExtensions
              .filter((extension) => extension.enabled && extension.pinned)
              .map((extension) => (
                <button
                  key={extension.id}
                  type="button"
                  onClick={(event) => {
                    triggerExtensionAction(extension, event.currentTarget);
                  }}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-foreground hover:border-border hover:bg-muted"
                  title={extension.name}
                  aria-label={extension.name}
                >
                  {extension.iconDataUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={extension.iconDataUrl} alt="" className="h-4 w-4" />
                  ) : (
                    <Puzzle className="h-4 w-4" />
                  )}
                </button>
              ))}
            <button
              ref={extensionsTriggerRef}
              type="button"
              onClick={() => {
                setExtensionsMenuOpen((open) => !open);
              }}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-foreground hover:border-border hover:bg-muted"
              title="Extensions"
              aria-label="Extensions"
              aria-expanded={extensionsMenuOpen}
            >
              <Blocks className="h-4 w-4" />
            </button>
            {storeExtensionUrl ? (
              <button
                type="button"
                onClick={handleInstallStoreExtension}
                disabled={installingStoreExtension || storeExtensionInstalled}
                className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-foreground hover:border-border hover:bg-muted disabled:opacity-50 disabled:hover:border-transparent disabled:hover:bg-transparent"
                title={
                  storeExtensionInstalled
                    ? "Extension already installed"
                    : "Add this extension to Cabinet"
                }
                aria-label={
                  storeExtensionInstalled
                    ? "Extension already installed"
                    : "Add this extension to Cabinet"
                }
              >
                {installingStoreExtension ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <PackagePlus className="h-4 w-4" />
                )}
              </button>
            ) : null}
          </div>
          <div className="flex justify-end gap-2">
            {url && url !== "about:blank" ? (
              <button
                type="button"
                onClick={handleAskAiAboutActiveTab}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background/80 px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs hover:bg-accent transition-colors"
                title="Ask a Cabinet agent about the current webpage"
                aria-label="Ask AI about this page"
              >
                <Sparkles className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" />
                Ask AI
              </button>
            ) : null}
            {url ? (
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t("editor:browser.openExternally")}
              </a>
            ) : null}
          </div>
        </div>
        {historyMenu && (
          <div
            ref={historyMenuRef}
            role="menu"
            className="fixed z-50 w-72 max-h-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg"
            style={{ top: historyMenu.top, left: historyMenu.left }}
          >
            {(historyMenu.direction === "back" ? backHistoryEntries : forwardHistoryEntries).map(
              (entry) => (
                <button
                  key={entry.id}
                  type="button"
                  role="menuitem"
                  onClick={() => void jumpToHistoryEntry(entry.id)}
                  className="flex w-full flex-col rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-muted"
                >
                  <span className="truncate font-medium text-foreground">
                    {entry.title || displayDomainFor(entry.url)}
                  </span>
                  <span className="truncate text-[11px] text-muted-foreground">{entry.url}</span>
                </button>
              ),
            )}
          </div>
        )}
        <div
          ref={containerRef}
          className="relative flex-1 min-h-0 rounded-[20px] overflow-hidden bg-background"
          style={{
            transform: "translate3d(0, 0, 0)",
            clipPath: "inset(0% 0% 0% 0% round 20px)",
            isolation: "isolate",
          }}
        >
          {activeEngine === "sidecar" ? (
            <div
              ref={sidecarPaneRef}
              className="flex h-full w-full flex-col bg-background"
              onClick={focusSidecar}
            >
              <div
                ref={sidecarContentRef}
                className="flex flex-1 items-center justify-center p-6 text-center"
              >
                {sidecarStatus?.status === "downloading" ? (
                  <div className="text-sm text-muted-foreground">
                    Downloading Cabinet Browser…
                    {sidecarStatus.download && sidecarStatus.download.totalBytes > 0
                      ? ` ${(sidecarStatus.download.downloadedBytes / 1048576).toFixed(0)} / ${(sidecarStatus.download.totalBytes / 1048576).toFixed(0)} MB`
                      : ""}
                  </div>
                ) : sidecarStatus?.status === "running" ? (
                  isChromiumHost ? (
                    host.capabilities.layout ? (
                      // The fork draws the active tab's WebContents into this
                      // region, so the DOM underneath only needs a quiet
                      // surface while the page arrives. No separate-window
                      // copy: there is no second window to point at.
                      <div className="flex items-center gap-2 text-sm text-muted-foreground/70">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Loading page…
                      </div>
                    ) : (
                      // P1 extension host: the page is a real Chrome tab in
                      // this window's own tab strip, not content this app
                      // can position. Offer a jump back to it.
                      <div className="space-y-3">
                        <div className="text-sm text-muted-foreground">
                          This page is open in a browser tab
                        </div>
                        <div className="flex items-center justify-center">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              focusSidecar();
                            }}
                            className="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs text-foreground hover:bg-muted"
                          >
                            Show tab
                          </button>
                        </div>
                      </div>
                    )
                  ) : (
                  <div className="space-y-3">
                    <div className="text-sm text-muted-foreground">
                      The Cabinet Browser is open in a separate window
                    </div>
                    <div className="flex items-center justify-center gap-4">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          focusSidecar();
                        }}
                        className="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs text-foreground hover:bg-muted"
                      >
                        Show browser
                      </button>
                    </div>
                  </div>
                  )
                ) : (
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Starting Cabinet Browser…
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              <iframe
                key={`${url || "about:blank"}:${iframeReloadKey}`}
                ref={iframeRef}
                title={t("editor:browser.openExternally")}
                src={url || "about:blank"}
                onLoad={() => {
                  iframeLoadedTokenRef.current = iframeLoadTokenRef.current;
                  setIframeLoadedToken(iframeLoadTokenRef.current);

                  // Same-origin auto-import fallback for web browsers
                  const iframe = iframeRef.current;
                  const is3dModel = selectedPath && (selectedPath.toLowerCase().endsWith(".glb") || selectedPath.toLowerCase().endsWith(".gltf"));
                  if (iframe && is3dModel && url?.includes("/threejs-editor/")) {
                    handleIframeAutoImportGlb(iframe, selectedPath);
                  }
                }}
                className="h-full w-full border-0 bg-transparent"
                style={{
                  clipPath: "inset(0% 0% 0% 0% round 20px)",
                  borderRadius: "20px",
                  overflow: "hidden",
                }}
                sandbox="allow-same-origin allow-scripts allow-forms allow-modals allow-downloads allow-top-navigation-by-user-activation"
              />
              {iframeFailure ? (
                <div className="absolute inset-0 flex items-center justify-center bg-background/85 p-6 text-center">
                  <div className="max-w-md rounded border border-border bg-background px-4 py-3 text-sm text-muted-foreground">
                    <div>This page can’t be rendered in an iframe.</div>
                    {url ? (
                      <button
                        type="button"
                        onClick={() => openExternalUrl(url)}
                        className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:bg-muted transition-colors"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        Open in new tab
                      </button>
                    ) : (
                      <div className="mt-1">Use “Open externally”.</div>
                    )}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
      {bookmarksMenuOpen && bookmarksMenuPosition ? (
        <div
          ref={bookmarksMenuRef}
          className="fixed z-120 w-[320px] rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
          style={{ top: bookmarksMenuPosition.top, left: bookmarksMenuPosition.left }}
        >
          <div className="overflow-auto" style={{ maxHeight: `${bookmarksMenuPosition.maxHeight}px` }}>
            {bookmarksLoading ? (
              <div className="px-2 py-1.5 text-sm text-muted-foreground">Loading...</div>
            ) : allTopLevelNodes.length > 0 ? (
              renderDropdownNodes(allTopLevelNodes)
            ) : (
              <div className="px-2 py-1.5 text-sm text-muted-foreground">No bookmarks</div>
            )}
          </div>
        </div>
      ) : null}
      {extensionsMenuOpen && extensionsMenuPosition ? (
        <div
          ref={extensionsMenuRef}
          className="fixed z-120 w-[320px] rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
          style={{ top: extensionsMenuPosition.top, left: extensionsMenuPosition.left }}
        >
          <div className="overflow-auto" style={{ maxHeight: `${extensionsMenuPosition.maxHeight}px` }}>
            {toolbarExtensions.length > 0 ? (
              toolbarExtensions.map((extension) => (
                <div
                  key={extension.id}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted"
                >
                  <button
                    type="button"
                    disabled={!extension.enabled}
                    onClick={() => {
                      setExtensionsMenuOpen(false);
                      const anchor = extensionsTriggerRef.current;
                      if (anchor) triggerExtensionAction(extension, anchor);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:opacity-50"
                    title={extension.name}
                  >
                    {extension.iconDataUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={extension.iconDataUrl} alt="" className="h-4 w-4 shrink-0" />
                    ) : (
                      <Puzzle className="h-4 w-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">{extension.name}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      toggleExtensionPinned(extension);
                    }}
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
                    title={extension.pinned ? "Unpin from toolbar" : "Pin to toolbar"}
                    aria-label={extension.pinned ? `Unpin ${extension.name}` : `Pin ${extension.name}`}
                  >
                    {extension.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                  </button>
                </div>
              ))
            ) : (
              <div className="px-2 py-1.5 text-sm text-muted-foreground">No extensions installed</div>
            )}
          </div>
        </div>
      ) : null}
      <Dialog open={bookmarkDialogOpen} onOpenChange={setBookmarkDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Bookmark</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">Title</div>
              <input
                value={bookmarkTitle}
                onChange={(event) => setBookmarkTitle(event.target.value)}
                className="h-9 w-full rounded border border-border bg-background px-3 text-sm text-foreground"
              />
            </div>
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">URL</div>
              <input
                value={bookmarkUrl}
                onChange={(event) => setBookmarkUrl(event.target.value)}
                className="h-9 w-full rounded border border-border bg-background px-3 text-sm text-foreground"
              />
            </div>
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">Tags</div>
              <input
                value={bookmarkTags}
                onChange={(event) => setBookmarkTags(event.target.value)}
                placeholder="tag1, tag2"
                className="h-9 w-full rounded border border-border bg-background px-3 text-sm text-foreground"
              />
            </div>
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">Folder</div>
              <select
                value={bookmarkParentId}
                onChange={(event) => setBookmarkParentId(event.target.value)}
                className="h-9 w-full rounded border border-border bg-background px-3 text-sm text-foreground"
              >
                {bookmarkFolderOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <DialogFooter className="gap-2">
            <button
              type="button"
              className="inline-flex h-8 items-center rounded border border-border px-2 text-xs hover:bg-muted"
              onClick={() => {
                setBookmarkDialogOpen(false);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="inline-flex h-8 items-center rounded border border-border px-2 text-xs hover:bg-muted"
              onClick={() => {
                void saveBookmarkFromDialog();
              }}
            >
              Save
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={managerEditDialogOpen} onOpenChange={(open) => {
        setManagerEditDialogOpen(open);
        if (!open) {
          setManagerEditNodeId(null);
          setManagerOpen(true);
        }
      }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit bookmark</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">Title</div>
              <input
                value={managerEditTitle}
                onChange={(event) => setManagerEditTitle(event.target.value)}
                className="h-9 w-full rounded border border-border bg-background px-3 text-sm text-foreground"
              />
            </div>
            {managerEditNodeType === "url" ? (
              <>
                <div className="space-y-1">
                  <div className="text-xs text-muted-foreground">URL</div>
                  <input
                    value={managerEditUrl}
                    onChange={(event) => setManagerEditUrl(event.target.value)}
                    className="h-9 w-full rounded border border-border bg-background px-3 text-sm text-foreground"
                  />
                </div>
                <div className="space-y-1">
                  <div className="text-xs text-muted-foreground">Tags</div>
                  <input
                    value={managerEditTags}
                    onChange={(event) => setManagerEditTags(event.target.value)}
                    placeholder="tag1, tag2"
                    className="h-9 w-full rounded border border-border bg-background px-3 text-sm text-foreground"
                  />
                </div>
                <div className="space-y-1">
                  <div className="text-xs text-muted-foreground">Folder</div>
                  <select
                    value={managerEditParentId}
                    onChange={(event) => setManagerEditParentId(event.target.value)}
                    className="h-9 w-full rounded border border-border bg-background px-3 text-sm text-foreground"
                  >
                    {bookmarkFolderOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            ) : null}
          </div>
          <DialogFooter className="gap-2">
            <button
              type="button"
              className="inline-flex h-8 items-center rounded border border-border px-2 text-xs hover:bg-muted"
              onClick={() => {
                setManagerEditDialogOpen(false);
                setManagerEditNodeId(null);
                setManagerOpen(true);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="inline-flex h-8 items-center rounded border border-border px-2 text-xs hover:bg-muted"
              onClick={() => {
                void saveManagerEditDialog();
              }}
            >
              Save
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={managerOpen} onOpenChange={setManagerOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Bookmark manager</DialogTitle>
            <DialogDescription>Manage bookmarks and folders</DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] space-y-2 overflow-auto pr-1">
            {bookmarks ? (
              <>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Bookmarks bar</div>
                  {bookmarks.roots.bookmark_bar.children.length > 0 ? (
                    renderManagerNodes(bookmarks.roots.bookmark_bar.children, bookmarks.roots.bookmark_bar.id)
                  ) : (
                    <div className="rounded border border-dashed border-border px-2 py-2 text-xs text-muted-foreground">Empty</div>
                  )}
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Other bookmarks</div>
                  {bookmarks.roots.other.children.length > 0 ? (
                    renderManagerNodes(bookmarks.roots.other.children, bookmarks.roots.other.id)
                  ) : (
                    <div className="rounded border border-dashed border-border px-2 py-2 text-xs text-muted-foreground">Empty</div>
                  )}
                </div>
              </>
            ) : (
              <div className="rounded border border-dashed border-border px-2 py-2 text-xs text-muted-foreground">
                {bookmarksLoading ? "Loading..." : "No data"}
              </div>
            )}
          </div>
          <DialogFooter className="gap-2 sm:justify-between">
            <button
              type="button"
              className="inline-flex h-8 items-center gap-1 rounded border border-border px-2 text-xs hover:bg-muted"
              onClick={() => {
                void createFolder();
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              New folder
            </button>
            <button
              type="button"
              className="inline-flex h-8 items-center rounded border border-border px-2 text-xs hover:bg-muted"
              onClick={() => {
                setManagerOpen(false);
              }}
            >
              Done
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
