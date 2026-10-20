import { slugifyPageName } from "../../markdown/wiki-links";
import { readWikiFrontmatter, slugify } from "../wiki-frontmatter";
import type { GraphEdge, GraphNode, WikiGraph } from "./types";

export interface NeighborhoodEntry {
  edge: GraphEdge;
  neighbor: GraphNode;
  direction: "outgoing" | "incoming";
  hop: number;
}

export interface NeighborhoodResult {
  root: GraphNode;
  hops: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  entries: NeighborhoodEntry[];
}

export interface PathHop {
  from: GraphNode;
  to: GraphNode;
  edge: GraphEdge;
  direction: "forward" | "reverse";
}

export interface ShortestPathResult {
  from: GraphNode;
  to: GraphNode;
  nodeIds: string[];
  edgePairs: string[];
  hops: PathHop[];
  summary: string;
}

export interface BridgeCandidate {
  communityA: { id: number; label: string; size: number };
  communityB: { id: number; label: string; size: number };
  suggestedNodes: [GraphNode, GraphNode];
}

export interface WikiHealthDiagnostics {
  totalPages: number;
  contentPages: number;
  inboundOrphanCount: number;
  orphanRatePercent: number;
  inboundOrphans: { id: string; name: string; pagePath?: string; pageKind?: string }[];
  avgPageLinkDegree: number;
  connectedComponents: number;
  largestComponentShare: number;
  staleConceptCount: number;
  staleConceptRatePercent: number;
  staleConcepts: { path: string; title: string; updated: string }[];
  stubCount: number;
  stubs: { path: string; title: string; words: number }[];
  unresolvedLinks: { pagePath: string; target: string }[];
  hubs: { id: string; name: string; pagePath?: string; pageDegree: number }[];
  missingBridges: BridgeCandidate[];
}

const NODE_TYPE_PRIORITY: Record<GraphNode["type"], number> = {
  page: 0,
  entity: 1,
  topic: 2,
  source: 3,
  claim: 4,
};

const EDGE_SPECIFICITY: Record<GraphEdge["type"], number> = {
  contradicts: 6,
  builds_on: 5,
  exemplifies: 4,
  part_of: 4,
  authored_by: 4,
  cites: 3,
  supported_by: 3,
  asserts: 3,
  related: 2,
  similar_to: 2,
  categorized_under: 1,
  links_to: 1,
};

function stripFrontmatter(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return normalized;
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return normalized;
  const after = normalized.indexOf("\n", end + 1);
  return after < 0 ? "" : normalized.slice(after + 1);
}

/** Resolve a node by id, name, alias, page path/stem, or slug. */
export function findGraphNode(graph: WikiGraph, rawQuery: string): GraphNode | null {
  const query = rawQuery.replace(/^\[\[|\]\]$/g, "").split("|")[0].trim();
  if (!query) return null;
  const lower = query.toLowerCase();
  const querySlug = slugify(query) || slugifyPageName(query);

  const exactId = graph.nodes.find((node) => node.id === query || node.id.toLowerCase() === lower);
  if (exactId) return exactId;

  const sorted = [...graph.nodes].sort(
    (a, b) => NODE_TYPE_PRIORITY[a.type] - NODE_TYPE_PRIORITY[b.type] || (b.degree ?? 0) - (a.degree ?? 0) || a.id.localeCompare(b.id),
  );

  for (const node of sorted) {
    if (node.name.toLowerCase() === lower) return node;
    if (node.aliases?.some((alias) => alias.toLowerCase() === lower)) return node;
    if (node.pagePath?.toLowerCase() === lower || node.pagePath?.toLowerCase() === `${lower}.md`) return node;
    if (node.type === "page") {
      const stem = node.id.slice("page:".length).toLowerCase();
      const base = stem.split("/").pop() ?? "";
      if (stem === lower || base === lower) return node;
    }
  }

  if (!querySlug) return null;
  for (const node of sorted) {
    if (slugify(node.name) === querySlug) return node;
    if (node.aliases?.some((alias) => slugify(alias) === querySlug)) return node;
    if (node.type === "page") {
      const base = node.id.slice("page:".length).split("/").pop() ?? "";
      if (slugify(base) === querySlug || slugifyPageName(base) === querySlug) return node;
    }
  }
  return null;
}

