import fs from "fs";
import path from "path";
import crypto from "crypto";
import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";
import TurndownService from "turndown";
import { getDb } from "@/lib/db";
import { assertPublicHttpUrl, safeFetch } from "@/lib/net/ssrf-guard";
import { DATA_DIR, resolveContentPath } from "@/lib/storage/path-utils";
import { invalidateTreeCache } from "@/lib/storage/tree-builder";

const HIGHLIGHTS_START = "<!-- cabinet:highlights:start -->";
const HIGHLIGHTS_END = "<!-- cabinet:highlights:end -->";
const IGNORED_DIRS = new Set([
  "node_modules",
  "__pycache__",
  ".venv",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
]);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  trimValues: true,
});

export interface TocItem {
  label: string;
  href: string;
  subitems?: TocItem[];
}

export interface ReadingProgress {
  itemId: string;
  cfi: string | null;
  fraction: number;
  chapterHref: string | null;
  chapterTitle: string | null;
  currentPage: number | null;
  totalPages: number | null;
  updatedAt: string;
}

export interface LibraryItem {
  id: string;
  kind: "epub" | "pdf" | "rss_article";
  roomPath: string;
  virtualPath: string | null;
  rssArticleId: string | null;
  contentSha256: string | null;
  fileSize: number | null;
  title: string;
  author: string;
  description: string | null;
  publisher: string | null;
  publishedDate: string | null;
  language: string | null;
  isbn: string | null;
  series: string | null;
  seriesIndex: number | null;
  coverUrl: string | null;
  toc: TocItem[];
  status: "unread" | "reading" | "finished";
  favorite: boolean;
  rating: number | null;
  tags: string[];
  notesMdPath: string | null;
  addedAt: string;
  lastOpenedAt: string | null;
  updatedAt: string;
  progress: ReadingProgress | null;
  shelfIds: string[];
  annotationCount: number;
}

export interface ReadingAnnotation {
  id: string;
  itemId: string;
  itemTitle: string | null;
  itemAuthor: string | null;
  itemVirtualPath: string | null;
  itemKind: string | null;
  kind: "highlight" | "note" | "bookmark";
  cfi: string;
  chapterHref: string | null;
  chapterTitle: string | null;
  quote: string;
  note: string | null;
  color: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LibraryShelf {
  id: string;
  roomPath: string;
  name: string;
  sortOrder: number;
  itemIds: string[];
  coverUrls: string[];
  createdAt: string;
  updatedAt: string;
}

export interface VocabularyEntry {
  id: string;
  itemId: string | null;
  itemTitle: string | null;
  itemVirtualPath: string | null;
  roomPath: string;
  word: string;
  phonetic: string | null;
  definition: string | null;
  contextQuote: string | null;
  cfi: string | null;
  createdAt: string;
}

function normalizeVPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((s) => s && s !== ".")
    .join("/");
}

function inferRoom(vpath: string): string {
  return normalizeVPath(vpath).split("/")[0] || "";
}

export function siblingNotesPath(vpath: string): string {
  const norm = normalizeVPath(vpath);
  return norm.replace(/\.(epub|pdf)$/i, "") + ".notes.md";
}

