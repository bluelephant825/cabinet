import test from "node:test";
import assert from "node:assert/strict";
import {
  computeWikiHealthDiagnostics,
  findGraphNode,
  formatIngestGraphContext,
  formatLintGraphContext,
  queryNeighborhood,
  queryShortestPath,
} from "./query";
import type { GraphEdge, GraphNode, WikiGraph } from "./types";

const node = (id: string, name: string, type: GraphNode["type"] = "page", extra: Partial<GraphNode> = {}): GraphNode =>
  ({ id, type, name, summary: `${name} summary`, tags: [], ...extra });
const edge = (source: string, target: string, type: GraphEdge["type"] = "links_to", extra: Partial<GraphEdge> = {}): GraphEdge =>
  ({ source, target, type, direction: "forward", provenance: "explicit", extractor: "wikilink", confidence: 1, ...extra });

function fixtureGraph(): WikiGraph {
  const nodes: GraphNode[] = [
    node("page:concepts/rag", "Retrieval Augmented Generation", "page", {
      pagePath: "wiki/concepts/rag.md", pageKind: "concept", aliases: ["RAG"], community: 0, degree: 3,
    }),
    node("page:entities/llamaindex", "LlamaIndex", "page", {
      pagePath: "wiki/entities/llamaindex.md", pageKind: "entity", community: 0, degree: 2,
    }),
    node("page:entities/jerry-liu", "Jerry Liu", "page", {
      pagePath: "wiki/entities/jerry-liu.md", pageKind: "entity", community: 0, degree: 1,
    }),
    node("page:concepts/long-context", "Long Context Windows", "page", {
      pagePath: "wiki/concepts/long-context.md", pageKind: "concept", community: 1, degree: 1,
    }),
    node("page:concepts/orphan-idea", "Orphan Idea", "page", {
      pagePath: "wiki/concepts/orphan-idea.md", pageKind: "concept", community: 1, degree: 0,
    }),
    node("claim:rag-c1", "RAG reduces hallucinations", "claim", { community: 0, degree: 2 }),
  ];
  const edges: GraphEdge[] = [
    edge("page:entities/jerry-liu", "page:entities/llamaindex", "authored_by"),
    edge("page:entities/llamaindex", "page:concepts/rag", "links_to"),
    edge("page:entities/llamaindex", "page:concepts/rag", "builds_on", { extractor: "frontmatter" }),
    edge("page:concepts/long-context", "page:concepts/rag", "contradicts", {
      provenance: "inferred", extractor: "llm:test", confidence: 0.9,
      evidence: [{ pagePath: "wiki/concepts/long-context.md", quote: "Long context challenges RAG" }],
    }),
    edge("page:entities/jerry-liu", "claim:rag-c1", "asserts"),
    edge("claim:rag-c1", "page:concepts/long-context", "supported_by"),
  ];
  return {
    schemaVersion: 1,
    kind: "cabinet-wiki-graph",
    cabinetId: "cab-1",
    generatedAt: "2026-09-20T00:00:00Z",
    jobId: "job-1",
    inventoryFingerprint: "fp",
    warnings: ['Unresolved wikilink "Missing Page" in wiki/concepts/rag.md'],
    stats: {
      nodes: nodes.length,
      edges: edges.length,
      byNodeType: { page: 5, claim: 1 },
      byEdgeType: { authored_by: 1, links_to: 1, builds_on: 1, contradicts: 1, asserts: 1, supported_by: 1 },
      explicitEdges: 5,
      inferredEdges: 1,
      unresolvedLinks: 1,
    },
    nodes,
    edges,
    layers: [],
  };
}

test("findGraphNode resolves by id, canonical name, alias, stem and slug", () => {
  const graph = fixtureGraph();
  assert.equal(findGraphNode(graph, "page:concepts/rag")?.id, "page:concepts/rag");
  assert.equal(findGraphNode(graph, "Retrieval Augmented Generation")?.id, "page:concepts/rag");
  assert.equal(findGraphNode(graph, "RAG")?.id, "page:concepts/rag");
  assert.equal(findGraphNode(graph, "[[rag|RAG pattern]]")?.id, "page:concepts/rag");
  assert.equal(findGraphNode(graph, "jerry-liu")?.id, "page:entities/jerry-liu");
  assert.equal(findGraphNode(graph, "nonexistent"), null);
});

