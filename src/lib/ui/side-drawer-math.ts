export interface DrawerBounds {
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
}

export function clampDrawerWidth(width: number, minWidth: number, maxWidth: number): number {
  if (!Number.isFinite(width)) return minWidth;
  return Math.min(maxWidth, Math.max(minWidth, Math.round(width)));
}

/**
 * Shared pointer-drag width calculation for an inline-end docked drawer.
 * Dragging the inline-start edge toward the center widens the drawer; RTL
 * mirrors the screen-space delta.
 */
export function computePointerResizeWidth(
  startWidth: number,
  startX: number,
  clientX: number,
  rtl: boolean,
  minWidth: number,
  maxWidth: number
): number {
  const delta = startX - clientX;
  return clampDrawerWidth(startWidth + (rtl ? -delta : delta), minWidth, maxWidth);
}

/**
 * Shared keyboard resize handler for vertical drawer separators.
 * Returns the next width if the key is handled, or `null` otherwise.
 */
export function computeKeyboardResizeWidth(
  currentWidth: number,
  key: string,
  shiftKey: boolean,
  rtl: boolean,
  bounds: DrawerBounds
): number | null {
  const step = shiftKey ? 48 : 24;
  switch (key) {
    case "ArrowLeft":
      return clampDrawerWidth(
        currentWidth + (rtl ? -step : step),
        bounds.minWidth,
        bounds.maxWidth
      );
    case "ArrowRight":
      return clampDrawerWidth(
        currentWidth + (rtl ? step : -step),
        bounds.minWidth,
        bounds.maxWidth
      );
    case "Home":
      return bounds.minWidth;
    case "End":
      return bounds.maxWidth;
    case "Enter":
      return clampDrawerWidth(bounds.defaultWidth, bounds.minWidth, bounds.maxWidth);
    default:
      return null;
  }
}

export function safeReadDrawerWidth(
  storage: Pick<Storage, "getItem"> | null | undefined,
  key: string,
  bounds: DrawerBounds
): number {
  if (!storage) return bounds.defaultWidth;
  try {
    const raw = storage.getItem(key);
    if (!raw) return bounds.defaultWidth;
    const parsed = Number(raw);
    return Number.isFinite(parsed)
      ? clampDrawerWidth(parsed, bounds.minWidth, bounds.maxWidth)
      : bounds.defaultWidth;
  } catch {
    return bounds.defaultWidth;
  }
}

export function safeWriteDrawerWidth(
  storage: Pick<Storage, "setItem"> | null | undefined,
  key: string,
  width: number
): void {
  if (!storage) return;
  try {
    storage.setItem(key, String(width));
  } catch {
    // Ignore storage quota / disabled storage errors.
  }
}
