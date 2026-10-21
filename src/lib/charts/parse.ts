import { validateChart } from "./schema";
import type { ChartInput, ChartValidation, ResolvedChart } from "./types";

export function parseChartSource(source: string): ChartValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    return {
      ok: false,
      errors: [{
        path: "",
        code: "json",
        message: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      }],
    };
  }
  return validateChart(parsed);
}

export function resolvedInlineChart(input: ChartInput): ResolvedChart | null {
  const result = validateChart(input);
  if (!result.ok || !("data" in result.value) || result.value.data === undefined) return null;
  return result.value as unknown as ResolvedChart;
}
