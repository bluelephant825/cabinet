export interface PdfNodeFragment {
  nodeId: string;
  parentId: string | null;
  region: "header" | "body" | "footer";
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
}
export interface PdfPreviewLayout {
  pages: { index: number; widthPt: number; heightPt: number }[];
  fragments: PdfNodeFragment[];
}