/** Query the 1..2 hop neighborhood around a node. */
export function queryNeighborhood(graph: WikiGraph, nodeQuery: string, hops = 1): NeighborhoodResult | null {
  const root = findGraphNode(graph, nodeQuery);
  if (!root) return null;
  const boundedHops = Math.max(1, Math.min(2, Math.trunc(hops) || 1));
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const visitedNodes = new Map<string, number>([[root.id, 0]]);
  const collectedEdges = new Map<string, GraphEdge>();
  const entries: NeighborhoodEntry[] = [];
  let frontier = [root.id];

  for (let depth = 1; depth <= boundedHops && frontier.length > 0; depth++) {
    const nextFrontier: string[] = [];
    const frontierSet = new Set(frontier);
    for (const edge of graph.edges) {
      const outFromFrontier = frontierSet.has(edge.source);
      const inToFrontier = frontierSet.has(edge.target);
      if (!outFromFrontier && !inToFrontier) continue;
      const key = `${edge.source}\t${edge.target}\t${edge.type}`;
      if (!collectedEdges.has(key)) collectedEdges.set(key, edge);

      if (outFromFrontier) {
        const targetNode = byId.get(edge.target);
        if (targetNode && edge.target !== root.id) {
          entries.push({ edge, neighbor: targetNode, direction: "outgoing", hop: depth });
          if (!visitedNodes.has(edge.target)) {
            visitedNodes.set(edge.target, depth);
            nextFrontier.push(edge.target);
          }
        }
      }
      if (inToFrontier && edge.source !== edge.target) {
        const sourceNode = byId.get(edge.source);
        if (sourceNode && edge.source !== root.id) {
          entries.push({ edge, neighbor: sourceNode, direction: "incoming", hop: depth });
          if (!visitedNodes.has(edge.source)) {
            visitedNodes.set(edge.source, depth);
            nextFrontier.push(edge.source);
          }
        }
      }
    }
    frontier = nextFrontier;
  }

  entries.sort((a, b) =>
    a.hop - b.hop ||
    (a.edge.provenance === b.edge.provenance ? 0 : a.edge.provenance === "explicit" ? -1 : 1) ||
    EDGE_SPECIFICITY[b.edge.type] - EDGE_SPECIFICITY[a.edge.type] ||
    b.edge.confidence - a.edge.confidence ||
    a.neighbor.name.localeCompare(b.neighbor.name),
  );

  return {
    root,
    hops: boundedHops,
    nodes: [...visitedNodes.keys()].map((id) => byId.get(id)!).filter(Boolean),
    edges: [...collectedEdges.values()],
    entries,
  };
}

function pickBestEdge(candidates: { edge: GraphEdge; direction: "forward" | "reverse" }[]) {
  return [...candidates].sort((a, b) => {
    if (a.edge.provenance !== b.edge.provenance) return a.edge.provenance === "explicit" ? -1 : 1;
    const specDiff = EDGE_SPECIFICITY[b.edge.type] - EDGE_SPECIFICITY[a.edge.type];
    if (specDiff !== 0) return specDiff;
    if (b.edge.confidence !== a.edge.confidence) return b.edge.confidence - a.edge.confidence;
    return a.direction === "forward" ? -1 : 1;
  })[0];
}

