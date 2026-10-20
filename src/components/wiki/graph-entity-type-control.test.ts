import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GraphEntityTypeControl, saveGraphEntityType } from "./graph-entity-type-control";
import type { GraphNode } from "../../lib/llm-wiki/graph/types";

const node: GraphNode = { id: "entity:california", type: "entity", name: "California", summary: "", tags: [], entityType: "other" };

test("the correction picker offers all categories and Automatic, and identifies a manual correction", () => {
  const automatic = renderToStaticMarkup(createElement(GraphEntityTypeControl, {
    path: "wiki/graph.json", node, onSaved: () => {},
  }));
  assert.match(automatic, /Entity type/);
  for (const label of ["People", "Places", "Events", "Organizations", "Other entities", "Automatic"]) {
    assert.ok(automatic.includes(label));
  }
  assert.match(automatic, /value="" selected/);
  const corrected = renderToStaticMarkup(createElement(GraphEntityTypeControl, {
    path: "wiki/graph.json", node: { ...node, entityTypeOverride: "place" }, onSaved: () => {},
  }));
  assert.match(corrected, /value="place" selected/);
  assert.match(corrected, /Manual correction/);
  assert.match(corrected, /Preserved when the graph is rebuilt/);
});

test("saving and resetting send a cancellable PATCH and return the updated node", async (t) => {
  const controller = new AbortController();
  const calls: { url: unknown; init?: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    calls.push({ url, init });
    const body = JSON.parse(init!.body as string);
    return Response.json({ node: { ...node, ...(body.entityType ? { entityTypeOverride: body.entityType } : {}) } });
  });
  const updated = await saveGraphEntityType("Wiki folder/graph.json", node.id, "place", controller.signal);
  assert.equal(updated.entityTypeOverride, "place");
  assert.equal(calls[0].url, "/api/llm-wiki/graph?path=Wiki%20folder%2Fgraph.json");
  assert.equal(calls[0].init?.method, "PATCH");
  assert.equal(calls[0].init?.signal, controller.signal);
  assert.deepEqual(JSON.parse(calls[0].init!.body as string), { nodeId: node.id, entityType: "place" });
  const reset = await saveGraphEntityType("wiki/graph.json", node.id, null, controller.signal);
  assert.equal(reset.entityTypeOverride, undefined);
  assert.equal(JSON.parse(calls[1].init!.body as string).entityType, null);
});

test("failed saves and mismatched responses cannot silently update a node", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Read-only source" }, { status: 403 }));
  await assert.rejects(saveGraphEntityType("wiki/graph.json", node.id, "place", new AbortController().signal), /Read-only source/);
  t.mock.method(globalThis, "fetch", async () => Response.json({ node: { ...node, id: "entity:another" } }));
  await assert.rejects(saveGraphEntityType("wiki/graph.json", node.id, "place", new AbortController().signal), /Invalid entity correction response/);
});
