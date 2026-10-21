import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { DocumentError } from "@/lib/documents/errors";
import { CABINET_INTERNAL_DIR } from "@/lib/storage/path-utils";

import type {
  ExportArtifactMeta,
  ExportFormat,
  ExportSnapshotManifest,
} from "./document-export";

export const EXPORT_CACHE_DIR = path.join(CABINET_INTERNAL_DIR, "documents", "exports");
export const EXPORT_CACHE_MAX_BYTES = 200 * 1024 * 1024;
export const EXPORT_ARTIFACT_TTL_MS = 24 * 60 * 60 * 1000;
export const EXPORT_META_MAX_BYTES = 1024 * 1024;
export const EXPORT_MANIFEST_MAX_BYTES = 20 * 1024 * 1024;
export const EXPORT_MAX_DEPENDENCIES = 1000;
const EVICT_INTERVAL_MS = 60_000;

const KEY_RE = /^[a-f0-9]{32}$/;
const ENTRY_RE = /^([a-f0-9]{32})\.(bin|json|snapshots\.json)$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const FILENAME_RE = /^[^\x00-\x1f\x7f/\\]{1,255}$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const ALLOWED_OUTPUT: Record<ExportFormat, Readonly<Record<string, string>>> = {
  docx: {
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".zip": "application/zip",
  },
  pdf: { ".pdf": "application/pdf", ".zip": "application/zip" },
  tex: { ".tex": "application/x-tex", ".zip": "application/zip" },
  html: { ".html": "text/html" },
  markdown: { ".zip": "application/zip" },
};

export interface ExportCacheOptions {
  now?: () => number;
  cacheMaxBytes?: number;
  ttlMs?: number;
  afterBinRename?: () => void;
}

export interface ExportPublishInput {
  key: string;
  format: ExportFormat;
  filename: string;
  contentType: string;
  documentPath: string;
  roomPath: string;
  rootIdentity: string;
  dependencies: string[];
  artifactPath: string;
  snapshots: Buffer;
}

let lockTail: Promise<unknown> = Promise.resolve();
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = lockTail.then(fn);
  lockTail = next.then(() => undefined, () => undefined);
  return next;
}

let lastEvictAt = 0;

function baseName(key: string): string {
  return path.join(EXPORT_CACHE_DIR, key);
}

function metaStructure(meta: unknown): ExportArtifactMeta | null {
  const m = meta as ExportArtifactMeta;
  if (!m || typeof m !== "object" || m.version !== 1) return null;
  if (typeof m.key !== "string" || !KEY_RE.test(m.key)) return null;
  if (typeof m.filename !== "string" || !FILENAME_RE.test(m.filename)) return null;
  if (typeof m.contentType !== "string") return null;
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_OUTPUT, m.format)) return null;
  const mime = ALLOWED_OUTPUT[m.format][path.posix.extname(m.filename).toLowerCase()];
  if (mime === undefined || mime !== m.contentType) return null;
  if (typeof m.documentPath !== "string" || !m.documentPath) return null;
  if (typeof m.roomPath !== "string" || !m.roomPath) return null;
  if (typeof m.rootIdentity !== "string" || !SHA_RE.test(m.rootIdentity)) return null;
  if (!Array.isArray(m.dependencies)
    || m.dependencies.length === 0
    || m.dependencies.length > EXPORT_MAX_DEPENDENCIES
    || !m.dependencies.every((d) => typeof d === "string" && d.length > 0)
    || !m.dependencies.includes(m.documentPath)) {
    return null;
  }
  const created = Date.parse(m.createdAt);
  const expires = Date.parse(m.expiresAt);
  if (!Number.isFinite(created) || !Number.isFinite(expires) || expires <= created) return null;
  if (typeof m.artifactSha256 !== "string" || !SHA_RE.test(m.artifactSha256)) return null;
  if (typeof m.snapshotsSha256 !== "string" || !SHA_RE.test(m.snapshotsSha256)) return null;
  if (!Number.isSafeInteger(m.artifactBytes) || m.artifactBytes <= 0) return null;
  if (!Number.isSafeInteger(m.snapshotsBytes) || m.snapshotsBytes < 0) return null;
  if (m.snapshotsBytes > EXPORT_MANIFEST_MAX_BYTES) return null;
  if (m.artifactBytes + m.snapshotsBytes > EXPORT_CACHE_MAX_BYTES) return null;
  return m;
}

