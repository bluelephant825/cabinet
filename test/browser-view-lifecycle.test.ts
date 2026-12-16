import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { useAppStore } from "../src/stores/app-store";

const source = fs.readFileSync(new URL("../src/components/layout/browser-view.tsx", import.meta.url), "utf8");
const sourceFile = ts.createSourceFile("browser-view.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let backSource = "";
let syncSource = "";
let navigationSource = "";
let loadTabsSource = "";
let refreshTabsSource = "";

function findEffect(node: ts.Node): void {
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(sourceFile) === "useCallback") {
    if (node.name.getText(sourceFile) === "loadSidecarTabs") loadTabsSource = node.initializer.arguments[0].getText(sourceFile);
    if (node.name.getText(sourceFile) === "refreshSidecarTabs") refreshTabsSource = node.initializer.arguments[0].getText(sourceFile);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(sourceFile) === "syncActiveSidecarTab" && node.initializer) syncSource = node.initializer.getText(sourceFile);
  if (ts.isVariableDeclaration(node) && node.name.getText(sourceFile) === "navigateBack" && node.initializer) backSource = node.initializer.getText(sourceFile);
  if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect") {
    const callback = node.arguments[0];
    if (callback?.getText(sourceFile).includes("const request = navigationRequest;")) navigationSource = callback.getText(sourceFile);
  }
  ts.forEachChild(node, findEffect);
}

