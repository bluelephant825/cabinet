import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { hydrateCharts } from "../src/lib/charts/html-runtime";
import { mapRegistrationId } from "../src/lib/charts/snapshot";
import type { ResolvedChart } from "../src/lib/charts/types";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};

const BAR: ResolvedChart = {
  version: 1,
  type: "bar",
  title: "Revenue",
  caption: "Bar caption",
  altText: "Revenue bar chart",
  description: "Quarterly revenue by region",
  data: { categories: ["A"], series: [{ name: "s", values: [1] }] },
};

const MAP: ResolvedChart = {
  version: 1,
  type: "map",
  data: {
    regions: [{ name: "X", value: 3 }],
    nameProperty: "name",
    geometry: {
      type: "FeatureCollection",
      features: [{
        type: "Feature",
        properties: { name: "X" },
        geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
      }],
    },
  },
};

interface FakeInstance {
  setOption(option: unknown): void;
  resize(opts?: { width?: number; height?: number }): void;
  dispose(): void;
}

interface EngineStub {
  engine: {
    init(el: HTMLElement, theme?: unknown, opts?: unknown): FakeInstance;
    registerMap(name: string, geo: unknown): void;
  };
  inits: number;
  options: unknown[];
  resizes: Array<{ width?: number; height?: number } | undefined>;
  disposes: number;
  maps: Array<{ name: string; geo: unknown }>;
  failSetOption: boolean;
  failInit: boolean;
}

function makeEngine(): EngineStub {
  const stub: EngineStub = {
    inits: 0,
    options: [],
    resizes: [],
    disposes: 0,
    maps: [],
    failSetOption: false,
    failInit: false,
    engine: {
      init() {
        if (stub.failInit) throw new Error("init failed");
        stub.inits += 1;
        return {
          setOption(option: unknown) {
            if (stub.failSetOption) throw new Error("setOption failed");
            stub.options.push(option);
          },
          resize(opts?: { width?: number; height?: number }) {
            stub.resizes.push(opts);
          },
          dispose() {
            stub.disposes += 1;
          },
        };
      },
      registerMap(name: string, geo: unknown) {
        stub.maps.push({ name, geo });
      },
    },
  };
  return stub;
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  private cb: ResizeObserverCallback;
  elements: Element[] = [];
  disconnected = false;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    FakeResizeObserver.instances.push(this);
  }
  observe(el: Element) {
    this.elements.push(el);
  }
  disconnect() {
    this.disconnected = true;
  }
  trigger() {
    this.cb([], this as unknown as ResizeObserver);
  }
}

interface Env {
  window: Window & typeof globalThis;
  document: Document;
  cleanup(): void;
}

