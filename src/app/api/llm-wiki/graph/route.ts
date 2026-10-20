import { NextRequest, NextResponse } from "next/server";
import { DATA_DIR, resolveContentPath } from "@/lib/storage/path-utils";
import { normalizeVirtualPath } from "@/lib/virtual-paths";
import { readWikiCabinet } from "@/lib/llm-wiki/config";
import { readWikiGraph } from "@/lib/llm-wiki/graph/store";
import { computeWikiHealthDiagnostics, queryNeighborhood, queryShortestPath } from "@/lib/llm-wiki/graph/query";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    resolveContentPath(""); // Active-root stale-process guard.
    const requested = normalizeVirtualPath(req.nextUrl.searchParams.get("path") ?? "");
    const cabinet = await readWikiCabinet(DATA_DIR);
    if (!cabinet?.config.enabled || (requested && requested !== `${cabinet.config.paths.wiki}/graph.json`)) {
      return NextResponse.json({ error: "Not a Wiki graph" }, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    let graph;
    try {
      graph = await readWikiGraph(DATA_DIR, cabinet.config.paths.wiki);
    } catch {
      return NextResponse.json({ error: "Not a Wiki graph" }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    if (!graph) return NextResponse.json({ error: "No knowledge graph yet" }, { status: 404, headers: { "Cache-Control": "no-store" } });

    const from = req.nextUrl.searchParams.get("from")?.trim();
    const to = req.nextUrl.searchParams.get("to")?.trim();
    if (from && to) {
      const path = queryShortestPath(graph, from, to);
      if (!path) return NextResponse.json({ error: `No path found between "${from}" and "${to}"` }, { status: 404, headers: { "Cache-Control": "no-store" } });
      return NextResponse.json({ kind: "cabinet-wiki-graph-path", ...path }, { headers: { "Cache-Control": "no-store" } });
    }

    const node = req.nextUrl.searchParams.get("node")?.trim();
    if (node) {
      const hops = Number(req.nextUrl.searchParams.get("hops") ?? "1") || 1;
      const neighborhood = queryNeighborhood(graph, node, hops);
      if (!neighborhood) return NextResponse.json({ error: `Node "${node}" not found in graph` }, { status: 404, headers: { "Cache-Control": "no-store" } });
      return NextResponse.json({ kind: "cabinet-wiki-graph-neighborhood", ...neighborhood }, { headers: { "Cache-Control": "no-store" } });
    }

    if (req.nextUrl.searchParams.get("diagnostics") === "1") {
      const diagnostics = computeWikiHealthDiagnostics(graph);
      return NextResponse.json({
        kind: "cabinet-wiki-graph-diagnostics",
        generatedAt: graph.generatedAt,
        stats: graph.stats,
        warnings: graph.warnings,
        diagnostics,
      }, { headers: { "Cache-Control": "no-store" } });
    }

    return NextResponse.json(graph, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unable to read Wiki graph" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
}
