import type { ChartRenderContext, ResolvedChart } from "@/lib/charts/types";
import { DocumentError } from "@/lib/documents/errors";

export interface BrowserChartBackend {
  renderPng(chart: ResolvedChart, context: ChartRenderContext, signal?: AbortSignal): Promise<Uint8Array>;
}
let backend: BrowserChartBackend | undefined;

export function setChartBrowserBackend(value: BrowserChartBackend | undefined): void {
  backend = value;
}

export function renderBrowserChart(chart: ResolvedChart, context: ChartRenderContext, signal?: AbortSignal) {
  if (!backend) throw new DocumentError("degraded", "WebGL chart export requires Cabinet's daemon-owned Chromium renderer");
  return backend.renderPng(chart, context, signal);
}
