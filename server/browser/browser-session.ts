/**
 * BrowserSession wraps a CDPClient with a tab model and page-level ops.
 *
 * Targets: we track `page` targets only. chrome:// internal targets are
 * skipped from the tab list except top-level `chrome-extension://` pages
 * (extension options pages are legit tabs). Tab id = CDP targetId.
 *
 * Page ops need a session: we lazily `Target.attachToTarget({flatten:true})`
 * per page target and cache sessionIds; entries drop on
 * Target.detachedFromTarget / targetDestroyed.
 *
 * Web Store install: every page gets Page.addScriptToEvaluateOnNewDocument with
 * WEBSTORE_HOOK_SCRIPT plus a Runtime.addBinding("cabinetInstallExtension").
 * Runtime.bindingCalled events are routed to `onInstallExtension`.
 */
import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import { dirname } from "node:path";
import type { CDPClient } from "./cdp-client";
import { isOwnedTarget } from "./owned-targets";
import {
  buildReaderDistillerInjectScript,
  type ReaderStylePayload,
} from "../../src/lib/browser/reader-appearance";
import { BrowserError, type BrowserTab } from "./types";
import { browserStatePath } from "./paths";
import { WEBSTORE_HOOK_SCRIPT } from "./webstore-hook";

const EXTRACT_TEXT_CAP = 500 * 1024;
const FIT_WIDTH_STYLE_ID = "cabinet-fit-width-scrollbar";
const FIT_WIDTH_STYLE = "html::-webkit-scrollbar{width:5px!important;height:0!important;background:transparent!important}html::-webkit-scrollbar-thumb{background:rgba(0,0,0,.35)!important}";

export type BrowserSessionOptions = {
  /** Called when the web-store hook binding fires; returns a status label. */
  onInstallExtension?: (extensionId: string, sessionId: string) => Promise<void>;
};

type TargetInfo = {
  targetId: string;
  type: string;
  url: string;
  title: string;
  attached?: boolean;
  browserContextId?: string;
};

/** The host pane's size as reported by the shell — the one input that can
 *  change a fitted page's scale without the page itself changing. */
export type FitWidthViewport = { width: number; height: number };

type FitWidthState = {
  url: string;
  viewport?: FitWidthViewport;
  pageWidth: number;
  scrollbarW: number;
  fullW: number;
  fullH: number;
};

type WindowBounds = {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  visible?: boolean;
};

export type HostShellProbe = {
  targetId: string;
  url: string;
  href: string | null;
  readyState: string | null;
  hasHost: boolean;
  bodyChildren: number;
  bodyTextLength: number;
  ready: boolean;
};

function isInternalTarget(info: TargetInfo): boolean {
  if (info.type !== "page") return true;
  const url = info.url || "";
  if (url.startsWith("chrome-extension://")) return false; // options pages are real tabs
  if (url.startsWith("chrome://") || url.startsWith("devtools://")) return true;
  return false;
}

export class BrowserSession extends EventEmitter {
  private readonly targets = new Map<string, TargetInfo>();
  private readonly sessions = new Map<string, string>(); // targetId -> sessionId
  private readonly readerScriptIds = new Map<string, string>(); // sessionId -> addScript id
  private readerStyleScript: string | null = null;
  private readonly fitWidthTargets = new Map<string, FitWidthState>();
  private activeTargetId: string | null = null;
  private persistTimer: NodeJS.Timeout | null = null;
  private started = false;

