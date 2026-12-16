import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import JSZip from "jszip";
import { buildPath, parsePath } from "../src/lib/navigation/route-scheme";
import { siblingNotesPath } from "../src/lib/library/server-store";
import {
  normalizeCoverQueryTitle,
  parseAgentCoverResponse,
  sanitizeSvgCover,
} from "../src/lib/library/cover-resolver";
import {
  buildChromiumReaderUrl,
  extractOriginalUrlFromReaderUrl,
  isChromiumReaderUrl,
  sha256HexUtf8,
} from "../src/lib/browser/reader-mode";
import { displayDomainFor, faviconUrlFor, isSidecarUrl } from "../src/lib/browser/sidecar-client";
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

describe("AI cover resolution helpers", () => {
  it("normalizes hyphenated PDF titles for web search and generation", () => {
    assert.equal(
      normalizeCoverQueryTitle("Agentic-AI-Complete-Learning-Guide"),
      "Agentic AI Complete Learning Guide"
    );
    assert.equal(
      normalizeCoverQueryTitle("Shaping-the-Future-of-Mathematics-in-the-Age-of-AI"),
      "Shaping the Future of Mathematics in the Age of AI"
    );
    assert.equal(
      normalizeCoverQueryTitle("How to Live a Meaningful Life"),
      "How to Live a Meaningful Life"
    );
  });

  it("parses web URL, file path, and inline SVG agent responses", () => {
    const web = parseAgentCoverResponse(
      'Found cover:\n```json\n{"mode":"web","imageUrl":"https://covers.openlibrary.org/b/id/42-L.jpg"}\n```'
    );
    assert.equal(web.mode, "web");
    assert.equal(web.imageUrl, "https://covers.openlibrary.org/b/id/42-L.jpg");

    const file = parseAgentCoverResponse('Done.\n{"mode":"generated","file":"cover.png"}');
    assert.equal(file.mode, "generated");
    assert.equal(file.file, "cover.png");
  });

  it("sanitizes generated SVG covers against scripts, handlers, and external URLs", () => {
    const dirty =
      '<svg viewBox="0 0 400 600" onload="alert(1)"><script>x()</script><rect width="400" height="600" fill="#1b263b"/><image href="https://evil.example/p.png" width="10" height="10"/><text x="20" y="100" onclick="y()">Title</text></svg>';
    const clean = sanitizeSvgCover(dirty)?.toString("utf-8") ?? "";
    assert.ok(clean.includes('xmlns="http://www.w3.org/2000/svg"'));
    assert.equal(clean.includes("<script"), false);
    assert.equal(clean.includes("onload"), false);
    assert.equal(clean.includes("onclick"), false);
    assert.equal(clean.includes("https://evil.example"), false);
    assert.ok(clean.includes("Title"));
  });
});

describe("Chromium built-in Reader View URLs", () => {
  it("builds valid SHA-256 bound chrome-distiller URLs matching Node crypto", () => {
    const target = "https://en.wikipedia.org/wiki/Web_browser";
    const expectedHash = crypto.createHash("sha256").update(target).digest("hex");
    assert.equal(sha256HexUtf8(target), expectedHash);

    const readerUrl = buildChromiumReaderUrl(target);
    assert.equal(
      readerUrl,
      `chrome-distiller://00000000-0000-0000-0000-000000000000_${expectedHash}/?url=${encodeURIComponent(target)}`
    );
    assert.equal(isChromiumReaderUrl(readerUrl), true);
    assert.equal(extractOriginalUrlFromReaderUrl(readerUrl), target);
    assert.equal(isSidecarUrl(readerUrl), true);
    assert.equal(displayDomainFor(readerUrl!), "en.wikipedia.org");
    assert.equal(faviconUrlFor(readerUrl!), "https://en.wikipedia.org/favicon.ico");
  });

  it("rejects non-HTTP(S) and credentialed targets in chrome-distiller URLs", () => {
    assert.equal(buildChromiumReaderUrl("javascript:alert(1)"), null);
    assert.equal(buildChromiumReaderUrl("file:///etc/passwd"), null);
    assert.equal(buildChromiumReaderUrl("https://user:pass@example.com/a"), null);
    assert.equal(isChromiumReaderUrl("chrome-distiller://0000/?url=javascript%3Aalert(1)"), false);
    assert.equal(isChromiumReaderUrl("chrome-distiller://0000/?url=file%3A%2F%2F%2Fetc%2Fpasswd"), false);
    assert.equal(isSidecarUrl("chrome-distiller://0000/?url=http%3A%2F%2F127.0.0.1%3A3000%2F"), false);
  });
});
