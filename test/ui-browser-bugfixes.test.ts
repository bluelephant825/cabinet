import test from "node:test";
import assert from "node:assert/strict";
import { useAppStore } from "../src/stores/app-store";
import { mergeLiveTabsIntoOpenTabs, useBrowserStore } from "../src/stores/browser-store";
import { pickBreadcrumbDisplayMode } from "../src/components/layout/viewer-breadcrumb";

test("app nav history records view mode switches (RSS <-> Browse <-> Canvas <-> Edit) for top-bar Back/Forward", () => {
  const original = useAppStore.getState();
  const prevWindow = globalThis.window;
  const prevPopStateEvent = globalThis.PopStateEvent;
  let currentPath = "/room/work/notes";
  let popCount = 0;

  // Minimal window + PopStateEvent stub for goBack / goForward
  (globalThis as unknown as { PopStateEvent: unknown }).PopStateEvent = class FakePopStateEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
  };
  const fakeWindow = {
    location: {
      get pathname() {
        return currentPath;
      },
    },
    history: {
      replaceState: (_s: unknown, _t: string, url: string) => {
        currentPath = url;
      },
    },
    dispatchEvent: () => {
      popCount += 1;
      return true;
    },
  };
  (globalThis as unknown as { window: unknown }).window = fakeWindow;

  try {
    useAppStore.setState({
      ...original,
      appMode: "edit",
      navHistory: [],
      navModes: [],
      navIndex: -1,
      canGoBack: false,
      canGoForward: false,
    });

    const store = useAppStore.getState();
    store.recordNav("/room/work/notes", "edit");
    store.recordNav("/room/work/-/rss", "edit");
    store.recordNav("/room/work/-/rss", "browse");
    store.recordNav("/room/work/notes", "canvas");

    let state = useAppStore.getState();
    assert.deepEqual(state.navHistory, [
      "/room/work/notes",
      "/room/work/-/rss",
      "/room/work/-/rss",
      "/room/work/notes",
    ]);
    assert.deepEqual(state.navModes, ["edit", "edit", "browse", "canvas"]);
    assert.equal(state.navIndex, 3);
    assert.equal(state.canGoBack, true);
    assert.equal(state.canGoForward, false);

    // Back from canvas -> browse (different path, triggers popstate)
    state.goBack();
    state = useAppStore.getState();
    assert.equal(state.appMode, "browse");
    assert.equal(currentPath, "/room/work/-/rss");
    assert.equal(popCount, 1);

    // Back from browse -> RSS edit on SAME path (switches mode immediately without popstate)
    state.goBack();
    state = useAppStore.getState();
    assert.equal(state.appMode, "edit");
    assert.equal(currentPath, "/room/work/-/rss");
    assert.equal(popCount, 1);
    assert.equal(state.canGoForward, true);

    // Forward from RSS edit -> browse
    state.goForward();
    state = useAppStore.getState();
    assert.equal(state.appMode, "browse");
    assert.equal(currentPath, "/room/work/-/rss");
    assert.equal(popCount, 1);
  } finally {
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { PopStateEvent: unknown }).PopStateEvent = prevPopStateEvent;
    useAppStore.setState(original, true);
  }
});

test("pinned tab URL edit updates the favorite in place and never duplicates into openTabs", () => {
  const original = useBrowserStore.getState();
  try {
    useBrowserStore.setState({
      ...original,
      activeRoom: "work",
      tabs: [
        {
          id: "tab-yt",
          targetId: "tab-yt",
          url: "https://www.youtube.com/watch?v=A2bofDfRQV4",
          title: "Video",
          active: true,
        },
      ],
      tabRoomMap: { "tab-yt": "work" },
      workspaceLoadedRooms: { work: true },
      workspaceByRoom: {
        work: {
          version: 1,
          favorites: [
            {
              id: "fav-1",
              url: "https://www.youtube.com/watch?v=A2bofDfRQV4",
              title: "Video",
              tabId: "tab-yt",
            },
          ],
          folders: [],
          openTabs: [],
          lastActiveUrl: "https://www.youtube.com/watch?v=A2bofDfRQV4",
        },
      },
    });

    const updated = useBrowserStore
      .getState()
      .updateFavoriteForLiveTab(
        "tab-yt",
        "https://www.youtube.com/watch?v=A2bofDfRQV4",
        "https://youtube.com/",
        "work",
      );
    assert.equal(updated, true);

    const ws = useBrowserStore.getState().workspaceByRoom.work;
    assert.equal(ws.favorites.length, 1);
    assert.equal(ws.favorites[0].url, "https://youtube.com/");
    assert.equal(ws.favorites[0].tabId, "tab-yt");
    assert.equal(ws.openTabs.length, 0);

    // Even if the pinned tab navigates internally to another path, mergeLiveTabsIntoOpenTabs
    // must keep it excluded by tabId instead of spawning a new open tab.
    const merged = mergeLiveTabsIntoOpenTabs(
      ws.openTabs,
      [
        {
          id: "tab-yt",
          targetId: "tab-yt",
          url: "https://www.youtube.com/feed/subscriptions",
          title: "Subscriptions - YouTube",
          active: true,
        },
      ],
      ws,
    );
    assert.equal(merged.length, 0);
  } finally {
    useBrowserStore.setState(original, true);
  }
});

