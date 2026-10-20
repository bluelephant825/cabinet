import { NextRequest, NextResponse } from "next/server";
import { DATA_DIR, resolveContentPath } from "@/lib/storage/path-utils";
import { normalizeVirtualPath } from "@/lib/virtual-paths";
import { readWikiCabinet } from "@/lib/llm-wiki/config";
import { readWikiGraph } from "@/lib/llm-wiki/graph/store";
import { computeWikiHealthDiagnostics, queryNeighborhood, queryShortestPath } from "@/lib/llm-wiki/graph/query";
import { requireApiAuth } from "@/lib/auth/request-gate";
import { assertWritablePath, ReadOnlySourceError } from "@/lib/knowledge-sources/store";
import { staleProcessResponse } from "@/lib/api/stale-process-response";
import { ENTITY_OVERRIDES_PATH, saveEntityOverride } from "@/lib/llm-wiki/graph/entity-overrides";
import { entityTypes, isEntityNode } from "@/lib/llm-wiki/graph/entity-types";
import type { GraphEntityType } from "@/lib/llm-wiki/graph/types";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest) {
  const denied = await requireApiAuth(req);
  if (denied) return denied;
  try {
    resolveContentPath("");
    const requested = normalizeVirtualPath(req.nextUrl.searchParams.get("path") ?? "");
    const cabinet = await readWikiCabinet(DATA_DIR);
    const graphPath = cabinet ? `${cabinet.config.paths.wiki}/graph.json` : "";
    if (!cabinet?.config.enabled || requested !== graphPath) {
      return NextResponse.json({ error: "Not a Wiki graph" }, { status: 404 });
    }
    await assertWritablePath(graphPath);
    await assertWritablePath(ENTITY_OVERRIDES_PATH);
    const reader = req.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) {
        await reader.cancel();
        return NextResponse.json({ error: "Request too large" }, { status: 413 });
      }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body.nodeId !== "string" || body.nodeId.length > 1000 ||
        (body.entityType !== null && !entityTypes.includes(body.entityType))) {
      return NextResponse.json({ error: "Choose a valid entity type or automatic classification" }, { status: 400 });
    }
    const graph = await readWikiGraph(DATA_DIR, cabinet.config.paths.wiki);
    if (graph && graph.cabinetId !== cabinet.cabinetId) {
      return NextResponse.json({ error: "The graph belongs to a different Cabinet. Rebuild it before correcting entities." }, { status: 409 });
    }
    const node = graph?.nodes.find((item) => item.id === body.nodeId);
    if (!graph || !node) return NextResponse.json({ error: "Graph node no longer exists. Reload the graph." }, { status: 404 });
    if (!isEntityNode(node)) return NextResponse.json({ error: "Only entity nodes can be classified" }, { status: 400 });
    const updated = await saveEntityOverride(DATA_DIR, graph, node.id, body.entityType as GraphEntityType | null);
    return NextResponse.json({ node: updated.nodes.find((item) => item.id === node.id) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const stale = staleProcessResponse(error);
    if (stale) return stale;
    if (error instanceof ReadOnlySourceError) return NextResponse.json({ error: error.message }, { status: 403 });
    const message = error instanceof Error ? error.message : "Unable to save entity type";
    return NextResponse.json({ error: message }, { status: message.includes("locked") ? 409 : 400 });
  }
}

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
