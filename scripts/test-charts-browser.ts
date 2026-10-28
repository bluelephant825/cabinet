import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { CHART_TYPES } from "../src/lib/charts/catalog";
import { isGlType } from "../src/lib/charts/gallery-types";

const GL_COUNT = CHART_TYPES.filter((type) => isGlType(type)).length;
const SVG_COUNT = CHART_TYPES.length - GL_COUNT;
import { createChartSpec } from "../src/lib/charts/templates";
import { bootCabinet } from "../test/support/harness";

async function main() {
  if (
    !process.env.CABINET_CHROMIUM_PATH ||
    !process.env.CABINET_ALOHAJET_PATH
  ) {
    throw new Error(
      "Set CABINET_CHROMIUM_PATH and CABINET_ALOHAJET_PATH to installed local binaries",
    );
  }
  const artifacts = await fs.mkdtemp(
    path.join(os.tmpdir(), "cabinet-chart-browser-"),
  );
  process.env.CABINET_USER_DATA = path.join(artifacts, "user-data");
  process.env.CABINET_TELEMETRY_DISABLED = "1";
  process.env.CABINET_DAEMON_TOKEN = crypto.randomBytes(32).toString("hex");
  const token = process.env.CABINET_DAEMON_TOKEN;
  const specs = CHART_TYPES.map((type) => createChartSpec(type));
  const markdown =
    "---\ntitle: Chart Browser Smoke\n---\n\n# Chart Browser Smoke\n\n" +
    specs
      .map((spec) => `\`\`\`echarts\n${JSON.stringify(spec)}\n\`\`\``)
      .join("\n\n");
  const cabinet = await bootCabinet({
    files: {
      "charts.md": markdown,
      "chart-mdx.mdx": `---\ntitle: Chart MDX Smoke\n---\n\n<Chart spec={${JSON.stringify(specs[0])}} height={280} />\n`,
    },
  });
  const tabs: string[] = [];
  let offline: http.Server | undefined;

  async function daemon(route: string, body?: unknown) {
    const res = await fetch(`${cabinet.daemonUrl}/browser/${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`${route}: ${res.status} ${await res.text()}`);
    return res;
  }
  async function evaluate(tab: string, expression: string): Promise<unknown> {
    return (
      (await (await daemon(`tabs/${tab}/evaluate`, { expression })).json()) as {
        result: unknown;
      }
    ).result;
  }
  async function waitFor(
    tab: string,
    expression: string,
    label: string,
    timeoutMs = 40_000,
  ) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evaluate(tab, expression)) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const state = await evaluate(tab, "JSON.stringify(Array.from(document.querySelectorAll('[data-cabinet-chart-source]')).slice(9).map(h=>(h.textContent||'').slice(0,120)).concat(Array.from(document.querySelectorAll('.cabinet-chart')).map(n=>[n.getAttribute('data-chart-type'),!!n.querySelector('svg'),!!n.querySelector('canvas'),(n.textContent||'').slice(0,60)])))").catch(() => "unavailable");
    throw new Error(`Timed out waiting for ${label}: ${state}`);
  }
  async function open(url: string) {
    const result = await (await daemon("tabs", { url })).json() as {
      tab: { id: string };
    };
    tabs.push(result.tab.id);
    return result.tab.id;
  }
  async function selectFile(tab: string, title: string) {
    await waitFor(
      tab,
      `Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()===${JSON.stringify(title)})`,
      `${title} sidebar item`,
    );
    await evaluate(
      tab,
      `Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===${JSON.stringify(title)}).click()`,
    );
  }
  async function screenshot(tab: string, name: string) {
    const bytes = await (await daemon(`tabs/${tab}/screenshot`)).arrayBuffer();
    await fs.writeFile(path.join(artifacts, name), new Uint8Array(bytes));
  }
  async function api(route: string, body?: unknown, method = "POST") {
    const response = await fetch(`${cabinet.appUrl}/api/documents/${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok)
      throw new Error(`${route}: ${response.status} ${await response.text()}`);
    return response;
  }

  try {
    const uploaded = await fetch(`${cabinet.appUrl}/api/system/create-file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "docx", name: "chart-native" }),
    });
    assert.ok(uploaded.ok, await uploaded.text());
    await daemon("automation/settings", { enabled: true });
    await daemon("automation/context", {
      runId: "chart-smoke",
      agentSlug: "chart-smoke",
    });
    const tab = await open(cabinet.appUrl);
    await waitFor(
      tab,
      `location.origin===${JSON.stringify(cabinet.appUrl)}&&document.readyState==='complete'`,
      "initial page",
    );
    await evaluate(
      tab,
      `localStorage.setItem('cabinet.dataDirConfirmed','silent');localStorage.setItem('cabinet.wizard-done','1');localStorage.setItem('cabinet.tour-done','1');location.href=${JSON.stringify(`${cabinet.appUrl}/room`)};true`,
    );
    await selectFile(tab, "Chart Browser Smoke");
    await waitFor(
      tab,
      `document.querySelectorAll('[data-cabinet-chart-source] .cabinet-chart svg').length===${SVG_COUNT}&&document.querySelectorAll('[data-cabinet-chart-source] .cabinet-chart canvas').length>=${GL_COUNT}`,
      "all chart families",
    );
    assert.deepEqual(
      await evaluate(
        tab,
        "Array.from(document.querySelectorAll('[data-cabinet-chart-source] .cabinet-chart')).map(n=>n.getAttribute('data-chart-type')).sort()",
      ),
      [...CHART_TYPES].sort(),
    );
    await screenshot(tab, "charts-light.png");
    const initialWidth = (await evaluate(
      tab,
      "document.querySelector('.cabinet-chart svg').getBoundingClientRect().width",
    )) as number;
    await evaluate(
      tab,
      "window.__chartFigure=document.querySelector('.cabinet-chart');window.__chartFigure.style.width='300px';true",
    );
    await waitFor(
      tab,
      "document.querySelector('.cabinet-chart svg').getBoundingClientRect().width<=301",
      "chart resize",
    );
    await evaluate(tab, "window.__chartFigure.style.width='';true");
    await waitFor(
      tab,
      `document.querySelector('.cabinet-chart svg').getBoundingClientRect().width>=${Math.floor(initialWidth) - 2}`,
      "restored chart width",
    );
    await evaluate(
      tab,
      "localStorage.setItem('cabinet-theme','black');localStorage.setItem('theme','dark');location.reload();true",
    );
    await selectFile(tab, "Chart Browser Smoke");
    await waitFor(
      tab,
      `document.documentElement.classList.contains('dark')&&document.querySelectorAll('.cabinet-chart svg').length===${SVG_COUNT}&&Array.from(document.querySelectorAll('.cabinet-chart svg text')).some(t=>getComputedStyle(t).fill==='rgb(229, 231, 235)')`,
      "dark charts",
    );
    await screenshot(tab, "charts-dark.png");
    await selectFile(tab, "Chart MDX Smoke");
    await waitFor(
      tab,
      "document.querySelector('.chart-mdx-block .cabinet-chart svg')!==null",
      "MDX chart",
    );

    await selectFile(tab, "chart-native");
    const frame =
      "document.querySelector('iframe[title=\"Document editor\"]')?.contentDocument";
    await waitFor(
      tab,
      `Boolean(${frame}?.querySelector('[data-testid=\"docx-tb-chart\"]'))`,
      "native DOCX toolbar",
    );
    await evaluate(
      tab,
      `${frame}.querySelector('[data-testid="docx-tb-chart"]').click();true`,
    );
    await waitFor(
      tab,
      `Boolean(${frame}?.querySelector('[data-testid=\"docx-tb-chart-dialog\"]'))`,
      "native chart dialog",
    );
    await evaluate(
      tab,
      `(()=>{const w=${frame}.defaultView;w.__chartSmokeAlerts=[];w.alert=(message)=>w.__chartSmokeAlerts.push(String(message));return true})()`,
    );
    await evaluate(
      tab,
      `(()=>{const d=${frame};const dialog=d.querySelector('[data-testid="docx-tb-chart-dialog"]');for(const [label,value]of[['Title','Browser Inserted Chart'],['Caption','Browser chart caption']]){const row=Array.from(dialog.querySelectorAll('label')).find(l=>l.textContent.trim()===label);const input=row?.querySelector('input');if(!input)throw Error('Missing '+label);Object.getOwnPropertyDescriptor(d.defaultView.HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new d.defaultView.Event('input',{bubbles:true}));}dialog.querySelector('[data-testid="docx-tb-chart-table-option"] input').click();return true})()`,
    );
    await evaluate(
      tab,
      `Array.from(${frame}.querySelector('[data-testid="docx-tb-chart-dialog"]').querySelectorAll('button')).find(b=>b.textContent.trim()==='Apply').click();true`,
    );
    await waitFor(
      tab,
      `(${frame}?.defaultView.__chartSmokeAlerts.length>0)||(!${frame}?.querySelector('[data-testid=\"docx-tb-chart-dialog\"]')&&Array.from(${frame}?.querySelectorAll('.ProseMirror img')??[]).some(img=>img.complete&&img.naturalWidth>0))`,
      "native chart insertion",
    );
    const alerts = await evaluate(tab, `${frame}.defaultView.__chartSmokeAlerts`);
    assert.deepEqual(alerts, [], `Native chart insertion failed: ${JSON.stringify(alerts)}`);
    await evaluate(
      tab,
      `${frame}.querySelector('[data-testid="docx-tb-save"]').click();true`,
    );
    const deadline = Date.now() + 30_000;
    let saved = false;
    while (Date.now() < deadline) {
      const result = (await (
        await api("inspect", { virtualPath: "chart-native.docx" })
      ).json()) as {
        images: number;
        tables: number;
        paragraphs: { text: string }[];
      };
      if (
        result.images > 0 &&
        result.tables > 0 &&
        result.paragraphs.some((p) => p.text.includes("Browser chart caption"))
      ) {
        saved = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    assert.ok(saved, "native chart image/caption/table must persist");
    await evaluate(tab, `${frame}.querySelector('.ProseMirror img').scrollIntoView({block:'center'});true`);
    await screenshot(tab, "native-docx-chart.png");

    const started = (await (
      await api("export-markdown", {
        documentPath: "charts.md",
        format: "html",
        paperSize: "a4",
        orientation: "portrait",
        includeChartDataTables: true,
      })
    ).json()) as { jobId: string };
    let key: string | undefined;
    for (let i = 0; i < 240; i++) {
      const job = (await (
        await api(`jobs/${started.jobId}`, undefined, "GET")
      ).json()) as {
        status: string;
        result?: { exportArtifactKey?: string };
        error?: unknown;
      };
      if (job.status === "done") {
        key = job.result?.exportArtifactKey;
        break;
      }
      if (job.status === "failed") throw new Error(JSON.stringify(job.error));
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(key, "HTML export must finish");
    const html = await (await api(`exports/${key}`, undefined, "GET")).text();
    offline = http.createServer((_req, res) =>
      res.writeHead(200, { "content-type": "text/html" }).end(html),
    );
    await new Promise<void>((resolve) =>
      offline!.listen(0, "127.0.0.1", resolve),
    );
    const address = offline.address() as { port: number };
    const offlineTab = await open(`http://127.0.0.1:${address.port}`);
    await waitFor(
      offlineTab,
      `document.querySelectorAll('.cabinet-chart-hydrated svg').length===${SVG_COUNT}`,
      "offline HTML hydration",
    );
    await waitFor(
      offlineTab,
      `document.querySelectorAll('.cabinet-chart:not(.cabinet-chart-hydrated)').length===0`,
      "offline GL hydration",
    );
    await evaluate(
      offlineTab,
      "window.dispatchEvent(new Event('beforeprint'));true",
    );
    assert.equal(
      await evaluate(
        offlineTab,
        "document.querySelectorAll('.cabinet-chart-hydrated').length",
      ),
      0,
    );
    await evaluate(
      offlineTab,
      "window.dispatchEvent(new Event('afterprint'));true",
    );
    assert.deepEqual(
      await evaluate(
        offlineTab,
        "Array.from(document.querySelectorAll('.cabinet-chart:not(.cabinet-chart-hydrated)')).map(n=>n.getAttribute('data-chart-index')+':'+(n.getAttribute('data-chart-gl-error')||''))",
      ),
      [],
    );
    const aloha = (await (
      await daemon("automation/call", {
        runId: "chart-smoke",
        name: "browser_read",
        arguments: { tabId: offlineTab },
      })
    ).json()) as { isError?: boolean };
    assert.notEqual(aloha.isError, true);
    await screenshot(offlineTab, "offline-html.png");
    await fs.writeFile(
      path.join(artifacts, "result.json"),
      JSON.stringify(
        {
          passed: true,
          chartFamilies: CHART_TYPES,
          checks: [
            "production Markdown/MDX lazy charts",
            "responsive resize",
            "dark theme",
            "native DOCX insert and save",
            "offline HTML hydration and print fallback",
            "AlohaJet private-bridge read",
          ],
        },
        null,
        2,
      ),
    );
    console.log(`Chart browser checks passed. Artifacts: ${artifacts}`);
  } catch (error) {
    for (const [index, tab] of tabs.entries()) {
      await screenshot(tab, `failure-${index}.png`).catch(() => {});
    }
    console.error(
      `Chart browser check failed. Artifacts: ${artifacts}\n${cabinet.logs().slice(-2500)}`,
    );
    throw error;
  } finally {
    await daemon("automation/release", { runId: "chart-smoke" }).catch(
      () => {},
    );
    for (const tab of tabs)
      await daemon(`tabs/${tab}/close`, {}).catch(() => {});
    await daemon("shutdown", {}).catch(() => {});
    if (offline)
      await new Promise<void>((resolve) => offline!.close(() => resolve()));
    await cabinet.close();
    await fs.rm(path.join(artifacts, "user-data"), {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