test("unpinFavorite moves a pinned tab back into openTabs cleanly", () => {
  const original = useBrowserStore.getState();
  try {
    useBrowserStore.setState({
      ...original,
      activeRoom: "work",
      tabs: [
        {
          id: "tab-1",
          targetId: "tab-1",
          url: "https://example.com/article",
          title: "Example Article",
          active: true,
        },
      ],
      tabRoomMap: { "tab-1": "work" },
      workspaceLoadedRooms: { work: true },
      workspaceByRoom: {
        work: {
          version: 1,
          favorites: [
            {
              id: "fav-1",
              url: "https://example.com/article",
              title: "Example Article",
              tabId: "tab-1",
            },
          ],
          folders: [],
          openTabs: [],
          lastActiveUrl: "https://example.com/article",
        },
      },
    });

    useBrowserStore.getState().unpinFavorite("fav-1", "work");
    const ws = useBrowserStore.getState().workspaceByRoom.work;
    assert.equal(ws.favorites.length, 0);
    assert.equal(ws.openTabs.length, 1);
    assert.equal(ws.openTabs[0].url, "https://example.com/article");
    assert.equal(ws.openTabs[0].title, "Example Article");
    assert.equal(ws.openTabs[0].tabId, "tab-1");
  } finally {
    useBrowserStore.setState(original, true);
  }
});

test("mergeLiveTabsIntoOpenTabs updates newly arrived titles and never leaks old page title after navigation", () => {
  const initial = mergeLiveTabsIntoOpenTabs(
    [],
    [
      {
        id: "t1",
        targetId: "t1",
        url: "https://news.ycombinator.com/",
        title: "",
        active: true,
      },
    ],
    { favorites: [], folders: [] },
  );
  assert.equal(initial[0].title, "https://news.ycombinator.com/");

  const withTitle = mergeLiveTabsIntoOpenTabs(
    initial,
    [
      {
        id: "t1",
        targetId: "t1",
        url: "https://news.ycombinator.com/",
        title: "Hacker News",
        active: true,
      },
    ],
    { favorites: [], folders: [] },
  );
  assert.equal(withTitle[0].title, "Hacker News");

  // Navigating t1 to a new URL before its new title arrives should not keep "Hacker News"
  const navigated = mergeLiveTabsIntoOpenTabs(
    withTitle,
    [
      {
        id: "t1",
        targetId: "t1",
        url: "https://example.org/",
        title: "",
        active: true,
      },
    ],
    { favorites: [], folders: [] },
  );
  assert.equal(navigated[0].url, "https://example.org/");
  assert.equal(navigated[0].title, "https://example.org/");
});

