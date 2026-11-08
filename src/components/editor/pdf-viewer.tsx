"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { FilePenLine } from "lucide-react";
import { OfficeChrome } from "./office/office-chrome";
import { ViewerLayout } from "@/components/layout/viewer-layout";
import { ToolbarButton } from "@/components/layout/toolbar-button";
import { useLocale } from "@/i18n/use-locale";
import { PdfEditorHost } from "@/components/editor/documents/pdf-editor-host";
import { ConvertDocumentButton, openConvertedDocument } from "@/components/editor/documents/convert-document";
import { useTreeStore } from "@/stores/tree-store";

/**
 * "Edit source" — only when generation metadata links this PDF to a
 * validated .pdf.source.json (i.e. it was produced by the composer).
 */
function EditSourceButton({ path }: { path: string }) {
  const { t } = useLocale();
  const [source, setSource] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void fetch(`/api/documents/pdf-composition/status?output=${encodeURIComponent(path)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { sourceVirtualPath?: string } | null) => {
        if (!cancelled && d?.sourceVirtualPath) setSource(d.sourceVirtualPath);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [path]);
  if (!source) return null;
  return (
    <ToolbarButton
      icon={FilePenLine}
      label={t("pdfComposer:editSource")}
      title={source}
      onClick={async () => {
        const { loadTree, focusPath } = useTreeStore.getState();
        await loadTree();
        focusPath(source);
      }}
    />
  );
}

interface PdfViewerProps {
  path: string;
  title: string;
}

const PdfEmbedView = dynamic(() => import("./documents/pdf-embed-view"), { ssr: false });

/** Read-only EmbedPDF render — the fallback when editing is unavailable. */
function BrowserPdfFallback({ path, reason }: { path: string; reason?: string }) {
  const pdfSrc = `/api/assets/${path}`;
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {reason && (
        <div className="px-4 py-2 text-xs text-muted-foreground bg-muted/40 border-b">
          {reason}
        </div>
      )}
      <PdfEmbedView src={pdfSrc} />
    </div>
  );
}

export function PdfViewer({ path, title }: PdfViewerProps) {
  const { t } = useLocale();
  const pdfSrc = `/api/assets/${path}`;
  const [status, setStatus] = useState<{ dirty: boolean; saving: boolean; error?: string }>({
    dirty: false,
    saving: false,
  });

  const statusBadge =
    status.dirty || status.saving || status.error ? (
      <span className="rounded-md border px-2 py-0.5 text-xs text-muted-foreground">
        {status.error
          ? status.error
          : status.saving
            ? t("docxEditor:saving")
            : t("docxEditor:unsaved")}
      </span>
    ) : null;

  return (
    <ViewerLayout
      toolbar={
        <OfficeChrome
          path={path}
          title={title}
          extLabel="PDF"
          status={statusBadge}
          actions={
            <>
            <EditSourceButton path={path} />
            <ConvertDocumentButton
              path={path}
              sourceFormat="pdf"
              onNavigate={(p) => void openConvertedDocument(p)}
            />
            </>
          }
          external={{ label: "Open in new tab", href: pdfSrc }}
        />
      }
    >
      <div className="flex-1 min-h-0 flex flex-col relative">
        <PdfEditorHost
          path={path}
          onStatus={setStatus}
          fallback={(reason) => (
            <BrowserPdfFallback path={path} reason={reason} />
          )}
        />
      </div>
    </ViewerLayout>
  );
}
