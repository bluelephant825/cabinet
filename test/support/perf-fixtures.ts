/**
 * Deterministic synthetic fixture generators for desktop SPA regression tests
 * and performance baselines.
 */
import fs from "node:fs/promises";
import path from "node:path";

/** Simple deterministic PRNG (Mulberry32) so synthetic fixtures are 100% repeatable. */
export function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateMarkdownDocument(targetBytes: number, seed = 42): string {
  const rand = createPrng(seed);
  const words = [
    "cabinet", "knowledge", "index", "editor", "document", "draft", "search",
    "performance", "latency", "memory", "reliability", "room", "workflow",
    "markdown", "table", "chart", "reference", "summary", "metric", "baseline",
  ];
  const chunks: string[] = [
    "---\ntitle: Synthetic Benchmark Page\ntags:\n  - benchmark\n  - synthetic\n---\n\n# Synthetic Benchmark Page\n\n",
  ];
  let total = chunks[0].length;
  let section = 1;
  while (total < targetBytes) {
    const heading = `## Section ${section++}\n\n`;
    const sentences: string[] = [];
    for (let s = 0; s < 5; s++) {
      const line: string[] = [];
      for (let w = 0; w < 14; w++) {
        line.push(words[Math.floor(rand() * words.length)]);
      }
      sentences.push(`${line.join(" ")}.`);
    }
    const block = `${heading}${sentences.join(" ")}\n\n`;
    chunks.push(block);
    total += block.length;
  }
  return chunks.join("").slice(0, targetBytes);
}

export function generateCsvContent(rows: number, cols = 20, seed = 42): string {
  const rand = createPrng(seed);
  const headers = Array.from({ length: cols }, (_, c) => `col_${c + 1}`);
  const lines: string[] = [headers.join(",")];
  for (let r = 0; r < rows; r++) {
    const cells: string[] = [`row_${r + 1}`];
    for (let c = 1; c < cols; c++) {
      const val = Math.floor(rand() * 100_000);
      if (c === 2 && r % 10 === 0) {
        cells.push(`"item, ${r}-${val}"`);
      } else {
        cells.push(`v_${r}_${c}_${val}`);
      }
    }
    lines.push(cells.join(","));
  }
  return `${lines.join("\n")}\n`;
}

export async function writeRoomManifest(dataDir: string, room: string, name = room): Promise<void> {
  const roomDir = path.join(dataDir, room);
  await fs.mkdir(roomDir, { recursive: true });
  await fs.writeFile(
    path.join(roomDir, ".cabinet"),
    `name: ${name}\ndescription: Synthetic room ${name}\n`,
    "utf8"
  );
  await fs.writeFile(
    path.join(roomDir, "index.md"),
    `---\ntitle: ${name}\n---\n\n# ${name}\n\nSynthetic room home.\n`,
    "utf8"
  );
}

/**
 * Populates the 131-page room-search scope regression fixture:
 * 130 higher-ranked `other/` title matches + 1 `work/local.md` body match.
 */
export async function populateSearch131Fixture(dataDir: string): Promise<void> {
  await writeRoomManifest(dataDir, "other", "Other Room");
  await writeRoomManifest(dataDir, "work", "Work Room");
  const writes: Promise<void>[] = [];
  for (let i = 0; i < 130; i++) {
    writes.push(
      fs.writeFile(
        path.join(dataDir, "other", `doc-${String(i).padStart(3, "0")}.md`),
        `---\ntitle: needle\n---\n\n# needle ${i}\n\nneedle 100%\n`,
        "utf8"
      )
    );
  }
  writes.push(
    fs.writeFile(
      path.join(dataDir, "work", "local.md"),
      "---\ntitle: Local note\n---\n\n# Local note\n\nThis body contains the scoped needle 100%.\n",
      "utf8"
    )
  );
  await Promise.all(writes);
}

/**
 * Populates N synthetic Markdown pages in a room across balanced subdirectories
 * (e.g., 10,000 pages across 100 folders × 100 pages).
 */
export async function populateManyPagesFixture(
  dataDir: string,
  room: string,
  pageCount: number,
  seed = 101
): Promise<void> {
  await writeRoomManifest(dataDir, room, room);
  const rand = createPrng(seed);
  const buckets = Math.max(1, Math.min(100, Math.ceil(Math.sqrt(pageCount))));
  for (let b = 0; b < buckets; b++) {
    await fs.mkdir(path.join(dataDir, room, `folder-${String(b).padStart(3, "0")}`), {
      recursive: true,
    });
  }
  const batchSize = 250;
  for (let start = 0; start < pageCount; start += batchSize) {
    const end = Math.min(pageCount, start + batchSize);
    const batch: Promise<void>[] = [];
    for (let i = start; i < end; i++) {
      const bucket = `folder-${String(i % buckets).padStart(3, "0")}`;
      const topic = Math.floor(rand() * 1000);
      batch.push(
        fs.writeFile(
          path.join(dataDir, room, bucket, `page-${String(i).padStart(5, "0")}.md`),
          `---\ntitle: Page ${i}\n---\n\n# Page ${i}\n\nSynthetic note topic-${topic} index-${i}.\n`,
          "utf8"
        )
      );
    }
    await Promise.all(batch);
  }
}

/**
 * Creates a deterministic binary asset of exact `sizeBytes` using chunked writes
 * so range-streaming and RSS tests can measure 32 MiB / 256 MiB files without
 * allocating the full file in Node memory.
 */
export async function writeSyntheticBinaryAsset(
  destPath: string,
  sizeBytes: number
): Promise<void> {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const fh = await fs.open(destPath, "w");
  try {
    const chunkSize = 1024 * 1024;
    const chunk = Buffer.alloc(chunkSize);
    for (let i = 0; i < chunkSize; i++) {
      chunk[i] = (i * 31 + 7) & 0xff;
    }
    let remaining = sizeBytes;
    while (remaining > 0) {
      const toWrite = Math.min(remaining, chunkSize);
      await fh.write(chunk, 0, toWrite);
      remaining -= toWrite;
    }
  } finally {
    await fh.close();
  }
}

/**
 * Generates a synthetic `wiki/graph.json` with `nodeCount` nodes and ~2x edges.
 */
export async function writeSyntheticWikiGraph(
  dataDir: string,
  room: string,
  nodeCount: number,
  seed = 77
): Promise<void> {
  const rand = createPrng(seed);
  const wikiDir = path.join(dataDir, room, "wiki");
  await fs.mkdir(wikiDir, { recursive: true });
  const nodes = Array.from({ length: nodeCount }, (_, i) => ({
    id: `node-${i}`,
    label: `Concept ${i}`,
    type: i % 3 === 0 ? "entity" : i % 3 === 1 ? "page" : "claim",
    path: `${room}/page-${i % 100}.md`,
    community: i % 20,
    degree: 2,
  }));
  const edges = Array.from({ length: Math.max(0, nodeCount * 2) }, (_, i) => ({
    id: `edge-${i}`,
    source: `node-${i % nodeCount}`,
    target: `node-${Math.floor(rand() * nodeCount)}`,
    relation: "relates_to",
    weight: 1,
  }));
  await fs.writeFile(
    path.join(wikiDir, "graph.json"),
    JSON.stringify({ schemaVersion: 1, nodes, edges }),
    "utf8"
  );
}
