import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import JSZip from "jszip";
import { buildPath, parsePath } from "../src/lib/navigation/route-scheme";
import { siblingNotesPath } from "../src/lib/library/server-store";
import { convertArticleToEpubBlob } from "../src/lib/library/rss-to-epub";
import { SourceNormalizationService } from "../src/lib/llm-wiki/normalizers";
import {
  cfiContains,
  cfiRangesConnect,
  cfiRangesOverlap,
  findMergeTargets,
  unionCfis,
} from "../src/vendor/ebook-reader/foliate/selection-anchor";
import { splitIntoSpeechSentences } from "../src/vendor/ebook-reader/foliate/tts";

describe("Library clean-path routing", () => {
  it("builds and parses room library, shelves, and workbench routes", () => {
    const base = buildPath({ type: "library", cabinetPath: "research" }, null);
    assert.equal(base, "/room/research/-/library");
    assert.deepEqual(parsePath(base), {
      kind: "library",
      cabinetPath: "research",
      libraryTab: undefined,
    });

    const shelves = buildPath(
      { type: "library", cabinetPath: "research", libraryTab: "shelves" },
      null
    );
    assert.equal(shelves, "/room/research/-/library/shelves");
    assert.deepEqual(parsePath(shelves), {
      kind: "library",
      cabinetPath: "research",
      libraryTab: "shelves",
    });

    const wb = buildPath(
      { type: "library", cabinetPath: "research", libraryTab: "workbench" },
      null
    );
    assert.equal(wb, "/room/research/-/library/workbench");
    assert.deepEqual(parsePath(wb), {
      kind: "library",
      cabinetPath: "research",
      libraryTab: "workbench",
    });

    const discover = buildPath(
      { type: "library", cabinetPath: "research", libraryTab: "discover" },
      null
    );
    assert.equal(discover, "/room/research/-/library/discover");
    assert.deepEqual(parsePath(discover), {
      kind: "library",
      cabinetPath: "research",
      libraryTab: "discover",
    });
  });

  it("splits chapter prose into readable TTS speech sentences", () => {
    const sentences = splitIntoSpeechSentences(
      "First sentence here. Second sentence follows!\n\nThird paragraph? Fourth."
    );
    assert.deepEqual(sentences, [
      "First sentence here.",
      "Second sentence follows!",
      "Third paragraph?",
      "Fourth.",
    ]);
  });

  it("computes sibling .notes.md paths next to EPUB and PDF files", () => {
    assert.equal(siblingNotesPath("study/books/meditations.epub"), "study/books/meditations.notes.md");
    assert.equal(siblingNotesPath("/study/papers/attention.pdf"), "study/papers/attention.notes.md");
  });
});

describe("EPUB CFI range merging and overlap detection", () => {
  const r1 = "epubcfi(/6/4!/4/2,/1:0,/1:20)";
  const r2 = "epubcfi(/6/4!/4/2,/1:10,/1:35)";
  const r3 = "epubcfi(/6/4!/4/2,/1:40,/1:55)";

  it("detects overlapping and contained CFI ranges", () => {
    assert.equal(cfiRangesOverlap(r1, r2), true);
    assert.equal(cfiRangesConnect(r1, r2), true);
    assert.equal(cfiRangesOverlap(r1, r3), false);
    const merged = unionCfis([r1, r2]);
    assert.ok(merged);
    assert.equal(cfiContains(merged!, r1), true);
    assert.equal(cfiContains(merged!, r2), true);
  });

  it("finds merge targets within the same spine section", () => {
    const targets = findMergeTargets(
      [
        { type: "highlight", location: r1 },
        { type: "highlight", location: r3 },
      ],
      r2
    );
    assert.equal(targets.length, 1);
    assert.equal(targets[0].location, r1);
  });
});

describe("RSS-to-EPUB adapter and LLM Wiki EpubNormalizer", () => {
  it("builds a sanitized valid EPUB 3 Blob from an RSS article", async () => {
    const blob = await convertArticleToEpubBlob({
      id: "art-1",
      title: "Designing Local-First Tools",
      author: "Ada Lovelace",
      feedName: "Systems Journal",
      url: "https://example.com/local-first",
      publishedAt: "2026-12-10T00:00:00Z",
      html: '<p>Own your files.</p><script>alert("xss")</script>',
      text: "Own your files.",
    });

    const bytes = new Uint8Array(await blob.arrayBuffer());
    assert.equal(bytes[0], 0x50);
    assert.equal(bytes[1], 0x4b);
    const zip = await JSZip.loadAsync(bytes);
    assert.ok(zip.file("mimetype"));
    assert.ok(zip.file("META-INF/container.xml"));
    assert.ok(zip.file("OEBPS/content.opf"));
    const xhtml = await zip.file("OEBPS/article.xhtml")!.async("string");
    assert.ok(xhtml.includes("Designing Local-First Tools"));
    assert.ok(xhtml.includes("Own your files."));
    assert.equal(xhtml.includes("<script"), false);
  });

  it("normalizes an EPUB buffer natively in SourceNormalizationService", async () => {
    const blob = await convertArticleToEpubBlob({
      id: "book-1",
      title: "Stoic Notes",
      author: "Seneca",
      html: "<h2>Letter I</h2><p>Guard your time carefully.</p>",
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const contentHash = crypto.createHash("sha256").update(bytes).digest("hex");

    const svc = new SourceNormalizationService();
    const input = { path: "books/stoic-notes.epub", bytes, contentHash };
    assert.equal(svc.supports(input), true);
    const normalized = await svc.normalize(input);
    assert.equal(normalized.converter.name, "cabinet-epub");
    assert.equal(normalized.metadata.title, "Stoic Notes");
    assert.ok(normalized.markdown.includes("Guard your time carefully."));
  });
});
