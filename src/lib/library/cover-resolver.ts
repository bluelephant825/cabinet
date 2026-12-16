import fs from "fs";
import os from "os";
import path from "path";
import { safeFetch } from "@/lib/net/ssrf-guard";
import { runOneShotProviderPrompt, getDefaultProviderId } from "@/lib/agents/provider-runtime";
import {
  getLibraryItemNode,
  setLibraryItemCoverNode,
  sniffCoverMime,
  type LibraryItem,
} from "./server-store";

const MAX_COVER_BYTES = 10 * 1024 * 1024;
const MAX_SVG_BYTES = 512 * 1024;

export interface CoverResolutionResult {
  item: LibraryItem;
  source: "existing" | "web" | "generated" | "skipped" | "unavailable";
  provider?: string;
}

export interface ParsedAgentCover {
  mode?: string;
  imageUrl?: string;
  file?: string;
  svg?: string;
}

const inFlightResolutions = new Map<string, Promise<CoverResolutionResult>>();

export function normalizeCoverQueryTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "Untitled Book";
  const spaces = (trimmed.match(/ /g) || []).length;
  const seps = (trimmed.match(/[-_]/g) || []).length;
  const candidate =
    seps >= 2 && spaces <= 1 ? trimmed.replace(/[-_]/g, " ") : trimmed.replace(/_/g, " ");
  return candidate.replace(/\s+/g, " ").trim();
}

export function buildCoverSearchPrompt(
  cleanTitle: string,
  item: Pick<LibraryItem, "title" | "author" | "isbn" | "publisher" | "kind">,
  workdir: string
): string {
  const meta = [`- Title: ${cleanTitle}`];
  if (item.title.trim() !== cleanTitle) meta.push(`- Filename title: ${item.title.trim()}`);
  if (item.author.trim()) meta.push(`- Author: ${item.author.trim()}`);
  if (item.isbn?.trim()) meta.push(`- ISBN: ${item.isbn.trim()}`);
  if (item.publisher?.trim()) meta.push(`- Publisher: ${item.publisher.trim()}`);
  meta.push(`- Format: ${item.kind.toUpperCase()}`);

  return [
    "You are finding or creating a cover image for an ebook in the user's Cabinet Library.",
    "",
    "Ebook metadata:",
    ...meta,
    "",
    `Working directory (the ONLY directory you may write to): ${workdir}`,
    "",
    "Follow these two steps in order:",
    "1. WEB SEARCH FIRST: Search the web for an authentic, high-resolution book or document cover image matching this exact title (e.g. Open Library, Google Books, publisher page, Goodreads, arXiv/GitHub/author site).",
    '   - If you find a verified direct image URL (JPEG, PNG, or WebP, not an HTML page), return: {"mode":"web","imageUrl":"https://..."}',
    '   - Or if you download the verified image to cover.jpg or cover.png in the working directory, return: {"mode":"web","file":"cover.jpg"}',
    "2. GENERATE COVER IF NOT FOUND: If no authentic cover image can be found on the web, generate a tasteful, publication-grade 2:3 portrait book cover based on the title (and author if known):",
    '   - If you have an image generation tool (e.g. Nano Banana / image-generator), generate a 2:3 portrait book cover image and save/copy it to cover.png (or cover.jpg) in the working directory, then return: {"mode":"generated","file":"cover.png"}',
    '   - Otherwise, craft an original, visually striking SVG book cover (viewBox="0 0 400 600") with bespoke thematic editorial artwork, layered gradients/geometry inspired by the subject, and clean readable typography displaying the title (wrapped inside safe margins) and author, write it to cover.svg in the working directory (no <script>, no event handlers, no <foreignObject>, no external image URLs), and return: {"mode":"generated","file":"cover.svg"}',
    "",
    "End your response with ONLY the single JSON object on the final line.",
  ].join("\n");
}

export function buildCoverGenerateOnlyPrompt(
  cleanTitle: string,
  author: string,
  kind: string,
  workdir: string
): string {
  const authorLine = author.trim() ? `\n- Author: ${author.trim()}` : "";
  return (
    `Generate a bespoke 2:3 portrait book cover image for this ebook:\n` +
    `- Title: ${cleanTitle}${authorLine}\n` +
    `- Format: ${kind.toUpperCase()}\n\n` +
    `Working directory (the ONLY directory you may write to): ${workdir}\n\n` +
    `- If you have an image generation tool, generate a 2:3 portrait book cover and save it to cover.png (or cover.jpg) in the working directory, then return: {"mode":"generated","file":"cover.png"}\n` +
    `- Otherwise, create an original, visually striking SVG book cover (viewBox="0 0 400 600") with bespoke thematic editorial artwork and clean wrapped typography for the title and author, save it to cover.svg in the working directory (no <script>, no event handlers, no <foreignObject>, no external URLs), and return: {"mode":"generated","file":"cover.svg"}\n\n` +
    `End your response with ONLY the single JSON object on the final line.`
  );
}

