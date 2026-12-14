import fs from "node:fs/promises";
import { WIKI_STATE_PATH } from "../config";
import { ownedPath, record, statOrNull, withRootLock } from "../filesystem";
import { durableText } from "../wiki-publication";
import { slugify } from "../wiki-frontmatter";
import { entityTypes, isEntityNode } from "./entity-types";
import type { GraphEntityType, WikiGraph } from "./types";

export const ENTITY_OVERRIDES_PATH = `${WIKI_STATE_PATH}/graph/entity-types.json`;
const MAX_OVERRIDES = 10_000;

export interface EntityTypeOverride {
  nodeId: string;
  name: string;
  entityType: GraphEntityType;
}

export async function readEntityOverrides(root: string, cabinetId: string): Promise<EntityTypeOverride[]> {
  const target = await ownedPath(root, ENTITY_OVERRIDES_PATH);
  const stat = await statOrNull(target);
  if (!stat) return [];
  if (stat.size > 2 * 1024 * 1024) throw new Error("Entity corrections exceed size limit");
  const data = record(JSON.parse(await fs.readFile(target, "utf8")));
  if (data.schemaVersion !== 1 || data.cabinetId !== cabinetId ||
      !Array.isArray(data.overrides) || data.overrides.length > MAX_OVERRIDES) {
    throw new Error("Invalid entity corrections file");
  }
  return data.overrides.map((item): EntityTypeOverride => {
    const value = record(item);
    if (typeof value.nodeId !== "string" || value.nodeId.length > 1000 ||
        !/^(entity:|page:)/.test(value.nodeId) || typeof value.name !== "string" ||
        !value.name.trim() || value.name.length > 1000 || !entityTypes.includes(value.entityType as GraphEntityType)) {
      throw new Error("Invalid entity correction");
    }
    return { nodeId: value.nodeId, name: value.name, entityType: value.entityType as GraphEntityType };
  });
}

/** Exact IDs win; unique title/alias matches carry corrections across an
 * inferred entity being merged into a dedicated Wiki page. */
export function applyEntityOverrides(graph: WikiGraph, overrides: readonly EntityTypeOverride[]): WikiGraph {
  const byId = new Map(overrides.map((entry) => [entry.nodeId, entry]));
  const activeIds = new Set(graph.nodes.map((node) => node.id));
  const byName = new Map<string, EntityTypeOverride[]>();
  for (const entry of overrides) {
    if (activeIds.has(entry.nodeId)) continue;
    const key = slugify(entry.name);
    if (key) byName.set(key, [...(byName.get(key) ?? []), entry]);
  }
  const entities = graph.nodes.filter(isEntityNode);
  const nameOwners = new Map<string, Set<string>>();
  for (const node of entities) for (const name of [node.name, ...(node.aliases ?? [])]) {
    const key = slugify(name);
    if (key) nameOwners.set(key, new Set([...(nameOwners.get(key) ?? []), node.id]));
  }
  return { ...graph, nodes: graph.nodes.map((node) => {
    const base = { ...node };
    delete base.entityTypeOverride;
    if (!isEntityNode(node)) return base;
    let entry = byId.get(node.id);
    if (!entry) {
      const matches = new Set([node.name, ...(node.aliases ?? [])].flatMap((name) => {
        const key = slugify(name);
        return nameOwners.get(key)?.size === 1 ? byName.get(key) ?? [] : [];
      }));
      if (matches.size === 1) entry = [...matches][0];
    }
    return entry
      ? { ...base, entityTypeOverride: entry.entityType, validationStatus: "user-override" as const }
      : base;
  }) };
}

export async function saveEntityOverride(
  root: string, graph: WikiGraph, nodeId: string, entityType: GraphEntityType | null,
): Promise<WikiGraph> {
  const node = graph.nodes.find((item) => item.id === nodeId);
  if (!node || !isEntityNode(node)) throw new Error("Select an entity node to correct its type");
  if (node.id.length > 1000 || !node.name.trim() || node.name.length > 1000) throw new Error("Invalid entity identity");
  if (entityType !== null && !entityTypes.includes(entityType)) throw new Error("Invalid entity type");
  return withRootLock(root, async () => {
    const entries = await readEntityOverrides(root, graph.cabinetId);
    // Remove a former inferred-node identity too when the user resets or
    // changes its correction on the canonical page.
    const keys = new Set([node.name, ...(node.aliases ?? [])].map(slugify).filter(Boolean));
    const uniqueKeys = new Set([...keys].filter((key) =>
      graph.nodes.filter(isEntityNode).filter((item) =>
        [item.name, ...(item.aliases ?? [])].some((name) => slugify(name) === key)).length === 1));
    const activeIds = new Set(graph.nodes.map((item) => item.id));
    const next = entries.filter((entry) => entry.nodeId !== nodeId &&
      (activeIds.has(entry.nodeId) || !uniqueKeys.has(slugify(entry.name))));
    if (entityType !== null) next.push({ nodeId, name: node.name, entityType });
    if (next.length > MAX_OVERRIDES) throw new Error("Too many entity corrections");
    const text = JSON.stringify({
      schemaVersion: 1, cabinetId: graph.cabinetId, overrides: next,
    }, null, 2) + "\n";
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error("Entity corrections exceed size limit");
    await durableText(root, ENTITY_OVERRIDES_PATH, text);
    return applyEntityOverrides(graph, next);
  });
}
