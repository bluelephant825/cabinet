import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { act, createElement } from "react";
import type { BookmarkFile } from "../src/lib/browser/bookmarks-types";
import {
  collectBookmarkTagEntries,
  type TagBookmarkEntry,
} from "../src/components/layout/bookmark-tags-view";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};

function sampleBookmarks(): BookmarkFile {
  return {
    checksum: "",
    version: 1,
    roots: {
      bookmark_bar: {
        id: "1",
        type: "folder",
        name: "Bookmarks Bar",
        date_added: "1",
        date_modified: "1",
        children: [
          {
            id: "b1",
            type: "url",
            name: "Space Data Centers",
            url: "https://www.wired.com/story/space-data-centers",
            tags: ["Space", "AI"],
            date_added: "1",
            date_last_used: "0",
          },
          {
            id: "f1",
            type: "folder",
            name: "Reading",
            date_added: "1",
            date_modified: "1",
            children: [
              {
                id: "b2",
                type: "url",
                name: "Orbital Solar",
                url: "https://example.com/orbital-solar",
                tags: ["space"],
                date_added: "1",
                date_last_used: "0",
              },
            ],
          },
        ],
      },
      other: {
        id: "2",
        type: "folder",
        name: "Other Bookmarks",
        date_added: "1",
        date_modified: "1",
        children: [],
      },
    },
  };
}

test("collectBookmarkTagEntries merges case-insensitive tags across nested folders and preserves ids", () => {
  const bookmarks = sampleBookmarks();
  const entries = collectBookmarkTagEntries([
    bookmarks.roots.bookmark_bar,
    bookmarks.roots.other,
  ]);
  assert.deepEqual(
    entries.map((e) => e.label),
    ["AI", "Space"],
  );
  const space = entries.find((e) => e.key === "space");
  assert.ok(space);
  assert.deepEqual(space.bookmarks, [
    { id: "b2", name: "Orbital Solar", url: "https://example.com/orbital-solar" },
    { id: "b1", name: "Space Data Centers", url: "https://www.wired.com/story/space-data-centers" },
  ]);
});

test("BookmarkTagsView intercepts link clicks and opens them via onOpenBookmark instead of raw navigation", async () => {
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
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const { createRoot } = await import("react-dom/client");
  const { BookmarkTagsView } = await import("../src/components/layout/bookmark-tags-view");
  const root = createRoot(window.document.getElementById("root")!);

  try {
    const opened: TagBookmarkEntry[] = [];
    await act(async () => {
      root.render(
        createElement(BookmarkTagsView, {
          bookmarks: sampleBookmarks(),
          onOpenBookmark: (bookmark: TagBookmarkEntry) => opened.push(bookmark),
        }),
      );
    });

    const spaceTag = window.document.querySelector<HTMLButtonElement>("[data-tag-key='space']");
    assert.ok(spaceTag, "expected Space tag button");
    await act(async () => {
      spaceTag.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });

    const links = Array.from(
      window.document.querySelectorAll<HTMLAnchorElement>("[data-tag-bookmark-link]"),
    );
    assert.equal(links.length, 2);
    assert.equal(links[1].href, "https://www.wired.com/story/space-data-centers");

    const clickEvent = new window.MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      links[1].dispatchEvent(clickEvent);
    });
    assert.equal(clickEvent.defaultPrevented, true, "click must prevent default raw anchor navigation");
    assert.deepEqual(opened, [
      {
        id: "b1",
        name: "Space Data Centers",
        url: "https://www.wired.com/story/space-data-centers",
      },
    ]);
  } finally {
    await act(async () => root.unmount());
    window.close();
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