/** Compute the shortest typed path ("connects") between two nodes in the graph. */
export function queryShortestPath(
  graph: WikiGraph,
  fromQuery: string,
  toQuery: string,
  options?: { includeClaims?: boolean },
): ShortestPathResult | null {
  const from = findGraphNode(graph, fromQuery);
  const to = findGraphNode(graph, toQuery);
  if (!from || !to) return null;
  if (from.id === to.id) {
    return { from, to, nodeIds: [from.id], edgePairs: [], hops: [], summary: from.name };
  }

  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const runBfs = (allowClaims: boolean): string[] | null => {
    const adj = new Map<string, { neighbor: string; score: number }[]>();
    for (const edge of graph.edges) {
      if (edge.source === edge.target) continue;
      const sNode = byId.get(edge.source);
      const tNode = byId.get(edge.target);
      if (!sNode || !tNode) continue;
      if (!allowClaims) {
        if (sNode.type === "claim" && sNode.id !== from.id && sNode.id !== to.id) continue;
        if (tNode.type === "claim" && tNode.id !== from.id && tNode.id !== to.id) continue;
      }
      const score = (edge.provenance === "explicit" ? 10 : 0) + EDGE_SPECIFICITY[edge.type] + edge.confidence;
      adj.set(edge.source, [...(adj.get(edge.source) ?? []), { neighbor: edge.target, score }]);
      adj.set(edge.target, [...(adj.get(edge.target) ?? []), { neighbor: edge.source, score }]);
    }
    for (const list of adj.values()) {
      list.sort((a, b) => b.score - a.score || a.neighbor.localeCompare(b.neighbor));
    }

    const parent = new Map<string, string | null>([[from.id, null]]);
    const queue: string[] = [from.id];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (curr === to.id) {
        const path: string[] = [];
        let step: string | null = to.id;
        while (step !== null) {
          path.push(step);
          step = parent.get(step) ?? null;
        }
        return path.reverse();
      }
      for (const { neighbor } of adj.get(curr) ?? []) {
        if (!parent.has(neighbor)) {
          parent.set(neighbor, curr);
          queue.push(neighbor);
        }
      }
    }
    return null;
  };

  const nodeIds = (options?.includeClaims ? null : runBfs(false)) ?? runBfs(true);
  if (!nodeIds) return null;

  const hops: PathHop[] = [];
  const edgePairs: string[] = [];
  for (let i = 0; i < nodeIds.length - 1; i++) {
    const a = nodeIds[i];
    const b = nodeIds[i + 1];
    const candidates: { edge: GraphEdge; direction: "forward" | "reverse" }[] = [];
    for (const edge of graph.edges) {
      if (edge.source === a && edge.target === b) candidates.push({ edge, direction: "forward" });
      else if (edge.source === b && edge.target === a) candidates.push({ edge, direction: "reverse" });
    }
    const chosen = pickBestEdge(candidates);
    const fromNode = byId.get(a)!;
    const toNode = byId.get(b)!;
    hops.push({ from: fromNode, to: toNode, edge: chosen.edge, direction: chosen.direction });
    edgePairs.push(`${chosen.edge.source}\t${chosen.edge.target}`);
  }

  const summary = hops
    .map((hop) =>
      hop.direction === "forward"
        ? `${hop.from.name} -[${hop.edge.type}]-> ${hop.to.name}`
        : `${hop.from.name} <-[${hop.edge.type}]- ${hop.to.name}`,
    )
    .join("\n");

  return { from, to, nodeIds, edgePairs, hops, summary };
}