function sha256Hex(buf: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function parseTitleAuthorFromFilename(filePath: string): { title: string; author: string } {
  const stem = path.basename(filePath, path.extname(filePath)).replace(/_/g, " ").trim();
  const dash = stem.indexOf(" - ");
  if (dash > 0) {
    const a = stem.slice(0, dash).trim();
    const t = stem.slice(dash + 3).trim();
    if (a && t) return { title: t, author: a };
  }
  if (stem.endsWith(")")) {
    const open = stem.lastIndexOf("(");
    if (open > 0) {
      const t = stem.slice(0, open).trim();
      const a = stem.slice(open + 1, -1).trim();
      if (t && a) return { title: t, author: a };
    }
  }
  return { title: stem || "Untitled", author: "" };
}

function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function textOf(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number") return String(v);
  if (v && typeof v === "object" && "#text" in v) {
    return String((v as { "#text"?: unknown })["#text"] ?? "").trim();
  }
  return "";
}

function resolveZipRelative(base: string, target: string): string {
  const clean = target.split(/[?#]/)[0].trim();
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // keep raw
  }
  const baseDir = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
  const joined = decoded.startsWith("/") ? decoded.slice(1) : baseDir ? `${baseDir}/${decoded}` : decoded;
  const parts: string[] = [];
  for (const seg of joined.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

function findZipEntry(zip: JSZip, name: string): JSZip.JSZipObject | null {
  const direct = zip.file(name);
  if (direct) return direct;
  const clean = name.replace(/^\/+/, "").replace(/^\.\//, "");
  const cleanFile = zip.file(clean);
  if (cleanFile) return cleanFile;
  const lower = clean.toLowerCase();
  for (const [k, obj] of Object.entries(zip.files)) {
    if (obj.dir) continue;
    if (k.replace(/^\/+/, "").replace(/^\.\//, "").toLowerCase() === lower) {
      return obj;
    }
  }
  return null;
}

function coversDir(): string {
  return path.join(DATA_DIR, ".cache", "library", "covers");
}

export function sniffCoverMime(bytes: Buffer): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
      bytes.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif";
  }
  const head = bytes.subarray(0, Math.min(bytes.length, 512)).toString("utf-8").trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
    return "image/svg+xml";
  }
  return "image/jpeg";
}

function coverExtForMime(mime: string): string {
  switch (mime) {
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/svg+xml":
      return "svg";
    default:
      return "jpg";
  }
}

export function cacheCoverBytesWithMime(bytes: Buffer, mime = sniffCoverMime(bytes)): string {
  const hash = sha256Hex(bytes);
  const dir = coversDir();
  fs.mkdirSync(dir, { recursive: true });
  const ext = coverExtForMime(mime);
  const target = path.join(dir, `${hash}.${ext}`);
  if (!fs.existsSync(target)) {
    fs.writeFileSync(target, bytes);
  }
  return hash;
}

function cacheCoverBytes(bytes: Buffer): string {
  return cacheCoverBytesWithMime(bytes, sniffCoverMime(bytes));
}

export function readCachedCoverWithMimeNode(sha: string): { bytes: Buffer; mime: string } | null {
  if (!/^[a-f0-9]{64}$/i.test(sha)) return null;
  const dir = coversDir();
  for (const ext of ["jpg", "png", "webp", "svg"]) {
    const p = path.join(dir, `${sha}.${ext}`);
    if (fs.existsSync(p)) {
      const bytes = fs.readFileSync(p);
      return { bytes, mime: sniffCoverMime(bytes) };
    }
  }
  return null;
}

export function readCachedCoverNode(sha: string): Buffer | null {
  return readCachedCoverWithMimeNode(sha)?.bytes ?? null;
}

function removeCachedCoverIfUnusedNode(sha: string): void {
  if (!/^[a-f0-9]{64}$/i.test(sha)) return;
  const db = getDb();
  const row = db
    .prepare("SELECT COUNT(*) as cnt FROM library_items WHERE cover_sha256 = ?")
    .get(sha) as { cnt: number } | undefined;
  if ((row?.cnt ?? 0) > 0) return;
  const dir = coversDir();
  for (const ext of ["jpg", "png", "webp", "svg"]) {
    const p = path.join(dir, `${sha}.${ext}`);
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore cleanup failure
    }
  }
}

async function parseEpubNode(absPath: string) {
  const buf = fs.readFileSync(absPath);
  const contentSha256 = sha256Hex(buf);
  const zip = await JSZip.loadAsync(buf);

  const encEntry = findZipEntry(zip, "META-INF/encryption.xml");
  if (encEntry) {
    const encText = (await encEntry.async("string")).toLowerCase();
    if (
      encText.includes("encrypteddata") &&
      !encText.includes("idpf.org/2008/embedding") &&
      !encText.includes("ns.adobe.com/pdf/enc#rc")
    ) {
      throw new Error("DRM-encrypted EPUB files are not supported");
    }
  }

  let opfPath = "";
  const containerEntry = findZipEntry(zip, "META-INF/container.xml");
  if (containerEntry) {
    const cxml = await containerEntry.async("string");
    const parsed = xmlParser.parse(cxml);
    const rootfiles = asArray(parsed?.container?.rootfiles?.rootfile);
    opfPath = rootfiles[0]?.["@_full-path"] || "";
  }
  if (!opfPath) {
    opfPath = Object.keys(zip.files).find((k) => k.toLowerCase().endsWith(".opf")) || "";
  }

  const fallback = parseTitleAuthorFromFilename(absPath);
  if (!opfPath) {
    return {
      ...fallback,
      description: null,
      publisher: null,
      publishedDate: null,
      language: null,
      isbn: null,
      series: null,
      seriesIndex: null,
      coverSha: null,
      contentSha256,
    };
  }

  const opfEntry = findZipEntry(zip, opfPath);
  const opfXml = opfEntry ? await opfEntry.async("string") : "";
  const opf = opfXml ? xmlParser.parse(opfXml) : {};
  const pkg = opf?.package || {};
  const md = pkg?.metadata || {};

  const title = textOf(asArray(md.title)[0]) || fallback.title;
  const author = textOf(asArray(md.creator)[0]) || fallback.author;
  const description = textOf(asArray(md.description)[0]) || null;
  const publisher = textOf(asArray(md.publisher)[0]) || null;
  const publishedDate = textOf(asArray(md.date)[0]) || null;
  const language = textOf(asArray(md.language)[0]) || null;
  const isbn = textOf(asArray(md.identifier)[0]) || null;

  let coverId = "";
  let series: string | null = null;
  let seriesIndex: number | null = null;
  for (const m of asArray(md.meta)) {
    const name = String(m?.["@_name"] || "").toLowerCase();
    const content = String(m?.["@_content"] || "");
    const prop = String(m?.["@_property"] || "");
    if (name === "cover" && content) coverId = content;
    if (name === "calibre:series" && content) series = content;
    if (name === "calibre:series_index" && content) {
      const n = Number.parseFloat(content);
      if (Number.isFinite(n)) seriesIndex = n;
    }
    if (prop === "belongs-to-collection" && !series) series = textOf(m) || null;
    if (prop === "group-position" && seriesIndex == null) {
      const n = Number.parseFloat(textOf(m));
      if (Number.isFinite(n)) seriesIndex = n;
    }
  }

  const manifestItems = asArray(pkg?.manifest?.item);
  let coverHref = "";
  for (const it of manifestItems) {
    if (String(it?.["@_properties"] || "").includes("cover-image")) {
      coverHref = String(it?.["@_href"] || "");
      break;
    }
  }
  if (!coverHref && coverId) {
    const found = manifestItems.find((it) => String(it?.["@_id"] || "") === coverId);
    if (found) coverHref = String(found["@_href"] || "");
  }
  if (!coverHref) {
    const found = manifestItems.find((it) => {
      const h = String(it?.["@_href"] || "").toLowerCase();
      const id = String(it?.["@_id"] || "").toLowerCase();
      return (h.includes("cover") || id.includes("cover")) && /\.(jpe?g|png|webp)$/.test(h);
    });
    if (found) coverHref = String(found["@_href"] || "");
  }

  let coverSha: string | null = null;
  if (coverHref) {
    const full = resolveZipRelative(opfPath, coverHref);
    const covObj = findZipEntry(zip, full);
    if (covObj) {
      const covBytes = await covObj.async("nodebuffer");
      if (covBytes.length > 0 && covBytes.length <= 32 * 1024 * 1024) {
        coverSha = cacheCoverBytes(covBytes);
      }
    }
  }

  return {
    title,
    author,
    description,
    publisher,
    publishedDate,
    language,
    isbn,
    series,
    seriesIndex,
    coverSha,
    contentSha256,
  };
}

export async function prefetchEpubNode(virtualPath: string) {
  const abs = resolveContentPath(virtualPath);
  const buf = fs.readFileSync(abs);
  const zip = await JSZip.loadAsync(buf);

  const sizes: Record<string, number> = {};
  for (const [name, entry] of Object.entries(zip.files)) {
    if (!entry.dir) {
      sizes[name] = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
    }
  }
  const containerObj = findZipEntry(zip, "META-INF/container.xml");
  const container = containerObj ? await containerObj.async("string") : undefined;
  let opfPath: string | undefined;
  if (container) {
    const parsed = xmlParser.parse(container);
    opfPath = asArray(parsed?.container?.rootfiles?.rootfile)[0]?.["@_full-path"];
  }
  if (!opfPath) {
    opfPath = Object.keys(zip.files).find((k) => k.toLowerCase().endsWith(".opf"));
  }
  const opfObj = opfPath ? findZipEntry(zip, opfPath) : null;
  const opf = opfObj ? await opfObj.async("string") : undefined;
  const encObj = findZipEntry(zip, "META-INF/encryption.xml");
  const encryption = encObj ? await encObj.async("string") : undefined;

  const sections: Record<string, string> = {};
  if (opf && opfPath) {
    const parsed = xmlParser.parse(opf);
    const manifestItems = asArray(parsed?.package?.manifest?.item);
    const byId = new Map<string, string>();
    for (const it of manifestItems) {
      const id = String(it?.["@_id"] || "");
      const href = String(it?.["@_href"] || "");
      const mt = String(it?.["@_media-type"] || "").toLowerCase();
      if (id && href) byId.set(id, href);
      if (mt === "text/css" && href) {
        const full = resolveZipRelative(opfPath, href);
        const obj = findZipEntry(zip, full);
        if (obj) sections[full] = await obj.async("string");
      }
    }
    const spine = asArray(parsed?.package?.spine?.itemref).slice(0, 5);
    for (const ref of spine) {
      const href = byId.get(String(ref?.["@_idref"] || ""));
      if (!href) continue;
      const full = resolveZipRelative(opfPath, href);
      const obj = findZipEntry(zip, full);
      if (obj) sections[full] = await obj.async("string");
    }
  }

  return { container, opf_path: opfPath, opf, encryption, sizes, sections };
}

export async function readEpubEntryNode(virtualPath: string, entryPath: string): Promise<Buffer> {
  if (!entryPath || entryPath.includes("\0") || entryPath.replace(/\\/g, "/").split("/").includes("..")) {
    throw new Error("Invalid EPUB entry path");
  }
  const abs = resolveContentPath(virtualPath);
  const buf = fs.readFileSync(abs);
  const zip = await JSZip.loadAsync(buf);
  const obj = findZipEntry(zip, entryPath);
  if (!obj) throw new Error(`Entry not found: ${entryPath}`);
  return obj.async("nodebuffer");
}

function walkFiles(root: string, dir: string, out: string[]) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || IGNORED_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(root, full, out);
    else if (e.isFile() && /\.(epub|pdf)$/i.test(e.name)) {
      out.push(normalizeVPath(path.relative(root, full)));
    }
  }
}

