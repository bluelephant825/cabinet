import type { PdfComposition, PdfNode } from "@/lib/documents/pdf-composition";
import type { ResolvedChart } from "@/lib/charts/types";
import { chartRenderContext } from "./context";

const number = (value: unknown) => typeof value === "number" ? value : undefined;

export function nodeWidthPt(node: PdfNode, widthPt: number): number {
  const explicit = number(node.layout?.width);
  return explicit !== undefined ? Math.min(explicit, widthPt) : widthPt;
}

export function innerWidthPt(node: PdfNode, widthPt: number): number {
  const pad = number(node.layout?.padding) ?? 0;
  return Math.max(0, widthPt - (number(node.layout?.paddingLeft) ?? pad) - (number(node.layout?.paddingRight) ?? pad)
    - (number(node.layout?.marginLeft) ?? 0) - (number(node.layout?.marginRight) ?? 0));
}

export function columnWidths(node: PdfNode, widthPt: number): number[] {
  const children = node.children ?? [];
  const weights = Array.isArray(node.props?.weights) ? node.props.weights.map((w) => Number(w) || 1) : [];
  const total = children.reduce((sum, _child, i) => sum + (weights[i] ?? 1), 0) || 1;
  const usable = Math.max(0, widthPt - (number(node.props?.gap) ?? 12) * Math.max(0, children.length - 1));
  return children.map((_child, i) => usable * ((weights[i] ?? 1) / total));
}

export function collectChartPlacements(
  nodes: PdfNode[] | undefined, widthPt: number, out: Map<string, { node: PdfNode; widthPt: number }>,
): void {
  for (const node of nodes ?? []) {
    if (node.hidden) continue;
    const width = nodeWidthPt(node, widthPt);
    if (node.type === "chart") out.set(node.id, { node, widthPt: width });
    const inner = innerWidthPt(node, width);
    if (node.type === "columns") {
      const widths = columnWidths(node, inner);
      (node.children ?? []).forEach((child, i) => collectChartPlacements([child], widths[i] ?? 0, out));
    } else if (node.children) collectChartPlacements(node.children, inner, out);
  }
}

export function compositionPageSize(composition: PdfComposition) {
  const sizes = { A4: { width: 595.28, height: 841.89 }, Letter: { width: 612, height: 792 }, Legal: { width: 612, height: 1008 } };
  const nominal = typeof composition.page.size === "string" ? sizes[composition.page.size]
    : { width: composition.page.size.widthPt, height: composition.page.size.heightPt };
  return composition.page.orientation === "landscape" ? { width: nominal.height, height: nominal.width } : nominal;
}

export function compositionChartPlacement(composition: PdfComposition, node: PdfNode, widthPt: number, chart: ResolvedChart) {
  const page = compositionPageSize(composition);
  const available = page.height - composition.page.margins.top - composition.page.margins.bottom - (chart.caption ? 18 : 0);
  const heightPt = Math.min(number(node.props?.height) ?? 240, Math.max(24, available));
  return { widthPt, heightPt, context: chartRenderContext(chart, { width: widthPt * (96 / 72), height: heightPt * (96 / 72), theme: "light" }) };
}
