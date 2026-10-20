import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { act, createElement } from "react";
import type { RssArticle } from "../../lib/rss/types";
import { emptyConfig } from "../../lib/rss/types";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};

test("RSS reader keyboard deletion", async (t) => {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const globals = {
    window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element,
    Node: window.Node, MutationObserver: window.MutationObserver, DocumentFragment: window.DocumentFragment,
    getComputedStyle: window.getComputedStyle.bind(window), BroadcastChannel: undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
  const { createRoot } = await import("react-dom/client");
  const { RssReader } = await import("./rss-reader");
  const { useAppStore } = await import("../../stores/app-store");
  const { useRoomsStore } = await import("../../stores/rooms-store");
  useAppStore.setState({ section: { type: "rss", cabinetPath: "room" } });
  useRoomsStore.setState({ load: async () => {} });
  const settle = async () => {
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
  };

  try {
    for (const scenario of ["advance", "unread", "failure", "pending", "navigation"] as const) {
      await t.test(scenario, async (st) => {
        let articles: RssArticle[] = ["a", "b", "c"].map((id) => ({
          id, feedId: "feed", title: `Article ${id}`, url: null, text: `Body ${id}`, html: "", authors: [],
          categories: [], language: null, publishedAt: null, firstSeenAt: "2026-10-20T00:00:00Z", read: false,
        }));
        const deleted: string[] = [];
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        st.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
          const url = new URL(input, "http://localhost");
          if (url.pathname === "/api/rss/action") {
            const action = JSON.parse(String(init?.body));
            if (action.action === "article-delete") {
              deleted.push(action.id);
              if (scenario === "failure") return Response.json({ error: "Cannot delete" }, { status: 500 });
              if (scenario === "pending" || scenario === "navigation") await gate;
              articles = articles.filter((article) => article.id !== action.id);
            }
            if (action.action === "read") articles = articles.map((article) => article.id === action.id ? { ...article, read: true } : article);
          }
          if (url.pathname === "/api/rss/articles") {
            const id = url.searchParams.get("id");
            const visible = articles.filter((article) => id ? article.id === id : url.searchParams.get("unread") !== "1" || !article.read);
            if (id && !visible.length) return Response.json({ error: "Not found" }, { status: 404 });
            return Response.json({ articles: visible.map((article) => ({ ...article, excludedBy: [], feedName: "News" })), total: visible.length });
          }
          return Response.json({
            room: "room", config: emptyConfig(),
            feeds: [{ id: "feed", name: "News", folder: "", unread: articles.filter((article) => !article.read).length, checkedAt: null }],
            runs: [], nextRuns: {},
          });
        });
        const root = createRoot(window.document.getElementById("root")!);
        const click = async (element: Element) => {
          await act(async () => { element.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
          await settle();
        };
        const press = async (key: string, repeat = false) => {
          await act(async () => {
            window.document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }));
          });
          await settle();
        };
        try {
          await act(async () => { root.render(createElement(RssReader)); });
          await settle();
          if (scenario === "unread") await click(window.document.querySelector("input[type='checkbox']")!);
          const row = Array.from(window.document.querySelectorAll("[data-rss-article-area] button")).find((element) => element.textContent?.startsWith("Article b"));
          assert.ok(row);
          await click(row);
          assert.equal(window.document.querySelector("article h1")?.textContent, "Article b");
          await press("Delete");
          if (scenario === "pending" || scenario === "navigation") {
            await press("Backspace"); await press("Delete", true);
            assert.deepEqual(deleted, ["b"]);
            if (scenario === "navigation") {
              const other = Array.from(window.document.querySelectorAll("[data-rss-article-area] button")).find((element) => element.textContent?.startsWith("Article a"))!;
              await click(other);
            }
            await act(async () => { release(); });
            await settle();
          }
          assert.deepEqual(deleted, ["b"]);
          const expected = scenario === "failure" ? "Article b" : scenario === "navigation" ? "Article a" : "Article c";
          assert.equal(window.document.querySelector("article h1")?.textContent, expected);
          if (scenario === "failure") assert.match(window.document.body.textContent!, /Cannot delete/);
          if (scenario === "advance") {
            assert.equal(window.document.activeElement, window.document.querySelector("article"));
            await press("Backspace");
            assert.deepEqual(deleted, ["b", "c"]);
            assert.equal(window.document.querySelector("article h1")?.textContent, "Article a");
            await press("Delete");
            assert.deepEqual(deleted, ["b", "c", "a"]);
            assert.equal(window.document.querySelector("article h1"), null);
          }
        } finally {
          release();
          await act(async () => root.unmount());
        }
      });
    }
  } finally {
    window.close();
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