test("queryNeighborhood returns 1-hop and 2-hop ego networks with prioritized edges", () => {
  const graph = fixtureGraph();
  const oneHop = queryNeighborhood(graph, "RAG", 1);
  assert.ok(oneHop);
  assert.equal(oneHop.root.id, "page:concepts/rag");
  const neighborIds = new Set(oneHop.nodes.map((n) => n.id));
  assert.ok(neighborIds.has("page:entities/llamaindex"));
  assert.ok(neighborIds.has("page:concepts/long-context"));
  assert.ok(!neighborIds.has("page:entities/jerry-liu"));

  const twoHop = queryNeighborhood(graph, "RAG", 2);
  assert.ok(twoHop);
  assert.ok(twoHop.nodes.some((n) => n.id === "page:entities/jerry-liu"));
});

test("queryShortestPath ('connects') finds shortest typed chain and prefers non-claim specific edges", () => {
  const graph = fixtureGraph();
  const path = queryShortestPath(graph, "Jerry Liu", "Long Context Windows");
  assert.ok(path);
  // Without claims, the path routes Jerry Liu -> LlamaIndex -> RAG <- Long Context Windows (3 hops)
  // rather than cutting through claim:rag-c1.
  assert.deepEqual(path.nodeIds, [
    "page:entities/jerry-liu",
    "page:entities/llamaindex",
    "page:concepts/rag",
    "page:concepts/long-context",
  ]);
  // Between LlamaIndex and RAG, builds_on is chosen over generic links_to.
  assert.equal(path.hops[1].edge.type, "builds_on");
  assert.equal(path.hops[2].edge.type, "contradicts");
  assert.equal(path.hops[2].direction, "reverse");
  assert.match(path.summary, /Jerry Liu -\[authored_by\]-> LlamaIndex/);
  assert.match(path.summary, /LlamaIndex -\[builds_on\]-> Retrieval Augmented Generation/);
  assert.match(path.summary, /Retrieval Augmented Generation <-\[contradicts\]- Long Context Windows/);
});

test("computeWikiHealthDiagnostics calculates inbound orphans, degree, components, stale concepts and stubs", () => {
  const graph = fixtureGraph();
  const pages = [
    {
      path: "wiki/concepts/rag.md",
      markdown: "---\ntitle: Retrieval Augmented Generation\ntype: concept\nupdated: 2026-09-10\n---\n\n" +
        "word ".repeat(50),
    },
    {
      path: "wiki/concepts/long-context.md",
      markdown: "---\ntitle: Long Context Windows\ntype: concept\nupdated: 2026-01-01\n---\n\n" +
        "short stub body",
    },
    {
      path: "wiki/concepts/orphan-idea.md",
      markdown: "---\ntitle: Orphan Idea\ntype: concept\nupdated: 2026-09-15\n---\n\n" +
        "another short stub",
    },
  ];
  const diag = computeWikiHealthDiagnostics(graph, pages, "2026-09-20");
  assert.equal(diag.totalPages, 5);
  assert.equal(diag.contentPages, 5);
  // Jerry Liu, Long Context Windows, and Orphan Idea have 0 incoming page-to-page edges.
  assert.equal(diag.inboundOrphanCount, 3);
  assert.equal(diag.connectedComponents, 2); // {jerry, llamaindex, rag, long-context} and {orphan-idea}
  assert.equal(diag.largestComponentShare, 80);
  assert.equal(diag.staleConceptCount, 1);
  assert.equal(diag.staleConcepts[0].path, "wiki/concepts/long-context.md");
  assert.equal(diag.stubCount, 2);
  assert.equal(diag.unresolvedLinks.length, 1);
  assert.equal(diag.unresolvedLinks[0].target, "Missing Page");
  assert.ok(diag.hubs.some((h) => h.id === "page:concepts/rag"));
});

test("formatIngestGraphContext and formatLintGraphContext produce bounded prompt blocks", () => {
  const graph = fixtureGraph();
  const summary = "# New Note\n\n## Entities\n\n- **LlamaIndex** (software): Framework [E1]\n\n## Concepts\n\n- **RAG** (concept): Pattern [E2]\n";
  const ingestText = formatIngestGraphContext(graph, summary);
  assert.match(ingestText, /Retrieval Augmented Generation.*aliases: RAG/);
  assert.match(ingestText, /LlamaIndex/);
  assert.match(ingestText, /1-hop links:/);

  const lintText = formatLintGraphContext(graph, [], "2026-09-20");
  assert.match(lintText, /Inbound orphan rate:/);
  assert.match(lintText, /wiki\/concepts\/rag\.md -> \[\[Missing Page\]\]/);
  assert.match(lintText, /wiki\/concepts\/orphan-idea\.md/);
});
