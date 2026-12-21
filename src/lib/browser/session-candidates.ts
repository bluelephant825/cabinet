import type { BrowserWorkspace, SidecarTab } from "./sidecar-client";

export type RoomSnapshotCandidate = {
  id: string;
  url: string;
  title: string;
  group?: string;
  active: boolean;
  live: boolean;
};

function normalizeUrlKey(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.hash = "";
    const p = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.origin.toLowerCase()}${p}${u.search}`;
  } catch {
    return raw.trim();
  }
}

function isHttpUrl(raw: string | null | undefined): raw is string {
  if (typeof raw !== "string") return false;
  return /^https?:\/\//i.test(raw.trim());
}

function isNonDurableFlags(item: {
  private?: boolean;
  incognito?: boolean;
  agentOwned?: boolean;
}): boolean {
  return item.private === true || item.incognito === true || item.agentOwned === true;
}

function isPlaceholderBlankUrl(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  return trimmed === "" || trimmed === "about:blank";
}

/**
 * Pure browser-safe collector reconciling live Chromium tabs for a room with
 * saved `browser-workspace.json` entries (`favorites`, `folders`, `openTabs`).
 *
 * - Binds each live tab at most once by `tabId` or normalized URL so live tabs
 *   do not double-count their saved slot.
 * - Preserves legitimate duplicate URLs with distinct saved IDs.
 * - Excludes private, incognito, agent-owned, and non-http(s) URLs.
 * - Ignores Chromium's lone placeholder `about:blank` tab from `excludedCount`.
 */
export function collectRoomSnapshotCandidates(
  roomTabs: SidecarTab[],
  workspace: BrowserWorkspace | undefined,
): {
  candidates: RoomSnapshotCandidate[];
  excludedCount: number;
  activeItemId?: string;
} {
  const candidates: RoomSnapshotCandidate[] = [];
  const matchedLiveIds = new Set<string>();
  const usedIds = new Set<string>();
  let excludedCount = 0;

  const isSingleBlankLive =
    roomTabs.length === 1 &&
    !isNonDurableFlags(roomTabs[0]) &&
    isPlaceholderBlankUrl(roomTabs[0].url);

  const uniqueId = (preferred: string | undefined, fallback: string): string => {
    const base = preferred?.trim() || fallback;
    let id = base;
    let bump = 0;
    while (usedIds.has(id)) {
      bump += 1;
      id = `${base}-${bump}`;
    }
    usedIds.add(id);
    return id;
  };

  const claimLiveTab = (
    tabId: string | undefined,
    urlKey: string,
  ): SidecarTab | undefined => {
    if (tabId) {
      const byId = roomTabs.find((t) => !matchedLiveIds.has(t.id) && t.id === tabId);
      if (byId) {
        matchedLiveIds.add(byId.id);
        return byId;
      }
    }
    const byUrl = roomTabs.find(
      (t) =>
        !matchedLiveIds.has(t.id) &&
        !isNonDurableFlags(t) &&
        isHttpUrl(t.url) &&
        normalizeUrlKey(t.url) === urlKey,
    );
    if (byUrl) {
      matchedLiveIds.add(byUrl.id);
      return byUrl;
    }
    return undefined;
  };

  const pushSavedItem = (
    entry: {
      id?: string;
      tabId?: string;
      url?: string;
      title?: string;
      private?: boolean;
      incognito?: boolean;
      agentOwned?: boolean;
    },
    fallbackPrefix: string,
    index: number,
    group?: string,
  ) => {
    if (isNonDurableFlags(entry) || !isHttpUrl(entry.url)) {
      if (entry.tabId) {
        const claimed = roomTabs.find((t) => t.id === entry.tabId);
        if (claimed) matchedLiveIds.add(claimed.id);
      }
      excludedCount += 1;
      return;
    }
    const trimmedUrl = entry.url.trim();
    const urlKey = normalizeUrlKey(trimmedUrl);
    const live = claimLiveTab(entry.tabId, urlKey);
    if (live && (isNonDurableFlags(live) || !isHttpUrl(live.url))) {
      excludedCount += 1;
      return;
    }
    const effectiveUrl = live ? live.url.trim() : trimmedUrl;
    const effectiveTitle =
      live?.title?.trim() || entry.title?.trim() || effectiveUrl;
    const id = uniqueId(entry.id ?? live?.id, `${fallbackPrefix}-${index}`);
    candidates.push({
      id,
      url: effectiveUrl,
      title: effectiveTitle,
      ...(group ? { group } : {}),
      active: Boolean(live?.active),
      live: Boolean(live),
    });
  };

  if (workspace) {
    (workspace.favorites ?? []).forEach((fav, idx) => {
      pushSavedItem(fav, "fav", idx, "Favorites");
    });
    (workspace.folders ?? []).forEach((folder, fIdx) => {
      const groupName = folder.name?.trim() || undefined;
      (folder.items ?? []).forEach((item, iIdx) => {
        pushSavedItem(item, `folder-${fIdx}`, iIdx, groupName);
      });
    });
    (workspace.openTabs ?? []).forEach((tab, idx) => {
      pushSavedItem(tab, "saved-tab", idx);
    });
  }

  roomTabs.forEach((live, idx) => {
    if (matchedLiveIds.has(live.id)) return;
    if (isSingleBlankLive && isPlaceholderBlankUrl(live.url)) {
      return;
    }
    if (isNonDurableFlags(live) || !isHttpUrl(live.url)) {
      excludedCount += 1;
      return;
    }
    const effectiveUrl = live.url.trim();
    const id = uniqueId(live.id, `live-tab-${idx}`);
    candidates.push({
      id,
      url: effectiveUrl,
      title: live.title?.trim() || effectiveUrl,
      active: Boolean(live.active),
      live: true,
    });
  });

  let activeItemId = candidates.find((c) => c.active)?.id;
  if (!activeItemId && workspace?.lastActiveItemId) {
    const byLastId = candidates.find((c) => c.id === workspace.lastActiveItemId);
    if (byLastId) activeItemId = byLastId.id;
  }
  if (!activeItemId && isHttpUrl(workspace?.lastActiveUrl)) {
    const lastKey = normalizeUrlKey(workspace.lastActiveUrl);
    const byLastUrl = candidates.find((c) => normalizeUrlKey(c.url) === lastKey);
    if (byLastUrl) activeItemId = byLastUrl.id;
  }

  return { candidates, excludedCount, activeItemId };
}