test("closeBrowserTab removes live + saved tab on first click and syncs browseUrl to next active tab", async () => {
  const originalBrowser = useBrowserStore.getState();
  const originalApp = useAppStore.getState();
  const prevFetch = globalThis.fetch;

  const remainingTabs = [
    {
      id: "tab-2",
      targetId: "tab-2",
      url: "https://docs.example.com/",
      title: "Docs",
      active: true,
    },
  ];
  let closeCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/browser/tabs/tab-1")) {
      closeCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("/api/browser/tabs")) {
      return new Response(JSON.stringify({ tabs: remainingTabs }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    useAppStore.setState({
      ...originalApp,
      appMode: "browse",
      browseUrl: "https://closing.example.com/final",
      browseNavigationRequest: null,
    });
    useBrowserStore.setState({
      ...originalBrowser,
      activeRoom: "work",
      tabs: [
        {
          id: "tab-1",
          targetId: "tab-1",
          url: "https://closing.example.com/final",
          title: "Closing",
          active: true,
        },
        ...remainingTabs.map((t) => ({ ...t, active: false })),
      ],
      tabRoomMap: { "tab-1": "other-room", "tab-2": "work" },
      workspaceLoadedRooms: { work: true, "other-room": true },
      workspaceByRoom: {
        work: {
          version: 1,
          favorites: [],
          folders: [],
          openTabs: [
            { url: "https://closing.example.com/initial", title: "Closing" },
            { tabId: "tab-2", url: "https://docs.example.com/", title: "Docs" },
          ],
          lastActiveUrl: "https://closing.example.com/final",
        },
        "other-room": {
          version: 1,
          favorites: [],
          folders: [],
          openTabs: [
            { tabId: "tab-1", url: "https://closing.example.com/final", title: "Closing" },
          ],
          lastActiveUrl: "https://closing.example.com/final",
        },
      },
    });

    await useBrowserStore.getState().closeBrowserTab("tab-1", {
      room: "work",
      url: "https://closing.example.com/initial",
    });

    assert.equal(closeCalls, 1);
    const bState = useBrowserStore.getState();
    assert.equal(bState.tabs.length, 1);
    assert.equal(bState.tabs[0].id, "tab-2");
    assert.equal(bState.tabs[0].active, true);
    assert.equal(bState.workspaceByRoom.work.openTabs.length, 1);
    assert.equal(bState.workspaceByRoom.work.openTabs[0].url, "https://docs.example.com/");
    assert.equal(bState.workspaceByRoom["other-room"].openTabs.length, 0);
    assert.equal(useAppStore.getState().browseUrl, "https://docs.example.com/");
  } finally {
    globalThis.fetch = prevFetch;
    useBrowserStore.setState(originalBrowser, true);
    useAppStore.setState(originalApp, true);
  }
});

test("pickBreadcrumbDisplayMode collapses overflowing file paths to parent folder cleanly", () => {
  assert.equal(
    pickBreadcrumbDisplayMode({
      availableWidth: 400,
      fullWidth: 260,
      parentPathWidth: 160,
      hasAncestors: true,
    }),
    "full",
  );
  assert.equal(
    pickBreadcrumbDisplayMode({
      availableWidth: 220,
      fullWidth: 320,
      parentPathWidth: 180,
      hasAncestors: true,
    }),
    "parent-path",
  );
  assert.equal(
    pickBreadcrumbDisplayMode({
      availableWidth: 120,
      fullWidth: 320,
      parentPathWidth: 180,
      hasAncestors: true,
    }),
    "parent-only",
  );
  assert.equal(
    pickBreadcrumbDisplayMode({
      availableWidth: 100,
      fullWidth: 200,
      parentPathWidth: 0,
      hasAncestors: false,
    }),
    "full",
  );
});

test("setTabs assigns a newly opened foreground link tab to the active room and marks it active", () => {
  const original = useBrowserStore.getState();
  try {
    useBrowserStore.setState({
      ...original,
      activeRoom: "work",
      tabs: [
        {
          id: "tab-a",
          targetId: "tab-a",
          url: "https://source.example.com/",
          title: "Source Page",
          active: true,
        },
      ],
      tabRoomMap: { "tab-a": "work" },
      workspaceLoadedRooms: { work: true },
      workspaceByRoom: {
        work: {
          version: 1,
          favorites: [],
          folders: [],
          openTabs: [
            {
              url: "https://source.example.com/",
              title: "Source Page",
              tabId: "tab-a",
            },
          ],
          lastActiveUrl: "https://source.example.com/",
        },
      },
    });

    // User clicks a target="_blank" link in tab-a; daemon reports tab-b as active.
    useBrowserStore.getState().setTabs([
      {
        id: "tab-a",
        targetId: "tab-a",
        url: "https://source.example.com/",
        title: "Source Page",
        active: false,
      },
      {
        id: "tab-b",
        targetId: "tab-b",
        url: "https://dest.example.com/article",
        title: "Destination Article",
        active: true,
      },
    ]);

    const state = useBrowserStore.getState();
    assert.equal(state.tabRoomMap["tab-b"], "work");
    assert.equal(state.tabs.find((t) => t.id === "tab-a")?.active, false);
    assert.equal(state.tabs.find((t) => t.id === "tab-b")?.active, true);
    const ws = state.workspaceByRoom.work;
    assert.equal(ws.lastActiveUrl, "https://dest.example.com/article");
    assert.ok(
      ws.openTabs.some((t) => t.tabId === "tab-b" && t.url === "https://dest.example.com/article"),
      "new foreground link tab should be merged into room openTabs with its live tabId",
    );
  } finally {
    useBrowserStore.setState(original, true);
  }
});
