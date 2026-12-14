export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
  totalHeight: number;
}

export const CSV_ROW_HEIGHT = 33;
export const CSV_OVERSCAN_ROWS = 12;

/**
 * Computes the visible row slice and spacer heights for a fixed-height
 * virtualized CSV table body. Always bounds mounted rows to
 * `ceil(viewportHeight / rowHeight) + 2 * overscan` (or `totalRows` when smaller).
 */
export function computeVirtualRows(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = CSV_ROW_HEIGHT,
  overscan = CSV_OVERSCAN_ROWS
): VirtualWindow {
  if (totalRows <= 0 || rowHeight <= 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: 0,
    };
  }

  const safeScrollTop = Math.max(0, scrollTop);
  const safeViewport = Math.max(rowHeight, viewportHeight);
  const totalHeight = totalRows * rowHeight;

  const firstVisible = Math.floor(safeScrollTop / rowHeight);
  const visibleCount = Math.ceil(safeViewport / rowHeight) + 1;

  const startIndex = Math.max(0, Math.min(totalRows, firstVisible - overscan));
  const endIndex = Math.max(
    startIndex,
    Math.min(totalRows, firstVisible + visibleCount + overscan)
  );

  const topSpacerHeight = startIndex * rowHeight;
  const bottomSpacerHeight = Math.max(0, (totalRows - endIndex) * rowHeight);

  return {
    startIndex,
    endIndex,
    topSpacerHeight,
    bottomSpacerHeight,
    totalHeight,
  };
}
