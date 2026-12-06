import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { useAppStore } from "@/stores/app-store";
import {
  clearSavedFullscreenPanels,
  enterFullscreenFocus,
  exitFullscreenFocus,
  getSavedFullscreenPanels,
  handleFullscreenEscapeKey,
  restoreSavedFullscreenPanels,
  subscribeFullscreenChange,
} from "./fullscreen-focus";

function createFakeDocument() {
  const listeners = new Map<string, Set<() => void>>();
  let fsElement: Element | null = null;
  let overlayOpen = false;
  let requestCalls = 0;
  let exitCalls = 0;

  const root = {
    async requestFullscreen() {
      requestCalls += 1;
      fsElement = root as unknown as Element;
      listeners.get("fullscreenchange")?.forEach((fn) => fn());
    },
  };

  const doc = {
    get fullscreenElement() {
      return fsElement;
    },
    documentElement: root,
    async exitFullscreen() {
      exitCalls += 1;
      fsElement = null;
      listeners.get("fullscreenchange")?.forEach((fn) => fn());
    },
    querySelector() {
      return overlayOpen ? ({} as Element) : null;
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    // Test helpers
    setOverlayOpen(open: boolean) {
      overlayOpen = open;
    },
    simulateNativeExit() {
      fsElement = null;
      listeners.get("fullscreenchange")?.forEach((fn) => fn());
    },
    getCounts() {
      return { requestCalls, exitCalls };
    },
  };

  return doc;
}

describe("fullscreen-focus", () => {
  beforeEach(() => {
    clearSavedFullscreenPanels();
    useAppStore.setState({
      sidebarCollapsed: false,
      aiPanelCollapsed: false,
      taskPanelOpen: false,
    });
  });

  it("enters fullscreen, collapses panels, and exits cleanly on Escape", async () => {
    const doc = createFakeDocument();
    const seen: boolean[] = [];
    const unsubscribe = subscribeFullscreenChange((isFull) => {
      seen.push(isFull);
      if (!isFull) restoreSavedFullscreenPanels();
    }, doc as unknown as Document);

    try {
      await enterFullscreenFocus(doc as unknown as Document);
      assert.equal(doc.fullscreenElement, doc.documentElement);
      assert.equal(useAppStore.getState().sidebarCollapsed, true);
      assert.equal(useAppStore.getState().aiPanelCollapsed, true);
      assert.deepEqual(getSavedFullscreenPanels(), {
        sidebarCollapsed: false,
        aiPanelCollapsed: false,
        taskPanelOpen: false,
      });

      let prevented = false;
      const handled = handleFullscreenEscapeKey(
        {
          key: "Escape",
          defaultPrevented: false,
          preventDefault: () => {
            prevented = true;
          },
        },
        doc as unknown as Document
      );

      // Allow exitFullscreen promise microtask to settle
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(handled, true);
      assert.equal(prevented, true);
      assert.equal(doc.fullscreenElement, null);
      assert.equal(doc.getCounts().exitCalls, 1);
      assert.equal(useAppStore.getState().sidebarCollapsed, false);
      assert.equal(useAppStore.getState().aiPanelCollapsed, false);
      assert.equal(getSavedFullscreenPanels(), null);
      assert.deepEqual(seen, [false, true, false]);
    } finally {
      unsubscribe();
    }
  });

  it("ignores Escape when already handled or when a modal dialog is open", async () => {
    const doc = createFakeDocument();
    await enterFullscreenFocus(doc as unknown as Document);

    assert.equal(
      handleFullscreenEscapeKey(
        {
          key: "Escape",
          defaultPrevented: true,
          preventDefault: () => {},
        },
        doc as unknown as Document
      ),
      false
    );
    assert.equal(doc.fullscreenElement, doc.documentElement);

    doc.setOverlayOpen(true);
    assert.equal(
      handleFullscreenEscapeKey(
        {
          key: "Escape",
          defaultPrevented: false,
          preventDefault: () => {},
        },
        doc as unknown as Document
      ),
      false
    );
    assert.equal(doc.fullscreenElement, doc.documentElement);

    doc.setOverlayOpen(false);
    await exitFullscreenFocus(doc as unknown as Document);
    assert.equal(doc.fullscreenElement, null);
  });

  it("restores saved panels even when fullscreen exits natively via fullscreenchange", async () => {
    const doc = createFakeDocument();
    useAppStore.setState({
      sidebarCollapsed: false,
      aiPanelCollapsed: true,
      taskPanelOpen: false,
    });

    const unsubscribe = subscribeFullscreenChange((isFull) => {
      if (!isFull) restoreSavedFullscreenPanels();
    }, doc as unknown as Document);

    try {
      await enterFullscreenFocus(doc as unknown as Document);
      assert.equal(useAppStore.getState().sidebarCollapsed, true);
      assert.equal(useAppStore.getState().aiPanelCollapsed, true);

      doc.simulateNativeExit();
      assert.equal(useAppStore.getState().sidebarCollapsed, false);
      assert.equal(useAppStore.getState().aiPanelCollapsed, true);
      assert.equal(getSavedFullscreenPanels(), null);
    } finally {
      unsubscribe();
    }
  });
});