/** Compute comprehensive second-brain-os style graph & vault health diagnostics. */
export function computeWikiHealthDiagnostics(
  graph: WikiGraph,
  pages: readonly { path: string; markdown: string }[] = [],
  now = new Date().toISOString().slice(0, 10),
): WikiHealthDiagnostics {
  const pageNodes = graph.nodes.filter((node) => node.type === "page");
  const navKinds = new Set(["overview", "concept-table"]);
  const contentNodes = pageNodes.filter((node) => !navKinds.has(node.pageKind ?? ""));
  const pageIds = new Set(pageNodes.map((node) => node.id));
  const inboundCount = new Map<string, number>();
  const totalPageDegree = new Map<string, number>();
  for (const node of pageNodes) {
    inboundCount.set(node.id, 0);
    totalPageDegree.set(node.id, 0);
  }

  const adj = new Map<string, Set<string>>();
  for (const node of pageNodes) adj.set(node.id, new Set());
  let pageEdges = 0;
  for (const edge of graph.edges) {
    if (edge.source === edge.target) continue;
    if (pageIds.has(edge.source) && pageIds.has(edge.target)) {
      pageEdges++;
      inboundCount.set(edge.target, (inboundCount.get(edge.target) ?? 0) + 1);
      totalPageDegree.set(edge.source, (totalPageDegree.get(edge.source) ?? 0) + 1);
      totalPageDegree.set(edge.target, (totalPageDegree.get(edge.target) ?? 0) + 1);
      adj.get(edge.source)!.add(edge.target);
      adj.get(edge.target)!.add(edge.source);
    }
  }

  const inboundOrphans = contentNodes
    .filter((node) => (inboundCount.get(node.id) ?? 0) === 0)
    .map((node) => ({ id: node.id, name: node.name, pagePath: node.pagePath, pageKind: node.pageKind }))
    .sort((a, b) => (a.pagePath ?? a.id).localeCompare(b.pagePath ?? b.id));

  const orphanRatePercent = contentNodes.length > 0
    ? Math.round((inboundOrphans.length / contentNodes.length) * 1000) / 10
    : 0;
  const avgPageLinkDegree = pageNodes.length > 0
    ? Math.round((pageEdges / pageNodes.length) * 100) / 100
    : 0;

  // Connected components over page-to-page links.
  const visited = new Set<string>();
  let connectedComponents = 0;
  let largest = 0;
  for (const node of pageNodes) {
    if (visited.has(node.id)) continue;
    connectedComponents++;
    let size = 0;
    const queue = [node.id];
    visited.add(node.id);
    while (queue.length > 0) {
      const curr = queue.shift()!;
      size++;
      for (const next of adj.get(curr) ?? []) {
        if (!visited.has(next)) { visited.add(next); queue.push(next); }
      }
    }
    if (size > largest) largest = size;
  }
  const largestComponentShare = pageNodes.length > 0 ? Math.round((largest / pageNodes.length) * 100) : 100;

  // Stale concepts (>90 days) and stubs (<40 words) when markdown pages are supplied.
  const nowMs = Date.parse(`${now.slice(0, 10)}T00:00:00Z`);
  const staleConcepts: { path: string; title: string; updated: string }[] = [];
  const stubs: { path: string; title: string; words: number }[] = [];
  let conceptTotal = pageNodes.filter((node) => node.pageKind === "concept").length;

  if (pages.length > 0) {
    const nodeByPath = new Map(pageNodes.filter((n) => n.pagePath).map((n) => [n.pagePath!, n]));
    conceptTotal = 0;
    for (const page of pages) {
      const node = nodeByPath.get(page.path);
      if (!node || navKinds.has(node.pageKind ?? "")) continue;
      const meta = readWikiFrontmatter(page.markdown) ?? {};
      const body = stripFrontmatter(page.markdown).trim();
      const words = body ? body.split(/\s+/).filter(Boolean).length : 0;
      if (words < 40) {
        stubs.push({ path: page.path, title: node.name, words });
      }
      if (node.pageKind === "concept") {
        conceptTotal++;
        const updated = typeof meta.updated === "string" && meta.updated.trim() ? meta.updated.trim()
          : typeof meta.created === "string" && meta.created.trim() ? meta.created.trim() : "";
        const updatedMs = updated ? Date.parse(`${updated.slice(0, 10)}T00:00:00Z`) : Number.NaN;
        if (!Number.isNaN(nowMs) && !Number.isNaN(updatedMs) && (nowMs - updatedMs) > 90 * 86_400_000) {
          staleConcepts.push({ path: page.path, title: node.name, updated: updated.slice(0, 10) });
        }
      }
    }
  }
  const staleConceptCount = pages.length > 0 ? staleConcepts.length : (graph.stats.staleConceptPages ?? 0);
  const stubCount = pages.length > 0 ? stubs.length : (graph.stats.stubPages ?? 0);
  const staleConceptRatePercent = conceptTotal > 0 ? Math.round((staleConceptCount / conceptTotal) * 1000) / 10 : 0;

  // Parse structured unresolved links from warnings.
  const unresolvedLinks: { pagePath: string; target: string }[] = [];
  for (const warning of graph.warnings) {
    const match = /^Unresolved (?:wikilink|frontmatter \S+) "([^"]+)" in (.+)$/.exec(warning);
    if (match) unresolvedLinks.push({ target: match[1], pagePath: match[2] });
  }

  // Hubs: top content pages by page-to-page link degree.
  const hubs = contentNodes
    .map((node) => ({ id: node.id, name: node.name, pagePath: node.pagePath, pageDegree: totalPageDegree.get(node.id) ?? 0 }))
    .filter((entry) => entry.pageDegree > 0)
    .sort((a, b) => b.pageDegree - a.pageDegree || a.id.localeCompare(b.id))
    .slice(0, 8);

  // Missing bridges: largest communities with no direct edge between their page/entity members.
  const communities = new Map<number, GraphNode[]>();
  for (const node of graph.nodes) {
    if (typeof node.community !== "number" || node.type === "claim") continue;
    if (node.pageKind === "overview" || node.pageKind === "concept-table" || node.id.startsWith("topic:cluster-")) continue;
    communities.set(node.community, [...(communities.get(node.community) ?? []), node]);
  }
  const rankedCommunities = [...communities.entries()]
    .filter(([, members]) => members.length >= 2)
    .sort((a, b) => b[1].length - a[1].length || a[0] - b[0])
    .slice(0, 8)
    .map(([id, members]) => {
      const sorted = [...members].sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || a.id.localeCompare(b.id));
      const label = sorted.slice(0, 2).map((n) => n.name).join(", ");
      return { id, label, size: members.length, topNode: sorted[0] };
    });

  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const communityPairs = new Set<string>();
  for (const edge of graph.edges) {
    const s = byId.get(edge.source);
    const t = byId.get(edge.target);
    if (!s || !t || typeof s.community !== "number" || typeof t.community !== "number" || s.community === t.community) continue;
    const lo = Math.min(s.community, t.community);
    const hi = Math.max(s.community, t.community);
    communityPairs.add(`${lo}:${hi}`);
  }

  const missingBridges: BridgeCandidate[] = [];
  for (let i = 0; i < rankedCommunities.length && missingBridges.length < 3; i++) {
    for (let j = i + 1; j < rankedCommunities.length && missingBridges.length < 3; j++) {
      const a = rankedCommunities[i];
      const b = rankedCommunities[j];
      const lo = Math.min(a.id, b.id);
      const hi = Math.max(a.id, b.id);
      if (!communityPairs.has(`${lo}:${hi}`)) {
        missingBridges.push({
          communityA: { id: a.id, label: a.label, size: a.size },
          communityB: { id: b.id, label: b.label, size: b.size },
          suggestedNodes: [a.topNode, b.topNode],
        });
      }
    }
  }

  return {
    totalPages: pageNodes.length,
    contentPages: contentNodes.length,
    inboundOrphanCount: inboundOrphans.length,
    orphanRatePercent,
    inboundOrphans,
    avgPageLinkDegree,
    connectedComponents,
    largestComponentShare,
    staleConceptCount,
    staleConceptRatePercent,
    staleConcepts,
    stubCount,
    stubs,
    unresolvedLinks,
    hubs,
    missingBridges,
  };
}

