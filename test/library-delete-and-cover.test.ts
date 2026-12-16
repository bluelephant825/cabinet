import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { act, createElement } from "react";
import type { LibraryDataAdapter, LibraryItemRecord } from "../src/vendor/ebook-reader/types";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};

function makeItem(overrides: Partial<LibraryItemRecord> & Pick<LibraryItemRecord, "id" | "title">): LibraryItemRecord {
  return {
    kind: "pdf",
    roomPath: "study",
    virtualPath: `study/${overrides.id}.pdf`,
    author: "",
    coverUrl: null,
    status: "unread",
    favorite: false,
    tags: [],
    addedAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
    shelfIds: [],
    annotationCount: 0,
    ...overrides,
  };
}

test("LibraryWorkspace hover delete permanently removes ebook and auto-resolves missing covers", async () => {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const globals = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    DocumentFragment: window.DocumentFragment,
    getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.fromEntries(
    Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
  );
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }

  const { createRoot } = await import("react-dom/client");
  const { LibraryWorkspace } = await import(
    "../src/vendor/ebook-reader/components/LibraryWorkspace"
  );

  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
    }
  };

  try {
    const coverlessPdf = makeItem({
      id: "pdf-1",
      title: "Agentic-AI-Complete-Learning-Guide",
      kind: "pdf",
      coverUrl: null,
    });
    const coveredEpub = makeItem({
      id: "epub-1",
      title: "How to Live a Meaningful Life",
      kind: "epub",
      virtualPath: "study/meaningful.epub",
      coverUrl: "/api/library/covers/existing",
    });
    const rssItem = makeItem({
      id: "rss-1",
      title: "Old Saved Article",
      kind: "rss_article",
      virtualPath: null,
      coverUrl: null,
    });

    const deletedIds: string[] = [];
    const coverResolvedIds: string[] = [];

    const adapter: LibraryDataAdapter = {
      listLibrary: async () => ({
        items: [coverlessPdf, coveredEpub, rssItem],
        shelves: [],
      }),
      updateItem: async (id, patch) => ({
        ...coveredEpub,
        id,
        ...patch,
      }),
      deleteItem: async (id) => {
        deletedIds.push(id);
      },
      resolveItemCover: async (id) => {
        coverResolvedIds.push(id);
        return {
          ...coverlessPdf,
          id,
          coverUrl: "/api/library/covers/generated123",
        };
      },
      listAnnotations: async () => [],
      updateAnnotationNote: async (ann) => ann,
      deleteAnnotation: async () => {},
      createShelf: async (roomPath, name) => ({
        id: "sh-1",
        roomPath,
        name,
        sortOrder: 0,
        itemIds: [],
        coverUrls: [],
        createdAt: "",
        updatedAt: "",
      }),
      renameShelf: async () => {},
      deleteShelf: async () => {},
      setShelfMembership: async () => {},
      listVocabulary: async () => [],
      createVocabulary: async (e) => ({ ...e, id: "v-1", createdAt: "" }),
      deleteVocabulary: async () => {},
      importFiles: async () => {},
      openItem: () => {},
    };

    const root = createRoot(window.document.getElementById("root")!);
    try {
      await act(async () => {
        root.render(createElement(LibraryWorkspace, { roomPath: "study", adapter }));
      });
      await settle();

      // Only the coverless ebook (pdf-1) triggers AI cover resolution; covered epub & rss_article do not.
      assert.deepEqual(coverResolvedIds, ["pdf-1"]);
      const generatedImg = window.document.querySelector(
        'img[src="/api/library/covers/generated123"]'
      );
      assert.ok(generatedImg, "resolved AI cover image should render on the card");

      // Hover trash icon exists for the ebook and opens confirmation dialog
      const deleteBtn = window.document.querySelector(
        'button[aria-label="Delete Agentic-AI-Complete-Learning-Guide"]'
      );
      assert.ok(deleteBtn, "expected hover trash icon button on ebook card");

      await act(async () => {
        deleteBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      });
      await settle();

      const confirmBtn = Array.from(window.document.querySelectorAll("button")).find((el) =>
        el.textContent?.includes("Delete Permanently")
      );
      assert.ok(confirmBtn, "expected Delete Permanently button in confirmation dialog");

      await act(async () => {
        confirmBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      });
      await settle();

      assert.deepEqual(deletedIds, ["pdf-1"]);
      assert.equal(
        window.document.querySelector(
          'button[aria-label="Delete Agentic-AI-Complete-Learning-Guide"]'
        ),
        null,
        "deleted ebook should be removed from the Library grid"
      );
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    window.close();
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
