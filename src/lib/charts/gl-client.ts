import type { glRuntime } from "./gl-runtime";

let loading: Promise<typeof glRuntime> | null = null;

export function loadGlRuntime(): Promise<typeof glRuntime> {
  if (window.CabinetGl) return Promise.resolve(window.CabinetGl);
  loading ??= new Promise<typeof glRuntime>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/api/documents/charts/runtime/gl";
    script.onload = () => window.CabinetGl ? resolve(window.CabinetGl) : reject(new Error("Chart GL runtime did not initialize"));
    script.onerror = () => reject(new Error("Chart GL runtime is unavailable"));
    document.head.append(script);
  }).catch((error) => { loading = null; throw error; });
  return loading;
}
