import { handleStaleResponse } from "../../lib/api/stale-process-client";
import type { WikiGraph } from "../../lib/llm-wiki/graph/types";

export type GraphLoadResult =
  | { kind: "empty" }
  | { kind: "error"; message: string }
  | { kind: "ready"; data: WikiGraph };

export const GRAPH_LOAD_TIMEOUT_MS = 30_000;

/** Each effect owns its request, including body reading, so revisits and retries
 * never join a stalled fetch left by an earlier visit. */
export function startGraphLoad(
  path: string,
  onResult: (result: GraphLoadResult) => void,
  onNotGraph: () => void,
): () => void {
  const controller = new AbortController();
  let finished = false;
  const timeout = setTimeout(() => {
    if (finished) return;
    finished = true;
    controller.abort();
    onResult({ kind: "error", message: "Loading the graph timed out. Please retry." });
  }, GRAPH_LOAD_TIMEOUT_MS);

  const complete = (result: GraphLoadResult | null) => {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    if (result) onResult(result);
    else onNotGraph();
  };

  void (async () => {
    try {
      const response = await fetch(`/api/llm-wiki/graph?path=${encodeURIComponent(path)}`, {
        cache: "no-store", signal: controller.signal,
      });
      if (finished) return;
      handleStaleResponse(response);
      const body = await response.json().catch(() => ({}));
      if (finished) return;
      if (!response.ok) {
        if (body.error === "Not a Wiki graph") { complete(null); return; }
        if (body.error === "No knowledge graph yet") { complete({ kind: "empty" }); return; }
        throw new Error(body.error ?? `Request failed (${response.status})`);
      }
      if (body.kind !== "cabinet-wiki-graph") { complete(null); return; }
      complete({ kind: "ready", data: body as WikiGraph });
    } catch (error) {
      complete({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    }
  })();

  return () => {
    finished = true;
    clearTimeout(timeout);
    controller.abort();
  };
}
