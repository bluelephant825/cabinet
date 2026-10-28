import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DocumentError } from "@/lib/documents/errors";
import { docResourceDir } from "../resource-paths";

export async function chartRuntimeSource(kind: "gl" | "svg"): Promise<string> {
  const name = kind === "gl" ? "chart-gl-runtime.js" : "chart-runtime.js";
  const candidates = [
    path.join(docResourceDir("charts"), name),
    fileURLToPath(new URL(`../../../dist/${name}`, import.meta.url)),
  ];
  for (const candidate of candidates) {
    try { return await fs.readFile(candidate, "utf8"); } catch { /* try the staged location */ }
  }
  throw new DocumentError("degraded", "The chart runtime is not staged; rebuild Cabinet's document tools");
}
