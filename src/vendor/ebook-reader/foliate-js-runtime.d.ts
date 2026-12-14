declare module "./foliate-js-runtime/view.js" {
  export class View extends HTMLElement {
    book: unknown;
    renderer: {
      setAttribute(name: string, value: string): void;
      removeAttribute(name: string): void;
      setStyles?(css: string | [string, string]): void;
      getContents?(): Array<{ doc: Document; index: number; overlayer?: unknown }>;
      prev?(): Promise<void>;
      next?(): Promise<void>;
    };
    open(book: unknown): Promise<void>;
    init(opts?: { lastLocation?: string; showTextStart?: boolean }): Promise<void>;
    goTo(target: string | number | { fraction: number }): Promise<unknown>;
    goToFraction(fraction: number): Promise<unknown>;
    prev(distance?: number): Promise<void>;
    next(distance?: number): Promise<void>;
    close(): void;
    getCFI(index: number, range?: Range): string;
    addAnnotation(
      annotation: { value: string; [key: string]: unknown },
      remove?: boolean
    ): Promise<unknown>;
    deleteAnnotation(annotation: { value: string }): Promise<unknown>;
    search(opts: {
      query: string;
      wholeWords?: boolean;
      matchCase?: boolean;
    }): AsyncGenerator<
      | { progress: number }
      | { label?: string; subitems: Array<{ cfi: string; excerpt: { pre?: string; match?: string; post?: string } }> }
      | { cfi: string; excerpt: { pre?: string; match?: string; post?: string } }
      | "done"
    >;
    clearSearch(): void;
    resolveNavigation(target: string): { index: number; anchor?: (doc: Document) => Range | Element | null } | null;
  }
  export function makeBook(file: unknown, prefetchPromise?: Promise<unknown>): Promise<unknown>;
}

declare module "./foliate-js-runtime/overlayer.js" {
  export class Overlayer {
    static highlight(rects: DOMRectList | DOMRect[], opts?: { color?: string }): SVGElement;
    static underline(rects: DOMRectList | DOMRect[], opts?: { color?: string }): SVGElement;
    static setSelection?(rects: Array<{ left: number; top: number; width: number; height: number }>, color?: string): void;
    add(
      value: string,
      range: Range,
      draw: (rects: DOMRectList, opts?: Record<string, unknown>) => SVGElement,
      opts?: Record<string, unknown>
    ): void;
    remove(value: string): void;
    redraw(): void;
  }
}

declare module "./foliate-js-runtime/epubcfi.js" {
  export function parse(cfi: string): unknown;
  export function collapse(parts: unknown, toEnd?: boolean): unknown;
  export function compare(a: unknown, b: unknown): number;
  export function buildRange(start: string, end: string): string;
}
