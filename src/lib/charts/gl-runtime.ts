import "echarts-gl";
import { CanvasRenderer } from "echarts/renderers";

import { echarts } from "./engine";
import { toEChartsOption } from "./options";
import { validateChart } from "./schema";
import { mapRegistrationId } from "./snapshot";
import type { ChartCamera } from "./gallery-types";
import type { ChartRenderContext, ResolvedChart } from "./types";

echarts.use(CanvasRenderer);

function defaultTexture(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 512; canvas.height = 256;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Chart texture canvas is unavailable");
  ctx.fillStyle = "#d1e3e9"; ctx.fillRect(0, 0, 512, 256);
  ctx.strokeStyle = "#6097a4"; ctx.lineWidth = 2;
  for (let x = 0; x <= 512; x += 32) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 256); ctx.stroke(); }
  for (let y = 0; y <= 256; y += 32) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(512, y); ctx.stroke(); }
  return canvas;
}

export interface GlHandle {
  dispose(): void;
  resize(width: number, height: number): void;
  camera(): ChartCamera | null;
  capture(): string;
}

export async function mountGlChart(host: HTMLElement, chart: ResolvedChart, context: ChartRenderContext): Promise<GlHandle> {
  const result = validateChart(chart);
  if (!result.ok) throw new Error(result.errors.map((e) => `${e.path}: ${e.message}`).join("; "));
  await document.fonts.ready;
  if ("geometry" in chart.data) echarts.registerMap(mapRegistrationId(chart.data.geometry), chart.data.geometry as never);
  const reducedMotion = context.mode === "interactive" && typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const option = toEChartsOption(chart, reducedMotion ? { ...context, mode: "static" } : context) as Record<string, unknown>;
  const globe = option.globe as Record<string, unknown> | undefined;
  if (globe) {
    if (typeof globe.baseTexture === "string") {
      if (!/^data:image\/(png|jpeg);base64,/.test(globe.baseTexture)) throw new Error("Globe textures must be captured PNG/JPEG bytes");
      const image = new Image();
      image.src = globe.baseTexture;
      await image.decode();
      if (image.naturalWidth * image.naturalHeight > 8_000_000) throw new Error("Globe texture exceeds 8 million pixels");
      globe.baseTexture = image;
    } else {
      if (chart.type === "globe" && chart.data.texture && "path" in chart.data.texture) throw new Error("Local globe textures must be resolved before rendering");
      globe.baseTexture = defaultTexture();
    }
  }
  let lost = false, disposed = false;
  const onLost = () => { lost = true; host.dispatchEvent(new CustomEvent("cabinet-chart-context-lost")); };
  host.addEventListener("webglcontextlost", onLost, true);
  const ratio = Math.min(3, Math.sqrt(16_000_000 / (context.width * context.height)));
  // ZRender's upsampling branch omits non-builtin GL layers. Render the source
  // canvas at capture resolution so compositing uses its GL-aware branch.
  const instance = echarts.init(host, undefined, {
    renderer: "canvas", width: context.width, height: context.height, devicePixelRatio: ratio,
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    host.removeEventListener("webglcontextlost", onLost, true);
    instance.dispose();
  };
  try {
    instance.setOption(option);
    // All resources and geometry are prepared above. Flush the owned static
    // scene explicitly; background targets must not depend on visible-tab rAF.
    instance.getZr().refreshImmediately();
    await new Promise((resolve) => setTimeout(resolve, 100));
    instance.getZr().refreshImmediately();
    if (lost) throw new Error("WebGL context was lost while preparing the chart");
    if (!host.querySelector("canvas")) throw new Error("WebGL chart did not create a canvas");
    return {
      dispose,
      resize: (width, height) => { if (!disposed) instance.resize({ width, height }); },
      camera: () => {
        const option = instance.getOption();
        const kind = chart.type === "map3D" ? "series" : chart.type === "globe" || chart.type === "lines3D" ? "globe" : "grid3D";
        const components = option[kind] as { viewControl?: ChartCamera }[] | undefined;
        const view = components?.[0]?.viewControl;
        return view ? Object.fromEntries(Object.entries(view).filter(([key, value]) =>
          ["alpha", "beta", "distance", "projection"].includes(key) && value !== undefined)) as ChartCamera : null;
      },
      capture: () => {
        if (disposed || lost) throw new Error("WebGL chart is unavailable");
        instance.getZr().refreshImmediately();
        const canvas = instance.renderToCanvas({ pixelRatio: ratio, backgroundColor: context.theme === "dark" ? "#111827" : "#ffffff" });
        if (!canvas || canvas.width * canvas.height > 16_000_000) throw new Error("Invalid chart capture dimensions");
        const data = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
        if (!data) throw new Error("Chart capture pixels are unavailable");
        let different = 0;
        for (let i = 4; i < data.length && different < 16; i += 4) {
          if (data[i] !== data[0] || data[i + 1] !== data[1] || data[i + 2] !== data[2] || data[i + 3] !== data[3]) different++;
        }
        if (different < 16) throw new Error("WebGL chart capture is blank");
        return canvas.toDataURL("image/png");
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export const glRuntime = { mount: mountGlChart };
declare global {
  interface Window { CabinetGl?: typeof glRuntime }
}
if (typeof window !== "undefined") window.CabinetGl = glRuntime;
