import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { applyEntityOverrides, ENTITY_OVERRIDES_PATH, readEntityOverrides, saveEntityOverride } from "./entity-overrides";
import { graphDisplayType } from "./entity-types";
import type { GraphNode, WikiGraph } from "./types";

const entity = (id: string, name: string, extra: Partial<GraphNode> = {}): GraphNode =>
  ({ id, name, type: "entity", summary: "", tags: [], entityType: "other", ...extra });
const graph = (nodes: GraphNode[]): WikiGraph => ({
  schemaVersion: 1, kind: "cabinet-wiki-graph", cabinetId: "cab", jobId: "job", generatedAt: "",
  inventoryFingerprint: "", nodes, edges: [], layers: [], warnings: [],
  stats: { nodes: nodes.length, edges: 0, byNodeType: {}, byEdgeType: {}, explicitEdges: 0, inferredEdges: 0, unresolvedLinks: 0 },
});

test("corrections take precedence, including Other, without replacing the automatic classification or mutating input", () => {
  const original = graph([
    entity("entity:california", "California"),
    entity("entity:fulvio", "Fulvio Renoldi Bracco"),
    entity("entity:yandex", "Yandex"),
    entity("entity:conference", "Conference"),
    entity("entity:product", "Product", { entityType: "organization" }),
  ]);
  const overrides = (["place", "person", "organization", "event", "other"] as const).map((entityType, index) => ({
    nodeId: original.nodes[index].id, name: original.nodes[index].name, entityType,
  }));
  const updated = applyEntityOverrides(original, overrides);
  assert.deepEqual(updated.nodes.map(graphDisplayType), ["place", "person", "organization", "event", "entity"]);
  assert.equal(updated.nodes[0].entityType, "other");
  assert.equal(original.nodes[0].entityTypeOverride, undefined);
  assert.equal(applyEntityOverrides(updated, []).nodes[4].entityTypeOverride, undefined);
  assert.equal(graphDisplayType(applyEntityOverrides(updated, []).nodes[4]), "organization");
});

test("corrections survive entity-to-page remapping by a unique canonical name or alias", () => {
  const rebuilt = graph([
    entity("page:entities/california", "California", { type: "page", pageKind: "entity" }),
    entity("page:entities/yandex", "Yandex N.V.", { type: "page", pageKind: "entity", aliases: ["Yandex"] }),
    entity("page:concepts/unrelated", "Unrelated", { type: "page", pageKind: "concept" }),
  ]);
  const updated = applyEntityOverrides(rebuilt, [
    { nodeId: "entity:california", name: "California", entityType: "place" },
    { nodeId: "entity:yandex", name: "Yandex", entityType: "organization" },
    { nodeId: "entity:unrelated", name: "Unrelated", entityType: "event" },
  ]);
  assert.equal(updated.nodes[0].entityTypeOverride, "place");
  assert.equal(updated.nodes[1].entityTypeOverride, "organization");
  assert.equal(updated.nodes[2].entityTypeOverride, undefined);
});

test("ambiguous names are not corrected by guessing; exact IDs still win", () => {
  const data = graph([entity("entity:a", "Springfield"), entity("entity:b", "Springfield")]);
  const stale = { nodeId: "entity:former", name: "Springfield", entityType: "place" as const };
  assert.ok(applyEntityOverrides(data, [stale]).nodes.every((node) => !node.entityTypeOverride));
  const corrected = applyEntityOverrides(data, [stale, { ...stale, nodeId: "entity:a" }]);
  assert.equal(corrected.nodes[0].entityTypeOverride, "place");
  assert.equal(corrected.nodes[1].entityTypeOverride, undefined);
});

test("a correction stays with its original node when another node later takes its old name", () => {
  const data = graph([entity("entity:a", "Renamed place"), entity("entity:b", "Original name")]);
  const corrected = applyEntityOverrides(data, [{ nodeId: "entity:a", name: "Original name", entityType: "place" }]);
  assert.equal(corrected.nodes[0].entityTypeOverride, "place");
  assert.equal(corrected.nodes[1].entityTypeOverride, undefined);
});

async function fixture(t: { after: (cleanup: () => Promise<unknown>) => void }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-entity-overrides-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("save, reload, change and reset corrections durably, retaining unrelated corrections", async (t) => {
  const root = await fixture(t);
  const data = graph([entity("entity:california", "California"), entity("entity:yandex", "Yandex")]);
  assert.deepEqual(await readEntityOverrides(root, "cab"), []);
  await saveEntityOverride(root, data, "entity:california", "place");
  const updated = await saveEntityOverride(root, data, "entity:yandex", "organization");
  assert.deepEqual(updated.nodes.map(graphDisplayType), ["place", "organization"]);
  const stored = await readEntityOverrides(root, "cab");
  assert.equal(stored.length, 2);
  assert.equal(applyEntityOverrides(data, stored).nodes[0].entityTypeOverride, "place");
  const page = graph([
    entity("page:entities/california", "California", { type: "page", pageKind: "entity" }),
    data.nodes[1],
  ]);
  await saveEntityOverride(root, page, page.nodes[0].id, "event");
  assert.equal((await readEntityOverrides(root, "cab")).filter((entry) => entry.name === "California").length, 1);
  const reset = await saveEntityOverride(root, page, page.nodes[0].id, null);
  assert.equal(reset.nodes[0].entityTypeOverride, undefined);
  assert.equal(reset.nodes[1].entityTypeOverride, "organization");
  assert.equal((await readEntityOverrides(root, "cab")).length, 1);
  assert.deepEqual(await fs.readdir(path.dirname(path.join(root, ENTITY_OVERRIDES_PATH))), ["entity-types.json"]);
});

test("invalid nodes and classifications do not create state, and corrections are Cabinet-scoped", async (t) => {
  const root = await fixture(t);
  const data = graph([entity("entity:a", "A"), entity("topic:b", "B", { type: "topic" })]);
  await assert.rejects(saveEntityOverride(root, data, "entity:missing", "person"), /entity node/);
  await assert.rejects(saveEntityOverride(root, data, "topic:b", "person"), /entity node/);
  await assert.rejects(saveEntityOverride(root, data, "entity:a", "invalid" as never), /Invalid entity type/);
  assert.deepEqual(await fs.readdir(root), []);
  await saveEntityOverride(root, data, "entity:a", "person");
  await assert.rejects(readEntityOverrides(root, "another-cabinet"), /Invalid entity corrections/);
  const anotherRoot = await fixture(t);
  assert.deepEqual(await readEntityOverrides(anotherRoot, "cab"), []);
});

test("corrupt state and symlinked state fail closed", async (t) => {
  const root = await fixture(t);
  const data = graph([entity("entity:a", "A")]);
  await saveEntityOverride(root, data, "entity:a", "person");
  const target = path.join(root, ENTITY_OVERRIDES_PATH);
  await fs.writeFile(target, '{"schemaVersion":1,"cabinetId":"cab","overrides":[{"nodeId":"entity:a","name":"A","entityType":"animal"}]}');
  await assert.rejects(readEntityOverrides(root, "cab"), /Invalid entity correction/);
  await assert.rejects(saveEntityOverride(root, data, "entity:a", "place"), /Invalid entity correction/);
  await fs.unlink(target);
  const outside = path.join(root, "outside.json");
  await fs.writeFile(outside, "protected");
  await fs.symlink(outside, target);
  await assert.rejects(saveEntityOverride(root, data, "entity:a", "place"), /Symlink/);
  assert.equal(await fs.readFile(outside, "utf8"), "protected");
});
