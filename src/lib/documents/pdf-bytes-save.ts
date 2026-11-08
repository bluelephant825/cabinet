/**
 * Raw-bytes save for the PDF viewer: whole-document PUT through the
 * document service's revision-checked save. The EmbedPDF frame produces a
 * complete PDF on every save (annotations, forms, page edits), so there is
 * no patch op — just bytes plus the base revision they were made against.
 */
export interface PdfBytesSaveResult {
  revision: string;
}

export async function putPdfBytes({
  virtualPath,
  baseRevision,
  bytes,
}: {
  virtualPath: string;
  baseRevision: string;
  bytes: ArrayBuffer | Uint8Array;
}): Promise<PdfBytesSaveResult> {
  const qs = new URLSearchParams({ path: virtualPath, baseRevision });
  // A Uint8Array typed over ArrayBufferLike isn't a valid BodyInit (it could
  // sit on a SharedArrayBuffer) — hand fetch a plainly-allocated view.
  const body: BodyInit = bytes instanceof Uint8Array ? new Uint8Array(bytes) : bytes;
  const res = await fetch(`/api/documents/save?${qs}`, {
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body,
  });
  if (res.status === 409) {
    const json = (await res.json().catch(() => ({}))) as { currentRevision?: string };
    const err = new Error("Document changed on disk") as Error & {
      code?: string;
      currentRevision?: string;
    };
    err.code = "conflict";
    err.currentRevision = json.currentRevision;
    throw err;
  }
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(json.error ?? `Save failed (${res.status})`);
  }
  return (await res.json()) as PdfBytesSaveResult;
}