function validateMeta(meta: unknown, now: number, expectedKey: string): ExportArtifactMeta | null {
  const m = metaStructure(meta);
  if (!m || m.key !== expectedKey) return null;
  if (Date.parse(m.expiresAt) <= now) return null;
  return m;
}

async function readBoundedFile(absPath: string, maxBytes: number): Promise<Buffer | null> {
  let handle;
  try {
    const stat = await fsp.lstat(absPath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    handle = await fsp.open(absPath, fs.constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > maxBytes) return null;
    const buffer = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || after.ino !== before.ino || after.dev !== before.dev || offset !== before.size) {
      return null;
    }
    return buffer.subarray(0, offset);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function hashFileBound(absPath: string, expectedBytes: number): Promise<string | null> {
  let handle;
  try {
    const stat = await fsp.lstat(absPath);
    if (!stat.isFile() || stat.size !== expectedBytes) return null;
    handle = await fsp.open(absPath, fs.constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size !== expectedBytes) return null;
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(1, expectedBytes)));
    let offset = 0;
    while (offset < expectedBytes) {
      const { bytesRead } = await handle.read(
        buf, 0, Math.min(buf.length, expectedBytes - offset), offset,
      );
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== expectedBytes || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino || after.dev !== before.dev) {
      return null;
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readMeta(key: string, now: number): Promise<ExportArtifactMeta | null> {
  if (!KEY_RE.test(key)) return null;
  const raw = await readBoundedFile(`${baseName(key)}.json`, EXPORT_META_MAX_BYTES);
  if (!raw) return null;
  try {
    return validateMeta(JSON.parse(raw.toString("utf8")), now, key);
  } catch {
    return null;
  }
}

async function verifyEntryFiles(meta: ExportArtifactMeta): Promise<boolean> {
  const base = baseName(meta.key);
  const artifactHash = await hashFileBound(`${base}.bin`, meta.artifactBytes);
  if (artifactHash !== meta.artifactSha256) return false;
  const snapshotsHash = await hashFileBound(`${base}.snapshots.json`, meta.snapshotsBytes);
  return snapshotsHash === meta.snapshotsSha256;
}

interface CacheGroup {
  key: string;
  files: string[];
  bytes: number;
  createdAt: number;
  expired: boolean;
}

async function evictLocked(
  opts: { now: number; maxBytes: number; protectKey?: string },
): Promise<void> {
  let entries;
  try {
    entries = await fsp.readdir(EXPORT_CACHE_DIR, { withFileTypes: true });
  } catch {
    return;
  }
  const groups = new Map<string, CacheGroup>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = ENTRY_RE.exec(entry.name);
    if (!match) continue;
    const key = match[1]!;
    const abs = path.join(EXPORT_CACHE_DIR, entry.name);
    const stat = await fsp.lstat(abs).catch(() => null);
    if (!stat?.isFile()) continue;
    const group = groups.get(key)
      ?? { key, files: [], bytes: 0, createdAt: Number.MAX_SAFE_INTEGER, expired: true };
    group.files.push(abs);
    group.bytes += stat.size;
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const raw = await readBoundedFile(`${baseName(group.key)}.json`, EXPORT_META_MAX_BYTES);
    if (raw) {
      try {
        const meta = JSON.parse(raw.toString("utf8")) as ExportArtifactMeta;
        const expires = Date.parse(meta?.expiresAt ?? "");
        const created = Date.parse(meta?.createdAt ?? "");
        if (Number.isFinite(expires) && expires > opts.now) group.expired = false;
        if (Number.isFinite(created)) group.createdAt = created;
      } catch {
        /* corrupt metadata keeps the group expired */
      }
    }
  }
  let total = [...groups.values()].reduce((n, g) => n + g.bytes, 0);
  const ordered = [...groups.values()].sort((a, b) =>
    (a.expired === b.expired ? 0 : a.expired ? -1 : 1) || a.createdAt - b.createdAt,
  );
  for (const group of ordered) {
    if (!group.expired && total <= opts.maxBytes) break;
    if (group.key === opts.protectKey) continue;
    for (const file of group.files) await fsp.rm(file, { force: true }).catch(() => {});
    total -= group.bytes;
  }
}

async function maybeEvict(opts: ExportCacheOptions): Promise<void> {
  const now = opts.now?.() ?? Date.now();
  if (now - lastEvictAt < EVICT_INTERVAL_MS) return;
  lastEvictAt = now;
  await withLock(() =>
    evictLocked({ now, maxBytes: opts.cacheMaxBytes ?? EXPORT_CACHE_MAX_BYTES }),
  ).catch(() => {});
}

async function copyToStage(
  source: string,
  dest: string,
  maxBytes: number,
): Promise<{ sha256: string; bytes: number }> {
  let reader;
  try {
    reader = await fsp.open(source, fs.constants.O_RDONLY | NOFOLLOW);
  } catch {
    throw new DocumentError("worker-failed", "Export output could not be read for publication");
  }
  let writer;
  try {
    writer = await fsp.open(dest, "wx");
  } catch (err) {
    await reader.close().catch(() => {});
    throw err;
  }
  const hash = crypto.createHash("sha256");
  let offset = 0;
  try {
    const before = await reader.stat();
    if (!before.isFile() || before.size <= 0 || before.size > maxBytes) {
      throw new DocumentError("too-large", "Export output exceeds the artifact cache limit");
    }
    const buf = Buffer.allocUnsafe(Math.min(256 * 1024, before.size));
    while (true) {
      const { bytesRead } = await reader.read(buf, 0, buf.length, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      if (offset > maxBytes || offset > before.size) {
        throw new DocumentError("conflict", "Export output changed while being published");
      }
      hash.update(buf.subarray(0, bytesRead));
      let written = 0;
      while (written < bytesRead) {
        const result = await writer.write(buf, written, bytesRead - written, offset - bytesRead + written);
        if (result.bytesWritten <= 0) {
          throw new DocumentError("worker-failed", "Export output could not be staged");
        }
        written += result.bytesWritten;
      }
    }
    const after = await reader.stat();
    if (offset !== before.size || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino || after.dev !== before.dev) {
      throw new DocumentError("conflict", "Export output changed while being published");
    }
    await writer.sync();
    return { sha256: hash.digest("hex"), bytes: offset };
  } finally {
    await reader.close().catch(() => {});
    await writer.close().catch(() => {});
  }
}

function assertPublishInput(input: ExportPublishInput): void {
  if (!KEY_RE.test(input.key)) {
    throw new DocumentError("invalid", "Export artifact key is malformed");
  }
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_OUTPUT, input.format)) {
    throw new DocumentError("invalid", "Export output does not match its declared format");
  }
  const mime = ALLOWED_OUTPUT[input.format][path.posix.extname(input.filename).toLowerCase()];
  if (!FILENAME_RE.test(input.filename) || mime === undefined || mime !== input.contentType) {
    throw new DocumentError("invalid", "Export output does not match its declared format");
  }
  if (typeof input.documentPath !== "string" || !input.documentPath
    || typeof input.roomPath !== "string" || !input.roomPath
    || typeof input.rootIdentity !== "string" || !SHA_RE.test(input.rootIdentity)
    || !Array.isArray(input.dependencies)
    || input.dependencies.length === 0
    || input.dependencies.length > EXPORT_MAX_DEPENDENCIES
    || !input.dependencies.every((d) => typeof d === "string" && d.length > 0)
    || !input.dependencies.includes(input.documentPath)) {
    throw new DocumentError("invalid", "Export metadata is malformed");
  }
}

export async function publishExportArtifact(
  input: ExportPublishInput,
  opts: ExportCacheOptions = {},
): Promise<ExportArtifactMeta> {
  const now = opts.now?.() ?? Date.now();
  const ttl = opts.ttlMs ?? EXPORT_ARTIFACT_TTL_MS;
  const maxBytes = opts.cacheMaxBytes ?? EXPORT_CACHE_MAX_BYTES;
  assertPublishInput(input);
  if (!Buffer.isBuffer(input.snapshots) || input.snapshots.length > EXPORT_MANIFEST_MAX_BYTES) {
    throw new DocumentError("too-large", "Export snapshots exceed the manifest limit");
  }
  const source = await fsp.lstat(input.artifactPath).catch(() => null);
  if (!source?.isFile() || !Number.isFinite(source.size) || source.size <= 0) {
    throw new DocumentError("worker-failed", "Export output is missing or not a regular file");
  }
  if (source.size + input.snapshots.length > maxBytes) {
    throw new DocumentError("too-large", "Export output exceeds the artifact cache limit");
  }

  const stagedId = crypto.randomUUID();
  const stagedBin = path.join(EXPORT_CACHE_DIR, `.pub-${stagedId}.bin`);
  const stagedSnapshots = path.join(EXPORT_CACHE_DIR, `.pub-${stagedId}.snapshots`);
  const stagedMeta = path.join(EXPORT_CACHE_DIR, `.pub-${stagedId}.json`);
  const staged = [stagedBin, stagedSnapshots, stagedMeta];
  const createdFinal: string[] = [];
  const cleanPartial = async (): Promise<void> => {
    await Promise.all(
      [...staged, ...createdFinal].map((file) => fsp.rm(file, { force: true }).catch(() => {})),
    );
  };
  return withLock(async () => {
    try {
      await fsp.mkdir(EXPORT_CACHE_DIR, { recursive: true });
      const base = baseName(input.key);
      for (const dest of [`${base}.bin`, `${base}.snapshots.json`, `${base}.json`]) {
        if (await fsp.lstat(dest).then(() => true, () => false)) {
          throw new DocumentError("conflict", "Export artifact key already exists");
        }
      }
      const copied = await copyToStage(input.artifactPath, stagedBin, maxBytes);
      await fsp.writeFile(stagedSnapshots, input.snapshots);
      {
        const handle = await fsp.open(stagedSnapshots, "r+");
        try {
          await handle.sync();
        } finally {
          await handle.close().catch(() => {});
        }
      }
      const meta: ExportArtifactMeta = {
        version: 1,
        key: input.key,
        filename: input.filename,
        contentType: input.contentType,
        format: input.format,
        documentPath: input.documentPath,
        roomPath: input.roomPath,
        rootIdentity: input.rootIdentity,
        dependencies: input.dependencies,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttl).toISOString(),
        artifactSha256: copied.sha256,
        artifactBytes: copied.bytes,
        snapshotsSha256: crypto.createHash("sha256").update(input.snapshots).digest("hex"),
        snapshotsBytes: input.snapshots.length,
      };
      const metaBytes = Buffer.from(JSON.stringify(meta), "utf8");
      if (metaBytes.length > EXPORT_META_MAX_BYTES) {
        throw new DocumentError("too-large", "Export metadata exceeds the limit");
      }
      const total = copied.bytes + input.snapshots.length + metaBytes.length;
      if (total > maxBytes) {
        throw new DocumentError("too-large", "Export output exceeds the artifact cache limit");
      }
      if (metaStructure(meta) === null) {
        throw new DocumentError("invalid", "Export metadata is malformed");
      }
      await fsp.writeFile(stagedMeta, metaBytes);
      {
        const handle = await fsp.open(stagedMeta, "r+");
        try {
          await handle.sync();
        } finally {
          await handle.close().catch(() => {});
        }
      }
      await evictLocked({ now, maxBytes: maxBytes - total, protectKey: input.key });
      await fsp.rename(stagedBin, `${base}.bin`);
      createdFinal.push(`${base}.bin`);
      opts.afterBinRename?.();
      await fsp.rename(stagedSnapshots, `${base}.snapshots.json`);
      createdFinal.push(`${base}.snapshots.json`);
      await fsp.rename(stagedMeta, `${base}.json`);
      createdFinal.push(`${base}.json`);
      return meta;
    } catch (err) {
      await cleanPartial();
      throw err;
    }
  });
}

