import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { isArticleDeleteKey, listingAfterDelete } from "./rss-reader-actions";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis };
};
const item = (id: string, feedId = "feed") => ({ id, feedId });
const a = item("a"), b = item("b"), c = item("c");

test("Delete and Backspace work only within the article list or reader", () => {
  const { window } = new JSDOM("<div data-rss-article-area><button><span>Article</span></button><article tabindex='-1'>Body</article></div><input id='chat'><button id='feed'>Feed</button>");
  try {
    for (const key of ["Delete", "Backspace"]) {
      for (const selector of ["span", "article"]) {
        const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        window.document.querySelector(selector)!.dispatchEvent(event);
        assert.equal(isArticleDeleteKey(event), true);
      }
      for (const selector of ["#chat", "#feed", "body"]) {
        const event = new window.KeyboardEvent("keydown", { key, bubbles: true });
        window.document.querySelector(selector)!.dispatchEvent(event);
        assert.equal(isArticleDeleteKey(event), false);
      }
    }
  } finally { window.close(); }
});

test("editing, dialogs, modifiers, composition and held keys never delete articles", () => {
  const { window } = new JSDOM("<div data-rss-article-area><input><textarea></textarea><select></select><div contenteditable='true'><span>Editor</span></div><div role='textbox'></div><div role='dialog'><button>Confirm</button></div><p>Body</p></div>");
  try {
    for (const selector of ["input", "textarea", "select", "span", "[role='textbox']", "button"]) {
      const event = new window.KeyboardEvent("keydown", { key: "Delete", bubbles: true });
      window.document.querySelector(selector)!.dispatchEvent(event);
      assert.equal(isArticleDeleteKey(event), false, selector);
    }
    for (const init of [
      { repeat: true }, { isComposing: true }, { ctrlKey: true }, { altKey: true },
      { metaKey: true }, { shiftKey: true }, { key: "Enter" },
    ]) {
      const event = new window.KeyboardEvent("keydown", { key: "Delete", ...init, bubbles: true });
      window.document.querySelector("p")!.dispatchEvent(event);
      assert.equal(isArticleDeleteKey(event), false);
    }
    const prevented = new window.KeyboardEvent("keydown", { key: "Backspace", cancelable: true });
    window.document.querySelector("p")!.dispatchEvent(prevented);
    prevented.preventDefault();
    assert.equal(isArticleDeleteKey(prevented), false);
  } finally { window.close(); }
});

test("deleting a middle article selects its successor, not the first article", async () => {
  const result = await listingAfterDelete({ articles: [a, b, c], total: 3 }, b, 0,
    async () => ({ articles: [a, c], total: 2 }));
  assert.equal(result.next, c);
  assert.equal(result.offset, 0);
});

test("unread-filter removal still uses the original selection's successor", async () => {
  const result = await listingAfterDelete({ articles: [a, b, c], total: 3 }, b, 0,
    async () => ({ articles: [a, c], total: 2 }));
  assert.equal(result.next, c);
});

test("the end of a loaded page advances to the newly backfilled next article", async () => {
  const articles = Array.from({ length: 50 }, (_, i) => item(String(i)));
  const next = item("50");
  const result = await listingAfterDelete({ articles, total: 120 }, articles[49], 50,
    async (offset) => {
      assert.equal(offset, 50);
      return { articles: [...articles.slice(0, 49), next], total: 119 };
    });
  assert.equal(result.next, next);
  assert.equal(result.offset, 50);
});

test("deleting the final article selects the previous one, or clears an empty list", async () => {
  const result = await listingAfterDelete({ articles: [a, b], total: 2 }, b, 0,
    async () => ({ articles: [a], total: 1 }));
  assert.equal(result.next, a);
  const empty = await listingAfterDelete({ articles: [a], total: 1 }, a, 0,
    async () => ({ articles: [], total: 0 }));
  assert.equal(empty.next, null);
});

test("an emptied final page moves back one page and selects the last remaining article", async () => {
  const calls: number[] = [];
  const result = await listingAfterDelete({ articles: [c], total: 51 }, c, 50, async (offset) => {
    calls.push(offset);
    return { articles: offset ? [] : [a, b], total: 50 };
  });
  assert.deepEqual(calls, [50, 0]);
  assert.equal(result.next, b);
  assert.equal(result.offset, 0);
});

test("article identity includes its feed, and refresh errors are propagated", async () => {
  const duplicate = item("b", "another-feed");
  const result = await listingAfterDelete({ articles: [b, duplicate, c], total: 3 }, duplicate, 0,
    async () => ({ articles: [b, c], total: 2 }));
  assert.equal(result.next, c);
  await assert.rejects(listingAfterDelete({ articles: [a], total: 1 }, a, 0,
    async () => { throw new Error("Offline"); }), /Offline/);
});
