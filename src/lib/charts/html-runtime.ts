import { echarts } from "./engine";
import { toEChartsOption } from "./options";
import { chartPresentation } from "./presentation";
import { validateChart } from "./schema";
import { mapRegistrationId } from "./snapshot";
import { CHART_STATIC_FONT_FAMILY } from "./themes";
import type { ChartRenderContext, ResolvedChart } from "./types";

interface RuntimeChart {
  width: number;
  height: number;
  chart: ResolvedChart;
}

interface RuntimePayload {
  version: 1;
  charts: RuntimeChart[];
}

export interface ChartRuntimeEngine {
  init(
    el: HTMLElement,
    theme?: string | object | null,
    opts?: { renderer?: "canvas" | "svg"; width?: number; height?: number },
  ): {
    setOption(option: unknown): void;
    resize(opts?: { width?: number; height?: number }): void;
    dispose(): void;
  };
  registerMap?(mapName: string, geoJson: unknown): void;
}

function payloadCharts(root: ParentNode): RuntimeChart[] {
  const node = root.querySelector<HTMLScriptElement>(
    'script[type="application/json"][data-cabinet-chart-payload]',
  );
  if (!node?.textContent) return [];
  let payload: RuntimePayload;
  try {
    payload = JSON.parse(node.textContent) as RuntimePayload;
  } catch {
    return [];
  }
  if (payload?.version !== 1 || !Array.isArray(payload.charts)) return [];
  return payload.charts;
}

function contextFor(entry: RuntimeChart): ChartRenderContext {
  const width = Number.isFinite(entry.width) && entry.width > 0 ? Math.floor(entry.width) : 640;
  const height = Number.isFinite(entry.height) && entry.height > 0 ? Math.floor(entry.height) : 360;
  return {
    width: Math.min(width, 4096),
    height: Math.min(height, 4096),
    theme: "light",
    locale: "en",
    fontFamily: CHART_STATIC_FONT_FAMILY,
    mode: "interactive",
  };
}

export function hydrateCharts(
  root: ParentNode,
  engine: ChartRuntimeEngine = echarts,
): () => void {
  const entries = payloadCharts(root);
  const figures = Array.from(
    root.querySelectorAll<HTMLElement>(".cabinet-chart[data-chart-index]"),
  );
  const live = new Map<HTMLElement, () => void>();

  const hydrateFigure = (figure: HTMLElement): void => {
    if (live.has(figure)) return;
    const index = Number(figure.getAttribute("data-chart-index"));
    const entry = entries[index];
    if (!entry) return;
    const validated = validateChart(entry.chart);
    if (!validated.ok) return;
    const chart = validated.value as ResolvedChart;
    if (!("data" in chart) || chart.data == null || "dataSource" in chart || "src" in chart) return;
    const presentation = chartPresentation(chart);
    const ctx = contextFor(entry);
    const host = document.createElement("div");
    host.className = "cabinet-chart-live";
    host.setAttribute("role", "img");
    host.setAttribute("aria-label", presentation.altText);
    if (presentation.description) {
      host.setAttribute("aria-describedby", `cabinet-chart-desc-${index}`);
    }
    host.style.width = `${ctx.width}px`;
    host.style.height = `${ctx.height}px`;
    host.style.maxWidth = "100%";
    figure.insertBefore(host, figure.firstChild);
    let instance: ReturnType<ChartRuntimeEngine["init"]> | null = null;
    try {
      instance = engine.init(host, undefined, {
        renderer: "svg",
        width: ctx.width,
        height: ctx.height,
      });
      if (chart.type === "map" && engine.registerMap) {
        engine.registerMap(mapRegistrationId(chart.data.geometry), chart.data.geometry);
      }
      instance.setOption(toEChartsOption(chart, ctx));
    } catch {
      try {
        instance?.dispose();
      } catch {
        /* partial init */
      }
      host.remove();
      figure.classList.remove("cabinet-chart-hydrated");
      return;
    }
    figure.classList.add("cabinet-chart-hydrated");
    attachWindowListeners();
    let drawnWidth = ctx.width;
    const observer = typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          const w = host.clientWidth;
          if (w > 0 && w !== drawnWidth) {
            drawnWidth = w;
            instance?.resize({ width: w });
          }
        })
      : null;
    observer?.observe(host);
    live.set(figure, () => {
      observer?.disconnect();
      try {
        instance?.dispose();
      } catch {
        /* already disposed */
      }
      host.remove();
      figure.classList.remove("cabinet-chart-hydrated");
    });
  };

  const hydrateAll = (): void => {
    for (const figure of figures) hydrateFigure(figure);
  };

  const teardownAll = (): void => {
    for (const cleanup of live.values()) cleanup();
    live.clear();
  };

  const onPageHide = (): void => teardownAll();
  const onPageShow = (event: Event): void => {
    if ((event as PageTransitionEvent).persisted && live.size === 0) hydrateAll();
  };
  const onBeforePrint = (): void => {
    for (const figure of live.keys()) figure.classList.remove("cabinet-chart-hydrated");
  };
  const onAfterPrint = (): void => {
    for (const figure of live.keys()) figure.classList.add("cabinet-chart-hydrated");
  };
  let listenersAttached = false;
  const attachWindowListeners = (): void => {
    if (listenersAttached) return;
    listenersAttached = true;
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("beforeprint", onBeforePrint);
    window.addEventListener("afterprint", onAfterPrint);
  };
  hydrateAll();
  return () => {
    teardownAll();
    if (listenersAttached) {
      listenersAttached = false;
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("beforeprint", onBeforePrint);
      window.removeEventListener("afterprint", onAfterPrint);
    }
  };
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => hydrateCharts(document), { once: true });
  } else {
    hydrateCharts(document);
  }
}
