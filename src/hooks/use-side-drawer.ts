"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useIsMobile } from "@/hooks/use-is-mobile";
import {
  clampDrawerWidth,
  computeKeyboardResizeWidth,
  computePointerResizeWidth,
  safeReadDrawerWidth,
  safeWriteDrawerWidth,
} from "@/lib/ui/side-drawer-math";

export interface UseSideDrawerOptions {
  /** Drives the open/close animation. */
  isOpen: boolean;
  /** localStorage key for the persisted desktop width. */
  storageKey: string;
  minWidth?: number;
  maxWidth?: number;
  defaultWidth?: number;
  keepMounted?: boolean;
}

export interface UseSideDrawer {
  isMobile: boolean;
  isOpen: boolean;
  /**
   * Whether the drawer should render at all. Mobile is a fixed overlay
   * (nothing to push) so it unmounts immediately; desktop stays mounted
   * while the close (width -> 0) tween plays out.
   */
  shouldRender: boolean;
  /** Desktop: width target reached (drives the 0 <-> width transition). */
  expanded: boolean;
  /** True while the user drags the resize handle (disables the tween). */
  resizing: boolean;
  panelWidth: number;
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
  setPanelWidth: (value: number) => void;
  /** Reset to the default width (handle double-click or Enter). */
  resetWidth: () => void;
  /** Pointer-down on the resize handle. */
  startResize: (event: React.PointerEvent<HTMLDivElement>) => void;
  /** Keyboard resize on the separator handle (Arrows, Home, End, Enter). */
  handleResizeKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  /** Wire to the desktop wrapper's onTransitionEnd to defer unmount. */
  onWrapperTransitionEnd: (event: React.TransitionEvent) => void;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * The bespoke side-drawer mechanics: a width-tween that pushes the main
 * content (the drawer is a flex sibling), deferred unmount so the close
 * animation can play, a pointer + keyboard + RTL-aware resize handle,
 * reduced-motion and focus-return support, and storage-safe width persistence
 * committed on drag end / keyboard activity.
 */
export function useSideDrawer({
  isOpen,
  storageKey,
  minWidth = 380,
  maxWidth = 760,
  defaultWidth = 480,
  keepMounted = false,
}: UseSideDrawerOptions): UseSideDrawer {
  const isMobile = useIsMobile();

  const clamp = useCallback(
    (value: number) => clampDrawerWidth(value, minWidth, maxWidth),
    [minWidth, maxWidth]
  );

  const [panelWidth, setPanelWidthState] = useState(() =>
    safeReadDrawerWidth(
      typeof window !== "undefined" ? window.localStorage : null,
      storageKey,
      { minWidth, maxWidth, defaultWidth }
    )
  );
  const latestWidthRef = useRef(panelWidth);
  useEffect(() => {
    latestWidthRef.current = panelWidth;
  }, [panelWidth]);

  const persistWidth = useCallback(
    (width: number) => {
      safeWriteDrawerWidth(
        typeof window !== "undefined" ? window.localStorage : null,
        storageKey,
        clamp(width)
      );
    },
    [storageKey, clamp]
  );

  const setPanelWidth = useCallback(
    (value: number) => {
      const next = clamp(value);
      latestWidthRef.current = next;
      setPanelWidthState(next);
      persistWidth(next);
    },
    [clamp, persistWidth]
  );

  const resizeStateRef = useRef<{
    startX: number;
    startWidth: number;
    rtl: boolean;
  } | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(isOpen);

  // Push/release: keep the panel mounted through the close so its width
  // can animate back to 0. `present` gates mount; `expanded` drives the
  // 0 <-> width tween.
  const [present, setPresent] = useState(isOpen);
  const [expanded, setExpanded] = useState(false);
  const [resizing, setResizing] = useState(false);

  if (isOpen && !present) setPresent(true);
  if (!isOpen && expanded) setExpanded(false);

  // Track focus return on open/close and honor reduced motion when closing.
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      const active = typeof document !== "undefined" ? document.activeElement : null;
      returnFocusRef.current = active instanceof HTMLElement ? active : null;
    } else if (!isOpen && wasOpenRef.current) {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (target && target.isConnected) {
        requestAnimationFrame(() => {
          if (target.isConnected) target.focus({ preventScroll: true });
        });
      }
      if (!keepMounted && prefersReducedMotion()) {
        const raf = requestAnimationFrame(() => setPresent(false));
        wasOpenRef.current = isOpen;
        return () => cancelAnimationFrame(raf);
      }
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, keepMounted]);

  useEffect(() => {
    if (!present || !isOpen) return;
    // Expand on the next frame so the 0 -> width transition runs
    // instead of the element mounting already at full width.
    const raf = requestAnimationFrame(() => setExpanded(true));
    return () => cancelAnimationFrame(raf);
  }, [present, isOpen]);

  useEffect(() => {
    function handlePointerMove(event: PointerEvent) {
      const drag = resizeStateRef.current;
      if (!drag) return;
      const next = computePointerResizeWidth(
        drag.startWidth,
        drag.startX,
        event.clientX,
        drag.rtl,
        minWidth,
        maxWidth
      );
      latestWidthRef.current = next;
      setPanelWidthState(next);
    }
    function handlePointerEnd() {
      if (!resizeStateRef.current) return;
      resizeStateRef.current = null;
      setResizing(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      // Commit width once at drag end instead of on every pointermove frame.
      persistWidth(latestWidthRef.current);
    }
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
    };
  }, [minWidth, maxWidth, persistWidth]);

  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      setResizing(true);
      resizeStateRef.current = {
        startX: event.clientX,
        startWidth: latestWidthRef.current,
        rtl:
          typeof document !== "undefined" &&
          document.documentElement.dir === "rtl",
      };
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    []
  );

  const resetWidth = useCallback(() => {
    const next = clamp(defaultWidth);
    latestWidthRef.current = next;
    setPanelWidthState(next);
    persistWidth(next);
  }, [clamp, defaultWidth, persistWidth]);

  const handleResizeKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const rtl =
        typeof document !== "undefined" &&
        document.documentElement.dir === "rtl";
      const next = computeKeyboardResizeWidth(
        latestWidthRef.current,
        event.key,
        event.shiftKey,
        rtl,
        { minWidth, maxWidth, defaultWidth }
      );
      if (next === null) return;
      event.preventDefault();
      latestWidthRef.current = next;
      setPanelWidthState(next);
      persistWidth(next);
    },
    [minWidth, maxWidth, defaultWidth, persistWidth]
  );

  const onWrapperTransitionEnd = useCallback(
    (event: React.TransitionEvent) => {
      if (
        event.target === event.currentTarget &&
        event.propertyName === "width" &&
        !isOpen &&
        !keepMounted
      ) {
        setPresent(false);
      }
    },
    [isOpen, keepMounted]
  );

  return {
    isMobile,
    isOpen,
    shouldRender: keepMounted || (isMobile ? isOpen : present),
    expanded,
    resizing,
    panelWidth,
    minWidth,
    maxWidth,
    defaultWidth,
    setPanelWidth,
    resetWidth,
    startResize,
    handleResizeKeyDown,
    onWrapperTransitionEnd,
  };
}
