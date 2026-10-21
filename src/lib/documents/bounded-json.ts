export class BoundedBodyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "BoundedBodyError";
  }
}

export const CHART_JSON_MAX_BYTES = 8 * 1024 * 1024;

export async function readBoundedJson(req: Request, maxBytes: number): Promise<unknown> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void req.body?.cancel().catch(() => {});
    throw new BoundedBodyError(413, "Request body exceeds the limit");
  }
  if (!req.body) {
    throw new BoundedBodyError(400, "Request body must be a JSON object");
  }
  const reader = req.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    if (req.signal.aborted) {
      onAbort();
    } else {
      req.signal.addEventListener("abort", onAbort, { once: true });
    }
    for (;;) {
      if (req.signal.aborted) {
        throw new BoundedBodyError(400, "Request aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BoundedBodyError(413, "Request body exceeds the limit");
      }
      chunks.push(value);
    }
  } finally {
    req.signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* a pending read may still hold the lock after an abort */
    }
  }
  if (req.signal.aborted) {
    throw new BoundedBodyError(400, "Request aborted");
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    throw new BoundedBodyError(400, "Request body is not valid UTF-8");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new BoundedBodyError(400, "Request body is not valid JSON");
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new BoundedBodyError(400, "Request body must be a JSON object");
  }
  return json;
}
