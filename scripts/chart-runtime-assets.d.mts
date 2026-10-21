export const CHART_WORKER_EXTERNALS: readonly string[];
export function stageChartRuntimeAssets(
  projectRoot: string,
  standaloneDir: string,
  runtimePath?: string,
): Promise<void>;
