/**
 * Portable Wiki knowledge-graph contracts. Deterministic (explicit) edges come
 * from wikilinks, frontmatter and provenance; inferred edges arrive through
 * the LLM analysis pass. No runtime imports.
 */
export type GraphNodeType = "page" | "source" | "topic" | "entity" | "claim";
export type GraphEntityType = "person" | "place" | "event" | "organization" | "other";
export type PageKind = "source-summary" | "entity" | "concept" | "comparison" | "synthesis" | "overview" | "concept-table";
export type GraphEdgeType =
  | "links_to" | "cites" | "categorized_under" | "part_of" | "asserts" | "supported_by"
  | "related" | "similar_to" | "builds_on" | "contradicts" | "exemplifies" | "authored_by";
export type GraphEdgeDirection = "forward" | "bidirectional";
export type GraphEdgeProvenance = "explicit" | "inferred";
export type GraphValidationStatus =
  | "deterministic"
  | "quote-verified"
  | "user-confirmed"
  | "user-override"
  | "unverified"
  | "stale";
export type GraphExtractor =
  | "wikilink" | "frontmatter" | "provenance" | "concept-table" | "source-manifest" | `llm:${string}`;

export interface GraphEvidence {
  pagePath?: string;
  sourceId?: string;
  versionId?: string;
  quote: string;
  start?: number;
  end?: number;
}

export interface GraphNode {
  id: string;
  type: GraphNodeType;
  name: string;
  summary: string;
  tags: string[];
  aliases?: string[];
  pagePath?: string;
  pageKind?: PageKind;
  /** Semantic classification, independent of page identity and evidence links. */
  entityType?: GraphEntityType;
  /** User correction, stored separately from generated classifications. */
  entityTypeOverride?: GraphEntityType;
  category?: string;
  community?: number;
  degree?: number;
  /** Node-level provenance metadata (additive, backward-compatible with schemaVersion 1). */
  provenance?: GraphEdgeProvenance;
  extractor?: GraphExtractor;
  confidence?: number;
  validationStatus?: GraphValidationStatus;
  evidence?: GraphEvidence[];
  sourceId?: string;
  sourceVersionId?: string;
  createdAt?: string;
  updatedAt?: string;
  extractedAt?: string;
  promptVersion?: string;
}

export interface GraphEdge {
  source: string;
  target: string;
  type: GraphEdgeType;
  direction: GraphEdgeDirection;
  provenance: GraphEdgeProvenance;
  extractor: GraphExtractor;
  confidence: number;
  description?: string;
  evidence?: GraphEvidence[];
  /** Edge-level temporal & validation provenance (additive). */
  validationStatus?: GraphValidationStatus;
  extractedAt?: string;
  sourceDate?: string;
  promptVersion?: string;
}

export interface GraphLayer { id: string; name: string; nodeIds: string[] }

export interface WikiGraphStats {
  nodes: number;
  edges: number;
  byNodeType: Record<string, number>;
  byEdgeType: Record<string, number>;
  explicitEdges: number;
  inferredEdges: number;
  unresolvedLinks: number;
  inboundOrphanPages?: number;
  avgPageLinkDegree?: number;
  connectedComponents?: number;
  largestComponentShare?: number;
  staleConceptPages?: number;
  stubPages?: number;
}

export interface WikiGraph {
  schemaVersion: 1;
  kind: "cabinet-wiki-graph";
  cabinetId: string;
  generatedAt: string;
  jobId: string;
  inventoryFingerprint: string;
  stats: WikiGraphStats;
  warnings: string[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  layers: GraphLayer[];
}

export const WIKI_GRAPH_KIND = "cabinet-wiki-graph" as const;
export const WIKI_GRAPH_FILE = "graph.json";

export const graphNodeTypes: readonly GraphNodeType[] = ["page", "source", "topic", "entity", "claim"];
export const pageKinds: readonly PageKind[] = ["source-summary", "entity", "concept", "comparison", "synthesis", "overview", "concept-table"];
export const graphEdgeTypes: readonly GraphEdgeType[] = [
  "links_to", "cites", "categorized_under", "part_of", "asserts", "supported_by",
  "related", "similar_to", "builds_on", "contradicts", "exemplifies", "authored_by",
];
export const graphValidationStatuses: readonly GraphValidationStatus[] = [
  "deterministic", "quote-verified", "user-confirmed", "user-override", "unverified", "stale",
];
