import { test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import {
  buildMarkdownBundle,
  copyAsHtml,
  embedMarkdownImages,
  findMarkdownImageReferences,
  markdownBundleFilename,
  resolveMarkdownImageUrl,
} from "./page-export";
import type { ChartInput } from "../charts/types";

test("finds inline Markdown and HTML image sources", () => {
  const content = [
    "![Chart](./chart.png)",
    "![Photo](<photo with spaces.jpg> \"Title\")",
    '<img alt="Logo" src="./logo.svg">',
  ].join("\n");
  assert.deepEqual(
    findMarkdownImageReferences(content).map((item) => item.source),
    ["./chart.png", "photo with spaces.jpg", "./logo.svg"]
  );
});

test("resolves Cabinet-local images from the page asset base", () => {
  assert.equal(
    resolveMarkdownImageUrl("./chart one.png", "reports/quarterly", "http://cabinet.test"),
    "http://cabinet.test/api/assets/reports/quarterly/chart%20one.png"
  );
  assert.equal(
    resolveMarkdownImageUrl("image.png", "reports", "http://cabinet.test"),
    "http://cabinet.test/api/assets/reports/image.png"
  );
  assert.equal(
    resolveMarkdownImageUrl(
      "./double-resource-challenge-logo-650.gif",
      "Eureka/Articles",
      "http://cabinet.test"
    ),
    "http://cabinet.test/api/assets/Eureka/Articles/double-resource-challenge-logo-650.gif"
  );
  assert.equal(
    resolveMarkdownImageUrl("../shared/logo.svg", "reports/quarterly", "http://cabinet.test"),
    "http://cabinet.test/api/assets/reports/shared/logo.svg"
  );
  assert.equal(resolveMarkdownImageUrl("https://example.com/image.png", "reports"), null);
  assert.equal(resolveMarkdownImageUrl("data:image/png;base64,abc", "reports"), null);
});

test("embeds local images while preserving remote and failed references", async () => {
  const content = [
    "![Local](./local.png)",
    "![Again](./local.png)",
    "![Missing](./missing.png)",
    "![Remote](https://example.com/remote.png)",
  ].join("\n");
  const requests: string[] = [];
  const result = await embedMarkdownImages(content, "page", async (url) => {
    requests.push(url);
    if (url.endsWith("missing.png")) throw new Error("missing");
    return new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  });

  assert.equal(requests.filter((url) => url.endsWith("local.png")).length, 1);
  assert.equal(result.failedImages, 1);
  assert.equal((result.content.match(/data:image\/png;base64,AQID/g) || []).length, 2);
  assert.match(result.content, /!\[Missing\]\(\.\/missing\.png\)/);
  assert.match(result.content, /https:\/\/example\.com\/remote\.png/);
});

test("names Markdown bundles without an extra suffix", () => {
  assert.equal(markdownBundleFilename("72%"), "72%.zip");
  assert.equal(markdownBundleFilename("Project / Notes"), "Project _ Notes.zip");
});

test("builds a portable Markdown ZIP with deduplicated image assets", async () => {
  const content = [
    "![First](./photo.png)",
    "![Duplicate](./photo.png)",
    '<img src="diagram.svg">',
  ].join("\n");
  const result = await buildMarkdownBundle(
    content,
    "Project / Notes",
    "docs/page",
    async (url) =>
      new Blob(
        [url.endsWith("photo.png") ? new Uint8Array([1, 2]) : new Uint8Array([3, 4])],
        { type: url.endsWith("photo.png") ? "image/png" : "image/svg+xml" }
      )
  );
  const zip = await JSZip.loadAsync(await result.blob.arrayBuffer());
  const markdown = await zip.file("Project _ Notes.md")!.async("string");
  const assetPaths = Object.keys(zip.files).filter((path) => !path.endsWith("/") && path !== "Project _ Notes.md");

  assert.equal(result.failedImages, 0);
  assert.deepEqual(assetPaths.sort(), ["assets/01-photo.png", "assets/02-diagram.svg"]);
  assert.equal((markdown.match(/\.\/assets\/01-photo\.png/g) || []).length, 2);
  assert.match(markdown, /src="\.\/assets\/02-diagram\.svg"/);
  assert.deepEqual(
    [...(await zip.file("assets/01-photo.png")!.async("uint8array"))],
    [1, 2]
  );
});

// ── copyAsHtml chart figures ───────────────────────────────────────────────

const CLIP_CHART: ChartInput = {
  version: 1,
  type: "bar",
  title: "T",
  caption: "Clip caption",
  altText: "Clip alt",
  description: "Clip description",
  data: { categories: ["A", "B"], series: [{ name: "s", values: [1, null] }] },
};

const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const CLIP_KEY = "c".repeat(64);
const BUNDLE_KEY = "b".repeat(32);
const BUNDLE_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
const CLIP_SNAPSHOT = {
  version: 1,
  sources: [],
  id: "e".repeat(64),
  createdAt: "2026-01-01T00:00:00.000Z",
  engine: { id: "echarts", version: "6.1.0" },
  converterVersion: 1,
};

interface ClipCall {
  url: string;
  body?: Record<string, unknown>;
}

interface ClipEnv {
  calls: ClipCall[];
  clipboard(): string;
  restore(): void;
}

function withChartFetch(): ClipEnv {
  const calls: ClipCall[] = [];
  let captured = "";
  const savedFetch = globalThis.fetch;
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  globalThis.fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ url: u, body });
    if (u === "/api/documents/charts/resolve-batch") {
      const inputs = (body?.inputs as ChartInput[]) ?? [];
      return Response.json({
        snapshots: inputs.map((input) => ({
          ...CLIP_SNAPSHOT,
          input,
          chart: {
            version: 1,
            type: "bar",
            title: "T",
            caption: "Clip caption",
            altText: "Clip alt",
            description: "Clip description",
            data: { categories: ["A", "B"], series: [{ name: "s", values: [1, null] }] },
          },
        })),
      });
    }
    if (u === "/api/documents/charts/render") {
      return Response.json({ jobId: "clip-job" });
    }
    if (u === "/api/documents/jobs/clip-job") {
      return Response.json({
        jobId: "clip-job",
        kind: "chart-render",
        status: "done",
        result: { chartArtifactKey: CLIP_KEY, snapshotId: "e".repeat(64) },
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }
    if (u === `/api/documents/charts/artifacts/${CLIP_KEY}`) {
      return new Response(SVG_BYTES, { headers: { "content-type": "image/svg+xml" } });
    }
    if (u === "/api/documents/export-markdown") {
      return Response.json({ jobId: "bundle-job" });
    }
    if (u === "/api/documents/jobs/bundle-job") {
      return Response.json({
        jobId: "bundle-job",
        kind: "document-export",
        status: "done",
        result: { exportArtifactKey: BUNDLE_KEY },
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }
    if (u === `/api/documents/exports/${BUNDLE_KEY}`) {
      return new Response(BUNDLE_BYTES, { headers: { "content-type": "application/zip" } });
    }
    return Response.json({ error: "not found", code: "not-found" }, { status: 404 });
  };
  Object.defineProperty(globalThis, "navigator", {
    value: {
      clipboard: {
        writeText: async (text: string) => {
          captured = text;
        },
      },
    },
    configurable: true,
  });
  return {
    calls,
    clipboard: () => captured,
    restore() {
      globalThis.fetch = savedFetch;
      if (savedNavigator) Object.defineProperty(globalThis, "navigator", savedNavigator);
      else delete (globalThis as Record<string, unknown>).navigator;
    },
  };
}

test("copyAsHtml batch-resolves charts and renders the captured snapshot", async () => {
  const env = withChartFetch();
  try {
    await copyAsHtml(
      ["```echarts", JSON.stringify({ version: 1, src: "saved.chart.json" }), "```"].join("\n"),
      "reports/page.md",
    );
    const html = env.clipboard();
    const batches = env.calls.filter((c) => c.url === "/api/documents/charts/resolve-batch");
    assert.equal(batches.length, 1, "one batch resolve");
    const renders = env.calls.filter((c) => c.url === "/api/documents/charts/render");
    assert.equal(renders.length, 1);
    const renderInput = renders[0].body?.input as Record<string, unknown>;
    assert.equal(renderInput.data !== undefined, true, "render must use the resolved chart");
    assert.equal("src" in renderInput, false);
    assert.equal("dataSource" in renderInput, false);
    assert.match(html, /src="data:image\/svg\+xml;base64,/);
    assert.match(html, /<figcaption>Clip caption<\/figcaption>/);
    assert.match(html, /alt="Clip alt"/);
    assert.match(html, /cabinet-chart-desc-0">Clip description</);
    assert.doesNotMatch(html, /<table/, "tables are opt-in");
  } finally {
    env.restore();
  }
});

test("copyAsHtml includeChartDataTables emits escaped table rows", async () => {
  const env = withChartFetch();
  try {
    await copyAsHtml(
      ["```echarts", JSON.stringify(CLIP_CHART), "```"].join("\n"),
      "reports/page.md",
      { includeChartDataTables: true },
    );
    const html = env.clipboard();
    assert.match(html, /<table class="cabinet-chart-data">/);
    assert.match(html, /<th scope="col">category<\/th>/);
    assert.match(html, /<th scope="col">s<\/th>/);
    assert.match(html, /<td><\/td>/, "null stays an empty cell");
  } finally {
    env.restore();
  }
});

test("copyAsHtml keeps blockquote nesting for replaced chart blocks", async () => {
  const env = withChartFetch();
  try {
    await copyAsHtml(
      ["> quote", "> ```echarts", "> " + JSON.stringify(CLIP_CHART), "> ```"].join("\n"),
      "reports/page.md",
    );
    const html = env.clipboard();
    const quote = html.indexOf("<blockquote>");
    const fig = html.indexOf('data-chart-index="0"');
    assert.ok(quote >= 0 && fig > quote, "chart figure must remain inside the blockquote");
    assert.ok(html.indexOf("</blockquote>", fig) > fig);
  } finally {
    env.restore();
  }
});

test("copyAsHtml on chart-free content never calls the chart APIs", async () => {
  const env = withChartFetch();
  try {
    await copyAsHtml("# Plain\n\nno charts here", "reports/page.md");
    const html = env.clipboard();
    assert.ok(html.includes("<h1"), "normal html conversion still works");
    assert.equal(env.calls.length, 0, "no chart fetches for plain content");
  } finally {
    env.restore();
  }
});

// ── server-side portable bundle ─────────────────────────────────────────────

test("buildMarkdownBundle routes chart documents through the server export", async () => {
  const env = withChartFetch();
  try {
    const content = ["# P", "", "```echarts", JSON.stringify(CLIP_CHART), "```"].join("\n");
    let imageCalls = 0;
    const result = await buildMarkdownBundle(
      content,
      "Title",
      "reports",
      async () => {
        imageCalls += 1;
        return new Blob([new Uint8Array([9])], { type: "image/png" });
      },
      { documentPath: "reports/page.md" },
    );
    const start = env.calls.find((c) => c.url === "/api/documents/export-markdown");
    assert.ok(start, "server export endpoint must be used");
    assert.equal(start.body?.format, "markdown");
    assert.equal(start.body?.documentPath, "reports/page.md");
    assert.equal(start.body?.content, content);
    assert.equal(start.body?.sourceMode, "references");
    assert.ok(env.calls.some((c) => c.url === "/api/documents/jobs/bundle-job"));
    assert.ok(env.calls.some((c) => c.url === `/api/documents/exports/${BUNDLE_KEY}`));
    assert.equal(imageCalls, 0, "the custom image fetcher must not run for chart bundles");
    assert.equal(result.failedImages, 0);
    assert.deepEqual([...new Uint8Array(await result.blob.arrayBuffer())], [...BUNDLE_BYTES]);
  } finally {
    env.restore();
  }
});

test("buildMarkdownBundle refuses chart documents without a saved path", async () => {
  const content = ["# P", "", "```echarts", JSON.stringify(CLIP_CHART), "```"].join("\n");
  await assert.rejects(
    buildMarkdownBundle(content, "Title", "reports"),
    /document path/i,
  );
});
