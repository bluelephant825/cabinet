"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import Sigma from "sigma";
import { ViewerLayout } from "@/components/layout/viewer-layout";
import { ViewerToolbar } from "@/components/layout/viewer-toolbar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { BoxSelect, Hand, Lasso, Sparkles, X } from "lucide-react";
import { useAnalysisStore } from "@/stores/analysis-store";
import type { GraphEdge, GraphNode } from "../../lib/llm-wiki/graph/types";
import { startGraphLoad, type GraphLoadResult } from "./knowledge-graph-loader";
import { GraphEntityTypeControl } from "./graph-entity-type-control";
import { isEntityNode } from "../../lib/llm-wiki/graph/entity-types";
import {
  normalizeBox,
  selectNodesInBox,
  selectNodesInLasso,
  type Point2D,
} from "./graph-selection";
import {
  applyLayout, buildGraph, communityLegend, communityPalette, computeWikiHealthDiagnostics,
  defaultFilters, edgeVisible, layerMemberSet, legendKey, nodeColor, nodeMatches, nodeVisible,
  pathHighlightSets, queryShortestPath, typeLegend,
  EXPLICIT_EDGE_TYPES, INFERRED_EDGE_TYPES, NODE_TYPES, NODE_TYPE_LABELS, graphDisplayType, type ColorMode, type GraphFilters,
} from "./knowledge-graph-model";

const roomHref = (path: string) => `/room/${path.split("/").map(encodeURIComponent).join("/")}`;

type Phase = { kind: "loading" } | GraphLoadResult;

function Checkbox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />{label}</label>;
}

