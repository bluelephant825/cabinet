/**
 * Pure chart-to-page geometry shared by the DOCX worker insert op and the
 * editor client — the worker must not import UI modules.
 */

const TWIPS_PER_INCH = 1440;
const PX_PER_INCH = 96;

/** Section settings subset needed for content-width math (twips). */
export interface ChartSectionSettings {
  pageWidth: number;
  marginLeft: number;
  marginRight: number;
}

export function sectionContentWidthPx(settings: ChartSectionSettings | undefined): number {
  const pageWidth = settings?.pageWidth ?? 12240;
  const margins = (settings?.marginLeft ?? 1440) + (settings?.marginRight ?? 1440);
  const twips = Math.max(TWIPS_PER_INCH, pageWidth - margins);
  return Math.max(1, Math.round((twips / TWIPS_PER_INCH) * PX_PER_INCH));
}

/** Fit intrinsic dimensions inside `maxWidth`, never upscaling. */
export function fitChartImageSize(
  widthPx: number,
  heightPx: number,
  maxWidthPx: number,
): { widthPx: number; heightPx: number } {
  const w = Math.max(1, widthPx);
  const h = Math.max(1, heightPx);
  const scale = Math.min(1, maxWidthPx / w);
  return { widthPx: Math.max(1, Math.round(w * scale)), heightPx: Math.max(1, Math.round(h * scale)) };
}