export function parseAgentCoverResponse(output: string): ParsedAgentCover {
  const candidates: Record<string, unknown>[] = [];
  const tryPush = (raw: string) => {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        candidates.push(parsed as Record<string, unknown>);
      }
    } catch {
      // ignore non-JSON
    }
  };

  tryPush(output.trim());
  for (const match of output.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g)) {
    tryPush(match[1]);
  }
  for (const line of output.split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      tryPush(trimmed);
    }
  }
  if (candidates.length === 0) {
    const start = output.lastIndexOf("{");
    const end = output.lastIndexOf("}");
    if (start !== -1 && end > start) {
      tryPush(output.slice(start, end + 1));
    }
  }

  const result: ParsedAgentCover = {};
  for (const obj of candidates.reverse()) {
    const hasField =
      "imageUrl" in obj ||
      "image_url" in obj ||
      "url" in obj ||
      "file" in obj ||
      "path" in obj ||
      "svg" in obj ||
      "mode" in obj;
    if (!hasField) continue;
    if (typeof obj.mode === "string") result.mode = obj.mode.trim().toLowerCase();
    const rawUrl = obj.imageUrl ?? obj.image_url ?? obj.url;
    if (typeof rawUrl === "string" && /^https?:\/\//i.test(rawUrl.trim())) {
      result.imageUrl = rawUrl.trim();
    }
    const rawFile = obj.file ?? obj.path;
    if (typeof rawFile === "string" && rawFile.trim()) {
      result.file = rawFile.trim();
    }
    if (typeof obj.svg === "string" && obj.svg.includes("<svg")) {
      result.svg = obj.svg.trim();
    }
    break;
  }

  if (!result.svg) {
    const start = output.indexOf("<svg");
    const end = output.lastIndexOf("</svg>");
    if (start !== -1 && end > start) {
      result.svg = output.slice(start, end + "</svg>".length);
    }
  }

  return result;
}

