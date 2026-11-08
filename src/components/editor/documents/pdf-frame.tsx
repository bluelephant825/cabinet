"use client";

/**
 * The PDF frame mounted by `/document-editor#format=pdf`: EmbedPDF view/annotate
 * mode by default, the GenOffice content editor behind "Edit content". Both
 * children speak the same frame-bridge protocol — switching unmounts one and
 * mounts the other, whose `request init` gets the host's latest session.
 */
import dynamic from "next/dynamic";
import { useState } from "react";

const PdfEmbedFrame = dynamic(() => import("./pdf-embed-frame"), { ssr: false });
const PdfEditorFrame = dynamic(() => import("./pdf-editor-frame"), { ssr: false });

export default function PdfFrame() {
  const [mode, setMode] = useState<"view" | "edit">("view");
  return mode === "edit" ? (
    <PdfEditorFrame onExit={() => setMode("view")} />
  ) : (
    <PdfEmbedFrame onEditContent={() => setMode("edit")} />
  );
}