function setupDom(charts: unknown[]): Env {
  const { window } = new JSDOM(
    `<body><main></main><script type="application/json" data-cabinet-chart-payload="">${JSON.stringify({ version: 1, charts })}</script></body>`,
    { url: "http://localhost" },
  );
  const globals: Record<string, unknown> = {
    window,
    document: window.document,
    ResizeObserver: FakeResizeObserver,
  };
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return {
    window,
    document: window.document,
    cleanup() {
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

function addFigure(doc: Document, index: number, extra = ""): HTMLElement {
  const figure = doc.createElement("figure");
  figure.className = "cabinet-chart";
  figure.setAttribute("data-chart-index", String(index));
  figure.innerHTML =
    `<img class="cabinet-chart-static" alt="static"/>` +
    `<div class="cabinet-chart-description" id="cabinet-chart-desc-${index}">desc</div>${extra}`;
  doc.querySelector("main")!.appendChild(figure);
  return figure;
}

test("hydrates figures with role/aria and hides fallback only after setOption", () => {
  const env = setupDom([{ width: 640, height: 360, chart: BAR }]);
  try {
    const figure = addFigure(env.document, 0);
    const stub = makeEngine();
    const dispose = hydrateCharts(env.document, stub.engine);
    const host = figure.querySelector<HTMLElement>(".cabinet-chart-live");
    assert.ok(host);
    assert.equal(host!.getAttribute("role"), "img");
    assert.equal(host!.getAttribute("aria-label"), "Revenue bar chart");
    assert.equal(host!.getAttribute("aria-describedby"), "cabinet-chart-desc-0");
    assert.equal(figure.classList.contains("cabinet-chart-hydrated"), true);
    assert.equal(stub.options.length, 1);
    dispose();
    assert.equal(figure.classList.contains("cabinet-chart-hydrated"), false);
    assert.equal(figure.querySelector(".cabinet-chart-live"), null);
  } finally {
    env.cleanup();
  }
});

test("registers local GeoJSON before setOption for map charts", () => {
  const env = setupDom([{ width: 640, height: 360, chart: MAP }]);
  try {
    addFigure(env.document, 0);
    const stub = makeEngine();
    const dispose = hydrateCharts(env.document, stub.engine);
    assert.equal(stub.maps.length, 1);
    assert.equal(stub.maps[0].name, mapRegistrationId(MAP.data.geometry as Record<string, unknown>));
    assert.equal(stub.options.length, 1);
    const option = stub.options[0] as { series?: { map?: string }[] };
    assert.equal(option.series?.[0]?.map, stub.maps[0].name);
    dispose();
  } finally {
    env.cleanup();
  }
});

test("resize follows host width changes including return to the original width", () => {
  const env = setupDom([{ width: 640, height: 360, chart: BAR }]);
  try {
    const figure = addFigure(env.document, 0);
    const stub = makeEngine();
    const dispose = hydrateCharts(env.document, stub.engine);
    const host = figure.querySelector<HTMLElement>(".cabinet-chart-live")!;
    const observer = FakeResizeObserver.instances.at(-1)!;

    let width = 640;
    Object.defineProperty(host, "clientWidth", { get: () => width, configurable: true });
    width = 320;
    observer.trigger();
    assert.equal(stub.resizes.length, 1);
    assert.equal(stub.resizes[0]?.width, 320);
    width = 640;
    observer.trigger();
    assert.equal(stub.resizes.length, 2, "returning to the initial width must resize again");
    assert.equal(stub.resizes[1]?.width, 640);
    observer.trigger();
    assert.equal(stub.resizes.length, 2, "unchanged width must not resize");
    dispose();
  } finally {
    env.cleanup();
  }
});

test("beforeprint/afterprint restore the interactive class without losing the fallback", () => {
  const env = setupDom([{ width: 640, height: 360, chart: BAR }]);
  try {
    const figure = addFigure(env.document, 0);
    const stub = makeEngine();
    const dispose = hydrateCharts(env.document, stub.engine);
    assert.equal(figure.classList.contains("cabinet-chart-hydrated"), true);
    env.window.dispatchEvent(new env.window.Event("beforeprint"));
    assert.equal(figure.classList.contains("cabinet-chart-hydrated"), false);
    env.window.dispatchEvent(new env.window.Event("afterprint"));
    assert.equal(figure.classList.contains("cabinet-chart-hydrated"), true);
    dispose();
  } finally {
    env.cleanup();
  }
});

test("pagehide disposes instances and persisted pageshow re-hydrates", () => {
  const env = setupDom([{ width: 640, height: 360, chart: BAR }]);
  try {
    const figure = addFigure(env.document, 0);
    const stub = makeEngine();
    const dispose = hydrateCharts(env.document, stub.engine);
    assert.equal(stub.inits, 1);
    env.window.dispatchEvent(new env.window.Event("pagehide"));
    assert.equal(stub.disposes, 1);
    assert.equal(figure.classList.contains("cabinet-chart-hydrated"), false);
    const show = new env.window.Event("pageshow");
    Object.defineProperty(show, "persisted", { value: true });
    env.window.dispatchEvent(show);
    assert.equal(stub.inits, 2, "persisted pageshow must re-hydrate");
    assert.equal(figure.classList.contains("cabinet-chart-hydrated"), true);
    dispose();
    assert.equal(stub.disposes, 2);
  } finally {
    env.cleanup();
  }
});

test("setOption failure disposes the instance and keeps the static fallback", () => {
  const env = setupDom([{ width: 640, height: 360, chart: BAR }]);
  try {
    const figure = addFigure(env.document, 0);
    const stub = makeEngine();
    stub.failSetOption = true;
    const dispose = hydrateCharts(env.document, stub.engine);
    assert.equal(figure.classList.contains("cabinet-chart-hydrated"), false);
    assert.equal(figure.querySelector(".cabinet-chart-live"), null);
    assert.equal(stub.disposes, 1);
    dispose();
  } finally {
    env.cleanup();
  }
});

test("malformed payload leaves fallbacks alone and installs no page listeners", () => {
  const { window } = new JSDOM(
    `<body><main><figure class="cabinet-chart" data-chart-index="0"><img class="cabinet-chart-static" alt="static"/></figure></main>
     <script type="application/json" data-cabinet-chart-payload="">{not json</script></body>`,
    { url: "http://localhost" },
  );
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window, document: window.document })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const pagehideListeners: Array<() => void> = [];
  const origAdd = window.addEventListener.bind(window);
  (window as unknown as Record<string, unknown>).addEventListener = (
    type: string,
    listener: () => void,
  ) => {
    if (type === "pagehide") pagehideListeners.push(listener);
    return origAdd(type, listener);
  };
  try {
    const stub = makeEngine();
    const dispose = hydrateCharts(window.document, stub.engine);
    assert.equal(stub.inits, 0, "no hydration from a malformed payload");
    assert.equal(window.document.querySelector(".cabinet-chart-live"), null);
    assert.equal(pagehideListeners.length, 0, "no page listeners when nothing hydrated");
    dispose();
  } finally {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

test("reference inputs and unresolved charts are never hydrated", () => {
  const env = setupDom([
    { width: 640, height: 360, chart: { version: 1, src: "x.chart.json" } },
    { width: 640, height: 360, chart: { version: 1, type: "bar", dataSource: { kind: "csv", path: "s.csv", bindings: { category: "c", value: "v" } } } },
    { width: 640, height: 360, chart: BAR },
  ]);
  try {
    addFigure(env.document, 0);
    addFigure(env.document, 1);
    addFigure(env.document, 2);
    const stub = makeEngine();
    const dispose = hydrateCharts(env.document, stub.engine);
    assert.equal(stub.inits, 1, "only the resolved chart hydrates");
    dispose();
  } finally {
    env.cleanup();
  }
});
