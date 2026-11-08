"use client";

/**
 * Read-only EmbedPDF surface — the pdf-viewer fallback when editing is
 * unavailable (older engines, encrypted files get the viewer's password
 * prompt). No Cabinet commands; Download stays the built-in one.
 */
import { PDFViewer, type Layout } from "@embedpdf/viewer-react";

import { useTheme } from "@/components/theme-provider";
import { useLocale } from "@/i18n/use-locale";
import { embedpdfLocale, embedpdfTheme } from "./embedpdf-config";

const TABS_NEVER = (l: Layout) => l.tabs("never");

export default function PdfEmbedView({ src }: { src: string }) {
  const { resolvedTheme } = useTheme();
  const { locale } = useLocale();
  return (
    <PDFViewer
      src={src}
      style={{ flex: 1, minHeight: 0 }}
      theme={embedpdfTheme(resolvedTheme === "dark" ? "dark" : "light")}
      locale={embedpdfLocale(locale)}
      readOnly
      warnBeforeLeaving={false}
      disable={["documents.open"]}
      layout={TABS_NEVER}
    />
  );
}
