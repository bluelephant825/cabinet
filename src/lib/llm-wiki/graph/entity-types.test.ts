import test from "node:test";
import assert from "node:assert/strict";
import { graphDisplayType, normalizeEntityType } from "./entity-types";
import type { GraphNode } from "./types";

const node = (extra: Partial<GraphNode> = {}): GraphNode => ({
  id: "entity:x", name: "X", type: "entity", summary: "", tags: [], ...extra,
});

test("entity classification normalizes known subtypes without guessing from names", () => {
  for (const [input, expected] of [
    ["People", "person"], [" location ", "place"], ["events", "event"],
    ["organisation", "organization"], ["company", "organization"],
    ["software", "other"], ["product", "other"], ["other", "other"],
  ]) assert.equal(normalizeEntityType(input), expected);
  for (const value of [null, undefined, 7, "", "unknown", "constructor", "__proto__"]) {
    assert.equal(normalizeEntityType(value), null);
  }
  assert.equal(graphDisplayType(node({ name: "Ada Lovelace" })), "entity");
  assert.equal(graphDisplayType(node({ category: "person" })), "person");
  assert.equal(graphDisplayType(node({ entityType: "place", category: "person" })), "place");
  assert.equal(graphDisplayType(node({ entityType: "other", category: "person" })), "entity");
  assert.equal(graphDisplayType(node({ type: "page", pageKind: "entity", category: "event" })), "event");
  assert.equal(graphDisplayType(node({ type: "page", pageKind: "concept", category: "person" })), "page");
  assert.equal(graphDisplayType(node({ entityType: "other", entityTypeOverride: "place" })), "place");
  assert.equal(graphDisplayType(node({ entityType: "person", entityTypeOverride: "other" })), "entity");
});
