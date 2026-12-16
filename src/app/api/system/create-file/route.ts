import { NextRequest, NextResponse } from "next/server";
import path from "path";
import fs from "fs/promises";
import matter from "gray-matter";
import { resolveContentPath } from "@/lib/storage/path-utils";
import {
  ensureDirectory,
  fileExists,
  writeFileContent,
} from "@/lib/storage/fs-operations";
import { createPage, ensureContainerDir } from "@/lib/storage/page-io";
import { invalidateTreeCache } from "@/lib/storage/tree-builder";
import { autoCommit } from "@/lib/git/git-service";
import { slugifyFileName } from "@/lib/markdown/wiki-links";
import { blankOffice, type BlankOfficeKind } from "@/lib/storage/office-templates";
import { appendOrder, setEntryOrder } from "@/lib/storage/order-store";
import { documentsDaemonFetch } from "@/lib/documents/client";
import { newComposition, newNodeId } from "@/lib/documents/pdf-composition";
import type { PdfComposition } from "@/lib/documents/pdf-composition";
import blankPdfTemplate from "@/lib/documents/pdf-templates/blank.json";
import invoicePdfTemplate from "@/lib/documents/pdf-templates/invoice.json";
import reportPdfTemplate from "@/lib/documents/pdf-templates/report.json";
import { compositionFromBlock } from "@/lib/documents/pdf-block-catalog";
import { createChartSpec } from "@/lib/charts/templates";
import { isChartType } from "@/lib/charts/catalog";
import { assertWritablePath, ReadOnlySourceError } from "@/lib/knowledge-sources/store";

export const dynamic = "force-dynamic";

// Types that become a *page* (standalone .md/.mdx file) rather than a flat file.
const PAGE_TYPES = new Set(["markdown", "mdx", "gdoc", "gsheet", "gslides"]);
const GOOGLE_KIND: Record<string, "docs" | "sheets" | "slides"> = {
  gdoc: "docs",
  gsheet: "sheets",
  gslides: "slides",
};
const OFFICE_EXT: Record<string, BlankOfficeKind> = {
  docx: "docx",
  xlsx: "xlsx",
  pptx: "pptx",
};
// Starter content so a freshly created file isn't a confusing blank slate.
const TEXT_STARTERS: Record<string, string> = {
  mermaid: "graph TD\n  A[Start] --> B[End]\n",
  csv: "",
};

