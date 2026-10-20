"use client";

import { useEffect, useRef, useState } from "react";
import { handleStaleResponse } from "../../lib/api/stale-process-client";
import { entityTypes, graphDisplayType } from "../../lib/llm-wiki/graph/entity-types";
import type { GraphEntityType, GraphNode } from "../../lib/llm-wiki/graph/types";
import { NODE_TYPE_LABELS } from "./knowledge-graph-model";

export async function saveGraphEntityType(
  path: string, nodeId: string, entityType: GraphEntityType | null, signal: AbortSignal,
): Promise<GraphNode> {
  const response = await fetch(`/api/llm-wiki/graph?path=${encodeURIComponent(path)}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nodeId, entityType }), signal,
  });
  handleStaleResponse(response);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Unable to save entity type");
  if (!body.node || body.node.id !== nodeId) throw new Error("Invalid entity correction response");
  return body.node;
}

export function GraphEntityTypeControl({ path, node, onSaved }: {
  path: string;
  node: GraphNode;
  onSaved: (node: GraphNode) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  const save = async (value: string) => {
    const controller = lifetime.current;
    if (!controller || saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await saveGraphEntityType(path, node.id, (value || null) as GraphEntityType | null,
        AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
      if (!controller.signal.aborted) onSaved(updated);
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "Unable to save entity type");
    } finally {
      if (!controller.signal.aborted) setSaving(false);
    }
  };
  const automatic = graphDisplayType({ ...node, entityTypeOverride: undefined });
  return (
    <div className="space-y-1.5 rounded-md border border-border p-2.5">
      <label htmlFor="graph-entity-type" className="text-xs font-medium">Entity type</label>
      <select id="graph-entity-type" className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-xs"
        value={node.entityTypeOverride ?? ""} disabled={saving} onChange={(event) => void save(event.target.value)}>
        <option value="">Automatic ({NODE_TYPE_LABELS[automatic]})</option>
        {entityTypes.map((type) => <option key={type} value={type}>{NODE_TYPE_LABELS[type === "other" ? "entity" : type]}</option>)}
      </select>
      <p className="text-xs text-muted-foreground" role="status">
        {saving ? "Saving..." : node.entityTypeOverride
          ? "Manual correction. Preserved when the graph is rebuilt."
          : "Correct this classification if needed. Changes are saved automatically."}
      </p>
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}
