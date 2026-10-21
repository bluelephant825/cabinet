import type { JobInfo } from "@/lib/documents/types";
import type { ChartResolveRequest, ChartSnapshot } from "./types";

export const CHART_CLIENT_DEADLINE_MS = 120_000;
const POLL_MS = 500;

export interface ChartRenderRequestBody extends ChartResolveRequest {
  format: "svg" | "png";
  width?: number;
  height?: number;
  theme?: "light" | "dark";
}

export class ChartClientError extends Error {
  readonly status?: number;
  readonly code?: string;
  constructor(message: string, opts?: { status?: number; code?: string }) {
    super(message);
    this.name = "ChartClientError";
    this.status = opts?.status;
    this.code = opts?.code;
  }
}

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

function assertActive(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

async function errorFrom(res: Response): Promise<ChartClientError> {
  let message = `Request failed (${res.status})`;
  let code: string | undefined;
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown } | null;
    if (body && typeof body.error === "string") message = body.error;
    if (body && typeof body.code === "string") code = body.code;
  } catch {
    /* non-JSON error body */
  }
  return new ChartClientError(message, { status: res.status, code });
}

async function postJson<T>(url: string, body: unknown, signal: AbortSignal): Promise<T> {
  assertActive(signal);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw await errorFrom(res);
  return (await res.json()) as T;
}

export async function inspectChartTarget(
  request: { virtualPath: string; documentPath?: string },
  signal: AbortSignal,
): Promise<import("./insertion").ChartInspection> {
  return postJson("/api/documents/charts/inspect", request, signal);
}

export async function createChartAsset(
  request: { virtualPath: string; spec: unknown },
  signal: AbortSignal,
): Promise<{ virtualPath: string; revision: string; size: number }> {
  return postJson("/api/documents/charts/create", request, signal);
}

export async function updateChartAsset(
  request: { virtualPath: string; spec: unknown; baseRevision: string },
  signal: AbortSignal,
): Promise<{ virtualPath: string; revision: string; size: number }> {
  return postJson("/api/documents/charts/update", request, signal);
}

export async function resolveChart(
  request: ChartResolveRequest,
  signal: AbortSignal,
): Promise<ChartSnapshot> {
  return postJson<ChartSnapshot>("/api/documents/charts/resolve", request, signal);
}

export async function resolveChartBatch(
  documentPath: string,
  inputs: ChartResolveRequest["input"][],
  signal: AbortSignal,
  documentContent?: string,
): Promise<ChartSnapshot[]> {
  const body = documentContent === undefined
    ? { documentPath, inputs }
    : { documentPath, documentContent, inputs };
  const result = await postJson<{ snapshots: ChartSnapshot[] }>(
    "/api/documents/charts/resolve-batch",
    body,
    signal,
  );
  return result.snapshots;
}

export async function startChartRender(
  request: ChartRenderRequestBody,
  signal: AbortSignal,
): Promise<{ jobId: string }> {
  return postJson<{ jobId: string }>("/api/documents/charts/render", request, signal);
}

export function cancelChartJob(jobId: string): void {
  void fetch(`/api/documents/jobs/${jobId}/cancel`, { method: "POST" }).catch(() => {});
}

export async function pollChartJob(
  jobId: string,
  signal: AbortSignal,
  deadlineMs = CHART_CLIENT_DEADLINE_MS,
): Promise<JobInfo> {
  assertActive(signal);
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    assertActive(signal);
    if (Date.now() > deadline) {
      cancelChartJob(jobId);
      throw new ChartClientError("Chart render timed out", { code: "deadline" });
    }
    const res = await fetch(`/api/documents/jobs/${jobId}`, { signal });
    if (!res.ok) throw await errorFrom(res);
    const job = (await res.json()) as JobInfo;
    if (job.status === "done") return job;
    if (job.status === "failed") {
      throw new ChartClientError(job.error?.message ?? "Chart render failed", { code: job.error?.code });
    }
    if (job.status === "cancelled") {
      throw new ChartClientError("Chart render cancelled", { code: "cancelled" });
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortError());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, POLL_MS);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export async function fetchChartArtifact(
  key: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  assertActive(signal);
  if (!/^[0-9a-f]{64}$/.test(key)) {
    throw new ChartClientError("Malformed chart artifact key", { code: "invalid" });
  }
  const res = await fetch(`/api/documents/charts/artifacts/${key}`, { signal });
  if (!res.ok) throw await errorFrom(res);
  return new Uint8Array(await res.arrayBuffer());
}

export interface ChartStaticRenderRequest extends ChartRenderRequestBody {
  documentContent?: string;
}

export async function renderChartStatic(
  request: ChartStaticRenderRequest,
  signal: AbortSignal,
  deadlineMs = CHART_CLIENT_DEADLINE_MS,
): Promise<{ key: string; snapshotId: string; bytes: Uint8Array }> {
  assertActive(signal);
  const controller = new AbortController();
  const linked = () => controller.abort();
  signal.addEventListener("abort", linked);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let jobId: string | undefined;
  const cancelRemote = () => {
    if (jobId) cancelChartJob(jobId);
  };
  const work = async (): Promise<{ key: string; snapshotId: string; bytes: Uint8Array }> => {
    const started = await startChartRender(request, controller.signal);
    jobId = started.jobId;
    const job = await pollChartJob(jobId, controller.signal, deadlineMs);
    const key = typeof job.result?.chartArtifactKey === "string" ? job.result.chartArtifactKey : "";
    const snapshotId = typeof job.result?.snapshotId === "string" ? job.result.snapshotId : "";
    if (!/^[0-9a-f]{64}$/.test(key)) {
      throw new ChartClientError("Chart render returned no artifact", { code: "worker-failed" });
    }
    const bytes = await fetchChartArtifact(key, controller.signal);
    return { key, snapshotId, bytes };
  };
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          cancelRemote();
          reject(new ChartClientError("Chart render timed out", { code: "deadline" }));
        }, Math.max(1, deadlineMs));
      }),
    ]);
  } catch (err) {
    if (signal.aborted && !(err instanceof ChartClientError && err.code === "deadline")) {
      cancelRemote();
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", linked);
  }
}