function escapeLatexText(text: string): string {
  return text
    .replace(/\\/g, "\\textbackslash{}")
    .replace(/([%&_#${}])/g, "\\$1")
    .replace(/~/g, "\\textasciitilde{}")
    .replace(/\^/g, "\\textasciicircum{}");
}

function escapeTypstText(text: string): string {
  return text.replace(/([\\*_`$@#<>[\]=])/g, "\\$1");
}

function latexStarter(title: string): string {
  const safeTitle = escapeLatexText(title.trim() || "Untitled");
  return [
    "\\documentclass{article}",
    `\\title{${safeTitle}}`,
    "\\date{\\today}",
    "",
    "\\begin{document}",
    "\\maketitle",
    "",
    "\\section{Introduction}",
    "Start writing your \\LaTeX{} document here.",
    "",
    "\\end{document}",
    "",
  ].join("\n");
}

function typstStarter(title: string): string {
  const safeTitle = escapeTypstText(title.trim() || "Untitled");
  return `= ${safeTitle}\n\nStart writing your Typst document here.\n`;
}

interface CreateFileRequest {
  parentPath?: string;
  type?: string;
  name?: string;
  ext?: string;
  googleUrl?: string;
  /** pdfComposition only: which catalog template to start from. */
  template?: string;
  chartType?: string;
}

const PDF_TEMPLATES: Record<string, PdfComposition> = {
  blank: blankPdfTemplate as unknown as PdfComposition,
  invoice: invoicePdfTemplate as unknown as PdfComposition,
  report: reportPdfTemplate as unknown as PdfComposition,
};

function sanitizeBaseName(name: string): string {
  return name
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

async function uniqueFilePath(
  parentResolved: string,
  base: string,
  ext: string
): Promise<{ filename: string; abs: string }> {
  let filename = `${base}${ext}`;
  let abs = path.join(parentResolved, filename);
  let counter = 1;
  while (await fileExists(abs)) {
    filename = `${base}-${counter}${ext}`;
    abs = path.join(parentResolved, filename);
    counter++;
  }
  return { filename, abs };
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as CreateFileRequest;
    const type = (body.type || "").trim();
    const parentPath = (body.parentPath || "").trim().replace(/^\/+|\/+$/g, "");
    const rawName = (body.name || "").trim();
    if (!type) {
      return NextResponse.json({ error: "type is required" }, { status: 400 });
    }
    if (!rawName) {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }

    // ── Page types: markdown, mdx + Google embeds ─────────────────────────
    if (PAGE_TYPES.has(type)) {
      const cleanedTitle =
        type === "mdx"
          ? rawName.replace(/\.mdx$/i, "").trim()
          : type === "markdown"
            ? rawName.replace(/\.md$/i, "").trim()
            : rawName;
      const slug = slugifyFileName(cleanedTitle);
      if (!slug) {
        return NextResponse.json({ error: "Invalid name" }, { status: 400 });
      }
      const virtualPath = parentPath ? `${parentPath}/${slug}` : slug;
      await assertWritablePath(virtualPath);
      const resolved = resolveContentPath(virtualPath);
      const mdPath = `${resolved}.md`;
      const mdxPath = `${resolved}.mdx`;
      const indexMdPath = path.join(resolved, "index.md");
      const indexMdxPath = path.join(resolved, "index.mdx");
      if (
        (await fileExists(mdPath)) ||
        (await fileExists(mdxPath)) ||
        (await fileExists(indexMdPath)) ||
        (await fileExists(indexMdxPath))
      ) {
        return NextResponse.json(
          { error: `A page named "${slug}" already exists here.` },
          { status: 409 }
        );
      }

      if (type === "markdown") {
        await createPage(virtualPath, cleanedTitle);
      } else if (type === "mdx") {
        if (parentPath) await ensureContainerDir(resolveContentPath(parentPath));
        const order = await appendOrder(parentPath);
        const now = new Date().toISOString();
        const fm = {
          type: "Untyped",
          title: cleanedTitle,
          created: now,
          modified: now,
          tags: [] as string[],
          order,
        };
        const content = `\n# ${cleanedTitle}\n\n<Callout type="info">\nStart writing Markdown and MDX components here.\n</Callout>\n`;
        await ensureDirectory(path.dirname(mdxPath));
        await writeFileContent(mdxPath, matter.stringify(content, fm));
      } else {
        const kind = GOOGLE_KIND[type];
        const url = (body.googleUrl || "").trim();
        const order = await appendOrder(parentPath);
        const fm = {
          type: "Untyped",
          title: rawName,
          created: new Date().toISOString(),
          modified: new Date().toISOString(),
          tags: [] as string[],
          order,
          google: { kind, ...(url ? { url } : { url: "" }) },
        };
        const content = url
          ? `\n# ${rawName}\n`
          : `\n# ${rawName}\n\n> Paste a shareable Google link in this page's settings to embed it.\n`;
        await ensureDirectory(path.dirname(mdPath));
        await writeFileContent(
          mdPath,
          matter.stringify(content, fm)
        );
      }

      invalidateTreeCache();
      autoCommit(virtualPath, "Add");
      return NextResponse.json({ ok: true, path: virtualPath, isPage: true });
    }

    if (type === "chart") {
      const chartType = body.chartType ?? "bar";
      if (!isChartType(chartType)) {
        return NextResponse.json({ error: "Unknown chart type" }, { status: 400 });
      }
      const base = sanitizeBaseName(rawName.replace(/\.chart\.json$/i, "")) || "untitled";
      const parentResolved = resolveContentPath(parentPath);
      const { filename } = await uniqueFilePath(parentResolved, base, ".chart.json");
      const virtualPath = parentPath ? `${parentPath}/${filename}` : filename;
      await assertWritablePath(virtualPath);
      const spec = { ...createChartSpec(chartType), title: base };
      // The chart service validates and authorizes before creating directories
      // and atomically committing the asset, including collision protection.
      const res = await documentsDaemonFetch("/documents/charts/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ virtualPath, spec }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return NextResponse.json(
          { error: data?.error || `Create failed (${res.status})` },
          { status: res.status },
        );
      }
      try {
        const order = await appendOrder(parentPath);
        await setEntryOrder(parentPath, filename, order);
      } catch (err) {
        console.error("Failed to assign order to created chart:", err);
      }
      invalidateTreeCache();
      autoCommit(virtualPath, "Add");
      return NextResponse.json({ ok: true, path: virtualPath, isPage: false });
    }

    // ── PDF composition source: validated creation through the daemon so
    // the document service's authorization/read-only guards apply. ────────
    if (type === "pdfComposition") {
      const template = PDF_TEMPLATES[(body.template || "").trim()] ?? PDF_TEMPLATES.blank;
      const base = sanitizeBaseName(rawName.replace(/\.[^.]+$/, "")) || "untitled";
      const parentResolved = parentPath ? resolveContentPath(parentPath) : resolveContentPath("");
      await ensureDirectory(parentResolved);
      const { filename } = await uniqueFilePath(parentResolved, base, ".pdf.source.json");
      const virtualPath = parentPath ? `${parentPath}/${filename}` : filename;
      const composition = compositionFromBlock(body.template ?? "") ?? newComposition({ template });
      composition.documentId = newNodeId("doc");
      composition.title = rawName;
      const res = await documentsDaemonFetch("/documents/pdf-composition/source", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ virtualPath, composition }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return NextResponse.json(
          { error: data?.error || `Create failed (${res.status})` },
          { status: res.status === 409 ? 409 : 500 },
        );
      }
      try {
        const order = await appendOrder(parentPath);
        await setEntryOrder(parentPath, filename, order);
      } catch (err) {
        console.error("Failed to assign order to created file:", err);
      }
      invalidateTreeCache();
      autoCommit(virtualPath, "Add");
      return NextResponse.json({ ok: true, path: virtualPath, isPage: false });
    }

    // ── Flat file types: latex, typst, code, mermaid, csv, office ─────────
    let strippedName = rawName;
    let ext = "";
    if (type === "latex") {
      ext = ".tex";
      strippedName = rawName.replace(/\.(tex|latex)$/i, "");
    } else if (type === "typst") {
      ext = ".typ";
      strippedName = rawName.replace(/\.typ$/i, "");
    } else if (type === "code") {
      ext = (body.ext || ".txt").trim();
      if (!ext.startsWith(".")) ext = `.${ext}`;
      ext = ext.toLowerCase().replace(/[^a-z0-9.]/g, "");
      if (ext === ".") ext = ".txt";
      strippedName = rawName.replace(/\.[^.]+$/, "");
    } else if (type === "mermaid") {
      ext = ".mermaid";
      strippedName = rawName.replace(/\.(mermaid|mmd)$/i, "");
    } else if (type === "csv") {
      ext = ".csv";
      strippedName = rawName.replace(/\.csv$/i, "");
    } else if (OFFICE_EXT[type]) {
      ext = `.${type}`;
      strippedName = rawName.replace(new RegExp(`\\.${type}$`, "i"), "");
    } else {
      return NextResponse.json({ error: `Unknown type "${type}"` }, { status: 400 });
    }

    const base = sanitizeBaseName(strippedName) || "untitled";
    const parentResolved = parentPath ? resolveContentPath(parentPath) : resolveContentPath("");
    const { filename, abs } = await uniqueFilePath(parentResolved, base, ext);
    const virtualPath = parentPath ? `${parentPath}/${filename}` : filename;
    await assertWritablePath(virtualPath);
    await ensureDirectory(parentResolved);

    if (OFFICE_EXT[type]) {
      const buffer = await blankOffice(OFFICE_EXT[type]);
      await fs.writeFile(abs, buffer);
    } else if (type === "latex") {
      await writeFileContent(abs, latexStarter(strippedName || base));
    } else if (type === "typst") {
      await writeFileContent(abs, typstStarter(strippedName || base));
    } else {
      await writeFileContent(abs, TEXT_STARTERS[type] ?? "");
    }
    try {
      const order = await appendOrder(parentPath);
      await setEntryOrder(parentPath, filename, order);
    } catch (err) {
      console.error("Failed to assign order to created file:", err);
    }
    invalidateTreeCache();
    autoCommit(virtualPath, "Add");
    return NextResponse.json({ ok: true, path: virtualPath, isPage: false });
  } catch (error) {
    if (error instanceof ReadOnlySourceError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