findEffect(sourceFile);
assert.ok(backSource, "browser Back handler exists");
const backScript = ts.transpileModule(`(${backSource})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

assert.ok(syncSource, "active browser tab synchronization exists");
const syncScript = ts.transpileModule(`(${syncSource})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

for (const callback of [navigationSource, loadTabsSource, refreshTabsSource]) assert.ok(callback, "sidecar navigation and tab-refresh callbacks exist");
const [navigationScript, loadTabsScript, refreshTabsScript] = [navigationSource, loadTabsSource, refreshTabsSource].map((callback) => ts.transpileModule(`(${callback})`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText);

async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("browse intent versions protect newer navigation and distinguish session restoration", () => {
  const original = useAppStore.getState();
  try {
    original.setAppMode("browse", "https://offrun.dev/");
    const first = useAppStore.getState().browseNavigationRequest!;
    original.syncBrowseUrl("https://www.wikiwand.com/extension-installed");
    assert.equal(useAppStore.getState().browseUrl, first.url);
    original.setAppMode("browse", "https://example.com/newer");
    const newer = useAppStore.getState().browseNavigationRequest!;
    assert.ok(newer.version > first.version);
    original.completeBrowseNavigation(first.version);
    assert.equal(useAppStore.getState().browseNavigationRequest, newer);
    original.completeBrowseNavigation(newer.version);
    original.syncBrowseUrl("https://www.wikiwand.com/extension-installed");
    original.setAppMode("edit");
    original.setAppMode("browse");
    assert.equal(useAppStore.getState().browseNavigationRequest, null);
    assert.equal(useAppStore.getState().browseUrl, "https://www.wikiwand.com/extension-installed");
    original.setAppMode("browse", "https://offrun.dev/");
    original.setAppMode("edit");
    assert.equal(useAppStore.getState().browseNavigationRequest, null);
  } finally {
    useAppStore.setState(original, true);
  }
});

test("an existing active-tab echo cannot replace a pending explicit RSS URL", () => {
  let browseUrl = "https://offrun.dev/";
  const sync = vm.runInNewContext(syncScript, {
    activeEngineRef: { current: "sidecar" },
    normalizeSessionUrl: (url: string) => url,
    recordNavigation: () => {},
    useAppStore: { getState: () => ({ browseUrl, browseNavigationRequest: { version: 1, url: browseUrl } }) },
    suppressNextSidecarLoadRef: { current: false },
    isSidecarUrl: () => true,
    setAppMode: (_mode: string, url: string) => { browseUrl = url; },
    syncBrowseUrl: (url: string) => { browseUrl = url; },
  }) as (url: string) => void;
  sync("https://www.wikiwand.com/extension-installed");
  assert.equal(browseUrl, "https://offrun.dev/");
});

test("navigation completion refreshes metadata even when the title event arrived while pending", async () => {
  const request = { version: 1, url: "https://offrun.dev/" };
  let pending: typeof request | null = request;
  const tab = { id: "existing", targetId: "existing", url: "https://www.wikiwand.com/extension-installed", title: "Wikiwand", active: true };
  const sidecarTabsRef = { current: [tab] };
  let displayed = [tab], refreshes = 0;
  const effect = vm.runInNewContext(navigationScript, {
    activeEngine: "sidecar", navigationRequest: request,
    activeRoom: ".",
    restoreSidecarSessionRef: { current: false }, sidecarNavigationRef: { current: null },
    sidecarStatusRef: { current: { status: "running" } }, sidecarTabsLoadedRef: { current: true },
    sidecarTabsRef, pendingSidecarOpenRef: { current: null },
    useAppStore: { getState: () => ({ browseNavigationRequest: pending }) },
    loadSidecarTabs: async () => sidecarTabsRef.current,
    navigateSidecarTab: async () => ({ tab: { ...tab, url: request.url } }),
    setSidecarTabs: (tabs: typeof displayed) => { displayed = tabs; },
    storeSyncTabs: () => {},
    refreshActiveTabHistoryNow: () => Promise.resolve(),
    window: { setTimeout: () => 0 },
    completeBrowseNavigation: () => { pending = null; }, syncBrowseUrl: () => {},
    refreshSidecarTabs: () => { assert.equal(pending, null); refreshes++; displayed = [{ ...tab, url: request.url, title: "Offrun" }]; },
    setSidecarFailedUrl: () => assert.fail("navigation should succeed"),
  }) as () => () => void;
  const cleanup = effect();
  await flush();
  assert.equal(refreshes, 1);
  assert.equal(displayed[0].title, "Offrun");
  cleanup();
});

test("tab events received during hydration trigger a fresh follow-up instead of losing the latest title", async () => {
  const tab = { id: "existing", targetId: "existing", url: "https://offrun.dev/", title: "Wikiwand", active: true };
  let displayed = [tab];
  const resolves: Array<(tabs: typeof displayed) => void> = [];
  const context = {
    sidecarStatusRef: { current: { status: "running" } },
    sidecarTabLoadRef: { current: null }, sidecarTabsDirtyRef: { current: false },
    sidecarTabsRef: { current: [] as typeof displayed }, sidecarTabsLoadedRef: { current: false },
    useAppStore: { getState: () => ({ browseNavigationRequest: null }) },
    listSidecarTabs: () => new Promise<typeof displayed>((resolve) => resolves.push(resolve)),
    setSidecarTabs: (tabs: typeof displayed) => { displayed = tabs; },
    storeSyncTabs: () => {},
    setAddressValue: () => {},
    syncBrowseUrl: () => {},
    syncActiveSidecarTabRef: { current: () => {} },
    loadSidecarTabs: async () => [] as typeof displayed,
  };
  context.loadSidecarTabs = vm.runInNewContext(loadTabsScript, context) as typeof context.loadSidecarTabs;
  const refresh = vm.runInNewContext(refreshTabsScript, context) as () => void;
  refresh(); refresh();
  assert.equal(resolves.length, 1);
  resolves[0]([tab]);
  await flush();
  assert.equal(resolves.length, 2);
  resolves[1]([{ ...tab, title: "Offrun" }]);
  await flush();
  assert.equal(displayed[0].title, "Offrun");
  assert.equal(resolves.length, 2);
});

test("a tab snapshot fetched before a newer navigation is discarded and rehydrated", async () => {
  const oldTab = { id: "existing", targetId: "existing", url: "https://www.wikiwand.com/extension-installed", title: "Wikiwand", active: true };
  const currentTab = { ...oldTab, url: "https://offrun.dev/", title: "Offrun" };
  let version = 1;
  let displayed: typeof oldTab[] = [];
  const resolves: Array<(tabs: typeof displayed) => void> = [];
  const context = {
    sidecarTabLoadRef: { current: null }, sidecarTabsDirtyRef: { current: false },
    sidecarTabsRef: { current: [] as typeof displayed }, sidecarTabsLoadedRef: { current: false },
    useAppStore: { getState: () => ({ browseNavigationVersion: version }) },
    listSidecarTabs: () => new Promise<typeof displayed>((resolve) => resolves.push(resolve)),
    setSidecarTabs: (tabs: typeof displayed) => { displayed = tabs; },
    storeSyncTabs: () => {},
  };
  const load = vm.runInNewContext(loadTabsScript, context) as () => Promise<typeof displayed>;
  const pending = load();
  version++;
  resolves[0]([oldTab]);
  await flush();
  assert.equal(displayed.length, 0);
  assert.equal(resolves.length, 2);
  resolves[1]([currentTab]);
  assert.equal((await pending)[0].url, currentTab.url);
  assert.equal(displayed[0].title, "Offrun");
});

test("browser Back only uses the active web tab's history in sidecar mode", () => {
  let browserBacks = 0;
  const back = vm.runInNewContext(backScript, {
    activeEngine: "sidecar",
    sidecarTabsRef: { current: [{ id: "existing", active: true }] },
    backSidecarTab: () => { browserBacks++; return Promise.resolve({ ok: true }); },
    applySidecarHistoryResult: () => {},
    refreshActiveTabHistoryNow: () => Promise.resolve(),
    refreshSidecarTabs: () => {},
  }) as () => void;
  back();
  assert.equal(browserBacks, 1);
});

test("browser Back navigates iframe web history in native mode", () => {
  const navigated: string[] = [];
  const iframeHistoryRef = { current: ["https://a.example", "https://b.example"] };
  const iframeHistoryIndexRef = { current: 1 };
  const iframeNavActionRef = { current: null as string | null };
  const back = vm.runInNewContext(backScript, {
    activeEngine: "native",
    iframeHistoryRef,
    iframeHistoryIndexRef,
    iframeNavActionRef,
    setAppMode: (_mode: string, url: string) => { navigated.push(url); },
  }) as () => void;
  back();
  assert.deepEqual(navigated, ["https://a.example"]);
  assert.equal(iframeHistoryIndexRef.current, 0);
  assert.equal(iframeNavActionRef.current, "back");
});

test("newly opened foreground link tab updates browseUrl after transient about:blank without hijacking native pages", () => {
  // Case 1: New link tab briefly cleared browseUrl to "" (native blank) before committing destination URL.
  let browseUrl = "";
  const syncFromBlank = vm.runInNewContext(syncScript, {
    activeEngineRef: { current: "native" },
    normalizeSessionUrl: (url: string) => url,
    recordNavigation: () => {},
    useAppStore: { getState: () => ({ browseUrl, browseNavigationRequest: null }) },
    isSidecarUrl: (url: string) => /^https?:\/\//i.test(url),
    syncBrowseUrl: (url: string) => { browseUrl = url; },
  }) as (url: string) => void;
  syncFromBlank("https://target.example/article");
  assert.equal(browseUrl, "https://target.example/article");

  // Case 2: Explicit native iframe page (e.g. /threejs-editor/) must NOT be hijacked by a sidecar tab echo.
  let nativeUrl = "/threejs-editor/index.html";
  const syncOnNative = vm.runInNewContext(syncScript, {
    activeEngineRef: { current: "native" },
    normalizeSessionUrl: (url: string) => url,
    recordNavigation: () => {},
    useAppStore: { getState: () => ({ browseUrl: nativeUrl, browseNavigationRequest: null }) },
    isSidecarUrl: (url: string) => /^https?:\/\//i.test(url),
    syncBrowseUrl: (url: string) => { nativeUrl = url; },
  }) as (url: string) => void;
  syncOnNative("https://target.example/article");
  assert.equal(nativeUrl, "/threejs-editor/index.html");
});
