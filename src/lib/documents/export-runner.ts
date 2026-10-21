import type { JobInfo } from "./types";

export interface ExportRunnerDeps {
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  deadlineMs?: number;
  pollIntervalMs?: number;
  cancelDeadlineMs?: number;
}

const EXPORT_DEADLINE_MS = 115_000;
const POLL_INTERVAL_MS = 400;
const CANCEL_DEADLINE_MS = 5_000;
const JOB_JSON_MAX_BYTES = 1024 * 1024;
const ARTIFACT_MAX_BYTES = 200 * 1024 * 1024;
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ARTIFACT_KEY_RE = /^[a-f0-9]{32}$/;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function boundedJson(
  res: Response,
  maxBytes: number,
  race: <T>(work: Promise<T>) => Promise<T>,
): Promise<unknown> {
  if (!res.body) {
    throw new Error("Daemon response has no body");
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await race(reader.read());
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error("Daemon response exceeds the limit");
      }
      chunks.push(value);
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* a pending read may still hold the lock after an abort */
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  return JSON.parse(text) as unknown;
}

function safeJobId(value: unknown): string | undefined {
  return typeof value === "string" && JOB_ID_RE.test(value) ? value : undefined;
}

export async function runDocumentExport(
  body: Record<string, unknown>,
  signal: AbortSignal,
  deps: ExportRunnerDeps,
): Promise<Response> {
  const controller = new AbortController();
  const linked = controller.signal;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Export timed out"));
  }, deps.deadlineMs ?? EXPORT_DEADLINE_MS);
  const onClientAbort = () => controller.abort(signal.reason);
  if (signal.aborted) {
    onClientAbort();
  } else {
    signal.addEventListener("abort", onClientAbort, { once: true });
  }

  let transferred = false;
  let finished = false;
  let streamAbort: ((reason: unknown) => void) | undefined;
  let lateTimer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (lateTimer) clearTimeout(lateTimer);
    signal.removeEventListener("abort", onClientAbort);
    linked.removeEventListener("abort", onAbort);
  };
  let rejectAbort: (reason: unknown) => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  aborted.catch(() => {});
  const onAbort = () => {
    rejectAbort(linked.reason);
    if (transferred) streamAbort?.(linked.reason);
  };
  linked.addEventListener("abort", onAbort, { once: true });
  if (linked.aborted) onAbort();
  const race = <T>(work: Promise<T>): Promise<T> => Promise.race([work, aborted]);
  const daemon = (path: string, init?: RequestInit): Promise<Response> =>
    race(deps.fetch(path, { ...init, signal: linked }));

  const forwardStream = (upstream: Response): Response => {
    const reader = upstream.body!.getReader();
    let total = 0;
    let ended = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const end = (cancel: boolean) => {
      if (ended) return;
      ended = true;
      if (cancel) {
        void reader.cancel().catch(() => {}).finally(() => {
          try {
            reader.releaseLock();
          } catch {
            /* reader may already be settled */
          }
        });
      } else {
        try {
          reader.releaseLock();
        } catch {
          /* reader may already be settled */
        }
      }
      cleanup();
    };
    streamAbort = (reason) => {
      end(true);
      try {
        streamController?.error(reason);
      } catch {
        /* stream already errored or closed */
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        streamController = c;
      },
      async pull(c) {
        try {
          const { done, value } = await race(reader.read());
          if (done) {
            end(false);
            c.close();
            return;
          }
          total += value.byteLength;
          if (total > ARTIFACT_MAX_BYTES) {
            end(true);
            c.error(new Error("Export artifact exceeds the size limit"));
            return;
          }
          c.enqueue(value);
        } catch (err) {
          end(true);
          c.error(err);
        }
      },
      cancel() {
        end(true);
      },
    });
    transferred = true;
    return new Response(stream, {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
        "content-disposition": upstream.headers.get("content-disposition") ?? "attachment",
      },
    });
  };

  let jobId: string | undefined;
  let remoteCancelSent = false;
  const cancelRemote = async (): Promise<void> => {
    if (!jobId || remoteCancelSent) return;
    remoteCancelSent = true;
    const cancelDeadlineMs = deps.cancelDeadlineMs ?? CANCEL_DEADLINE_MS;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        deps.fetch(`/documents/jobs/${encodeURIComponent(jobId)}/cancel`, {
          method: "POST",
          signal: AbortSignal.timeout(cancelDeadlineMs),
        }),
        new Promise<never>((_resolve, reject) => {
          cancelTimer = setTimeout(
            () => reject(new Error("Cancel request timed out")),
            cancelDeadlineMs,
          );
        }),
      ]);
    } catch {
      /* best-effort remote cancellation */
    } finally {
      if (cancelTimer) clearTimeout(cancelTimer);
    }
  };

  if (linked.aborted) {
    cleanup();
    return jsonResponse({ error: "Export aborted" }, 500);
  }
  const startPromise = deps.fetch("/documents/export-markdown", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: linked,
  });
  const lateBound = new Promise<never>((_resolve, reject) => {
    lateTimer = setTimeout(
      () => reject(new Error("Late start response timed out")),
      deps.cancelDeadlineMs ?? CANCEL_DEADLINE_MS,
    );
  });
  lateBound.catch(() => {});
  const startInfo: Promise<{ res: Response; jobId?: string }> = startPromise.then(
    async (res) => {
      if (!res.ok) return { res };
      const parseBound = <T>(work: Promise<T>): Promise<T> =>
        linked.aborted ? Promise.race([work, lateBound]) : race(work);
      const json = await boundedJson(res, JOB_JSON_MAX_BYTES, parseBound);
      const id = safeJobId((json as { jobId?: unknown })?.jobId);
      if (id) {
        jobId = id;
        if (linked.aborted) void cancelRemote();
      }
      return { res, jobId: id };
    },
    (err: unknown) => {
      throw err;
    },
  );
  startInfo.catch(() => {});

  try {
    const start = await race(startInfo);
    if (!start.res.ok) {
      return forwardStream(start.res);
    }
    if (!start.jobId) {
      return jsonResponse({ error: "Daemon returned an invalid job id" }, 502);
    }
    const activeJobId = start.jobId;
    const pollPath = `/documents/jobs/${encodeURIComponent(activeJobId)}`;
    for (;;) {
      const jobRes = await daemon(pollPath);
      if (!jobRes.ok) {
        await cancelRemote();
        return jsonResponse({ error: "Failed to poll the export job" }, 502);
      }
      const info = (await boundedJson(jobRes, JOB_JSON_MAX_BYTES, race)) as JobInfo;
      if (!info || typeof info.status !== "string") {
        await cancelRemote();
        return jsonResponse({ error: "Daemon returned an invalid job record" }, 502);
      }
      if (info.status === "done") {
        const key = info.result?.exportArtifactKey;
        if (typeof key !== "string" || !ARTIFACT_KEY_RE.test(key)) {
          await cancelRemote();
          return jsonResponse({ error: "Export produced no artifact" }, 502);
        }
        const artifact = await daemon(`/documents/exports/${encodeURIComponent(key)}`);
        if (!artifact.ok || !artifact.body) {
          await cancelRemote();
          return jsonResponse({ error: "Export artifact is unavailable" }, 502);
        }
        return forwardStream(artifact);
      }
      if (info.status === "failed") {
        return jsonResponse(
          { error: info.error?.message ?? "Export failed", code: info.error?.code },
          500,
        );
      }
      if (info.status === "cancelled") {
        return jsonResponse({ error: "Export was cancelled" }, 409);
      }
      await sleep(deps.pollIntervalMs ?? POLL_INTERVAL_MS, linked);
    }
  } catch (err) {
    if (!jobId) {
      const wait = new Promise<void>((resolve) => {
        setTimeout(resolve, deps.cancelDeadlineMs ?? CANCEL_DEADLINE_MS);
      });
      await Promise.race([startInfo.catch(() => undefined), wait]);
    }
    await cancelRemote();
    if (timedOut) {
      return jsonResponse({ error: "Export timed out" }, 504);
    }
    if (signal.aborted || linked.aborted) {
      return jsonResponse({ error: "Export aborted" }, 500);
    }
    throw err;
  } finally {
    if (!transferred) cleanup();
  }
}
