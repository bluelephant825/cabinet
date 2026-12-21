import assert from "node:assert/strict";
import test from "node:test";
import {
  BROWSER_SEARCH_ENGINES,
  findSearchEngineById,
  getDefaultNewTabUrl,
  resolveAddressBarInput,
  setDefaultSearchEngineId,
} from "../src/lib/browser/search-engine";

test("default browser search engine presets and address bar resolution", () => {
  assert.equal(getDefaultNewTabUrl(), "https://www.google.com");
  assert.equal(findSearchEngineById("unknown").id, "google");
  assert.equal(findSearchEngineById("duckduckgo").homeUrl, "https://duckduckgo.com");
  assert.ok(BROWSER_SEARCH_ENGINES.length >= 6);

  const ddg = findSearchEngineById("duckduckgo");
  assert.equal(resolveAddressBarInput("   ", ddg), null);
  assert.equal(resolveAddressBarInput("https://example.com/a", ddg), "https://example.com/a");
  assert.equal(resolveAddressBarInput("example.com/path", ddg), "https://example.com/path");
  assert.equal(resolveAddressBarInput("localhost:3000/test", ddg), "http://localhost:3000/test");
  assert.equal(
    resolveAddressBarInput("is there a jupyter or marimo like notebook", ddg),
    "https://duckduckgo.com/?q=is%20there%20a%20jupyter%20or%20marimo%20like%20notebook",
  );
  assert.equal(
    resolveAddressBarInput("wikiwand", ddg),
    "https://duckduckgo.com/?q=wikiwand",
  );

  // Unknown id falls back cleanly to google
  assert.equal(setDefaultSearchEngineId("nope").id, "google");
});