export async function indexFileItemNode(virtualPath: string): Promise<LibraryItem> {
  const db = getDb();
  const norm = normalizeVPath(virtualPath);
  const abs = resolveContentPath(norm);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`File not found: ${norm}`);
  }
  const kind: "epub" | "pdf" = norm.toLowerCase().endsWith(".epub") ? "epub" : "pdf";
  const st = fs.statSync(abs);
  const fileSize = st.size;
  const fileMtime = Math.floor(st.mtimeMs / 1000);

  const existing = db
    .prepare("SELECT id, file_size, file_mtime FROM library_items WHERE virtual_path = ?")
    .get(norm) as { id: string; file_size: number | null; file_mtime: number | null } | undefined;

  if (existing && existing.file_size === fileSize && existing.file_mtime === fileMtime) {
    const item = getLibraryItemNode(existing.id);
    if (item) return item;
  }

  const id = existing?.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const roomPath = inferRoom(norm);
  const notesMdPath = siblingNotesPath(norm);

  let meta = {
    ...parseTitleAuthorFromFilename(abs),
    description: null as string | null,
    publisher: null as string | null,
    publishedDate: null as string | null,
    language: null as string | null,
    isbn: null as string | null,
    series: null as string | null,
    seriesIndex: null as number | null,
    coverSha: null as string | null,
    contentSha256: null as string | null,
  };
  if (kind === "epub") {
    try {
      meta = await parseEpubNode(abs);
    } catch {
      // fall back to filename metadata
    }
  }

  db.prepare(
    `INSERT INTO library_items (
      id, kind, room_path, virtual_path, content_sha256, file_size, file_mtime,
      title, author, description, publisher, published_date, language, isbn,
      series, series_index, cover_sha256, cover_mime, notes_md_path, added_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      room_path = excluded.room_path,
      virtual_path = excluded.virtual_path,
      content_sha256 = COALESCE(excluded.content_sha256, library_items.content_sha256),
      file_size = excluded.file_size,
      file_mtime = excluded.file_mtime,
      cover_sha256 = COALESCE(excluded.cover_sha256, library_items.cover_sha256),
      notes_md_path = COALESCE(library_items.notes_md_path, excluded.notes_md_path),
      updated_at = excluded.updated_at`
  ).run(
    id,
    kind,
    roomPath,
    norm,
    meta.contentSha256,
    fileSize,
    fileMtime,
    meta.title,
    meta.author,
    meta.description,
    meta.publisher,
    meta.publishedDate,
    meta.language,
    meta.isbn,
    meta.series,
    meta.seriesIndex,
    meta.coverSha,
    meta.coverSha ? "image/jpeg" : null,
    notesMdPath,
    now,
    now
  );

  return getLibraryItemNode(id)!;
}

export async function syncRoomLibraryNode(room?: string): Promise<number> {
  const root = fs.realpathSync(DATA_DIR);
  const isRoot = !room || room === "." || room === "__root__" || room === "/";
  const scanRoot = !isRoot ? resolveContentPath(room) : root;
  if (!fs.existsSync(scanRoot)) return 0;
  const found: string[] = [];
  walkFiles(root, scanRoot, found);
  const live = new Set(found);
  for (const vp of found) {
    try {
      await indexFileItemNode(vp);
    } catch {
      // ignore corrupt individual file during scan
    }
  }
  const db = getDb();
  const rows = (
    !isRoot
      ? db
          .prepare(
            "SELECT id, virtual_path FROM library_items WHERE kind IN ('epub','pdf') AND virtual_path IS NOT NULL AND (room_path = ? OR virtual_path LIKE ?)"
          )
          .all(normalizeVPath(room), `${normalizeVPath(room)}/%`)
      : db
          .prepare(
            "SELECT id, virtual_path FROM library_items WHERE kind IN ('epub','pdf') AND virtual_path IS NOT NULL"
          )
          .all()
  ) as { id: string; virtual_path: string }[];
  for (const r of rows) {
    if (!live.has(r.virtual_path)) {
      db.prepare("DELETE FROM library_items WHERE id = ?").run(r.id);
    }
  }
  return found.length;
}

function hydrateRows(rows: Record<string, unknown>[]): LibraryItem[] {
  if (!rows.length) return [];
  const db = getDb();
  const progRows = db
    .prepare(
      "SELECT item_id, cfi, fraction, chapter_href, chapter_title, current_page, total_pages, updated_at FROM reading_progress"
    )
    .all() as Record<string, unknown>[];
  const progMap = new Map<string, ReadingProgress>();
  for (const p of progRows) {
    progMap.set(String(p.item_id), {
      itemId: String(p.item_id),
      cfi: (p.cfi as string) ?? null,
      fraction: Number(p.fraction ?? 0),
      chapterHref: (p.chapter_href as string) ?? null,
      chapterTitle: (p.chapter_title as string) ?? null,
      currentPage: p.current_page != null ? Number(p.current_page) : null,
      totalPages: p.total_pages != null ? Number(p.total_pages) : null,
      updatedAt: String(p.updated_at ?? ""),
    });
  }
  const shelfRows = db
    .prepare("SELECT item_id, shelf_id FROM library_shelf_items")
    .all() as { item_id: string; shelf_id: string }[];
  const shelfMap = new Map<string, string[]>();
  for (const s of shelfRows) {
    const arr = shelfMap.get(s.item_id) ?? [];
    arr.push(s.shelf_id);
    shelfMap.set(s.item_id, arr);
  }
  const annRows = db
    .prepare("SELECT item_id, COUNT(*) as cnt FROM reading_annotations GROUP BY item_id")
    .all() as { item_id: string; cnt: number }[];
  const annMap = new Map<string, number>();
  for (const a of annRows) annMap.set(a.item_id, Number(a.cnt));

  return rows.map((r) => {
    const id = String(r.id);
    let toc: TocItem[] = [];
    let tags: string[] = [];
    try {
      if (typeof r.toc_json === "string") toc = JSON.parse(r.toc_json);
    } catch {}
    try {
      if (typeof r.tags_json === "string") tags = JSON.parse(r.tags_json);
    } catch {}
    return {
      id,
      kind: r.kind as LibraryItem["kind"],
      roomPath: String(r.room_path ?? ""),
      virtualPath: (r.virtual_path as string) ?? null,
      rssArticleId: (r.rss_article_id as string) ?? null,
      contentSha256: (r.content_sha256 as string) ?? null,
      fileSize: r.file_size != null ? Number(r.file_size) : null,
      title: String(r.title ?? ""),
      author: String(r.author ?? ""),
      description: (r.description as string) ?? null,
      publisher: (r.publisher as string) ?? null,
      publishedDate: (r.published_date as string) ?? null,
      language: (r.language as string) ?? null,
      isbn: (r.isbn as string) ?? null,
      series: (r.series as string) ?? null,
      seriesIndex: r.series_index != null ? Number(r.series_index) : null,
      coverUrl: r.cover_sha256 ? `/api/library/covers/${String(r.cover_sha256)}` : null,
      toc,
      status: (r.status as LibraryItem["status"]) ?? "unread",
      favorite: Boolean(r.favorite),
      rating: r.rating != null ? Number(r.rating) : null,
      tags,
      notesMdPath: (r.notes_md_path as string) ?? null,
      addedAt: String(r.added_at ?? ""),
      lastOpenedAt: (r.last_opened_at as string) ?? null,
      updatedAt: String(r.updated_at ?? ""),
      progress: progMap.get(id) ?? null,
      shelfIds: shelfMap.get(id) ?? [],
      annotationCount: annMap.get(id) ?? 0,
    };
  });
}

export function getLibraryItemNode(id: string): LibraryItem | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM library_items WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? hydrateRows([row])[0] : null;
}

