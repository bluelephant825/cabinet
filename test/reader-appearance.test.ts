import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { act, createElement, createRef } from "react";
import {
  DEFAULT_READER_APPEARANCE,
  READER_FONT_SIZE_BOUNDS,
  READER_WIDTH_BOUNDS,
  buildReaderDistillerCss,
  buildReaderDistillerInjectScript,
  makeLocalFontId,
  normalizeReaderAppearance,
  resolveReaderFont,
  safeReadReaderAppearance,
  safeWriteReaderAppearance,
  sanitizeFontFamilyStack,
  sanitizeLocalFontName,
  toReaderStylePayload,
  type ReaderAppearance,
} from "../src/lib/browser/reader-appearance";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};

test("reader appearance sanitization, CSS generation, and storage persistence", () => {
  assert.equal(sanitizeLocalFontName("Hoefler Text"), "Hoefler Text");
  assert.equal(sanitizeLocalFontName(".SF NS"), null);
  assert.equal(sanitizeLocalFontName('Bad"Font;{}'), "BadFont");
  assert.equal(sanitizeLocalFontName("url(https://evil.invalid)"), null);

  assert.equal(
    sanitizeFontFamilyStack('"Avenir Next", -apple-system, sans-serif'),
    '"Avenir Next", -apple-system, sans-serif',
  );
  assert.ok(
    !sanitizeFontFamilyStack("Arial; } body { background: url(http://x) }").includes("http://x"),
  );

  const localId = makeLocalFontId("Optima");
  assert.equal(localId, "local:Optima");
  const resolved = resolveReaderFont(localId!);
  assert.equal(resolved.label, "Optima");
  assert.equal(resolved.isLocal, true);
  assert.match(resolved.css, /^"Optima",/);

  const clamped = normalizeReaderAppearance({
    theme: "dark",
    widthPx: 9999,
    fontSizePx: 2,
    fontId: "local:Hoefler Text",
  });
  assert.equal(clamped.widthPx, READER_WIDTH_BOUNDS.max);
  assert.equal(clamped.fontSizePx, READER_FONT_SIZE_BOUNDS.min);

  const css = buildReaderDistillerCss(toReaderStylePayload(clamped));
  assert.match(css, /background-color:\s*#2f3237\s*!important/, "dark theme should use darkish grey");
  assert.match(css, /width:\s*min\(100%, 1100px\)\s*!important/);
  assert.match(css, /font-size:\s*12px\s*!important/);
  assert.match(css, /#settings-container\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(css, /"Hoefler Text"/);

  const script = buildReaderDistillerInjectScript(toReaderStylePayload(clamped));
  assert.match(script, /chrome-distiller:/);
  assert.match(script, /cabinet-reader-appearance/);

  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
  assert.deepEqual(safeReadReaderAppearance(storage), DEFAULT_READER_APPEARANCE);
  safeWriteReaderAppearance(storage, clamped);
  assert.deepEqual(safeReadReaderAppearance(storage), clamped);

  storage.setItem("cabinet.browser.reader-appearance", "{broken");
  assert.deepEqual(safeReadReaderAppearance(storage), DEFAULT_READER_APPEARANCE);
});

test("ReaderAppearancePopover renders width slider, dark grey swatch, curated fonts, and local Mac fonts", async (t) => {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const globals = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    DocumentFragment: window.DocumentFragment,
    getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.fromEntries(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/browser/fonts") {
      return Response.json({
        families: ["Charter", "Futura", "Hoefler Text", "Optima"],
      });
    }
    return Response.json({ ok: true });
  });

  const { createRoot } = await import("react-dom/client");
  const { ReaderAppearancePopover } = await import(
    "../src/components/layout/reader-appearance-popover"
  );

  const root = createRoot(window.document.getElementById("root")!);
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
    }
  };

  try {
    let current: ReaderAppearance = { ...DEFAULT_READER_APPEARANCE };
    const changes: ReaderAppearance[] = [];
    const render = async () => {
      await act(async () => {
        root.render(
          createElement(ReaderAppearancePopover, {
            open: true,
            position: { top: 56, left: 200, maxHeight: 520 },
            appearance: current,
            onChange: (next: ReaderAppearance) => {
              current = next;
              changes.push(next);
            },
            onReset: () => {
              current = { ...DEFAULT_READER_APPEARANCE };
            },
            onClose: () => {},
            popoverRef: createRef<HTMLDivElement>(),
          }),
        );
      });
      await settle();
    };

    await render();

    // Dark grey theme swatch exists and updates theme to "dark".
    const darkSwatch = window.document.querySelector<HTMLButtonElement>("[data-reader-theme='dark']");
    assert.ok(darkSwatch, "expected Dark grey theme button");
    assert.match(darkSwatch.textContent || "", /Dark grey/);
    await act(async () => {
      darkSwatch.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(changes.at(-1)?.theme, "dark");

    // Paragraph width slider updates widthPx.
    const widthSlider = window.document.querySelector<HTMLInputElement>("[data-reader-width-slider]");
    assert.ok(widthSlider, "expected paragraph width slider");
    assert.equal(widthSlider.min, String(READER_WIDTH_BOUNDS.min));
    assert.equal(widthSlider.max, String(READER_WIDTH_BOUNDS.max));
    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      nativeValueSetter?.call(widthSlider, "860");
      widthSlider.dispatchEvent(new window.Event("input", { bubbles: true }));
      widthSlider.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    assert.equal(changes.at(-1)?.widthPx, 860);

    // Local Mac fonts are rendered (deduped against curated Charter) and selectable.
    assert.equal(
      window.document.querySelector("[data-reader-font='local:Charter']"),
      null,
      "curated Charter should not be duplicated under Installed on this Mac",
    );
    const hoeflerBtn = window.document.querySelector<HTMLButtonElement>(
      "[data-reader-font='local:Hoefler Text']",
    );
    assert.ok(hoeflerBtn, "expected locally installed Hoefler Text option");
    await act(async () => {
      hoeflerBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(changes.at(-1)?.fontId, "local:Hoefler Text");

    // Search filters both curated and local Mac fonts.
    const searchInput = window.document.querySelector<HTMLInputElement>(
      "input[placeholder*='Search curated']",
    );
    assert.ok(searchInput);
    await act(async () => {
      nativeValueSetter?.call(searchInput, "optima");
      searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
      searchInput.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    assert.ok(window.document.querySelector("[data-reader-font='local:Optima']"));
    assert.equal(window.document.querySelector("[data-reader-font='local:Futura']"), null);
  } finally {
    await act(async () => root.unmount());
    window.close();
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