export default function KnowledgeGraphViewer({ path, onNotGraph }: { path: string; title: string; onNotGraph: () => void }) {
  const [result, setResult] = useState<{ path: string; attempt: number; phase: Phase } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const phase: Phase = result?.path === path && result.attempt === attempt ? result.phase : { kind: "loading" };
  const [filters, setFilters] = useState<GraphFilters>(defaultFilters);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedSubgraph, setSelectedSubgraph] = useState<Set<string>>(() => new Set());
  const [selectionMode, setSelectionMode] = useState<"pan" | "box" | "lasso">("pan");
  const [dragBox, setDragBox] = useState<{ start: Point2D; current: Point2D } | null>(null);
  const [lassoPoints, setLassoPoints] = useState<Point2D[]>([]);
  const [hovered, setHovered] = useState<string | null>(null);
  const [connectTarget, setConnectTarget] = useState<string>("");
  const openWithGraphScope = useAnalysisStore((s) => s.openWithGraphScope);
  const [webgl] = useState(() => {
    if (typeof document === "undefined") return true;
    const canvas = document.createElement("canvas");
    return !!canvas.getContext("webgl2") || !!canvas.getContext("webgl");
  });
  const containerRef = useRef<HTMLDivElement>(null);
  const sigmaRef = useRef<Sigma | null>(null);

  const data = phase.kind === "ready" ? phase.data : null;
  const diagnostics = useMemo(() => (data ? computeWikiHealthDiagnostics(data) : null), [data]);
  const activePath = useMemo(
    () => (data && selected && connectTarget.trim() ? queryShortestPath(data, selected, connectTarget.trim()) : null),
    [data, selected, connectTarget],
  );
  const pathSets = useMemo(() => pathHighlightSets(activePath), [activePath]);
  const stateRef = useRef({
    filters,
    selected,
    selectedSubgraph,
    hovered,
    pathSets: null as ReturnType<typeof pathHighlightSets>,
    palette: new Map<number, string>(),
  });
  useEffect(() => { stateRef.current = { ...stateRef.current, filters, selected, selectedSubgraph, hovered, pathSets }; });
  const onNotGraphRef = useRef(onNotGraph);
  useEffect(() => { onNotGraphRef.current = onNotGraph; });
  const built = useMemo(() => {
    if (!data) return null;
    const graph = buildGraph(data);
    applyLayout(graph);
    return graph;
  }, [data]);
  const nodesById = useMemo(() => new Map((data?.nodes ?? []).map((node) => [node.id, node])), [data]);
  const layerMembers = useMemo(() => (data ? layerMemberSet(data, filters.layer) : null), [data, filters.layer]);
  const palette = useMemo(() => (data ? communityPalette(data) : new Map<number, string>()), [data]);
  useEffect(() => { stateRef.current = { ...stateRef.current, palette }; }, [palette]);
  const legend = useMemo(() => {
    if (!data) return [];
    if (filters.colorMode === "type") return typeLegend(data);
    return communityLegend(data).map((entry) => ({
      key: `community:${entry.community}`, color: entry.color, label: entry.label, size: entry.size,
    }));
  }, [data, filters.colorMode]);
  const visibleNodes = useMemo(() => {
    if (!data) return [];
    return data.nodes.filter((node) => nodeVisible(node, filters, layerMembers));
  }, [data, filters, layerMembers]);

  useEffect(() => {
    return startGraphLoad(path,
      (phase) => setResult({ path, attempt, phase }),
      () => onNotGraphRef.current());
  }, [path, attempt]);

  // Sigma lifecycle: created once per graph; filters/hover flow through reducers.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !built || !webgl) return;
    // Reducers must read stateRef at call time: destructuring once here would
    // capture the state from Sigma creation forever.
    let memberCache: { layer: string | null | undefined; set: Set<string> | null } = { layer: undefined, set: null };
    let neighborCache: { focus: string | null | undefined; set: Set<string> | null } = { focus: undefined, set: null };
    const reducers = {
      node: (id: string, attrs: Record<string, unknown>) => {
        const { filters, selected, selectedSubgraph, hovered, pathSets, palette } = stateRef.current;
        if (memberCache.layer !== filters.layer) memberCache = { layer: filters.layer, set: layerMemberSet(data!, filters.layer) };
        const record = attrs.record as GraphNode;
        if (!nodeVisible(record, filters, memberCache.set)) return { ...attrs, hidden: true };
        const color = nodeColor(record, filters.colorMode, palette);
        if (!hovered && pathSets) {
          if (pathSets.nodes.has(id)) return { ...attrs, color, highlighted: true };
          return { ...attrs, color: "#9ca3af", label: "" };
        }
        if (selectedSubgraph.size > 0 && !hovered) {
          if (selectedSubgraph.has(id)) return { ...attrs, color, highlighted: true };
          return { ...attrs, color: "#cbd5e1", label: "" };
        }
        const focus = hovered ?? selected;
        if (neighborCache.focus !== focus) neighborCache = { focus, set: focus ? new Set(built.neighbors(focus)) : null };
        const neighbors = neighborCache.set;
        const dimmed = neighbors
          ? id !== focus && !neighbors.has(id)
          : (!!filters.search && !nodeMatches(record, filters.search))
            || (!!filters.legendFocus && legendKey(record, filters.colorMode, palette) !== filters.legendFocus);
        if (dimmed) return { ...attrs, color: "#9ca3af", label: "" };
        if (focus === id || (!focus && filters.search && nodeMatches(record, filters.search))) return { ...attrs, color, highlighted: true };
        return { ...attrs, color };
      },
      edge: (id: string, attrs: Record<string, unknown>) => {
        const { filters, selected, hovered, pathSets } = stateRef.current;
        const records = attrs.records as GraphEdge[];
        if (!records.some((edge) => edgeVisible(edge, filters))) return { ...attrs, hidden: true };
        if (!hovered && pathSets) {
          const edge = built.extremities(id);
          if (pathSets.pairs.has(`${edge[0]}\t${edge[1]}`)) return { ...attrs, color: "#f59e0b", size: 2.5 };
          return { ...attrs, color: "#e5e5e5", hidden: false };
        }
        const focus = hovered ?? selected;
        if (focus) {
          const edge = built.extremities(id);
          if (edge[0] !== focus && edge[1] !== focus) return { ...attrs, color: "#e5e5e5", hidden: false };
          return { ...attrs, color: "#64748b", size: 2 };
        }
        return attrs;
      },
    };
    const sigma = new Sigma(built, container, {
      renderEdgeLabels: false,
      defaultEdgeType: "line",
      labelRenderedSizeThreshold: 8,
      nodeReducer: reducers.node,
      edgeReducer: reducers.edge,
    });
    sigmaRef.current = sigma;
    sigma.on("enterNode", ({ node }) => setHovered(node));
    sigma.on("leaveNode", () => setHovered(null));
    sigma.on("clickNode", ({ node, event }) => {
      const original = event.original as MouseEvent | undefined;
      if (original?.shiftKey || original?.metaKey || original?.ctrlKey) {
        setSelectedSubgraph((prev) => {
          const next = new Set(prev);
          if (next.has(node)) next.delete(node);
          else next.add(node);
          return next;
        });
        setSelected(node);
      } else {
        setSelected(node);
      }
    });
    sigma.on("clickStage", () => setSelected(null));
    // Sigma tracks window resizes only; panel/fullscreen toggles resize the
    // container without firing one. scheduleRender repaints (render() resizes
    // internally) - a bare resize() would clear the canvases and stay blank.
    const observer = new ResizeObserver(() => sigma.scheduleRender());
    observer.observe(container);
    return () => { observer.disconnect(); sigma.kill(); sigmaRef.current = null; };
  }, [built, webgl, data]);

  // Re-apply reducers when interaction state changes.
  useEffect(() => { sigmaRef.current?.refresh(); }, [filters, selected, selectedSubgraph, hovered, pathSets]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (dragBox || lassoPoints.length > 0) {
          setDragBox(null);
          setLassoPoints([]);
          return;
        }
        if (selectionMode !== "pan") {
          setSelectionMode("pan");
          return;
        }
        setSelected(null);
        setSelectedSubgraph(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dragBox, lassoPoints.length, selectionMode]);

  const computeVisibleScreenNodes = () => {
    const sigma = sigmaRef.current;
    if (!sigma || !built) return [];
    const out: { id: string; x: number; y: number }[] = [];
    for (const node of visibleNodes) {
      if (!built.hasNode(node.id)) continue;
      const attrs = built.getNodeAttributes(node.id);
      const vp = sigma.graphToViewport({
        x: attrs.x as number,
        y: attrs.y as number,
      });
      if (Number.isFinite(vp.x) && Number.isFinite(vp.y)) {
        out.push({ id: node.id, x: vp.x, y: vp.y });
      }
    }
    return out;
  };

  const handleOverlayPointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || selectionMode === "pan") return;
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const pt: Point2D = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    event.currentTarget.setPointerCapture(event.pointerId);
    if (selectionMode === "box") {
      setDragBox({ start: pt, current: pt });
    } else if (selectionMode === "lasso") {
      setLassoPoints([pt]);
    }
  };

  const handleOverlayPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    if (selectionMode === "pan") return;
    const rect = event.currentTarget.getBoundingClientRect();
    const pt: Point2D = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    if (selectionMode === "box" && dragBox) {
      setDragBox({ start: dragBox.start, current: pt });
    } else if (selectionMode === "lasso" && lassoPoints.length > 0) {
      const last = lassoPoints[lassoPoints.length - 1];
      const dx = pt.x - last.x;
      const dy = pt.y - last.y;
      if (dx * dx + dy * dy >= 16) {
        setLassoPoints((prev) => [...prev, pt]);
      }
    }
  };

  const handleOverlayPointerUp = (event: React.PointerEvent<SVGSVGElement>) => {
    if (selectionMode === "pan") return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    const screenNodes = computeVisibleScreenNodes();

    let picked: string[] = [];
    if (selectionMode === "box" && dragBox) {
      picked = selectNodesInBox(screenNodes, dragBox.start, dragBox.current);
      setDragBox(null);
    } else if (selectionMode === "lasso" && lassoPoints.length >= 3) {
      picked = selectNodesInLasso(screenNodes, lassoPoints);
      setLassoPoints([]);
    } else {
      setDragBox(null);
      setLassoPoints([]);
      return;
    }

    if (picked.length > 0) {
      setSelectedSubgraph((prev) => {
        const next = additive ? new Set(prev) : new Set<string>();
        for (const id of picked) next.add(id);
        return next;
      });
      setSelected(picked[0]);
    } else if (!additive) {
      setSelectedSubgraph(new Set());
    }
  };

  const selectNeighborhood = (rootId: string, maxHops: number) => {
    if (!built || !built.hasNode(rootId)) return;
    const picked = new Set<string>([rootId]);
    let frontier = [rootId];
    for (let h = 0; h < maxHops; h++) {
      const next: string[] = [];
      for (const curr of frontier) {
        for (const nb of built.neighbors(curr)) {
          if (!picked.has(nb)) {
            picked.add(nb);
            next.push(nb);
          }
        }
      }
      frontier = next;
    }
    setSelectedSubgraph(picked);
  };

  const selectCommunityOf = (node: GraphNode) => {
    if (!data || typeof node.community !== "number") return;
    const members = visibleNodes.filter((n) => n.community === node.community).map((n) => n.id);
    setSelectedSubgraph(new Set(members));
  };

  const analyzeInResearchChat = (nodeIds?: string[]) => {
    openWithGraphScope({
      graphPath: path,
      subgraphNodeIds: nodeIds ?? [...selectedSubgraph],
      includeInferred: filters.showInferred,
      minConfidence: filters.minConfidence,
      nodeTypes: [],
      edgeTypes: [],
    });
  };

  const focusFirstMatch = () => {
    if (!built) return;
    const target = visibleNodes.find((node) => nodeMatches(node, filters.search))?.id;
    if (!target) return;
    setSelected(target);
    const sigma = sigmaRef.current;
    if (!sigma) return;
    const attrs = built.getNodeAttributes(target);
    // The camera tracks framed-graph coordinates, not raw graphology x/y.
    const framed = sigma.viewportToFramedGraph(sigma.graphToViewport({ x: attrs.x as number, y: attrs.y as number }));
    sigma.getCamera().animate({ x: framed.x, y: framed.y, ratio: 0.4 }, { duration: 300 });
  };

  const toggle = (set: ReadonlySet<string>, key: string, value: boolean) => {
    const next = new Set(set);
    if (value) next.add(key); else next.delete(key);
    return next;
  };

  const renderToolbar = () => (
    <div className="flex w-52 shrink-0 flex-col gap-3 overflow-y-auto border-r border-border p-3">
      <Input aria-label="Search nodes" placeholder="Search nodes" value={filters.search}
        onChange={(event) => setFilters((f) => ({ ...f, search: event.target.value }))}
        onKeyDown={(event) => { if (event.key === "Enter") focusFirstMatch(); }} />
      <fieldset className="space-y-1">
        <legend className="text-xs font-medium text-muted-foreground">Node types</legend>
        {NODE_TYPES.map((type) => <Checkbox key={type} label={NODE_TYPE_LABELS[type]} checked={filters.nodeTypes.has(type)}
          onChange={(value) => setFilters((f) => ({ ...f, nodeTypes: toggle(f.nodeTypes, type, value) }))} />)}
      </fieldset>
      <fieldset className="space-y-1">
        <legend className="text-xs font-medium text-muted-foreground">Explicit edges</legend>
        {EXPLICIT_EDGE_TYPES.map((type) => <Checkbox key={type} label={type} checked={filters.edgeTypes.has(type)}
          onChange={(value) => setFilters((f) => ({ ...f, edgeTypes: toggle(f.edgeTypes, type, value) }))} />)}
      </fieldset>
      <fieldset className="space-y-1">
        <legend className="text-xs font-medium text-muted-foreground">Inferred edges</legend>
        {INFERRED_EDGE_TYPES.map((type) => <Checkbox key={type} label={type} checked={filters.edgeTypes.has(type)}
          onChange={(value) => setFilters((f) => ({ ...f, edgeTypes: toggle(f.edgeTypes, type, value) }))} />)}
      </fieldset>
      <label className="flex items-center gap-2 text-xs"><Switch checked={filters.showInferred}
        onCheckedChange={(value) => setFilters((f) => ({ ...f, showInferred: value }))} />Show inferred</label>
      <label className="text-xs">Min confidence {filters.minConfidence.toFixed(2)}
        <input type="range" min={0} max={1} step={0.05} value={filters.minConfidence} aria-label="Minimum inferred edge confidence"
          className="mt-1 w-full" onChange={(event) => setFilters((f) => ({ ...f, minConfidence: Number(event.target.value) }))} /></label>
      {!!data?.layers.length && <label className="text-xs">Layer
        <select aria-label="Layer" className="mt-1 w-full rounded-md border border-border bg-background p-1.5" value={filters.layer ?? ""}
          onChange={(event) => setFilters((f) => ({ ...f, layer: event.target.value || null }))}>
          <option value="">All</option>
          {data.layers.map((layer) => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
        </select></label>}
      <fieldset className="space-y-1">
        <legend className="text-xs font-medium text-muted-foreground">Color by</legend>
        <div className="flex gap-1">
          {(["community", "type"] as ColorMode[]).map((mode) => (
            <Button key={mode} size="sm" variant={filters.colorMode === mode ? "default" : "outline"}
              aria-pressed={filters.colorMode === mode}
              onClick={() => setFilters((f) => ({ ...f, colorMode: mode, legendFocus: null }))}>
              {mode === "community" ? "Community" : "Type"}
            </Button>
          ))}
        </div>
      </fieldset>
      <fieldset className="space-y-1">
        <legend className="text-xs font-medium text-muted-foreground">Legend</legend>
        <ul className="space-y-0.5">
          {legend.map((entry) => (
            <li key={entry.key}>
              <button type="button" aria-pressed={filters.legendFocus === entry.key}
                title={`${entry.label} (${entry.size})`}
                className={`flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs ${filters.legendFocus === entry.key ? "bg-muted" : ""}`}
                onClick={() => setFilters((f) => ({ ...f, legendFocus: f.legendFocus === entry.key ? null : entry.key }))}>
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: entry.color }} />
                <span className="line-clamp-2 min-w-0 flex-1">{entry.label}</span>
                <span className="shrink-0 text-muted-foreground">{entry.size}</span>
              </button>
            </li>
          ))}
          <li className="flex items-center gap-1.5 px-1 py-0.5 text-xs">
            <span className="h-0.5 w-4 shrink-0" style={{ background: "#cbd5e1" }} />Explicit edge
          </li>
          <li className="flex items-center gap-1.5 px-1 py-0.5 text-xs">
            <span className="h-0.5 w-4 shrink-0" style={{ background: "#c4b5fd" }} />Inferred edge
          </li>
        </ul>
      </fieldset>
      {diagnostics && (
        <fieldset className="space-y-1 border-t border-border pt-2">
          <legend className="text-xs font-medium text-muted-foreground">Vault health</legend>
          <dl className="space-y-0.5 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Orphan rate</dt>
              <dd>{diagnostics.orphanRatePercent}% ({diagnostics.inboundOrphanCount})</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Avg link degree</dt>
              <dd>{diagnostics.avgPageLinkDegree}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Main component</dt>
              <dd>{diagnostics.largestComponentShare}% ({diagnostics.connectedComponents})</dd>
            </div>
            {(diagnostics.staleConceptCount > 0 || diagnostics.stubCount > 0) && (
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Stale / stubs</dt>
                <dd>{diagnostics.staleConceptCount} / {diagnostics.stubCount}</dd>
              </div>
            )}
          </dl>
        </fieldset>
      )}
    </div>
  );

  const selectedNode = selected ? nodesById.get(selected) ?? null : null;
  const selectedEdges = useMemo(() => {
    if (!data || !selected) return new Map<string, { edge: GraphEdge; other: GraphNode | undefined; outgoing: boolean }[]>();
    const groups = new Map<string, { edge: GraphEdge; other: GraphNode | undefined; outgoing: boolean }[]>();
    for (const edge of data.edges) {
      const outgoing = edge.source === selected, incoming = edge.target === selected;
      if (!outgoing && !incoming) continue;
      const other = nodesById.get(outgoing ? edge.target : edge.source);
      groups.set(edge.type, [...(groups.get(edge.type) ?? []), { edge, other, outgoing }]);
    }
    return groups;
  }, [data, selected, nodesById]);

  const renderDetail = () => {
    if (!selectedNode) {
      return (
        <div className="space-y-4 p-4 text-xs">
          <p className="text-muted-foreground">Select a node to see its details, shortest paths, and edges.</p>
          {diagnostics && !!diagnostics.hubs.length && (
            <div>
              <h3 className="mb-1 font-medium uppercase text-muted-foreground">Top hubs</h3>
              <ul className="space-y-1">
                {diagnostics.hubs.slice(0, 5).map((hub) => (
                  <li key={hub.id} className="flex items-center justify-between gap-2">
                    <button type="button" className="text-left underline wrap-break-word" onClick={() => setSelected(hub.id)}>
                      {hub.name}
                    </button>
                    <span className="shrink-0 text-muted-foreground">{hub.pageDegree} links</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {diagnostics && !!diagnostics.inboundOrphans.length && (
            <div>
              <h3 className="mb-1 font-medium uppercase text-muted-foreground">Inbound orphans ({diagnostics.inboundOrphans.length})</h3>
              <ul className="space-y-1">
                {diagnostics.inboundOrphans.slice(0, 8).map((orphan) => (
                  <li key={orphan.id}>
                    <button type="button" className="text-left underline wrap-break-word" onClick={() => setSelected(orphan.id)}>
                      {orphan.name}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {diagnostics && !!diagnostics.missingBridges.length && (
            <div>
              <h3 className="mb-1 font-medium uppercase text-muted-foreground">Unbridged clusters</h3>
              <ul className="space-y-1.5">
                {diagnostics.missingBridges.map((bridge, index) => (
                  <li key={index} className="text-muted-foreground">
                    <button type="button" className="underline" onClick={() => { setSelected(bridge.suggestedNodes[0].id); setConnectTarget(bridge.suggestedNodes[1].name); }}>
                      {bridge.suggestedNodes[0].name} ↔ {bridge.suggestedNodes[1].name}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      );
    }
    const node = selectedNode;
    return (
      <div className="space-y-4 p-4 text-sm">
        <div>
          <h2 className="font-semibold wrap-break-word">{node.name}</h2>
          <p className="text-xs text-muted-foreground">{NODE_TYPE_LABELS[graphDisplayType(node)]}{node.pageKind ? ` · ${node.pageKind}` : ""}{node.category && !node.entityTypeOverride ? ` · ${node.category}` : ""}</p>
          {!!node.aliases?.length && <p className="mt-0.5 text-xs text-muted-foreground">Aliases: {node.aliases.join(", ")}</p>}
        </div>
        {node.summary && <p className="text-xs text-muted-foreground">{node.summary}</p>}
        {!!node.tags.length && <div className="flex flex-wrap gap-1">{node.tags.map((tag) => <span key={tag} className="rounded-full bg-muted px-2 py-0.5 text-xs">{tag}</span>)}</div>}
        {isEntityNode(node) && <GraphEntityTypeControl key={`${path}:${node.id}`} path={path} node={node} onSaved={(updated) => {
          setResult((current) => {
            if (current?.path !== path || current.attempt !== attempt || current.phase.kind !== "ready") return current;
            return { ...current, phase: { kind: "ready", data: { ...current.phase.data,
              nodes: current.phase.data.nodes.map((item) => item.id === updated.id ? updated : item),
            } } };
          });
          setFilters((current) => ({ ...current,
            nodeTypes: new Set([...current.nodeTypes, graphDisplayType(updated)]), legendFocus: null,
          }));
        }} />}
        {node.pagePath && node.type === "page" && node.pagePath.endsWith(".md") &&
          <a className="block text-xs underline" href={roomHref(node.pagePath)}>Open page</a>}
        {node.type === "source" && node.pagePath && <a className="block text-xs underline" href={roomHref(node.pagePath)}>Open source</a>}
        <div className="space-y-1.5 rounded-md border border-border p-2.5">
          <div className="text-[11px] font-medium uppercase text-muted-foreground">Subgraph scope for AI Research</div>
          <div className="flex flex-wrap gap-1.5">
            <Button
              size="sm"
              variant={selectedSubgraph.has(node.id) ? "default" : "outline"}
              className="h-7 px-2 text-xs"
              onClick={() =>
                setSelectedSubgraph((prev) => {
                  const next = new Set(prev);
                  if (next.has(node.id)) next.delete(node.id);
                  else next.add(node.id);
                  return next;
                })
              }
            >
              {selectedSubgraph.has(node.id) ? "In subgraph" : "+ Add node"}
            </Button>
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => selectNeighborhood(node.id, 1)}>
              Select 1-hop
            </Button>
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => selectNeighborhood(node.id, 2)}>
              Select 2-hop
            </Button>
            {typeof node.community === "number" && (
              <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => selectCommunityOf(node)}>
                Select community
              </Button>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">Tip: Shift+Click nodes on the graph to toggle multi-selection.</p>
        </div>
        <div className="space-y-2 rounded-md border border-border p-2.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="graph-connects-input" className="text-xs font-medium uppercase text-muted-foreground">What connects to</label>
            {connectTarget && (
              <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setConnectTarget("")}>
                Clear
              </button>
            )}
          </div>
          <Input
            id="graph-connects-input"
            aria-label="Connects to node"
            placeholder="Target node or alias..."
            value={connectTarget}
            onChange={(event) => setConnectTarget(event.target.value)}
          />
          {connectTarget.trim() && (
            activePath && activePath.hops.length > 0 ? (
              <ol className="space-y-1.5 pt-1 text-xs" aria-label="Shortest path">
                {activePath.hops.map((hop, index) => (
                  <li key={index} className="rounded bg-muted/50 p-1.5">
                    <div className="flex flex-wrap items-center gap-1">
                      <button type="button" className="underline" onClick={() => setSelected(hop.from.id)}>{hop.from.name}</button>
                      <span className="text-muted-foreground">{hop.direction === "forward" ? `-[${hop.edge.type}]→` : `←[${hop.edge.type}]-`}</span>
                      <button type="button" className="underline" onClick={() => setSelected(hop.to.id)}>{hop.to.name}</button>
                    </div>
                    {hop.edge.evidence?.[0]?.quote && (
                      <blockquote className="mt-1 border-l-2 border-border pl-1.5 text-[11px] text-muted-foreground">
                        {hop.edge.evidence[0].quote.length > 140 ? `${hop.edge.evidence[0].quote.slice(0, 140)}...` : hop.edge.evidence[0].quote}
                      </blockquote>
                    )}
                  </li>
                ))}
              </ol>
            ) : activePath && activePath.hops.length === 0 ? (
              <p className="text-xs text-muted-foreground">Same node selected.</p>
            ) : (
              <p className="text-xs text-muted-foreground">No connecting path found.</p>
            )
          )}
        </div>
        {[...selectedEdges.entries()].map(([type, entries]) => (
          <div key={type}>
            <h3 className="mb-1 text-xs font-medium uppercase text-muted-foreground">{type.replace(/_/g, " ")}</h3>
            <ul className="space-y-2">
              {entries.map(({ edge, other, outgoing }, index) => (
                <li key={index} className="text-xs">
                  <button type="button" className="text-left underline wrap-break-word" onClick={() => other && setSelected(other.id)}>
                    {outgoing ? "→" : "←"} {other?.name ?? (outgoing ? edge.target : edge.source)}
                  </button>
                  <span className={`ml-1 rounded px-1 py-0.5 text-[10px] ${edge.provenance === "explicit" ? "bg-muted" : "bg-amber-100 dark:bg-amber-900"}`}>{edge.provenance}</span>
                  {edge.provenance === "inferred" && <span className="ml-1 text-muted-foreground">{edge.confidence.toFixed(2)} · {edge.extractor}</span>}
                  {edge.description && <p className="mt-0.5 text-muted-foreground">{edge.description}</p>}
                  {edge.evidence?.slice(0, 3).map((evidence, evidenceIndex) => (
                    <blockquote key={evidenceIndex} className="mt-1 border-l-2 border-border pl-2 text-muted-foreground">
                      {evidence.quote.length > 200 ? `${evidence.quote.slice(0, 200)}...` : evidence.quote}
                    </blockquote>
                  ))}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    );
  };

  return (
    <ViewerLayout
      toolbar={
        <ViewerToolbar path={path} badge="GRAPH"
          sublabel={data ? `${data.stats.nodes} nodes, ${data.stats.edges} edges · generated ${new Date(data.generatedAt).toLocaleString()}` : undefined}>
          {data && (
            <>
              <div
                className="inline-flex items-center overflow-hidden rounded-md border border-border bg-background"
                role="group"
                aria-label="Graph selection mode"
              >
                <button
                  type="button"
                  onClick={() => setSelectionMode("pan")}
                  title="Pan & Click (Shift+Click toggles nodes)"
                  aria-pressed={selectionMode === "pan"}
                  className={`inline-flex h-7 items-center gap-1 px-2 text-xs transition-colors ${
                    selectionMode === "pan"
                      ? "bg-secondary font-medium text-foreground"
                      : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                  }`}
                >
                  <Hand className="h-3.5 w-3.5" />
                  Pan
                </button>
                <button
                  type="button"
                  onClick={() => setSelectionMode("box")}
                  title="Box select nodes (hold Shift to add to selection)"
                  aria-pressed={selectionMode === "box"}
                  className={`inline-flex h-7 items-center gap-1 border-l border-border px-2 text-xs transition-colors ${
                    selectionMode === "box"
                      ? "bg-primary text-primary-foreground font-medium"
                      : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                  }`}
                >
                  <BoxSelect className="h-3.5 w-3.5" />
                  Box
                </button>
                <button
                  type="button"
                  onClick={() => setSelectionMode("lasso")}
                  title="Freehand lasso select nodes (hold Shift to add to selection)"
                  aria-pressed={selectionMode === "lasso"}
                  className={`inline-flex h-7 items-center gap-1 border-l border-border px-2 text-xs transition-colors ${
                    selectionMode === "lasso"
                      ? "bg-primary text-primary-foreground font-medium"
                      : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                  }`}
                >
                  <Lasso className="h-3.5 w-3.5" />
                  Lasso
                </button>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 px-2.5 text-xs"
                onClick={() => setSelectedSubgraph(new Set(visibleNodes.map((n) => n.id)))}
              >
                Select visible ({visibleNodes.length})
              </Button>
              <Button
                size="sm"
                variant="default"
                className="h-7 gap-1.5 px-2.5 text-xs"
                onClick={() => analyzeInResearchChat()}
              >
                <Sparkles className="h-3.5 w-3.5" />
                {selectedSubgraph.size > 0
                  ? `Analyze Subgraph (${selectedSubgraph.size})`
                  : "Analyze in AI Research"}
              </Button>
            </>
          )}
          {!!data?.warnings.length && (
            <details className="relative text-xs">
              <summary className="cursor-pointer select-none rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground">Warnings ({data.warnings.length})</summary>
              <pre className="absolute right-0 top-full z-10 max-h-64 w-lg overflow-auto whitespace-pre-wrap rounded-md border border-border bg-popover p-2 text-muted-foreground shadow-md">{data.warnings.slice(0, 50).join("\n")}</pre>
            </details>
          )}
        </ViewerToolbar>
      }
    >
    <div className="flex min-h-0 flex-1 bg-background">
        {phase.kind === "loading" && <div className="flex-1 p-8 text-sm text-muted-foreground" role="status">Loading graph...</div>}
        {phase.kind === "empty" && <div className="flex-1 p-8 text-sm text-muted-foreground" role="status">No knowledge graph yet. Run a Wiki operation (for example Check Wiki health in Settings) to build it.</div>}
        {phase.kind === "error" && (
          <div className="flex-1 space-y-3 p-8 text-sm" role="status">
            <p className="text-destructive">{phase.message}</p>
            <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>Retry</Button>
          </div>
        )}
        {data && (
          <>
            {renderToolbar()}
            <div className="relative min-w-0 flex-1">
              {webgl
                ? <div ref={containerRef} className="absolute inset-0" role="img" aria-label="Knowledge graph canvas" />
                : <div className="absolute inset-0 overflow-auto p-4" role="status">
                    <p className="text-sm">Graph rendering needs WebGL.</p>
                    <ul className="mt-2 space-y-1 text-xs">
                      {legend.map((entry) => (
                        <li key={entry.key} className="flex items-center gap-1.5">
                          <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: entry.color }} />
                          {entry.label} <span className="text-muted-foreground">{entry.size}</span>
                        </li>
                      ))}
                    </ul>
                    <ul className="mt-2 space-y-1 text-xs">
                      {visibleNodes.map((node) => <li key={node.id}><button type="button" className="underline" onClick={() => setSelected(node.id)}>{node.name}</button></li>)}
                    </ul>
                  </div>}
              {webgl && selectionMode !== "pan" && (
                <>
                  <svg
                    className="absolute inset-0 z-10 h-full w-full cursor-crosshair touch-none"
                    aria-label={selectionMode === "box" ? "Box selection overlay" : "Lasso selection overlay"}
                    onPointerDown={handleOverlayPointerDown}
                    onPointerMove={handleOverlayPointerMove}
                    onPointerUp={handleOverlayPointerUp}
                  >
                    {dragBox && (() => {
                      const b = normalizeBox(dragBox.start, dragBox.current);
                      return (
                        <rect
                          x={b.minX}
                          y={b.minY}
                          width={b.maxX - b.minX}
                          height={b.maxY - b.minY}
                          fill="rgba(59, 130, 246, 0.14)"
                          stroke="rgb(59, 130, 246)"
                          strokeWidth={1.5}
                          strokeDasharray="4 3"
                        />
                      );
                    })()}
                    {lassoPoints.length > 1 && (
                      <polygon
                        points={lassoPoints.map((p) => `${p.x},${p.y}`).join(" ")}
                        fill="rgba(59, 130, 246, 0.14)"
                        stroke="rgb(59, 130, 246)"
                        strokeWidth={1.5}
                        strokeDasharray="4 3"
                      />
                    )}
                  </svg>
                  <div className="pointer-events-none absolute top-3 left-1/2 z-20 -translate-x-1/2 rounded-full border border-border bg-background/90 px-3 py-1 text-[11px] text-muted-foreground shadow-sm backdrop-blur">
                    {selectionMode === "box"
                      ? "Drag to box-select nodes · Hold Shift to add · Esc to return to Pan"
                      : "Draw a lasso around nodes · Hold Shift to add · Esc to return to Pan"}
                  </div>
                </>
              )}
              {selectedSubgraph.size > 0 && (
                <div className="absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-background/95 px-3.5 py-1.5 text-xs shadow-lg backdrop-blur">
                  <span className="font-medium">{selectedSubgraph.size} nodes selected</span>
                  <Button size="sm" className="h-7 gap-1.5 rounded-full px-3 text-xs" onClick={() => analyzeInResearchChat()}>
                    <Sparkles className="h-3.5 w-3.5" />
                    Analyze Subgraph in AI Research
                  </Button>
                  <button
                    type="button"
                    aria-label="Clear subgraph selection"
                    className="rounded-full p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                    onClick={() => setSelectedSubgraph(new Set())}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
            <aside className="w-80 shrink-0 overflow-y-auto border-l border-border" aria-label="Node details">{renderDetail()}</aside>
          </>
        )}
    </div>
    </ViewerLayout>
  );
}
