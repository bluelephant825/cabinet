import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from "pdf-lib";
import type { Node } from "@takumi-rs/helpers";
import type { PdfComposition, PdfNode } from "../../src/lib/documents/pdf-composition";
import type { PdfPreviewLayout } from "../../src/lib/documents/pdf-preview-layout";
import { componentSpec } from "../../src/lib/documents/pdf-component-catalog";

const MARKER = "https://cabinet.invalid/pdf-node/";
export function instrumentPdfTree(node: Node): Node {
  const copy = structuredClone(node);
  const walk = (n: Node) => {
    const id = n.attributes?.["data-cabinet-node"];
    if (id) n.attributes = { ...n.attributes, href: `${MARKER}${id}` };
    if (n.type === "container") n.children?.forEach(walk);
  };
  walk(copy);
  return copy;
}
export async function extractPdfLayout(bytes: Uint8Array, composition: PdfComposition): Promise<PdfPreviewLayout> {
  const doc = await PDFDocument.load(bytes);
  const nodes = new Map<string, { parentId: string | null; region: "header" | "body" | "footer"; depth: number }>();
  const walk = (list: PdfNode[], region: "header" | "body" | "footer", parentId: string | null, depth: number) => {
    for (const node of list) {
      nodes.set(node.id, { parentId, region, depth });
      walk(node.children ?? [], region, node.id, depth + 1);
    }
  };
  for (const region of ["header", "body", "footer"] as const) walk(composition[region] ?? [], region, null, 0);
  const result: PdfPreviewLayout = { pages: [], fragments: [] };
  doc.getPages().forEach((page, index) => {
    result.pages.push({ index, widthPt: page.getWidth(), heightPt: page.getHeight() });
    for (const ref of page.node.Annots()?.asArray() ?? []) {
      const annot = doc.context.lookup(ref, PDFDict);
      const action = annot.lookupMaybe(PDFName.of("A"), PDFDict);
      const uri = action?.lookup(PDFName.of("URI"));
      if (!(uri instanceof PDFString || uri instanceof PDFHexString)) continue;
      const value = uri.decodeText();
      if (!value.startsWith(MARKER)) continue;
      const id = value.slice(MARKER.length);
      const node = nodes.get(id);
      if (!node) continue;
      const { x, y, width, height } = annot.lookup(PDFName.of("Rect"), PDFArray).asRectangle();
      result.fragments.push({ nodeId: id, ...node, page: index, x, y: page.getHeight() - y - height, width, height });
    }
  });
  return result;
}
export function completePdfLayout(layout: PdfPreviewLayout, composition: PdfComposition): void {
  const known = new Map<string, typeof layout.fragments>();
  for (const fragment of layout.fragments) known.set(fragment.nodeId, [...(known.get(fragment.nodeId) ?? []), fragment]);
  const walk = (nodes: PdfNode[], region: "header" | "body" | "footer", parentId: string | null, depth: number) => {
    nodes.forEach((node, index) => {
      if (node.hidden) return;
      if (!known.has(node.id) && (node.type === "page-break" || (componentSpec(node.type)?.allowsChildren && !node.children?.length))) {
        const next = nodes.slice(index + 1).map((n) => known.get(n.id)?.[0]).find(Boolean);
        const previous = nodes.slice(0, index).reverse().map((n) => known.get(n.id)?.at(-1)).find(Boolean);
        const parent = parentId ? known.get(parentId)?.[0] : undefined;
        const page = next?.page ?? previous?.page ?? parent?.page ?? 0;
        const size = layout.pages[page];
        if (size) layout.fragments.push({ nodeId: node.id, parentId, region, depth, page, x: parent?.x ?? composition.page.margins.left,
          y: next?.y ?? (previous ? previous.y + previous.height : parent?.y ?? composition.page.margins.top),
          width: parent?.width ?? size.widthPt - composition.page.margins.left - composition.page.margins.right, height: 0 });
      }
      walk(node.children ?? [], region, node.id, depth + 1);
    });
  };
  for (const region of ["header", "body", "footer"] as const) walk(composition[region] ?? [], region, null, 0);
}