  constructor(
    private readonly cdp: CDPClient,
    private readonly options: BrowserSessionOptions = {},
  ) {
    super();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    this.cdp.onEvent("Target.targetCreated", (event) => {
      const info = event.params?.targetInfo as TargetInfo | undefined;
      if (!info || info.type !== "page" || isOwnedTarget(this.cdp, info)) return;
      this.targets.set(info.targetId, { ...info });
      this.emitTab("tab-created", info.targetId);
    });
    this.cdp.onEvent("Target.targetInfoChanged", (event) => {
      const info = event.params?.targetInfo as TargetInfo | undefined;
      if (!info || info.type !== "page" || isOwnedTarget(this.cdp, info)) return;
      this.targets.set(info.targetId, { ...(this.targets.get(info.targetId) ?? info), ...info });
      this.emitTab("tab-updated", info.targetId);
    });
    this.cdp.onEvent("Target.targetDestroyed", (event) => {
      const targetId = event.params?.targetId as string | undefined;
      if (targetId) this.removeTarget(targetId);
    });
    this.cdp.onEvent("Target.attachedToTarget", (event) => {
      const sessionId = event.params?.sessionId as string | undefined;
      const info = event.params?.targetInfo as TargetInfo | undefined;
      if (!sessionId || !info || info.type !== "page" || isOwnedTarget(this.cdp, info)) return;
      this.sessions.set(info.targetId, sessionId);
      void this.preparePageSession(sessionId).catch(() => {});
    });
    this.cdp.onEvent("Target.detachedFromTarget", (event) => {
      const sessionId = event.params?.sessionId as string | undefined;
      if (!sessionId) return;
      for (const [targetId, sid] of this.sessions) {
        if (sid === sessionId) this.sessions.delete(targetId);
      }
    });
    this.cdp.onEvent("Page.frameNavigated", (event) => {
      // Target.targetInfoChanged lags behind the actual navigation; update the
      // tracked URL as soon as the top frame commits.
      const sessionId = event.sessionId;
      const frame = event.params?.frame as { parentId?: string; url?: string } | undefined;
      if (!sessionId || !frame || frame.parentId || typeof frame.url !== "string") return;
      let targetId: string | null = null;
      for (const [tid, sid] of this.sessions) {
        if (sid === sessionId) {
          targetId = tid;
          break;
        }
      }
      if (!targetId) return;
      const info = this.targets.get(targetId);
      if (info && frame.url.startsWith("chrome-distiller://") && this.readerStyleScript) {
        void this.cdp
          .send("Runtime.evaluate", { expression: this.readerStyleScript }, sessionId)
          .catch(() => {});
      }
      if (!info || info.url === frame.url) return;
      info.url = frame.url;
      info.title = "";
      this.emitTab("tab-updated", targetId);
    });
    this.cdp.onEvent("Page.domContentEventFired", (event) => {
      const sessionId = event.sessionId;
      if (!sessionId || !this.readerStyleScript) return;
      for (const [tid, sid] of this.sessions) {
        if (sid === sessionId) {
          const info = this.targets.get(tid);
          if (info?.url.startsWith("chrome-distiller://")) {
            void this.cdp
              .send("Runtime.evaluate", { expression: this.readerStyleScript }, sessionId)
              .catch(() => {});
          }
          break;
        }
      }
    });
    this.cdp.onEvent("Page.navigatedWithinDocument", (event) => {
      const sessionId = event.sessionId;
      const url = typeof event.params?.url === "string" ? event.params.url : null;
      if (!sessionId || !url) return;
      let targetId: string | null = null;
      for (const [tid, sid] of this.sessions) {
        if (sid === sessionId) {
          targetId = tid;
          break;
        }
      }
      if (!targetId) return;
      const info = this.targets.get(targetId);
      if (!info || info.url === url) return;
      info.url = url;
      this.emitTab("tab-updated", targetId);
    });
    this.cdp.onEvent("Runtime.bindingCalled", (event) => {
      if (event.params?.name !== "cabinetInstallExtension") return;
      const sessionId = event.sessionId;
      if (!sessionId) return;
      let extensionId: string | null = null;
      try {
        const payload = JSON.parse(String(event.params?.payload ?? "{}")) as { id?: unknown };
        if (typeof payload.id === "string" && /^[a-p]{32}$/.test(payload.id)) {
          extensionId = payload.id;
        }
      } catch {}
      if (extensionId && this.options.onInstallExtension) {
        void this.options.onInstallExtension(extensionId, sessionId).catch(() => {});
      }
    });

    await this.cdp.send("Target.setDiscoverTargets", { discover: true });
    await this.cdp.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });

    this.startBoundsTracking();
  }

  private removeTarget(targetId: string): void {
    const info = this.targets.get(targetId);
    if (!info) return;
    const tab = this.toTab(info);
    const removedSid = this.sessions.get(targetId);
    this.targets.delete(targetId);
    this.sessions.delete(targetId);
    if (removedSid) this.readerScriptIds.delete(removedSid);
    this.fitWidthTargets.delete(targetId);
    if (this.activeTargetId === targetId) this.activeTargetId = null;
    if (tab) this.emit("tab-closed", tab);
    this.schedulePersist();
  }

  private emitTab(kind: "tab-created" | "tab-updated", targetId: string): void {
    const tab = this.toTab(this.targets.get(targetId));
    if (tab) this.emit(kind, tab);
    this.schedulePersist();
  }

  private toTab(info: TargetInfo | undefined): BrowserTab | null {
    if (!info || isInternalTarget(info) || isOwnedTarget(this.cdp, info)) return null;
    return {
      id: info.targetId,
      targetId: info.targetId,
      url: info.url || "about:blank",
      title: info.title || "",
      active: info.targetId === this.activeTargetId,
    };
  }

  private async sessionFor(
    targetId: string,
    preparePage = true,
  ): Promise<string> {
    if (isOwnedTarget(this.cdp, { targetId })) throw new BrowserError("not-found", "Browser target is not a user tab");
    const cached = this.sessions.get(targetId);
    if (cached) return cached;
    const result = (await this.cdp.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    })) as { sessionId?: string } | undefined;
    const sessionId = result?.sessionId;
    if (!sessionId) {
      throw new BrowserError("cdp", `Could not attach to target ${targetId}`);
    }
    this.sessions.set(targetId, sessionId);
    if (preparePage) void this.preparePageSession(sessionId).catch(() => {});
    return sessionId;
  }

  private async preparePageSession(sessionId: string): Promise<void> {
    await this.cdp.send("Page.enable", {}, sessionId).catch(() => {});
    await this.cdp
      .send(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: WEBSTORE_HOOK_SCRIPT },
        sessionId,
      )
      .catch(() => {});
    await this.cdp
      .send("Runtime.addBinding", { name: "cabinetInstallExtension" }, sessionId)
      .catch(() => {});
    if (this.readerStyleScript) {
      const added = (await this.cdp
        .send(
          "Page.addScriptToEvaluateOnNewDocument",
          { source: this.readerStyleScript },
          sessionId,
        )
        .catch(() => undefined)) as { identifier?: string } | undefined;
      if (added?.identifier) {
        this.readerScriptIds.set(sessionId, added.identifier);
      }
      for (const [tid, sid] of this.sessions) {
        if (sid === sessionId && this.targets.get(tid)?.url.startsWith("chrome-distiller://")) {
          await this.cdp
            .send("Runtime.evaluate", { expression: this.readerStyleScript }, sessionId)
            .catch(() => {});
          break;
        }
      }
    }
  }

  async setReaderStyle(style: Partial<ReaderStylePayload>): Promise<number> {
    const script = buildReaderDistillerInjectScript(style);
    this.readerStyleScript = script;

    for (const sessionId of [...this.sessions.values()]) {
      const prevIdent = this.readerScriptIds.get(sessionId);
      if (prevIdent) {
        await this.cdp
          .send(
            "Page.removeScriptToEvaluateOnNewDocument",
            { identifier: prevIdent },
            sessionId,
          )
          .catch(() => {});
        this.readerScriptIds.delete(sessionId);
      }
      const added = (await this.cdp
        .send("Page.addScriptToEvaluateOnNewDocument", { source: script }, sessionId)
        .catch(() => undefined)) as { identifier?: string } | undefined;
      if (added?.identifier) {
        this.readerScriptIds.set(sessionId, added.identifier);
      }
    }

    let applied = 0;
    for (const info of [...this.targets.values()]) {
      if (!info.url.startsWith("chrome-distiller://")) continue;
      try {
        const sessionId = await this.sessionFor(info.targetId);
        await this.cdp.send("Runtime.evaluate", { expression: script }, sessionId);
        applied += 1;
      } catch {}
    }
    return applied;
  }

  private requireTarget(id: string): TargetInfo {
    const info = this.targets.get(id);
    if (!info || isInternalTarget(info)) {
      throw new BrowserError("not-found", "Tab not found");
    }
    return info;
  }

  listTabs(): BrowserTab[] {
    const tabs: BrowserTab[] = [];
    for (const info of this.targets.values()) {
      const tab = this.toTab(info);
      if (tab) tabs.push(tab);
    }
    return tabs;
  }

  /**
   * Chrome's own tab strip changes the active tab without any Target event we
   * can rely on, so the tracked activeTargetId goes stale. The ground truth is
   * each page's document.visibilityState + document.hasFocus(): prefer the
   * focused visible tab (handles foreground link clicks and multi-window
   * transitions), fall back to a visible tab (keeping the current active when
   * focus is in the Cabinet shell), or a newer unavailable tab if the previous
   * active tab has become hidden while a newly opened tab is still navigating.
   */
  async refreshActiveTab(): Promise<void> {
    const candidates = [...this.targets.values()].filter((info) => !isInternalTarget(info));
    if (candidates.length === 0) return;

    type Probe = { id: string; order: number; state: "known"; visible: boolean; focused: boolean } | { id: string; order: number; state: "unavailable" };

    const checks = candidates.map(async (info, order): Promise<Probe> => {
      try {
        const sessionId = await this.sessionFor(info.targetId);
        const result = (await Promise.race([
          this.cdp.send(
            "Runtime.evaluate",
            {
              expression: "({ v: document.visibilityState === 'visible', f: document.hasFocus() })",
              returnByValue: true,
            },
            sessionId,
          ),
          new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 300)),
        ])) as { result?: { value?: { v?: unknown; f?: unknown } } } | undefined;
        const val = result?.result?.value;
        if (val && typeof val.v === "boolean") {
          return {
            id: info.targetId,
            order,
            state: "known",
            visible: val.v,
            focused: Boolean(val.f),
          };
        }
        return { id: info.targetId, order, state: "unavailable" };
      } catch {
        return { id: info.targetId, order, state: "unavailable" };
      }
    });

    const probes = await Promise.all(checks);
    const previous = this.activeTargetId;

    const focusedVisible = probes.filter((p) => p.state === "known" && p.visible && p.focused);
    const visible = probes.filter((p) => p.state === "known" && p.visible);

    let next: string | null = null;
    if (focusedVisible.length > 0) {
      next =
        previous && focusedVisible.some((p) => p.id === previous)
          ? previous
          : focusedVisible[focusedVisible.length - 1].id;
    } else if (visible.length > 0) {
      next =
        previous && visible.some((p) => p.id === previous)
          ? previous
          : visible[visible.length - 1].id;
    } else {
      const prevProbe = previous ? probes.find((p) => p.id === previous) : undefined;
      const prevKnownHidden = !prevProbe || (prevProbe.state === "known" && !prevProbe.visible);
      if (prevKnownHidden) {
        const minOrder = prevProbe ? prevProbe.order : -1;
        const newerUnavailable = probes.filter(
          (p) => p.state === "unavailable" && p.id !== previous && p.order > minOrder,
        );
        if (newerUnavailable.length > 0) {
          next = newerUnavailable[newerUnavailable.length - 1].id;
        }
      }
    }

    if (!next || next === previous) return;
    this.activeTargetId = next;
    const prevTab = previous ? this.toTab(this.targets.get(previous)) : null;
    const nextTab = this.toTab(this.targets.get(next));
    if (prevTab) this.emit("tab-updated", prevTab);
    if (nextTab) this.emit("tab-updated", nextTab);
    this.schedulePersist();
  }

  /** Find the fork's browser_ui target and evaluate a small readiness probe.
   *  Page-target filtering intentionally does not track this target, so this
   *  attaches separately and skips the ordinary page-session setup. */
  async inspectHostShell(expectedOrigin: string): Promise<HostShellProbe | null> {
    const target = await this.hostShellTarget(expectedOrigin);
    if (!target) return null;
    const sessionId = await this.sessionFor(target.targetId, false);
    const result = (await this.cdp.send(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const body = document.body;
          return {
            href: location.href,
            readyState: document.readyState,
            hasHost: Boolean(window.cabinetHost),
            bodyChildren: body?.children.length ?? 0,
            bodyTextLength: body?.innerText.trim().length ?? 0,
          };
        })()`,
        returnByValue: true,
      },
      sessionId,
    )) as { result?: { value?: unknown } } | undefined;
    const value = (result?.result?.value ?? {}) as Partial<HostShellProbe>;
    const ready =
      value.readyState === "complete" &&
      value.hasHost === true &&
      (value.bodyChildren ?? 0) > 0 &&
      (value.bodyTextLength ?? 0) > 0;
    return {
      targetId: target.targetId,
      url: target.url,
      href: typeof value.href === "string" ? value.href : null,
      readyState: typeof value.readyState === "string" ? value.readyState : null,
      hasHost: value.hasHost === true,
      bodyChildren: value.bodyChildren ?? 0,
      bodyTextLength: value.bodyTextLength ?? 0,
      ready,
    };
  }

  async reloadHostShell(expectedOrigin: string): Promise<boolean> {
    const target = await this.hostShellTarget(expectedOrigin);
    if (!target) return false;
    const sessionId = await this.sessionFor(target.targetId, false);
    await this.cdp.send("Page.reload", { ignoreCache: false }, sessionId);
    return true;
  }

  private async hostShellTarget(expectedOrigin: string): Promise<TargetInfo | null> {
    const result = (await this.cdp.send("Target.getTargets")) as
      | { targetInfos?: TargetInfo[] }
      | undefined;
    const shells = (result?.targetInfos ?? []).filter(
      (info) => info.type === "browser_ui",
    );
    if (shells.length === 0) return null;
    let expected: string | null = null;
    try {
      expected = new URL(expectedOrigin).origin;
    } catch {}
    return (
      shells.find((info) => {
        try {
          return new URL(info.url).origin === expected;
        } catch {
          return false;
        }
      }) ?? shells[0]
    );
  }

  /** listTabs() with a visibility refresh first — use when the caller needs
   * an accurate `active` flag rather than a cheap snapshot. */
  async listTabsFresh(): Promise<BrowserTab[]> {
    await this.refreshActiveTab();
    return this.listTabs();
  }

  async open(url: string): Promise<BrowserTab> {
    // With zero windows left macOS keeps Chromium running but plain
    // createTarget fails with "no browser is open" — open a fresh window.
    const noWindows = this.targets.size === 0;
    // A lone about:blank tab is launch debris — the buildArgs fallback used
    // when nothing was restored. Navigate it instead of stacking a second
    // tab, matching how Chrome replaces the initial new-tab page.
    const only = this.targets.size === 1 ? [...this.targets.values()][0] : null;
    if (only && (!only.url || only.url === "about:blank")) {
      const sessionId = await this.sessionFor(only.targetId);
      await this.cdp.send("Page.navigate", { url }, sessionId);
      this.activeTargetId = only.targetId;
      only.url = url;
      return this.toTab(only)!;
    }
    const result = (await this.cdp.send("Target.createTarget", {
      url,
      newWindow: noWindows,
      background: false,
    }).catch(async (error: unknown) => {
      if (error instanceof BrowserError && /no browser is open/i.test(error.message)) {
        return this.cdp.send("Target.createTarget", { url, newWindow: true, background: false });
      }
      throw error;
    })) as { targetId?: string } | undefined;
    const targetId = result?.targetId;
    if (!targetId) throw new BrowserError("cdp", "Target.createTarget returned no targetId");
    this.activeTargetId = targetId;
    // targetCreated may arrive after the reply; give the tracker a tick.
    if (!this.targets.has(targetId)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return (
      this.toTab(this.targets.get(targetId)) ?? {
        id: targetId,
        targetId,
        url,
        title: "",
        active: true,
      }
    );
  }

  async activate(id: string): Promise<BrowserTab> {
    this.requireTarget(id);
    await this.cdp.send("Target.activateTarget", { targetId: id });
    this.activeTargetId = id;
    const sessionId = this.sessions.get(id);
    if (sessionId) {
      await this.cdp.send("Page.bringToFront", {}, sessionId).catch(() => {});
    }
    const tab = this.toTab(this.targets.get(id));
    if (tab) {
      tab.active = true;
      this.emit("tab-updated", tab);
    }
    return tab!;
  }

  async close(id: string): Promise<{ ok: true }> {
    const target = this.requireTarget(id);
    // Never close the sole remaining Chromium page target (which would close
    // the browser window); reset it to about:blank instead.
    const remainingOthers = [...this.targets.values()].filter(
      (t) => t.targetId !== id && t.type === "page",
    );
    if (remainingOthers.length === 0) {
      if (target.url && target.url !== "about:blank") {
        const sessionId = await this.sessionFor(id);
        await this.cdp.send("Page.navigate", { url: "about:blank" }, sessionId).catch(() => {});
        target.url = "about:blank";
        target.title = "";
        this.emitTab("tab-updated", id);
      }
      return { ok: true };
    }
    await this.cdp.send("Target.closeTarget", { targetId: id });
    this.removeTarget(id);
    return { ok: true };
  }

  /** Close every chrome-extension:// page target. Extension pages
   * (welcome/onboarding/options) are ephemeral browser UI — they are never
   * restored from state.json, so any present right after launch were spawned
   * by extension onInstalled handlers (CDP loads are session-scoped and
   * count as fresh installs). Uses a fresh target list because the local
   * tracker lags behind targetCreated delivery. */
  async closeExtensionPages(): Promise<number> {
    const result = (await this.cdp.send("Target.getTargets")) as
      | { targetInfos?: TargetInfo[] }
      | undefined;
    let closed = 0;
    for (const info of result?.targetInfos ?? []) {
      if (info.type !== "page") continue;
      if (!String(info.url ?? "").startsWith("chrome-extension:")) continue;
      try {
        await this.cdp.send("Target.closeTarget", { targetId: info.targetId });
        this.removeTarget(info.targetId);
        closed += 1;
      } catch {}
    }
    return closed;
  }

  async navigate(id: string, url: string): Promise<BrowserTab> {
    const previousUrl = this.requireTarget(id).url;
    const sessionId = await this.sessionFor(id);
    const result = await this.cdp.send("Page.navigate", { url }, sessionId) as { errorText?: string } | undefined;
    if (result?.errorText) throw new BrowserError("cdp", result.errorText);
    const target = this.requireTarget(id);
    if (target.url === previousUrl && previousUrl !== url) { target.url = url; target.title = ""; }
    this.emitTab("tab-updated", id);
    return this.toTab(target)!;
  }

  private static isNavigableHistoryUrl(url: string): boolean {
    const trimmed = url.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (lower === "about:blank" || lower === "about:srcdoc") return false;
    if (
      lower.startsWith("chrome://") ||
      lower.startsWith("devtools://") ||
      lower.startsWith("edge://")
    ) {
      return false;
    }
    return true;
  }

  private static buildExpectedHistory(
    before: {
      currentIndex: number;
      canGoBack: boolean;
      canGoForward: boolean;
      entries: { id: number; url: string; title: string }[];
    },
    targetEntryId: number,
  ) {
    const entries = before.entries.filter(
      (e) => e.id === targetEntryId || BrowserSession.isNavigableHistoryUrl(e.url),
    );
    const currentIndex = Math.max(
      0,
      entries.findIndex((e) => e.id === targetEntryId),
    );
    return {
      currentIndex,
      canGoBack: currentIndex > 0,
      canGoForward: entries.length > 0 && currentIndex + 1 < entries.length,
      entries,
    };
  }

  async getHistory(id: string): Promise<{
    currentIndex: number;
    canGoBack: boolean;
    canGoForward: boolean;
    entries: { id: number; url: string; title: string }[];
  }> {
    this.requireTarget(id);
    const sessionId = await this.sessionFor(id);
    const raw = (await this.cdp.send("Page.getNavigationHistory", {}, sessionId)) as
      | { currentIndex?: number; entries?: { id?: number; url?: string; title?: string }[] }
      | undefined;
    const rawEntries = (raw?.entries ?? [])
      .filter((e): e is { id: number; url?: string; title?: string } => typeof e.id === "number")
      .map((e) => ({
        id: e.id,
        url: typeof e.url === "string" ? e.url : "",
        title: typeof e.title === "string" ? e.title : "",
      }));
    if (rawEntries.length === 0) {
      return { currentIndex: 0, canGoBack: false, canGoForward: false, entries: [] };
    }
    const rawIndex = Math.max(
      0,
      Math.min(rawEntries.length - 1, typeof raw?.currentIndex === "number" ? raw.currentIndex : 0),
    );
    const hasAnyNavigable = rawEntries.some((e) =>
      BrowserSession.isNavigableHistoryUrl(e.url),
    );
    if (!hasAnyNavigable) {
      return { currentIndex: 0, canGoBack: false, canGoForward: false, entries: [] };
    }
    const entries: { id: number; url: string; title: string }[] = [];
    let currentIndex = 0;
    for (let idx = 0; idx < rawEntries.length; idx += 1) {
      const entry = rawEntries[idx];
      const isCurrent = idx === rawIndex;
      if (BrowserSession.isNavigableHistoryUrl(entry.url) || isCurrent) {
        if (isCurrent) currentIndex = entries.length;
        entries.push(entry);
      }
    }
    return {
      currentIndex,
      canGoBack: currentIndex > 0,
      canGoForward: entries.length > 0 && currentIndex + 1 < entries.length,
      entries,
    };
  }

  async navigateToHistoryEntry(id: string, entryId: number): Promise<{
    ok: true;
    history: {
      currentIndex: number;
      canGoBack: boolean;
      canGoForward: boolean;
      entries: { id: number; url: string; title: string }[];
    };
  }> {
    const target = this.requireTarget(id);
    const sessionId = await this.sessionFor(id);
    const before = await this.getHistory(id);
    const matched = before.entries.find((e) => e.id === entryId);
    await this.cdp.send("Page.navigateToHistoryEntry", { entryId }, sessionId);
    if (matched) {
      target.url = matched.url;
      target.title = matched.title;
      this.emitTab("tab-updated", id);
      return { ok: true, history: BrowserSession.buildExpectedHistory(before, matched.id) };
    }
    const history = await this.getHistory(id);
    return { ok: true, history };
  }

  private async navigateHistory(
    id: string,
    delta: -1 | 1,
  ): Promise<{
    ok: true;
    skipped?: boolean;
    history: {
      currentIndex: number;
      canGoBack: boolean;
      canGoForward: boolean;
      entries: { id: number; url: string; title: string }[];
    };
  }> {
    const target = this.requireTarget(id);
    const sessionId = await this.sessionFor(id);
    const history = await this.getHistory(id);
    const next = history.currentIndex + delta;
    const entry = history.entries[next];
    if (!entry) return { ok: true, skipped: true, history };
    await this.cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, sessionId);
    target.url = entry.url;
    target.title = entry.title;
    this.emitTab("tab-updated", id);
    const updated = BrowserSession.buildExpectedHistory(history, entry.id);
    return { ok: true, history: updated };
  }

  back(id: string) {
    return this.navigateHistory(id, -1);
  }

  forward(id: string) {
    return this.navigateHistory(id, 1);
  }

  async reload(id: string): Promise<{ ok: true }> {
    this.requireTarget(id);
    const sessionId = await this.sessionFor(id);
    await this.cdp.send("Page.reload", {}, sessionId);
    return { ok: true };
  }

  async evaluate(id: string, expression: string): Promise<unknown> {
    this.requireTarget(id);
    const sessionId = await this.sessionFor(id);
    const result = (await this.cdp.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    )) as
      | { result?: { value?: unknown }; exceptionDetails?: { text?: string } }
      | undefined;
    if (result?.exceptionDetails) {
      throw new BrowserError(
        "cdp",
        `Evaluation failed: ${result.exceptionDetails.text || "exception"}`,
      );
    }
    return result?.result?.value;
  }

  async extract(
    id: string,
    opts: { html?: boolean } = {},
  ): Promise<{
    url: string;
    title: string;
    text: string;
    selection?: string;
    metaDescription?: string;
    html?: string;
  }> {
    this.requireTarget(id);
    const sessionId = await this.sessionFor(id);
    const expression = `(() => {
      const main = document.querySelector('main, article, [role="main"]');
      const rawText = (main && main.innerText && main.innerText.trim().length > 200)
        ? main.innerText
        : ((document.body && document.body.innerText) || "");
      const text = rawText.replace(/\\n{3,}/g, "\\n\\n").trim();
      const selection = ((window.getSelection && window.getSelection()?.toString()) || "").trim();
      const meta = document.querySelector('meta[name="description"]')?.getAttribute("content") || "";
      return {
        url: location.href,
        title: document.title || "",
        text: text.length > ${EXTRACT_TEXT_CAP} ? text.slice(0, ${EXTRACT_TEXT_CAP}) : text,
        selection: selection ? selection.slice(0, 8192) : null,
        metaDescription: meta ? meta.trim().slice(0, 1024) : null,
        html: ${opts.html ? "document.documentElement.outerHTML" : "null"},
      };
    })()`;
    const result = (await this.cdp.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    )) as
      | {
          result?: {
            value?: {
              url?: string;
              title?: string;
              text?: string;
              selection?: string | null;
              metaDescription?: string | null;
              html?: string | null;
            };
          };
        }
      | undefined;
    const value = result?.result?.value ?? {};
    return {
      url: value.url ?? "",
      title: value.title ?? "",
      text: value.text ?? "",
      ...(typeof value.selection === "string" && value.selection ? { selection: value.selection } : {}),
      ...(typeof value.metaDescription === "string" && value.metaDescription
        ? { metaDescription: value.metaDescription }
        : {}),
      ...(opts.html && typeof value.html === "string" ? { html: value.html } : {}),
    };
  }

  /**
   * Shrinks the page to fit the tab's viewport when its content is wider —
   * the same mechanism mobile browsers use for desktop pages: a device
   * metrics override sized to the content plus a page scale factor.
   * Idempotent and self-correcting: an already-emulated tab is reset and
   * re-measured at natural metrics, so resizes/navigation converge instead
   * of compounding.
   */
  async fitWidth(id: string, viewport?: FitWidthViewport): Promise<{ ok: true; applied: boolean }> {
    this.requireTarget(id);
    const sessionId = await this.sessionFor(id);
    const url = this.targets.get(id)?.url ?? "";
    const fitted = this.fitWidthTargets.get(id);
    if (
      fitted?.viewport &&
      viewport &&
      fitted.url === url &&
      Math.abs(fitted.viewport.width - viewport.width) < 1 &&
      Math.abs(fitted.viewport.height - viewport.height) < 1
    ) {
      // Same page, same pane: re-check under the current emulation instead of
      // resetting it. Clearing the override repaints the page unscaled for a
      // few frames, which flickered on every tab switch and repeat check.
      const current = (await this.cdp.send("Page.getLayoutMetrics", {}, sessionId)) as
        | { cssContentSize?: { width?: number } }
        | undefined;
      const contentW = current?.cssContentSize?.width ?? 0;
      if (contentW > fitted.pageWidth - fitted.scrollbarW + 2) {
        await this.applyFitWidth(id, sessionId, {
          ...fitted,
          pageWidth: contentW + fitted.scrollbarW,
        });
      }
      return { ok: true, applied: true };
    }
    const styleId = JSON.stringify(FIT_WIDTH_STYLE_ID);
    const removeStyle = () =>
      this.evaluate(id, `document.getElementById(${styleId})?.remove()`).catch(() => {});
    if (fitted) {
      await this.cdp
        .send("Emulation.clearDeviceMetricsOverride", {}, sessionId)
        .catch(() => {});
      this.fitWidthTargets.delete(id);
      await removeStyle();
      // Layout metrics lag the reflow triggered by clearing the override;
      // wait a frame before measuring or we'd read the emulated values.
      // Background tabs never run rAF, so bound the wait — an unbounded one
      // left the tab stuck unemulated until the next check.
      await this.evaluate(
        id,
        "new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); setTimeout(resolve, 100); })",
      ).catch(() => {});
    }
    const measure = async () => {
      // innerWidth/innerHeight span the whole viewport including scrollbars;
      // clientWidth/clientHeight do not. The painted frame must cover the full
      // view or the gap shows as unpainted (white) strips along the edges.
      const dims = (await this.evaluate(
        id,
        "({ iw: window.innerWidth, ih: window.innerHeight, cw: document.documentElement.clientWidth, ch: document.documentElement.clientHeight })",
      ).catch(() => null)) as
        | { iw?: number; ih?: number; cw?: number; ch?: number }
        | null;
      const metrics = (await this.cdp.send("Page.getLayoutMetrics", {}, sessionId)) as
        | {
            cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
            cssContentSize?: { width?: number };
          }
        | undefined;
      const viewportW = metrics?.cssLayoutViewport?.clientWidth ?? dims?.cw ?? 0;
      const viewportH = metrics?.cssLayoutViewport?.clientHeight ?? dims?.ch ?? 0;
      return {
        viewportW,
        viewportH,
        fullW: dims?.iw ?? viewportW,
        fullH: dims?.ih ?? viewportH,
        contentW: metrics?.cssContentSize?.width ?? 0,
      };
    };
    // Pages that already fit at natural metrics never get the slim-scrollbar
    // style: injecting and removing it repaints the scrollbar (a visible
    // one-frame flicker on every check of an ordinary page).
    const natural = await measure();
    if (natural.viewportW > 0 && natural.contentW <= natural.viewportW + 2) {
      return { ok: true, applied: false };
    }
    // Apply the slim-scrollbar style before measuring so the layout metrics
    // match the scrollbars the page will actually render under emulation.
    await this.evaluate(id, `(() => { if (document.getElementById(${styleId})) return; const style = document.createElement("style"); style.id = ${styleId}; style.textContent = ${JSON.stringify(FIT_WIDTH_STYLE)}; (document.head || document.documentElement).appendChild(style); })()`).catch(() => {});
    const { viewportW, viewportH, fullW, fullH, contentW } = await measure();
    // Only trust the pane size as a cache key when the page actually measures
    // at it (page zoom breaks the equality; re-measure every time then).
    const sized =
      !!viewport && Math.abs(fullW - viewport.width) <= 2 && Math.abs(fullH - viewport.height) <= 2;
    // Ignore sub-pixel overflow (scrollbar/rounding noise). A background tab
    // that was never laid out at the pane's size (restored/opened hidden)
    // would be scaled for the wrong viewport — leave it to the checks that
    // run once it is shown.
    if (
      viewportW <= 0 ||
      viewportH <= 0 ||
      contentW <= viewportW + 2 ||
      (viewport && !sized && this.activeTargetId !== id)
    ) {
      await removeStyle();
      return { ok: true, applied: false };
    }
    // Reserve the scrollbar's share of the page width (the styled 5px when
    // the injection took, otherwise the native width) so the scrollbar stays
    // flush with the view's right edge instead of floating on dead space.
    const scrollbarW = Math.max(0, Math.min(fullW - viewportW, 32));
    await this.applyFitWidth(id, sessionId, {
      url,
      viewport: sized ? viewport : undefined,
      pageWidth: contentW + scrollbarW,
      scrollbarW,
      fullW,
      fullH,
    });
    return { ok: true, applied: true };
  }

  private async applyFitWidth(id: string, sessionId: string, state: FitWidthState): Promise<void> {
    // Clamp to Chromium's minimum page scale; below that horizontal scroll
    // is more usable than unreadably small content anyway.
    const scale = Math.max(state.fullW / state.pageWidth, 0.25);
    await this.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: Math.ceil(state.pageWidth),
        height: Math.ceil(state.fullH / scale),
        deviceScaleFactor: 0, // 0 = keep the display's real DPR
        mobile: false,
        scale,
        dontSetVisibleSize: true,
      },
      sessionId,
    );
    this.fitWidthTargets.set(id, state);
  }

  async screenshot(
    id: string,
    opts: { clip?: { x: number; y: number; width: number; height: number; scale?: number } } = {},
  ): Promise<Buffer> {
    this.requireTarget(id);
    const sessionId = await this.sessionFor(id);
    const params: Record<string, unknown> = { format: "png" };
    if (opts.clip) params.clip = { scale: 1, ...opts.clip };
    const result = (await this.cdp.send("Page.captureScreenshot", params, sessionId)) as
      | { data?: string }
      | undefined;
    if (!result?.data) throw new BrowserError("cdp", "Screenshot returned no data");
    return Buffer.from(result.data, "base64");
  }

  private activeOrFirstTarget(): string | null {
    if (this.activeTargetId && this.targets.has(this.activeTargetId)) {
      return this.activeTargetId;
    }
    const tabs = this.listTabs();
    return tabs[0]?.id ?? null;
  }

  async setWindowBounds(bounds: WindowBounds): Promise<{ ok: true }> {
    await this.refreshActiveTab();
    const targetId = this.activeOrFirstTarget();
    if (!targetId) throw new BrowserError("unavailable", "No browser tab to locate a window for");
    const win = (await this.cdp.send("Browser.getWindowForTarget", { targetId })) as
      | { windowId?: number; bounds?: Record<string, unknown> }
      | undefined;
    const windowId = win?.windowId;
    if (typeof windowId !== "number") {
      throw new BrowserError("cdp", "Browser.getWindowForTarget returned no windowId");
    }
    if (bounds.visible === false) {
      // Chrome for Testing on macOS ignores windowState:"minimized" (the
      // manager hides the app at process level instead), but other platforms
      // honor it.
      await this.cdp.send("Browser.setWindowBounds", {
        windowId,
        bounds: { windowState: "minimized" },
      });
    } else {
      if (bounds.visible === true) {
        await this.cdp.send("Browser.setWindowBounds", {
          windowId,
          bounds: { windowState: "normal" },
        });
      }
      const next: Record<string, number> = {};
      for (const [key, cdpKey] of [
        ["x", "left"],
        ["y", "top"],
        ["width", "width"],
        ["height", "height"],
      ] as const) {
        const value = bounds[key];
        if (typeof value === "number" && Number.isFinite(value)) {
          next[cdpKey] = Math.round(value);
        }
      }
      if (Object.keys(next).length > 0) {
        await this.cdp.send("Browser.setWindowBounds", { windowId, bounds: next });
      }
    }
    const realBounds = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    if (Object.values(realBounds).some((v) => typeof v === "number" && Number.isFinite(v))) {
      this.schedulePersist(realBounds);
    }
    return { ok: true };
  }

  async bringToFront(): Promise<{ ok: true }> {
    await this.refreshActiveTab();
    const targetId = this.activeOrFirstTarget();
    if (!targetId) throw new BrowserError("unavailable", "No browser tab to focus");
    const sessionId = await this.sessionFor(targetId);
    await this.cdp.send("Page.bringToFront", {}, sessionId);
    return { ok: true };
  }

  /** Session ids for open page targets (ExtensionManager uses the browser-level
   * connection for Extensions.*, but tests may need session routing). */
  sessionIdFor(id: string): Promise<string> {
    return this.sessionFor(id);
  }

  // ----- window-bounds tracking ------------------------------------------
  // In host mode the fork's window IS the app: nobody calls setWindowBounds,
  // so state.json never records where the window was. Poll the real bounds
  // and persist on change so the next launch restores position and size.

  private boundsPollTimer: NodeJS.Timeout | null = null;
  private trackedWindowId: number | null = null;
  private lastSeenBounds: { x: number; y: number; width: number; height: number } | null = null;

  private startBoundsTracking(): void {
    if (this.boundsPollTimer) return;
    const poll = () => {
      void this.pollWindowBounds().catch(() => {
        if (this.cdp.isClosed) this.stopBoundsTracking();
      });
    };
    this.boundsPollTimer = setInterval(poll, 1500);
    this.boundsPollTimer.unref?.();
    poll();
  }

  private stopBoundsTracking(): void {
    if (this.boundsPollTimer) {
      clearInterval(this.boundsPollTimer);
      this.boundsPollTimer = null;
    }
  }

  private async pollWindowBounds(): Promise<void> {
    const targetId = this.activeOrFirstTarget();
    if (!targetId) return;
    if (this.trackedWindowId === null) {
      const win = (await this.cdp.send("Browser.getWindowForTarget", { targetId })) as
        | { windowId?: number }
        | undefined;
      if (typeof win?.windowId !== "number") return;
      this.trackedWindowId = win.windowId;
    }
    const res = (await this.cdp.send("Browser.getWindowBounds", {
      windowId: this.trackedWindowId,
    })) as
      | { bounds?: { left?: number; top?: number; width?: number; height?: number; windowState?: string } }
      | undefined;
    const b = res?.bounds;
    // Only a normal-state window's frame is meaningful to restore; a
    // minimized/fullscreen frame would persist garbage.
    if (!b || (b.windowState && b.windowState !== "normal")) return;
    const next = { x: b.left, y: b.top, width: b.width, height: b.height };
    if (!Object.values(next).every((v) => typeof v === "number" && Number.isFinite(v))) return;
    const last = this.lastSeenBounds;
    if (last && last.x === next.x && last.y === next.y &&
        last.width === next.width && last.height === next.height) {
      return;
    }
    this.lastSeenBounds = next as { x: number; y: number; width: number; height: number };
    this.schedulePersist(next as { x: number; y: number; width: number; height: number });
  }

  // ----- state.json persistence (last tab urls + bounds for relaunch restore)

  private schedulePersist(bounds?: { x?: number; y?: number; width?: number; height?: number }): void {
    if (bounds) this.pendingBounds = bounds;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persistState().catch(() => {});
    }, 500);
  }

  private pendingBounds: { x?: number; y?: number; width?: number; height?: number } | null = null;

  private async persistState(): Promise<void> {
    let existing: Record<string, unknown> = {};
    try {
      existing = JSON.parse(await fsp.readFile(browserStatePath(), "utf8")) as Record<string, unknown>;
    } catch {}
    // Ephemeral pages aren't worth restoring: about:blank launch debris and
    // chrome-extension:// pages (welcome/onboarding, options, the host
    // side-panel) are transient UI, not content the user browsed to.
    const restorableUrl = (tabUrl: string): string | null => {
      if (tabUrl === "about:blank" || tabUrl.startsWith("chrome-extension://")) return null;
      if (tabUrl.startsWith("chrome-distiller://")) {
        try {
          const inner = new URL(tabUrl).searchParams.get("url");
          if (inner && /^https?:\/\//i.test(inner)) return inner;
        } catch {}
        return null;
      }
      return tabUrl;
    };
    const tabs = this.listTabs()
      .map((tab) => restorableUrl(tab.url))
      .filter((u): u is string => u !== null);
    const activeRaw = this.listTabs().find((tab) => tab.active)?.url;
    const activeTab = activeRaw ? (restorableUrl(activeRaw) ?? undefined) : undefined;
    const bounds = this.pendingBounds ?? (existing.bounds as Record<string, unknown> | undefined);
    const next = {
      ...existing,
      tabs,
      ...(activeTab ? { activeTab } : {}),
      ...(bounds ? { bounds } : {}),
    };
    this.pendingBounds = null;
    await fsp.mkdir(dirname(browserStatePath()), { recursive: true });
    const tmp = `${browserStatePath()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(next, null, 2), "utf8");
    await fsp.rename(tmp, browserStatePath());
  }
}
