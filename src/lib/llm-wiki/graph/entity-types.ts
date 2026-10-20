import type { GraphEntityType, GraphNode, GraphNodeType } from "./types";

export const entityTypes: readonly GraphEntityType[] = ["person", "place", "event", "organization", "other"];

const aliases: Record<string, GraphEntityType> = {
  person: "person", people: "person",
  place: "place", places: "place", location: "place",
  event: "event", events: "event",
  organization: "organization", organizations: "organization",
  organisation: "organization", company: "organization",
  other: "other", entity: "other", product: "other", software: "other",
  technology: "other", project: "other", paper: "other", dataset: "other",
};

export function normalizeEntityType(value: unknown): GraphEntityType | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  return Object.hasOwn(aliases, key) ? aliases[key] : null;
}

export type GraphDisplayType = GraphNodeType | Exclude<GraphEntityType, "other">;

export function isEntityNode(node: GraphNode): boolean {
  return node.type === "entity" || (node.type === "page" && node.pageKind === "entity");
}

/** Entity pages retain their page IDs and still participate in page diagnostics. */
export function graphDisplayType(node: GraphNode): GraphDisplayType {
  if (!isEntityNode(node)) return node.type;
  const subtype = normalizeEntityType(node.entityTypeOverride) ??
    normalizeEntityType(node.entityType) ?? normalizeEntityType(node.category);
  return subtype && subtype !== "other" ? subtype : "entity";
}