/** Format a compact 1-hop graph context block for an ingest agent pass based on
 * candidate entities/concepts mentioned in the Stage 1 source summary. */
export function formatIngestGraphContext(graph: WikiGraph, summaryMarkdown: string, maxChars = 6000): string {
  if (!graph.nodes.length) return "";
  const candidates = new Set<string>();
  for (const match of summaryMarkdown.matchAll(/^- \*\*([^*]+)\*\*/gm)) {
    const name = match[1].replace(/\\(.)/g, "$1").trim();
    if (name) candidates.add(name);
  }
  for (const match of summaryMarkdown.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
    const target = match[1].trim();
    if (target) candidates.add(target);
  }
  if (!candidates.size) return "";

  const matched = new Map<string, GraphNode>();
  for (const candidate of candidates) {
    const node = findGraphNode(graph, candidate);
    if (node && (node.type === "page" || node.type === "entity" || node.type === "topic")) {
      matched.set(node.id, node);
    }
  }
  if (!matched.size) return "";

  const lines: string[] = [
    "Existing Wiki graph nodes matching this source's candidates (prefer updating and linking these over creating duplicates):",
  ];
  for (const node of [...matched.values()].slice(0, 15)) {
    const hood = queryNeighborhood(graph, node.id, 1);
    const aliasInfo = node.aliases?.length ? ` (aliases: ${node.aliases.join(", ")})` : "";
    const pathInfo = node.pagePath ? ` [${node.pagePath}]` : ` [${node.id}]`;
    const neighbors = (hood?.entries ?? [])
      .filter((entry) => entry.neighbor.type !== "claim")
      .slice(0, 6)
      .map((entry) => `${entry.direction === "outgoing" ? "->" : "<-"} ${entry.neighbor.name} (${entry.edge.type})`);
    lines.push(`- **${node.name}**${aliasInfo}${pathInfo}: ${node.summary || "No summary."}`);
    if (neighbors.length) lines.push(`  1-hop links: ${neighbors.join(", ")}`);
  }
  const text = lines.join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[truncated]` : text;
}

/** Format a deterministic pre-computed graph and lint diagnostics report for
 * `lint` and `consolidate` agent passes. */
export function formatLintGraphContext(
  graph: WikiGraph,
  pages: readonly { path: string; markdown: string }[] = [],
  now?: string,
  maxChars = 8000,
): string {
  const diag = computeWikiHealthDiagnostics(graph, pages, now);
  const lines: string[] = [
    `Pages: ${diag.totalPages} (${diag.contentPages} content pages) | Avg page link degree: ${diag.avgPageLinkDegree}`,
    `Inbound orphan rate: ${diag.orphanRatePercent}% (${diag.inboundOrphanCount} pages with 0 incoming page links; healthy < 5%)`,
    `Components: ${diag.connectedComponents} (largest holds ${diag.largestComponentShare}% of pages)`,
    `Stale concepts (90+ days): ${diag.staleConceptRatePercent}% (${diag.staleConceptCount}) | Stubs (<40 words): ${diag.stubCount}`,
  ];

  if (diag.unresolvedLinks.length) {
    lines.push("\nBroken / unresolved links to fix:");
    for (const item of diag.unresolvedLinks.slice(0, 25)) {
      lines.push(`- ${item.pagePath} -> [[${item.target}]]`);
    }
  }
  if (diag.inboundOrphans.length) {
    lines.push("\nInbound orphan pages (0 incoming page links; add cross-links from related pages):");
    for (const item of diag.inboundOrphans.slice(0, 25)) {
      lines.push(`- ${item.pagePath ?? item.id} (${item.name})`);
    }
  }
  if (diag.stubs.length) {
    lines.push("\nStub pages (<40 words; enrich from cited sources):");
    for (const item of diag.stubs.slice(0, 15)) {
      lines.push(`- ${item.path} (${item.words} words)`);
    }
  }
  if (diag.staleConcepts.length) {
    lines.push("\nStale concept pages (untouched 90+ days):");
    for (const item of diag.staleConcepts.slice(0, 15)) {
      lines.push(`- ${item.path} (last updated ${item.updated})`);
    }
  }
  if (diag.hubs.length) {
    lines.push(`\nTop hubs: ${diag.hubs.slice(0, 5).map((h) => `${h.name} (${h.pageDegree} links)`).join(", ")}`);
  }
  if (diag.missingBridges.length) {
    lines.push("\nDisconnected community bridge opportunities:");
    for (const bridge of diag.missingBridges) {
      lines.push(
        `- Community [${bridge.communityA.label}] (${bridge.communityA.size}) <-> Community [${bridge.communityB.label}] (${bridge.communityB.size}): consider linking or comparing ${bridge.suggestedNodes[0].name} and ${bridge.suggestedNodes[1].name}`,
      );
    }
  }

  const text = lines.join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[truncated]` : text;
}
