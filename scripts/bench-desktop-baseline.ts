#!/usr/bin/env node
/**
 * Reproducible desktop SPA performance baseline runner (PR 5).
 *
 * Boots `cabinetd` serving `dist/spa` against isolated synthetic fixtures,
 * drives real Chromium via Playwright, and writes raw JSON measurements + a
 * human-readable summary.
 *
 * Usage:
 *   npx tsx scripts/bench-desktop-baseline.mjs [--out path/to/output.json] [--quick]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

import { bootDesktopSpa } from "../test/support/desktop-spa-harness";
import {
  generateCsvContent,
  generateMarkdownDocument,
  populateManyPagesFixture,
  populateSearch131Fixture,
  writeRoomManifest,
  writeSyntheticBinaryAsset,
  writeSyntheticWikiGraph,
} from "../test/support/perf-fixtures";

const args = process.argv.slice(2);
const quick = args.includes("--quick");
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const SEED = 20261214;

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function summarize(values: number[]) {
  if (!values.length) return { count: 0, min: null, median: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: Math.round(sorted[0] * 100) / 100,
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function run() {
  const coldRuns = quick ? 2 : 5;
  const warmSamples = quick ? 10 : 30;
  const largePageCount = quick ? 1000 : 10_000;
  const largeCsvRows = quick ? 2000 : 50_000;
  const assetSizeMiB = quick ? 32 : 256;

  const meta = {
    recordedAt: new Date().toISOString(),
    commit: gitHead(),
    os: `${os.platform()} ${os.release()} (${os.arch()})`,
    cpus: os.cpus()[0]?.model ?? "unknown",
    totalMemGiB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    nodeVersion: process.version,
    mode: quick ? "quick" : "full",
    seed: SEED,
    config: { coldRuns, warmSamples, largePageCount, largeCsvRows, assetSizeMiB },
  };

  const browser = await chromium.launch({ headless: true });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const results: Record<string, any> = {};

  try {
    // 1. Cold launch (empty cabinet)
    const coldBootMs = [];
    const coldEditableMs = [];
    const coldJsBytes = [];
    const coldRssMiB = [];

    for (let i = 0; i < coldRuns; i++) {
      const inst = await bootDesktopSpa({
        files: {
          "home/.cabinet": "name: Home\n",
          "home/index.md": "---\ntitle: Home\n---\n\nHome overview.\n",
          "home/note.md": "---\ntitle: Note\n---\n\nReady to edit.\n",
        },
        disableWatcher: true,
      });
      const context = await browser.newContext();
      await context.addInitScript(() => {
        window.localStorage.setItem("cabinet.dataDirConfirmed", "1");
        window.localStorage.setItem("cabinet.tour-done", "1");
      });
      const page = await context.newPage();
      let jsBytes = 0;
      page.on("response", async (res) => {
        if (res.url().endsWith(".js") && res.ok()) {
          try {
            const buf = await res.body();
            jsBytes += buf.byteLength;
          } catch {
            // ignore cancelled
          }
        }
      });
      const t0 = performance.now();
      await page.goto(`${inst.appUrl}/room/home/note`, { waitUntil: "domcontentloaded" });
      await page.locator(".ProseMirror").first().waitFor({ state: "visible", timeout: 30_000 });
      const editableMs = performance.now() - t0;
      const rss = inst.rssBytes();

      coldBootMs.push(inst.bootMs);
      coldEditableMs.push(editableMs);
      coldJsBytes.push(jsBytes);
      if (rss !== null) coldRssMiB.push(Math.round((rss / 1024 ** 2) * 100) / 100);

      await context.close();
      await inst.close();
    }

    results.coldLaunchEmpty = {
      cabinetdBootMs: summarize(coldBootMs),
      pageToEditableMs: summarize(coldEditableMs),
      initialJsBytes: summarize(coldJsBytes),
      cabinetdRssMiB: summarize(coldRssMiB),
      raw: { coldBootMs, coldEditableMs, coldJsBytes, coldRssMiB },
    };

    // 2. Markdown typing & save latency (10 KB & 500 KB)
    {
      const md10k = generateMarkdownDocument(10 * 1024, SEED);
      const md500k = generateMarkdownDocument(500 * 1024, SEED + 1);
      const inst = await bootDesktopSpa({
        files: {
          "bench/.cabinet": "name: Bench\n",
          "bench/doc-10k.md": md10k,
          "bench/doc-500k.md": md500k,
        },
        disableWatcher: true,
      });
      const context = await browser.newContext();
      await context.addInitScript(() => {
        window.localStorage.setItem("cabinet.dataDirConfirmed", "1");
        window.localStorage.setItem("cabinet.tour-done", "1");
      });
      const page = await context.newPage();

      const measureTyping = async (relUrl: string) => {
        await page.goto(`${inst.appUrl}${relUrl}`, { waitUntil: "domcontentloaded" });
        const editor = page.locator(".ProseMirror").first();
        await editor.waitFor({ state: "visible", timeout: 30_000 });
        await editor.click();
        await page.keyboard.press("End");
        const latencies: number[] = [];
        for (let i = 0; i < warmSamples; i++) {
          const t0 = performance.now();
          await page.keyboard.type("a");
          await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
          latencies.push(performance.now() - t0);
        }
        return { inputToPaintMs: summarize(latencies), raw: latencies };
      };

      const m10k = await measureTyping("/room/bench/doc-10k");
      const m500k = await measureTyping("/room/bench/doc-500k");
      results.markdownTyping = { doc10k: m10k, doc500k: m500k };

      await context.close();
      await inst.close();
    }

    // 3. Search 131-page scope + large page corpus
    {
      const inst = await bootDesktopSpa({
        prepareDataDir: async (dataDir) => {
          await populateSearch131Fixture(dataDir);
          await populateManyPagesFixture(dataDir, "corpus", largePageCount, SEED);
        },
        disableWatcher: true,
        readyTimeoutMs: 120_000,
      });

      const searchTimes = [];
      for (let i = 0; i < warmSamples; i++) {
        const t0 = performance.now();
        const res = await fetch(
          `${inst.appUrl}/api/search?q=needle&cabinet=work&scope=pages&limit=30`
        );
        const body = await res.json();
        searchTimes.push(performance.now() - t0);
        if (i === 0 && body.pages?.length !== 1) {
          throw new Error(`Expected 1 local search hit, got ${body.pages?.length}`);
        }
      }
      const searchRss = inst.rssBytes();
      results.search = {
        corpusPages: largePageCount + 131,
        bootWithIndexMs: inst.bootMs,
        apiSearchMs: summarize(searchTimes),
        cabinetdRssMiB: searchRss !== null ? Math.round((searchRss / 1024 ** 2) * 100) / 100 : null,
        raw: searchTimes,
      };
      await inst.close();
    }

    // 4. CSV render & mounted cell count (1k rows × 20 cols)
    {
      const csv1k = generateCsvContent(1000, 20, SEED);
      const inst = await bootDesktopSpa({
        files: {
          "csvroom/.cabinet": "name: CSV\n",
          "csvroom/table-1k.csv": csv1k,
        },
        disableWatcher: true,
      });
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await context.addInitScript(() => {
        window.localStorage.setItem("cabinet.dataDirConfirmed", "1");
        window.localStorage.setItem("cabinet.tour-done", "1");
      });
      const page = await context.newPage();
      const t0 = performance.now();
      await page.goto(`${inst.appUrl}/room/csvroom/table-1k.csv`, { waitUntil: "domcontentloaded" });
      await page.locator("tbody tr").first().waitFor({ state: "visible", timeout: 30_000 });
      const firstTableMs = performance.now() - t0;
      const mountedRows = await page.locator("tbody tr").count();
      const mountedCells = await page.locator("tbody td").count();

      // Measure typing into first cell
      await page.locator("tbody tr").first().locator("td").nth(1).locator("span").dblclick();
      const input = page.locator("tbody input").first();
      await input.waitFor({ state: "visible" });
      const csvInputLatencies: number[] = [];
      for (let i = 0; i < warmSamples; i++) {
        const k0 = performance.now();
        await page.keyboard.type("x");
        await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
        csvInputLatencies.push(performance.now() - k0);
      }

      results.csv1k = {
        firstTableMs: Math.round(firstTableMs * 100) / 100,
        mountedRows,
        mountedCells,
        inputToPaintMs: summarize(csvInputLatencies),
        raw: csvInputLatencies,
      };
      await context.close();
      await inst.close();
    }

    // 5. Large asset delivery & range seek RSS
    {
      const assetBytes = assetSizeMiB * 1024 * 1024;
      const inst = await bootDesktopSpa({
        prepareDataDir: async (dataDir) => {
          await writeRoomManifest(dataDir, "media", "Media");
          await writeSyntheticBinaryAsset(path.join(dataDir, "media", "blob.bin"), assetBytes);
          await writeSyntheticWikiGraph(dataDir, "media", 2000, SEED);
        },
        disableWatcher: true,
      });
      const rssBefore = inst.rssBytes();
      const t0 = performance.now();
      const rangeRes = await fetch(`${inst.appUrl}/api/assets/media/blob.bin`, {
        headers: { Range: "bytes=0-65535" },
      });
      const rangeBuf = await rangeRes.arrayBuffer();
      const rangeFirstByteMs = performance.now() - t0;
      const rssAfterRange = inst.rssBytes();

      // Parallel full downloads while probing /api/health
      const dlStart = performance.now();
      const healthLatencies: number[] = [];
      let downloading = true;
      const healthProbe = (async () => {
        while (downloading) {
          const h0 = performance.now();
          await fetch(`${inst.appUrl}/api/health`);
          healthLatencies.push(performance.now() - h0);
          await new Promise((r) => setTimeout(r, 25));
        }
      })();
      let peakRss = rssAfterRange ?? 0;
      const rssSampler = setInterval(() => {
        const cur = inst.rssBytes();
        if (cur !== null && cur > peakRss) peakRss = cur;
      }, 20);

      await Promise.all(
        Array.from({ length: 2 }, async () => {
          const r = await fetch(`${inst.appUrl}/api/assets/media/blob.bin`);
          if (!r.ok || !r.body) throw new Error(`Asset GET failed: ${r.status}`);
          const reader = r.body.getReader();
          let read = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            read += value.byteLength;
          }
          if (read !== assetBytes) {
            throw new Error(`Expected ${assetBytes} bytes, received ${read}`);
          }
        })
      );
      downloading = false;
      clearInterval(rssSampler);
      await healthProbe;
      const parallelDownloadMs = performance.now() - dlStart;

      results.assetDelivery = {
        assetSizeMiB,
        rangeStatus: rangeRes.status,
        rangeBytes: rangeBuf.byteLength,
        rangeFirstByteMs: Math.round(rangeFirstByteMs * 100) / 100,
        parallelDownloadMs: Math.round(parallelDownloadMs * 100) / 100,
        rssBeforeMiB: rssBefore ? Math.round((rssBefore / 1024 ** 2) * 100) / 100 : null,
        rssAfterRangeMiB: rssAfterRange ? Math.round((rssAfterRange / 1024 ** 2) * 100) / 100 : null,
        peakRssMiB: Math.round((peakRss / 1024 ** 2) * 100) / 100,
        healthDuringDownloadMs: summarize(healthLatencies),
      };
      await inst.close();
    }
  } finally {
    await browser.close();
  }

  const report = { meta, results };
  if (outPath) {
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`Wrote baseline report to ${outPath}`);
  }
  console.log(
    JSON.stringify(
      {
        meta,
        summary: {
          coldBootMs: results.coldLaunchEmpty.cabinetdBootMs,
          coldEditableMs: results.coldLaunchEmpty.pageToEditableMs,
          coldJsBytes: results.coldLaunchEmpty.initialJsBytes,
          coldRssMiB: results.coldLaunchEmpty.cabinetdRssMiB,
          markdown10kInputMs: results.markdownTyping.doc10k.inputToPaintMs,
          markdown500kInputMs: results.markdownTyping.doc500k.inputToPaintMs,
          searchApiMs: results.search.apiSearchMs,
          csv1k: {
            firstTableMs: results.csv1k.firstTableMs,
            mountedRows: results.csv1k.mountedRows,
            mountedCells: results.csv1k.mountedCells,
            inputToPaintMs: results.csv1k.inputToPaintMs,
          },
          assetDelivery: {
            assetSizeMiB: results.assetDelivery.assetSizeMiB,
            rangeFirstByteMs: results.assetDelivery.rangeFirstByteMs,
            rssBeforeMiB: results.assetDelivery.rssBeforeMiB,
            peakRssMiB: results.assetDelivery.peakRssMiB,
            healthDuringDownloadMs: results.assetDelivery.healthDuringDownloadMs,
          },
        },
      },
      null,
      2
    )
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
