import test from "node:test";
import assert from "node:assert/strict";
import {
  clampDrawerWidth,
  computeKeyboardResizeWidth,
  computePointerResizeWidth,
  safeReadDrawerWidth,
  safeWriteDrawerWidth,
} from "@/lib/ui/side-drawer-math";

const BOUNDS = { minWidth: 380, maxWidth: 760, defaultWidth: 480 };

test("side-drawer pointer & keyboard resizing shares clamping and RTL directionality", () => {
  // LTR: dragging left (smaller clientX) widens right-docked drawer
  assert.equal(computePointerResizeWidth(480, 500, 440, false, 380, 760), 540);
  // RTL: dragging left narrows left-docked drawer; dragging right widens it
  assert.equal(computePointerResizeWidth(480, 500, 440, true, 380, 760), 420);
  assert.equal(computePointerResizeWidth(480, 500, 580, true, 380, 760), 560);
  // Clamping at boundaries
  assert.equal(computePointerResizeWidth(480, 500, -1000, false, 380, 760), 760);
  assert.equal(computePointerResizeWidth(480, 500, 2000, false, 380, 760), 380);

  // Keyboard: ArrowLeft/Right, Shift step, Home/End, Enter reset
  assert.equal(computeKeyboardResizeWidth(480, "ArrowLeft", false, false, BOUNDS), 504);
  assert.equal(computeKeyboardResizeWidth(480, "ArrowLeft", true, false, BOUNDS), 528);
  assert.equal(computeKeyboardResizeWidth(480, "ArrowRight", false, false, BOUNDS), 456);
  // RTL flips arrows
  assert.equal(computeKeyboardResizeWidth(480, "ArrowLeft", false, true, BOUNDS), 456);
  assert.equal(computeKeyboardResizeWidth(480, "ArrowRight", false, true, BOUNDS), 504);
  // Home/End/Enter
  assert.equal(computeKeyboardResizeWidth(520, "Home", false, false, BOUNDS), 380);
  assert.equal(computeKeyboardResizeWidth(520, "End", false, false, BOUNDS), 760);
  assert.equal(computeKeyboardResizeWidth(650, "Enter", false, false, BOUNDS), 480);
  assert.equal(computeKeyboardResizeWidth(480, "a", false, false, BOUNDS), null);
  assert.equal(clampDrawerWidth(Number.NaN, 380, 760), 380);
});

test("side-drawer storage helpers tolerate unavailable or throwing storage", () => {
  const brokenStorage = {
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
  assert.equal(safeReadDrawerWidth(brokenStorage, "k", BOUNDS), 480);
  assert.doesNotThrow(() => safeWriteDrawerWidth(brokenStorage, "k", 600));

  const map = new Map<string, string>();
  const okStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
  safeWriteDrawerWidth(okStorage, "drawer-w", 9999);
  assert.equal(safeReadDrawerWidth(okStorage, "drawer-w", BOUNDS), 760);
});

test("tree node target-only focus selector isolates updates to the focused path", () => {
  // Mirrors the exact selector used in TreeNode:
  // `useTreeStore((s) => (s.focusTargetPath === node.path ? s.focusTick : 0))`
  const selector = (state: { focusTargetPath: string | null; focusTick: number }, path: string) =>
    state.focusTargetPath === path ? state.focusTick : 0;

  const s1 = { focusTargetPath: "work/local", focusTick: 1 };
  const s2 = { focusTargetPath: "work/local", focusTick: 2 };
  const s3 = { focusTargetPath: "other/doc", focusTick: 3 };

  // Non-target node stays 0 across repeated focus of work/local
  assert.equal(selector(s1, "work/sibling"), 0);
  assert.equal(selector(s2, "work/sibling"), 0);
  assert.equal(selector(s3, "work/sibling"), 0);

  // Target node increments on repeated focus of the same path
  assert.equal(selector(s1, "work/local"), 1);
  assert.equal(selector(s2, "work/local"), 2);
  assert.equal(selector(s3, "work/local"), 0);
  assert.equal(selector(s3, "other/doc"), 3);
});
