import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { GL_TYPES } from "../src/lib/charts/gallery-types";
import { createChartSpec } from "../src/lib/charts/templates";
import type { JobInfo } from "../src/lib/documents/types";
import blank from "../src/lib/documents/pdf-templates/blank.json";
import { bootCabinet } from "../test/support/harness";
import { analyzePng } from "./test-chart-catalog-feasibility";

async function main() {
  for (const key of ["CABINET_CHROMIUM_PATH", "CABINET_ALOHAJET_PATH"]) {
    assert.ok(process.env[key], `${key} must identify an installed local binary`);
  }
  const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-chart-gl-production-"));
  process.env.CABINET_USER_DATA = path.join(artifacts, "user-data");
  process.env.CABINET_TELEMETRY_DISABLED = "1";
  const token = crypto.randomBytes(32).toString("hex");
  process.env.CABINET_DAEMON_TOKEN = token;
  const mixed = [createChartSpec("bar"), createChartSpec("scatter3D")];
  const composition = JSON.stringify({
    ...blank,
    body: [
      { type: "chart", id: "chart-std", props: { height: 200 }, data: mixed[0] },
      { type: "chart", id: "chart-gl", props: { height: 240 }, data: { ...mixed[1], options: { palette: ["#ff0000"] } } },
    ],
  });
  const cabinet = await bootCabinet({ files: {
    "comp.pdf.source.json": composition,
    "probe.md": "---\ntitle: GL production probe\n---\n\n" + mixed.map((chart) => `\`\`\`echarts\n${JSON.stringify(chart)}\n\`\`\``).join("\n\n"),
  } });
  const results: unknown[] = [];
  async function request(route: string, body?: unknown) {
    const response = await fetch(`${cabinet.daemonUrl}/${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
    return response;
  }
  async function waitJob(id: string): Promise<JobInfo> {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const job = await (await request(`documents/jobs/${id}`)).json() as JobInfo;
      if (["done", "failed", "cancelled"].includes(job.status)) {
        assert.equal(job.status, "done", JSON.stringify(job.error));
        return job;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Chart job exceeded the probe deadline");
  }
  try {
    const opened = await (await request("browser/tabs", { url: "about:blank" })).json();
    const before = await (await request("browser/tabs")).json();
    const catalog = await (await request("documents/charts/catalog")).json();
    assert.equal(catalog.families.filter((family: { renderer: string }) => family.renderer === "webgl").length, 11);
    for (const type of GL_TYPES.filter((t) => !process.env.GL_ONLY || process.env.GL_ONLY.split(",").includes(t))) {
      console.log(`Rendering production ${type}`);
      const spec = createChartSpec(type);
      spec.options = { ...spec.options, palette: ["#ff0000"] };
      const started = await (await request("documents/charts/render", {
        documentPath: "probe.md", input: spec, format: "png", width: 640, height: 360,
      })).json();
      const job = await waitJob(started.jobId);
      const bytes = Buffer.from(await (await request(`documents/charts/artifacts/${job.result!.chartArtifactKey}`)).arrayBuffer());
      await fs.writeFile(path.join(artifacts, `${type}.png`), bytes);
      const pixels = analyzePng(bytes);
      assert.ok(pixels.nonBlank >= 8, `${type}: no plotted red data, only axes/background: ${JSON.stringify(pixels)}`);
      assert.ok(pixels.width * pixels.height <= 16_000_000);
      results.push({ type, ...pixels });
      assert.deepEqual(await (await request("browser/tabs")).json(), before, `${type}: capture changed user tabs or leaked owned targets`);
    }
    for (const format of ["html", "docx", "tex"] as const) {
      console.log(`Exporting mixed standard/GL ${format}`);
      const started = await (await request("documents/export-markdown", {
        documentPath: "probe.md", format, paperSize: "a4", orientation: "portrait",
        bundle: format === "tex", includeChartDataTables: true,
      })).json();
      const job = await waitJob(started.jobId);
      const bytes = Buffer.from(await (await request(`documents/exports/${job.result!.exportArtifactKey}`)).arrayBuffer());
      await fs.writeFile(path.join(artifacts, `mixed.${format === "tex" ? "zip" : format}`), bytes);
      if (format === "html") {
        assert.match(bytes.toString("utf8"), /data:image\/png;base64,/);
        assert.match(bytes.toString("utf8"), /CabinetGl/);
      } else assert.equal(bytes.subarray(0, 2).toString(), "PK");
    }
    console.log("Rendering PDF composition with a GL chart");
    const render = await (await request("documents/pdf-composition/render", {
      sourceVirtualPath: "comp.pdf.source.json", mode: "publish", actor: { kind: "agent", id: "gl-probe" },
    })).json();
    await waitJob(render.jobId);
    const pdf = await fs.readFile(path.join(cabinet.dataDir, "comp.pdf"));
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.ok(pdf.includes("/Image"), "composition PDF must embed the captured GL chart image");
    assert.ok(pdf.length > 20_000, "composition PDF is suspiciously small");
    await fs.writeFile(path.join(artifacts, "composition.pdf"), pdf);
    assert.deepEqual(await (await request("browser/tabs")).json(), before, "composition capture changed user tabs");
    results.push({ preservedTestTab: opened });
    await fs.writeFile(path.join(artifacts, "results.json"), JSON.stringify(results, null, 2));
    console.log(`Production GL and mixed exports passed. Artifacts: ${artifacts}`);
  } catch (error) {
    await fs.writeFile(path.join(artifacts, "logs.txt"), cabinet.logs());
    console.error(`GL production probe failed. Artifacts: ${artifacts}`);
    throw error;
  } finally {
    await cabinet.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