export async function getExportArtifact(
  key: string,
  opts: ExportCacheOptions = {},
): Promise<{ meta: ExportArtifactMeta; absPath: string } | null> {
  await maybeEvict(opts);
  const meta = await readMeta(key, opts.now?.() ?? Date.now());
  if (!meta) return null;
  if (!await verifyEntryFiles(meta)) return null;
  return { meta, absPath: `${baseName(key)}.bin` };
}

export async function getExportManifest(
  key: string,
  opts: ExportCacheOptions = {},
): Promise<{ meta: ExportArtifactMeta; manifest: ExportSnapshotManifest } | null> {
  await maybeEvict(opts);
  const meta = await readMeta(key, opts.now?.() ?? Date.now());
  if (!meta) return null;
  if (!await verifyEntryFiles(meta)) return null;
  const raw = await readBoundedFile(`${baseName(key)}.snapshots.json`, EXPORT_MANIFEST_MAX_BYTES);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw.toString("utf8"));
    const candidate = parsed as ExportSnapshotManifest;
    if (!candidate || candidate.version !== 1 || typeof candidate.snapshots !== "object"
      || candidate.snapshots === null || Array.isArray(candidate.snapshots)) {
      return null;
    }
    return { meta, manifest: candidate };
  } catch {
    return null;
  }
}