export function sanitizeSvgCover(raw: string): Buffer | null {
  const trimmed = raw.trim();
  const start = trimmed.indexOf("<svg");
  const end = trimmed.lastIndexOf("</svg>");
  if (start === -1 || end <= start) return null;
  let svg = trimmed.slice(start, end + "</svg>".length);
  if (svg.length < 80 || svg.length > MAX_SVG_BYTES) return null;

  for (const tag of ["script", "foreignObject", "iframe", "object", "embed", "audio", "video"]) {
    svg = svg.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), "");
    svg = svg.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), "");
  }
  svg = svg.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  svg = svg.replace(
    /\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript:|vbscript:|data:\s*text\/html|https?:|\/\/)[^"]*"|'\s*(?:javascript:|vbscript:|data:\s*text\/html|https?:|\/\/)[^']*')/gi,
    ""
  );
  svg = svg.replace(
    /url\(\s*['"]?\s*(?:https?:|\/\/|javascript:|data:\s*text\/html)[^)]*\)/gi,
    "none"
  );

  const gt = svg.indexOf(">");
  if (gt === -1) return null;
  if (!svg.slice(0, gt).includes("xmlns=")) {
    svg = `${svg.slice(0, 4)} xmlns="http://www.w3.org/2000/svg"${svg.slice(4)}`;
  }
  if (!svg.startsWith("<svg") || !svg.endsWith("</svg>")) return null;
  return Buffer.from(svg, "utf-8");
}

function isValidRasterCoverBytes(bytes: Buffer): { ok: true; mime: string } | { ok: false } {
  if (bytes.length < 256 || bytes.length > MAX_COVER_BYTES) return { ok: false };
  const mime = sniffCoverMime(bytes);
  if (
    mime === "image/png" ||
    (mime === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    mime === "image/webp" ||
    mime === "image/gif"
  ) {
    return { ok: true, mime };
  }
  return { ok: false };
}

async function fetchSsrfSafeCoverImageNode(
  url: string
): Promise<{ bytes: Buffer; mime: string } | null> {
  try {
    const res = await safeFetch(url, {
      timeoutMs: 15_000,
      maxRedirects: 5,
      headers: {
        "User-Agent": "Cabinet-Library/1.0 (+https://runcabinet.com)",
        Accept: "image/jpeg, image/png, image/webp, image/*;q=0.8",
      },
    });
    if (res.status < 200 || res.status >= 300) {
      res.dispose();
      return null;
    }
    const buf = res.readBuffer
      ? await res.readBuffer(MAX_COVER_BYTES)
      : Buffer.from(await res.readText(MAX_COVER_BYTES), "binary");
    const check = isValidRasterCoverBytes(buf);
    return check.ok ? { bytes: buf, mime: check.mime } : null;
  } catch {
    return null;
  }
}

function resolveConfinedWorkdirFile(workdir: string, candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  try {
    const realDir = fs.realpathSync(workdir);
    const joined = path.isAbsolute(trimmed) ? trimmed : path.join(workdir, trimmed);
    const realFile = fs.realpathSync(joined);
    if (!realFile.startsWith(realDir + path.sep) && realFile !== realDir) return null;
    if (!fs.statSync(realFile).isFile()) return null;
    return realFile;
  } catch {
    return null;
  }
}

function readAgentSavedCoverNode(
  workdir: string,
  hintedFile?: string
): { bytes: Buffer; mime: string } | null {
  const files: string[] = [];
  if (hintedFile) {
    const p = resolveConfinedWorkdirFile(workdir, hintedFile);
    if (p) files.push(p);
  }
  for (const name of ["cover.png", "cover.jpg", "cover.jpeg", "cover.webp", "cover.svg"]) {
    const p = resolveConfinedWorkdirFile(workdir, name);
    if (p && !files.includes(p)) files.push(p);
  }
  try {
    for (const entry of fs.readdirSync(workdir)) {
      if (/\.(png|jpe?g|webp|svg)$/i.test(entry)) {
        const p = resolveConfinedWorkdirFile(workdir, entry);
        if (p && !files.includes(p)) files.push(p);
      }
    }
  } catch {
    // ignore
  }

  for (const filePath of files) {
    try {
      const bytes = fs.readFileSync(filePath);
      if (filePath.toLowerCase().endsWith(".svg")) {
        const sanitized = sanitizeSvgCover(bytes.toString("utf-8"));
        if (sanitized) return { bytes: sanitized, mime: "image/svg+xml" };
        continue;
      }
      const check = isValidRasterCoverBytes(bytes);
      if (check.ok) return { bytes, mime: check.mime };
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function resolveLibraryItemCoverImpl(itemId: string): Promise<CoverResolutionResult> {
  const item = getLibraryItemNode(itemId);
  if (!item) {
    throw new Error(`Library item not found: ${itemId}`);
  }
  if (item.coverUrl) {
    return { item, source: "existing" };
  }
  if (item.kind === "rss_article") {
    return { item, source: "skipped" };
  }

  const cleanTitle = normalizeCoverQueryTitle(item.title);
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-cover-"));

  try {
    const providerId = getDefaultProviderId();
    const prompt = buildCoverSearchPrompt(cleanTitle, item, workdir);
    let output = "";
    try {
      output = await runOneShotProviderPrompt({
        prompt,
        cwd: workdir,
        timeoutMs: 90_000,
      });
    } catch {
      return { item, source: "unavailable" };
    }

    const parsed = parseAgentCoverResponse(output);
    let resolved: { bytes: Buffer; mime: string; source: "web" | "generated" } | null = null;

    if (parsed.imageUrl) {
      const fetched = await fetchSsrfSafeCoverImageNode(parsed.imageUrl);
      if (fetched) {
        resolved = { ...fetched, source: "web" };
      }
    }

    if (!resolved) {
      const saved = readAgentSavedCoverNode(workdir, parsed.file);
      if (saved) {
        resolved = {
          ...saved,
          source: parsed.mode === "web" ? "web" : "generated",
        };
      }
    }

    if (!resolved && parsed.svg) {
      const sanitized = sanitizeSvgCover(parsed.svg);
      if (sanitized) {
        resolved = { bytes: sanitized, mime: "image/svg+xml", source: "generated" };
      }
    }

    if (!resolved) {
      try {
        const genPrompt = buildCoverGenerateOnlyPrompt(cleanTitle, item.author, item.kind, workdir);
        const genOut = await runOneShotProviderPrompt({
          prompt: genPrompt,
          cwd: workdir,
          timeoutMs: 60_000,
        });
        const genParsed = parseAgentCoverResponse(genOut);
        const saved = readAgentSavedCoverNode(workdir, genParsed.file);
        if (saved) {
          resolved = { ...saved, source: "generated" };
        } else if (genParsed.svg) {
          const sanitized = sanitizeSvgCover(genParsed.svg);
          if (sanitized) {
            resolved = { bytes: sanitized, mime: "image/svg+xml", source: "generated" };
          }
        }
      } catch {
        // fall through to unavailable
      }
    }

    if (resolved) {
      const updated = setLibraryItemCoverNode(itemId, resolved.bytes, resolved.mime);
      return { item: updated, source: resolved.source, provider: providerId };
    }

    return { item, source: "unavailable" };
  } finally {
    try {
      fs.rmSync(workdir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export function resolveLibraryItemCoverNode(itemId: string): Promise<CoverResolutionResult> {
  const existing = inFlightResolutions.get(itemId);
  if (existing) return existing;
  const promise = resolveLibraryItemCoverImpl(itemId).finally(() => {
    inFlightResolutions.delete(itemId);
  });
  inFlightResolutions.set(itemId, promise);
  return promise;
}