export function listLibraryItemsNode(opts: {
  room?: string;
  kind?: string;
  status?: string;
  favorite?: boolean;
  shelfId?: string;
  q?: string;
}): LibraryItem[] {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT * FROM library_items ORDER BY COALESCE(last_opened_at, added_at) DESC, title COLLATE NOCASE ASC"
    )
    .all() as Record<string, unknown>[];
  let items = hydrateRows(rows);
  const room = opts.room && opts.room !== "." && opts.room !== "__root__" ? normalizeVPath(opts.room) : "";
  const q = (opts.q || "").trim().toLowerCase();
  items = items.filter((it) => {
    if (room && it.roomPath !== room && !(it.virtualPath || "").startsWith(`${room}/`)) return false;
    if (opts.kind && opts.kind !== "all" && it.kind !== opts.kind) return false;
    if (opts.status && opts.status !== "all" && it.status !== opts.status) return false;
    if (opts.favorite !== undefined && it.favorite !== opts.favorite) return false;
    if (opts.shelfId && !it.shelfIds.includes(opts.shelfId)) return false;
    if (q) {
      const hay = `${it.title} ${it.author} ${it.series ?? ""} ${it.tags.join(" ")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return items;
}

export function updateLibraryItemNode(id: string, patch: Partial<LibraryItem>): LibraryItem {
  const existing = getLibraryItemNode(id);
  if (!existing) throw new Error(`Library item not found: ${id}`);
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE library_items SET
      title = ?, author = ?, status = ?, favorite = ?, rating = ?,
      series = ?, series_index = ?, tags_json = ?, last_opened_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    patch.title ?? existing.title,
    patch.author ?? existing.author,
    patch.status ?? existing.status,
    (patch.favorite ?? existing.favorite) ? 1 : 0,
    patch.rating !== undefined ? patch.rating : existing.rating,
    patch.series !== undefined ? patch.series : existing.series,
    patch.seriesIndex !== undefined ? patch.seriesIndex : existing.seriesIndex,
    JSON.stringify(patch.tags ?? existing.tags),
    patch.lastOpenedAt ?? existing.lastOpenedAt,
    now,
    id
  );
  return getLibraryItemNode(id)!;
}

export function deleteLibraryItemNode(id: string): {
  id: string;
  kind: string;
  virtualPath: string | null;
} | null {
  const db = getDb();
  const row = db
    .prepare("SELECT kind, room_path, virtual_path, cover_sha256 FROM library_items WHERE id = ?")
    .get(id) as
    | {
        kind: string;
        room_path: string;
        virtual_path: string | null;
        cover_sha256: string | null;
      }
    | undefined;
  if (!row) return null;

  if ((row.kind === "epub" || row.kind === "pdf") && row.virtual_path) {
    const abs = resolveContentPath(row.virtual_path);
    try {
      const st = fs.lstatSync(abs);
      if (st.isFile() || st.isSymbolicLink()) {
        fs.unlinkSync(abs);
      } else {
        throw new Error(`Refusing to delete non-file path: ${row.virtual_path}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
    invalidateTreeCache();
  } else if (row.kind === "rss_article") {
    const snapFile = rssSnapshotPathNode(row.room_path, id);
    try {
      if (fs.existsSync(snapFile)) fs.unlinkSync(snapFile);
    } catch {
      // ignore missing snapshot
    }
  }

  db.prepare("DELETE FROM library_items WHERE id = ?").run(id);
  if (row.cover_sha256) {
    removeCachedCoverIfUnusedNode(row.cover_sha256);
  }

  return {
    id,
    kind: row.kind,
    virtualPath: row.virtual_path,
  };
}

export function setLibraryItemCoverNode(
  id: string,
  coverBytes: Buffer,
  coverMime = sniffCoverMime(coverBytes)
): LibraryItem {
  const db = getDb();
  const existing = db
    .prepare("SELECT cover_sha256 FROM library_items WHERE id = ?")
    .get(id) as { cover_sha256: string | null } | undefined;
  if (!existing) {
    throw new Error(`Library item not found: ${id}`);
  }
  const sha = cacheCoverBytesWithMime(coverBytes, coverMime);
  const now = new Date().toISOString();
  db.prepare(
    "UPDATE library_items SET cover_sha256 = ?, cover_mime = ?, updated_at = ? WHERE id = ?"
  ).run(sha, coverMime, now, id);
  if (existing.cover_sha256 && existing.cover_sha256 !== sha) {
    removeCachedCoverIfUnusedNode(existing.cover_sha256);
  }
  return getLibraryItemNode(id)!;
}

export function upsertProgressNode(
  itemId: string,
  req: {
    cfi?: string | null;
    fraction: number;
    chapterHref?: string | null;
    chapterTitle?: string | null;
    currentPage?: number | null;
    totalPages?: number | null;
  }
): ReadingProgress {
  const db = getDb();
  const now = new Date().toISOString();
  const frac = Math.max(0, Math.min(1, Number(req.fraction) || 0));
  db.prepare(
    `INSERT INTO reading_progress (item_id, cfi, fraction, chapter_href, chapter_title, current_page, total_pages, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET
      cfi = COALESCE(excluded.cfi, reading_progress.cfi),
      fraction = excluded.fraction,
      chapter_href = COALESCE(excluded.chapter_href, reading_progress.chapter_href),
      chapter_title = COALESCE(excluded.chapter_title, reading_progress.chapter_title),
      current_page = COALESCE(excluded.current_page, reading_progress.current_page),
      total_pages = COALESCE(excluded.total_pages, reading_progress.total_pages),
      updated_at = excluded.updated_at`
  ).run(
    itemId,
    req.cfi ?? null,
    frac,
    req.chapterHref ?? null,
    req.chapterTitle ?? null,
    req.currentPage ?? null,
    req.totalPages ?? null,
    now
  );
  const nextStatus = frac >= 0.98 ? "finished" : frac > 0.005 ? "reading" : null;
  if (nextStatus) {
    db.prepare(
      `UPDATE library_items
       SET status = CASE WHEN status = 'finished' AND ? = 'reading' THEN 'finished' ELSE ? END,
           last_opened_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(nextStatus, nextStatus, now, now, itemId);
  } else {
    db.prepare("UPDATE library_items SET last_opened_at = ?, updated_at = ? WHERE id = ?").run(
      now,
      now,
      itemId
    );
  }
  return {
    itemId,
    cfi: req.cfi ?? null,
    fraction: frac,
    chapterHref: req.chapterHref ?? null,
    chapterTitle: req.chapterTitle ?? null,
    currentPage: req.currentPage ?? null,
    totalPages: req.totalPages ?? null,
    updatedAt: now,
  };
}

export function listAnnotationsNode(opts: {
  itemId?: string;
  room?: string;
  kind?: string;
}): ReadingAnnotation[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT a.id, a.item_id, i.title as item_title, i.author as item_author,
              i.virtual_path as item_virtual_path, i.kind as item_kind, i.room_path,
              a.kind, a.cfi, a.chapter_href, a.chapter_title, a.quote, a.note, a.color,
              a.created_at, a.updated_at
       FROM reading_annotations a
       JOIN library_items i ON i.id = a.item_id
       ORDER BY a.updated_at DESC`
    )
    .all() as Record<string, unknown>[];
  const room = opts.room && opts.room !== "." && opts.room !== "__root__" ? normalizeVPath(opts.room) : "";
  return rows
    .filter((r) => {
      if (opts.itemId && String(r.item_id) !== opts.itemId) return false;
      if (
        room &&
        String(r.room_path) !== room &&
        !String(r.item_virtual_path ?? "").startsWith(`${room}/`)
      ) {
        return false;
      }
      if (opts.kind && opts.kind !== "all") {
        if (opts.kind === "notes") {
          const hasNote = r.kind === "note" || Boolean(String(r.note ?? "").trim());
          if (!hasNote) return false;
        } else if (String(r.kind) !== opts.kind) {
          return false;
        }
      }
      return true;
    })
    .map((r) => ({
      id: String(r.id),
      itemId: String(r.item_id),
      itemTitle: (r.item_title as string) ?? null,
      itemAuthor: (r.item_author as string) ?? null,
      itemVirtualPath: (r.item_virtual_path as string) ?? null,
      itemKind: (r.item_kind as string) ?? null,
      kind: r.kind as ReadingAnnotation["kind"],
      cfi: String(r.cfi ?? ""),
      chapterHref: (r.chapter_href as string) ?? null,
      chapterTitle: (r.chapter_title as string) ?? null,
      quote: String(r.quote ?? ""),
      note: (r.note as string) ?? null,
      color: (r.color as string) ?? null,
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    }));
}

export function syncAnnotationsToMarkdownNode(itemId: string): string | null {
  const item = getLibraryItemNode(itemId);
  if (!item) return null;
  const notesVPath =
    item.notesMdPath || (item.virtualPath ? siblingNotesPath(item.virtualPath) : null);
  if (!notesVPath) return null;
  const sourcePath = item.virtualPath || `rss:${item.rssArticleId || item.id}`;
  const absNotes = resolveContentPath(notesVPath);
  const anns = listAnnotationsNode({ itemId });
  if (anns.length === 0 && !fs.existsSync(absNotes)) return null;

  const byChapter = new Map<string, ReadingAnnotation[]>();
  for (const a of anns) {
    const ch = (a.chapterTitle || "").trim() || "General";
    const list = byChapter.get(ch) ?? [];
    list.push(a);
    byChapter.set(ch, list);
  }

  const lines: string[] = [HIGHLIGHTS_START];
  if (anns.length === 0) {
    lines.push("_No highlights or bookmarks yet._");
  } else {
    const encPath = sourcePath
      .split("/")
      .map((s) => s.replace(/ /g, "%20"))
      .join("/");
    for (const [ch, list] of [...byChapter.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      lines.push("", `## ${ch}`, "");
      for (const a of list) {
        const badge = a.kind === "bookmark" ? "bookmark" : a.color || "yellow";
        const link = `cabinet-read://${encPath}#${a.cfi}`;
        if (a.quote.trim()) {
          for (const ql of a.quote.trim().split("\n")) lines.push(`> ${ql}`);
          lines.push(">");
        }
        lines.push(`> — *${ch}* · [Open in book](${link}) · \`${badge}\``, "");
        if (a.note?.trim()) lines.push(a.note.trim(), "");
      }
    }
  }
  lines.push(HIGHLIGHTS_END);
  const managed = lines.join("\n");

  let finalContent: string;
  if (fs.existsSync(absNotes)) {
    const existing = fs.readFileSync(absNotes, "utf-8");
    const sIdx = existing.indexOf(HIGHLIGHTS_START);
    const eIdx = existing.indexOf(HIGHLIGHTS_END);
    if (sIdx !== -1 && eIdx !== -1 && eIdx >= sIdx) {
      finalContent =
        existing.slice(0, sIdx) + managed + existing.slice(eIdx + HIGHLIGHTS_END.length);
    } else {
      finalContent = `${existing.trimEnd()}\n\n${managed}\n`;
    }
  } else {
    const q = (v: string) => JSON.stringify(v);
    const fm = [
      "---",
      `title: ${q(`${item.title} — Reading Notes`)}`,
      "type: reading-notes",
      `source_type: ${item.kind}`,
      `source_path: ${q(sourcePath)}`,
      ...(item.contentSha256 ? [`source_sha256: ${q(item.contentSha256)}`] : []),
      ...(item.author ? [`author: ${q(item.author)}`] : []),
      `synced_at: ${q(new Date().toISOString())}`,
      "---",
      "",
      `# ${item.title} — Reading Notes`,
      "",
      managed,
      "",
    ];
    finalContent = fm.join("\n");
  }

  fs.mkdirSync(path.dirname(absNotes), { recursive: true });
  fs.writeFileSync(absNotes, finalContent, "utf-8");
  invalidateTreeCache();
  return notesVPath;
}

export function upsertAnnotationNode(
  itemId: string,
  req: {
    id?: string;
    kind: "highlight" | "note" | "bookmark";
    cfi: string;
    chapterHref?: string | null;
    chapterTitle?: string | null;
    quote?: string;
    note?: string | null;
    color?: string | null;
  }
): ReadingAnnotation {
  const db = getDb();
  const id = req.id?.trim() || crypto.randomUUID();
  const now = new Date().toISOString();
  const color = req.color ?? (req.kind === "highlight" ? "yellow" : null);
  db.prepare(
    `INSERT INTO reading_annotations (id, item_id, kind, cfi, chapter_href, chapter_title, quote, note, color, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind,
      cfi = excluded.cfi,
      chapter_href = COALESCE(excluded.chapter_href, reading_annotations.chapter_href),
      chapter_title = COALESCE(excluded.chapter_title, reading_annotations.chapter_title),
      quote = excluded.quote,
      note = excluded.note,
      color = COALESCE(excluded.color, reading_annotations.color),
      updated_at = excluded.updated_at`
  ).run(
    id,
    itemId,
    req.kind,
    req.cfi,
    req.chapterHref ?? null,
    req.chapterTitle ?? null,
    req.quote ?? "",
    req.note ?? null,
    color,
    now,
    now
  );
  syncAnnotationsToMarkdownNode(itemId);
  return listAnnotationsNode({ itemId }).find((a) => a.id === id)!;
}

export function deleteAnnotationNode(itemId: string, annotationId: string): void {
  const db = getDb();
  db.prepare("DELETE FROM reading_annotations WHERE id = ? AND item_id = ?").run(
    annotationId,
    itemId
  );
  syncAnnotationsToMarkdownNode(itemId);
}

export function listShelvesNode(room?: string): LibraryShelf[] {
  const db = getDb();
  const roomNorm = room && room !== "." && room !== "__root__" ? normalizeVPath(room) : "";
  const shelves = db
    .prepare(
      "SELECT id, room_path, name, sort_order, created_at, updated_at FROM library_shelves ORDER BY sort_order ASC, name COLLATE NOCASE ASC"
    )
    .all() as Record<string, unknown>[];
  const members = db
    .prepare(
      `SELECT si.shelf_id, si.item_id, i.cover_sha256
       FROM library_shelf_items si
       JOIN library_items i ON i.id = si.item_id
       ORDER BY si.added_at DESC`
    )
    .all() as { shelf_id: string; item_id: string; cover_sha256: string | null }[];
  const byShelf = new Map<string, { ids: string[]; covers: string[] }>();
  for (const m of members) {
    const entry = byShelf.get(m.shelf_id) ?? { ids: [], covers: [] };
    entry.ids.push(m.item_id);
    if (m.cover_sha256 && entry.covers.length < 4) {
      entry.covers.push(`/api/library/covers/${m.cover_sha256}`);
    }
    byShelf.set(m.shelf_id, entry);
  }
  return shelves
    .filter((s) => !roomNorm || String(s.room_path) === roomNorm)
    .map((s) => {
      const id = String(s.id);
      const m = byShelf.get(id) ?? { ids: [], covers: [] };
      return {
        id,
        roomPath: String(s.room_path ?? ""),
        name: String(s.name ?? ""),
        sortOrder: Number(s.sort_order ?? 0),
        itemIds: m.ids,
        coverUrls: m.covers,
        createdAt: String(s.created_at ?? ""),
        updatedAt: String(s.updated_at ?? ""),
      };
    });
}

export function createShelfNode(roomPath: string, name: string): LibraryShelf {
  const db = getDb();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const normRoom = normalizeVPath(roomPath);
  db.prepare(
    "INSERT INTO library_shelves (id, room_path, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)"
  ).run(id, normRoom, name.trim(), now, now);
  return {
    id,
    roomPath: normRoom,
    name: name.trim(),
    sortOrder: 0,
    itemIds: [],
    coverUrls: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function listVocabularyNode(room?: string): VocabularyEntry[] {
  const db = getDb();
  const roomNorm = room && room !== "." && room !== "__root__" ? normalizeVPath(room) : "";
  const rows = db
    .prepare(
      `SELECT v.id, v.item_id, i.title as item_title, i.virtual_path as item_virtual_path,
              v.room_path, v.word, v.phonetic, v.definition, v.context_quote, v.cfi, v.created_at
       FROM reading_vocabulary v
       LEFT JOIN library_items i ON i.id = v.item_id
       ORDER BY v.created_at DESC`
    )
    .all() as Record<string, unknown>[];
  return rows
    .filter((r) => !roomNorm || String(r.room_path) === roomNorm)
    .map((r) => ({
      id: String(r.id),
      itemId: (r.item_id as string) ?? null,
      itemTitle: (r.item_title as string) ?? null,
      itemVirtualPath: (r.item_virtual_path as string) ?? null,
      roomPath: String(r.room_path ?? ""),
      word: String(r.word ?? ""),
      phonetic: (r.phonetic as string) ?? null,
      definition: (r.definition as string) ?? null,
      contextQuote: (r.context_quote as string) ?? null,
      cfi: (r.cfi as string) ?? null,
      createdAt: String(r.created_at ?? ""),
    }));
}

export interface SavedRssArticleSnapshot {
  itemId: string;
  articleId: string;
  feedId: string;
  feedName: string;
  roomPath: string;
  title: string;
  author: string;
  url: string | null;
  publishedAt: string | null;
  html: string;
  text: string;
  savedAt: string;
}

function slugifyName(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "article"
  );
}

function rssSnapshotPathNode(roomPath: string, itemId: string): string {
  const norm = normalizeVPath(roomPath);
  if (!norm || norm === "__root__") {
    return path.join(DATA_DIR, ".cache", "library", "articles", `${itemId}.json`);
  }
  return path.join(resolveContentPath(norm), ".agents", ".runtime", "library", "articles", `${itemId}.json`);
}

export function saveRssArticleNode(req: {
  roomPath: string;
  articleId: string;
  feedId: string;
  feedName: string;
  title: string;
  authors?: string[];
  url?: string | null;
  publishedAt?: string | null;
  html?: string;
  text?: string;
}): LibraryItem {
  const db = getDb();
  const normRoom = normalizeVPath(req.roomPath || "");
  const room = normRoom === "__root__" ? "" : normRoom;
  const title = (req.title || "Untitled Article").trim();
  const author = (req.authors?.length ? req.authors.join(", ") : req.feedName || "").trim();

  const existing = db
    .prepare(
      "SELECT id FROM library_items WHERE kind = 'rss_article' AND room_path = ? AND rss_article_id = ?"
    )
    .get(room, req.articleId) as { id: string } | undefined;

  const itemId = existing?.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const slug = slugifyName(title);
  const notesMdPath = room ? `${room}/Reading Notes/${slug}.notes.md` : `Reading Notes/${slug}.notes.md`;

  const snap: SavedRssArticleSnapshot = {
    itemId,
    articleId: req.articleId,
    feedId: req.feedId,
    feedName: req.feedName,
    roomPath: room,
    title,
    author,
    url: req.url ?? null,
    publishedAt: req.publishedAt ?? null,
    html: req.html ?? "",
    text: req.text ?? "",
    savedAt: now,
  };
  const snapFile = rssSnapshotPathNode(room, itemId);
  fs.mkdirSync(path.dirname(snapFile), { recursive: true });
  fs.writeFileSync(snapFile, JSON.stringify(snap, null, 2), "utf-8");

  db.prepare(
    `INSERT INTO library_items (id, kind, room_path, rss_article_id, title, author, published_date, notes_md_path, added_at, updated_at)
     VALUES (?, 'rss_article', ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      author = excluded.author,
      published_date = COALESCE(excluded.published_date, library_items.published_date),
      updated_at = excluded.updated_at`
  ).run(itemId, room, req.articleId, title, author, req.publishedAt ?? null, notesMdPath, now, now);

  return getLibraryItemNode(itemId)!;
}

export function getSavedRssArticleNode(itemId: string): SavedRssArticleSnapshot | null {
  const item = getLibraryItemNode(itemId);
  if (!item || item.kind !== "rss_article") return null;
  const snapFile = rssSnapshotPathNode(item.roomPath, itemId);
  if (!fs.existsSync(snapFile)) return null;
  return JSON.parse(fs.readFileSync(snapFile, "utf-8")) as SavedRssArticleSnapshot;
}

export async function searchEpubNode(
  virtualPath: string,
  query: string,
  matchCase = false,
  wholeWord = false,
  limit = 100
) {
  const needleRaw = query.trim();
  if (!needleRaw) return [];
  const abs = resolveContentPath(virtualPath);
  const zip = await JSZip.loadAsync(fs.readFileSync(abs));
  const containerObj = findZipEntry(zip, "META-INF/container.xml");
  let opfPath = "";
  if (containerObj) {
    const parsed = xmlParser.parse(await containerObj.async("string"));
    opfPath = asArray(parsed?.container?.rootfiles?.rootfile)[0]?.["@_full-path"] || "";
  }
  if (!opfPath) opfPath = Object.keys(zip.files).find((k) => k.toLowerCase().endsWith(".opf")) || "";
  const opfObj = opfPath ? findZipEntry(zip, opfPath) : null;
  if (!opfObj) return [];
  const opf = xmlParser.parse(await opfObj.async("string"));
  const byId = new Map<string, string>();
  for (const it of asArray(opf?.package?.manifest?.item)) {
    if (it?.["@_id"] && it?.["@_href"]) byId.set(String(it["@_id"]), String(it["@_href"]));
  }
  const spine = asArray(opf?.package?.spine?.itemref);
  const needle = matchCase ? needleRaw : needleRaw.toLowerCase();
  const out: Array<{
    spineIndex: number;
    href: string;
    chapterTitle: string | null;
    pre: string;
    matchText: string;
    post: string;
    charOffset: number;
  }> = [];

  for (let idx = 0; idx < spine.length && out.length < limit; idx++) {
    const href = byId.get(String(spine[idx]?.["@_idref"] || ""));
    if (!href) continue;
    const full = resolveZipRelative(opfPath, href);
    const obj = findZipEntry(zip, full);
    if (!obj) continue;
    const html = await obj.async("string");
    const plain = html
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const hay = matchCase ? plain : plain.toLowerCase();
    let pos = 0;
    while (pos < hay.length && out.length < limit) {
      const found = hay.indexOf(needle, pos);
      if (found === -1) break;
      const end = found + needle.length;
      const leftOk = !wholeWord || found === 0 || !/\w/.test(plain[found - 1]);
      const rightOk = !wholeWord || end >= plain.length || !/\w/.test(plain[end]);
      if (leftOk && rightOk) {
        out.push({
          spineIndex: idx,
          href: full,
          chapterTitle: null,
          pre: plain.slice(Math.max(0, found - 60), found),
          matchText: plain.slice(found, end),
          post: plain.slice(end, Math.min(plain.length, end + 60)),
          charOffset: found,
        });
      }
      pos = end;
    }
  }
  return out;
}

export async function extractEpubMarkdownBytes(bytes: Uint8Array, fallbackName = "Book") {
  const zip = await JSZip.loadAsync(bytes);
  const containerObj = findZipEntry(zip, "META-INF/container.xml");
  let opfPath = "";
  if (containerObj) {
    const parsed = xmlParser.parse(await containerObj.async("string"));
    opfPath = asArray(parsed?.container?.rootfiles?.rootfile)[0]?.["@_full-path"] || "";
  }
  if (!opfPath) opfPath = Object.keys(zip.files).find((k) => k.toLowerCase().endsWith(".opf")) || "";
  const opfObj = opfPath ? findZipEntry(zip, opfPath) : null;
  if (!opfObj) throw new Error("OPF rootfile not found in EPUB");
  const opf = xmlParser.parse(await opfObj.async("string"));
  const md = opf?.package?.metadata || {};
  const title = textOf(asArray(md.title)[0]) || fallbackName;
  const author = textOf(asArray(md.creator)[0]) || "";
  const language = textOf(asArray(md.language)[0]) || undefined;

  const byId = new Map<string, string>();
  for (const it of asArray(opf?.package?.manifest?.item)) {
    if (it?.["@_id"] && it?.["@_href"]) byId.set(String(it["@_id"]), String(it["@_href"]));
  }
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  const parts: string[] = [
    "---",
    `title: ${JSON.stringify(title)}`,
    ...(author ? [`author: ${JSON.stringify(author)}`] : []),
    "source_type: epub",
    ...(language ? [`language: ${JSON.stringify(language)}`] : []),
    "---",
    "",
    `# ${title}`,
    "",
  ];
  let chapters = 0;
  for (const ref of asArray(opf?.package?.spine?.itemref)) {
    const href = byId.get(String(ref?.["@_idref"] || ""));
    if (!href) continue;
    const full = resolveZipRelative(opfPath, href);
    const obj = findZipEntry(zip, full);
    if (!obj) continue;
    const html = (await obj.async("string")).replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "");
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    const converted = td.turndown(bodyMatch ? bodyMatch[1] : html).trim();
    if (converted) {
      chapters++;
      parts.push(converted, "");
    }
  }
  return { title, author, language, chapters, markdown: parts.join("\n").trimEnd() + "\n" };
}

export async function convertEpubToMarkdownNode(virtualPath: string, destVirtualPath?: string) {
  const normSrc = normalizeVPath(virtualPath);
  const absSrc = resolveContentPath(normSrc);
  const extracted = await extractEpubMarkdownBytes(
    fs.readFileSync(absSrc),
    path.basename(absSrc, path.extname(absSrc))
  );
  const targetVPath = destVirtualPath?.trim()
    ? normalizeVPath(destVirtualPath)
    : `${normSrc.replace(/\.epub$/i, "")}.md`;
  const absDest = resolveContentPath(targetVPath);
  fs.mkdirSync(path.dirname(absDest), { recursive: true });
  fs.writeFileSync(absDest, extracted.markdown, "utf-8");
  invalidateTreeCache();
  return { markdownPath: targetVPath, chapters: extracted.chapters };
}

export interface DictionaryLookupNodeResult {
  word: string;
  phonetic?: string;
  audioUrl?: string;
  meanings: Array<{
    partOfSpeech: string;
    definitions: Array<{ definition: string; example?: string }>;
  }>;
  source: "cache" | "online";
}

function dictionaryCacheFile(): string {
  return path.join(DATA_DIR, ".cache", "library", "dictionaries", "en-cache.json");
}

function readDictionaryCacheNode(): Record<string, DictionaryLookupNodeResult> {
  try {
    const raw = fs.readFileSync(dictionaryCacheFile(), "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function lookupDictionaryWordNode(
  rawWord: string
): Promise<DictionaryLookupNodeResult | null> {
  const key = rawWord
    .trim()
    .replace(/^[^a-zA-Z0-9'-]+|[^a-zA-Z0-9'-]+$/g, "")
    .toLowerCase();
  if (!key || key.length > 64) {
    throw new Error("Invalid dictionary lookup word");
  }

  const cache = readDictionaryCacheNode();
  if (cache[key]) {
    return { ...cache[key], source: "cache" };
  }

  try {
    const res = await safeFetch(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(key)}`,
      { timeoutMs: 10000, headers: { "User-Agent": "Cabinet-Dictionary/1.0" } }
    );
    if (res.status >= 200 && res.status < 300) {
      const text = await res.readText(512 * 1024);
      const arr = JSON.parse(text);
      const first = Array.isArray(arr) ? arr[0] : null;
      if (first) {
        let phonetic: string | undefined =
          typeof first.phonetic === "string" && first.phonetic.trim()
            ? first.phonetic.trim()
            : undefined;
        let audioUrl: string | undefined;
        if (Array.isArray(first.phonetics)) {
          for (const p of first.phonetics) {
            if (!phonetic && typeof p?.text === "string" && p.text.trim()) {
              phonetic = p.text.trim();
            }
            if (
              !audioUrl &&
              typeof p?.audio === "string" &&
              /^https?:\/\//.test(p.audio.trim())
            ) {
              audioUrl = p.audio.trim();
            }
          }
        }
        const meanings: DictionaryLookupNodeResult["meanings"] = [];
        if (Array.isArray(first.meanings)) {
          for (const m of first.meanings.slice(0, 4)) {
            const defs: Array<{ definition: string; example?: string }> = [];
            if (Array.isArray(m?.definitions)) {
              for (const d of m.definitions.slice(0, 4)) {
                if (typeof d?.definition === "string" && d.definition.trim()) {
                  defs.push({
                    definition: d.definition.trim(),
                    ...(typeof d.example === "string" && d.example.trim()
                      ? { example: d.example.trim() }
                      : {}),
                  });
                }
              }
            }
            if (defs.length > 0) {
              meanings.push({
                partOfSpeech: typeof m.partOfSpeech === "string" ? m.partOfSpeech.trim() : "",
                definitions: defs,
              });
            }
          }
        }
        if (meanings.length > 0) {
          const result: DictionaryLookupNodeResult = {
            word: typeof first.word === "string" ? first.word : key,
            phonetic,
            audioUrl,
            meanings,
            source: "online",
          };
          cache[key] = { ...result, source: "cache" };
          const cacheFile = dictionaryCacheFile();
          fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
          fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2), "utf-8");
          return result;
        }
      }
    } else {
      res.dispose();
    }
  } catch {
    // Fall through to local saved vocabulary.
  }

  const db = getDb();
  const saved = db
    .prepare(
      "SELECT word, phonetic, definition FROM reading_vocabulary WHERE lower(word) = ? AND definition IS NOT NULL AND trim(definition) != '' ORDER BY created_at DESC LIMIT 1"
    )
    .get(key) as { word: string; phonetic: string | null; definition: string } | undefined;
  if (saved) {
    return {
      word: saved.word,
      phonetic: saved.phonetic ?? undefined,
      meanings: [{ partOfSpeech: "saved", definitions: [{ definition: saved.definition }] }],
      source: "cache",
    };
  }
  return null;
}

export interface OpdsCatalogNode {
  id: string;
  name: string;
  url: string;
  description: string | null;
  kind: string;
  createdAt: string;
}

export interface OpdsEntryNode {
  id: string;
  title: string;
  author: string;
  summary: string | null;
  coverUrl: string | null;
  epubUrl: string | null;
  navigationUrl: string | null;
  published: string | null;
  language: string | null;
  categories: string[];
}

export interface OpdsFeedNode {
  title: string;
  feedUrl: string;
  nextUrl: string | null;
  searchUrl: string | null;
  entries: OpdsEntryNode[];
}

export function listOpdsCatalogsNode(): OpdsCatalogNode[] {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT id, name, url, description, kind, created_at FROM opds_catalogs ORDER BY CASE WHEN kind = 'builtin' THEN 0 ELSE 1 END, created_at ASC"
    )
    .all() as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    url: String(r.url),
    description: (r.description as string) ?? null,
    kind: String(r.kind ?? "custom"),
    createdAt: String(r.created_at ?? ""),
  }));
}

export function addOpdsCatalogNode(
  name: string,
  url: string,
  description?: string
): OpdsCatalogNode {
  const trimmedName = name.trim();
  const trimmedUrl = url.trim();
  if (!trimmedName) throw new Error("Catalog name is required");
  assertPublicHttpUrl(trimmedUrl);
  const id = `opds-${crypto.randomUUID().replace(/-/g, "")}`;
  const now = new Date().toISOString();
  const desc = description?.trim() || null;
  const db = getDb();
  db.prepare(
    "INSERT INTO opds_catalogs (id, name, url, description, kind, created_at) VALUES (?, ?, ?, ?, 'custom', ?)"
  ).run(id, trimmedName, trimmedUrl, desc, now);
  return { id, name: trimmedName, url: trimmedUrl, description: desc, kind: "custom", createdAt: now };
}

export function deleteOpdsCatalogNode(id: string): void {
  const db = getDb();
  db.prepare("DELETE FROM opds_catalogs WHERE id = ? AND kind != 'builtin'").run(id);
}

function resolveOpdsHref(baseUrl: string, href?: string): string | null {
  if (!href?.trim()) return null;
  try {
    return new URL(href.trim(), baseUrl).toString();
  } catch {
    return null;
  }
}

function stripTagsNode(input: string): string {
  return input.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

export async function browseOpdsFeedNode(rawUrl: string): Promise<OpdsFeedNode> {
  const res = await safeFetch(rawUrl.trim(), {
    timeoutMs: 20000,
    maxRedirects: 5,
    headers: {
      "User-Agent": "Cabinet-Library/1.0 (+https://runcabinet.com)",
      Accept:
        "application/atom+xml, application/opds+json, application/xml, text/xml;q=0.9, application/json;q=0.8",
    },
  });
  if (res.status < 200 || res.status >= 300) {
    res.dispose();
    throw new Error(`OPDS server returned HTTP ${res.status}`);
  }
  const body = await res.readText(10 * 1024 * 1024);
  const baseUrl = res.finalUrl || rawUrl.trim();
  const trimmed = body.trimStart();

  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed);
    const title = String(parsed?.metadata?.title || "OPDS Catalog");
    let nextUrl: string | null = null;
    let searchUrl: string | null = null;
    for (const l of asArray(parsed?.links)) {
      const rel = String(l?.rel || "").toLowerCase();
      const href = resolveOpdsHref(baseUrl, l?.href);
      if (rel === "next" && href && !nextUrl) nextUrl = href;
      if (rel === "search" && href && !searchUrl) searchUrl = href;
    }
    const entries: OpdsEntryNode[] = [];
    for (const [idx, nav] of asArray(parsed?.navigation).entries()) {
      const href = resolveOpdsHref(baseUrl, nav?.href);
      if (!nav?.title || !href) continue;
      entries.push({
        id: `nav-${idx}`,
        title: String(nav.title),
        author: "",
        summary: null,
        coverUrl: null,
        epubUrl: null,
        navigationUrl: href,
        published: null,
        language: null,
        categories: [],
      });
    }
    for (const [idx, pub] of asArray(parsed?.publications).entries()) {
      const meta = pub?.metadata || {};
      if (!meta.title) continue;
      const authors = asArray(meta.author)
        .map((a) => (typeof a === "string" ? a : a?.name || ""))
        .filter(Boolean)
        .join(", ");
      const coverUrl =
        resolveOpdsHref(baseUrl, asArray(pub?.images)[0]?.href) ?? null;
      const epubLink = asArray(pub?.links).find((l) =>
        String(l?.type || "").toLowerCase().includes("application/epub+zip")
      );
      entries.push({
        id: String(meta.identifier || `pub-${idx}`),
        title: String(meta.title),
        author: authors,
        summary: meta.description ? stripTagsNode(String(meta.description)) : null,
        coverUrl,
        epubUrl: resolveOpdsHref(baseUrl, epubLink?.href),
        navigationUrl: null,
        published: meta.published ? String(meta.published) : null,
        language: meta.language ? String(meta.language) : null,
        categories: [],
      });
    }
    return { title, feedUrl: baseUrl, nextUrl, searchUrl, entries };
  }

  const parsed = xmlParser.parse(trimmed);
  const feed = parsed?.feed || {};
  const title = textOf(feed.title) || "OPDS Catalog";
  let nextUrl: string | null = null;
  let searchUrl: string | null = null;
  for (const l of asArray(feed.link)) {
    const rel = String(l?.["@_rel"] || "").toLowerCase();
    const mime = String(l?.["@_type"] || "").toLowerCase();
    const href = resolveOpdsHref(baseUrl, l?.["@_href"]);
    if (!href) continue;
    if (rel === "next" && !nextUrl) nextUrl = href;
    if (rel === "search" && !searchUrl && (mime.includes("atom+xml") || href.includes("{searchTerms}"))) {
      searchUrl = href;
    }
  }
  const entries: OpdsEntryNode[] = [];
  for (const [idx, e] of asArray(feed.entry).entries()) {
    const eTitle = textOf(e?.title).trim();
    if (!eTitle) continue;
    let coverUrl: string | null = null;
    let coverIsThumb = false;
    let epubUrl: string | null = null;
    let navigationUrl: string | null = null;
    for (const l of asArray(e?.link)) {
      const rel = String(l?.["@_rel"] || "").toLowerCase();
      const mime = String(l?.["@_type"] || "").toLowerCase();
      const href = resolveOpdsHref(baseUrl, l?.["@_href"]);
      if (!href) continue;
      if (rel.includes("opds-spec.org/image/thumbnail") || rel === "http://opds-spec.org/thumbnail") {
        if (!coverUrl) {
          coverUrl = href;
          coverIsThumb = true;
        }
      } else if (rel.includes("opds-spec.org/image") || (mime.startsWith("image/") && (!rel || rel.includes("cover")))) {
        if (!coverUrl || coverIsThumb) {
          coverUrl = href;
          coverIsThumb = false;
        }
      }
      if (mime.includes("application/epub+zip") && !rel.includes("sample")) {
        if (!epubUrl || rel.includes("open-access")) epubUrl = href;
      }
      if (
        (mime.includes("application/atom+xml") || mime.includes("application/opds+json")) &&
        rel !== "self" &&
        rel !== "alternate" &&
        !rel.includes("acquisition")
      ) {
        if (!navigationUrl || rel === "subsection") navigationUrl = href;
      }
    }
    if (!epubUrl && !navigationUrl) continue;
    const authors = asArray(e?.author)
      .map((a) => textOf(a?.name || a))
      .filter(Boolean)
      .join(", ");
    const rawSummary = textOf(e?.summary) || textOf(e?.content);
    const categories = asArray(e?.category)
      .map((c) => String(c?.["@_label"] || c?.["@_term"] || "").trim())
      .filter(Boolean);
    entries.push({
      id: textOf(e?.id) || `entry-${idx + 1}`,
      title: eTitle,
      author: authors,
      summary: rawSummary ? stripTagsNode(rawSummary) : null,
      coverUrl,
      epubUrl,
      navigationUrl,
      published: textOf(e?.published) || textOf(e?.updated) || null,
      language: textOf(e?.language) || null,
      categories,
    });
  }
  return { title, feedUrl: baseUrl, nextUrl, searchUrl, entries };
}

export async function downloadOpdsEpubNode(
  rawUrl: string,
  title: string,
  roomPath?: string
): Promise<LibraryItem> {
  const res = await safeFetch(rawUrl.trim(), {
    timeoutMs: 60000,
    maxRedirects: 6,
    headers: { "User-Agent": "Cabinet-Library/1.0 (+https://runcabinet.com)" },
  });
  if (res.status < 200 || res.status >= 300) {
    res.dispose();
    throw new Error(`EPUB download returned HTTP ${res.status}`);
  }
  const buf = res.readBuffer
    ? await res.readBuffer(200 * 1024 * 1024)
    : Buffer.from(await res.readText(200 * 1024 * 1024), "binary");
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    throw new Error("Downloaded file is not a valid EPUB archive");
  }
  const cleanRoom =
    roomPath && roomPath !== "." && roomPath !== "__root__"
      ? normalizeVPath(roomPath)
      : "";
  const baseDir = cleanRoom ? `${cleanRoom}/Books` : "Books";
  const destDirAbs = resolveContentPath(baseDir);
  fs.mkdirSync(destDirAbs, { recursive: true });
  const stem =
    title
      .trim()
      .replace(/[^a-zA-Z0-9 _-]+/g, "")
      .replace(/\s+/g, " ")
      .slice(0, 100)
      .trim() || `book-${crypto.randomUUID().slice(0, 8)}`;
  let vpath = `${baseDir}/${stem}.epub`;
  let abs = resolveContentPath(vpath);
  let n = 2;
  while (fs.existsSync(abs) && n < 1000) {
    vpath = `${baseDir}/${stem} (${n}).epub`;
    abs = resolveContentPath(vpath);
    n++;
  }
  fs.writeFileSync(abs, buf);
  invalidateTreeCache();
  return indexFileItemNode(vpath);
}
