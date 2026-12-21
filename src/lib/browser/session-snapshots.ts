import { randomUUID } from "node:crypto";
import fs from "fs/promises";
import path from "path";

export const SESSIONS_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_SNAPSHOTS_PER_ROOM = 20;
export const DEFAULT_RETENTION_DAYS = 30;
export const MAX_ITEMS_PER_SNAPSHOT = 200;
export const MAX_STORE_BYTES = 2 * 1024 * 1024;
export const MAX_SNAPSHOT_NAME_LEN = 120;
export const MAX_TITLE_LEN = 300;
export const MAX_GROUP_LEN = 80;

export type ResearchSessionSettings = {
  enabled: boolean;
  autoSnapshotsEnabled: boolean;
  graphIngestionEnabled: boolean;
  maxSnapshotsPerRoom: number;
  retentionDays: number;
};

export type SessionSnapshotItem = {
  id: string;
  url: string;
  title: string;
  order: number;
  group?: string;
};

export type ResearchSessionSnapshot = {
  version: number;
  id: string;
  workspaceId: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  activeItemId?: string;
  items: SessionSnapshotItem[];
};

export type SessionSnapshotStoreFile = {
  version: number;
  snapshots: ResearchSessionSnapshot[];
};

export type SessionSnapshotCandidateItem = {
  id?: string;
  url: string;
  title?: string;
  group?: string;
  private?: boolean;
  incognito?: boolean;
  agentOwned?: boolean;
};

export type CreateSessionSnapshotInput = {
  name: string;
  room?: string;
  activeItemId?: string;
  privateSession?: boolean;
  incognito?: boolean;
  items: SessionSnapshotCandidateItem[];
};

export type SessionSnapshotPreviewItem = {
  id: string;
  url: string;
  title: string;
  order: number;
  group?: string;
  isActive: boolean;
  alreadyOpen: boolean;
  duplicateInSnapshot: boolean;
};

export type SessionSnapshotPreview = {
  snapshotId: string;
  name: string;
  workspaceId: string;
  createdAt: string;
  expiresAt: string;
  activeItemId?: string;
  items: SessionSnapshotPreviewItem[];
  skippedUnsafeCount: number;
  reactivatesAgents: false;
};

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "auth",
  "authorization",
  "apikey",
  "key",
  "secret",
  "password",
  "passwd",
  "pwd",
  "session",
  "sessionid",
  "sid",
  "jwt",
  "code",
  "oauth",
  "sig",
  "signature",
  "credential",
  "bearer",
  "cookie",
  "csrf",
  "xsrf",
  "nonce",
  "state",
  "xamzsignature",
  "xamzcredential",
  "xamzsecuritytoken",
  "xgoogsignature",
  "xgoogcredential",
]);

const SENSITIVE_QUERY_SUFFIXES = [
  "_token",
  "_key",
  "_secret",
  "_sig",
  "_signature",
  "_auth",
];

export const DEFAULT_SESSION_SETTINGS: ResearchSessionSettings = {
  enabled: false,
  autoSnapshotsEnabled: false,
  graphIngestionEnabled: false,
  maxSnapshotsPerRoom: DEFAULT_MAX_SNAPSHOTS_PER_ROOM,
  retentionDays: DEFAULT_RETENTION_DAYS,
};

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

export function clampSessionSettings(input: Partial<ResearchSessionSettings> | null | undefined): ResearchSessionSettings {
  return {
    enabled: input?.enabled === true,
    autoSnapshotsEnabled: input?.autoSnapshotsEnabled === true,
    graphIngestionEnabled: input?.graphIngestionEnabled === true,
    maxSnapshotsPerRoom: clampInt(input?.maxSnapshotsPerRoom, 1, 100, DEFAULT_MAX_SNAPSHOTS_PER_ROOM),
    retentionDays: clampInt(input?.retentionDays, 1, 365, DEFAULT_RETENTION_DAYS),
  };
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

function isSensitiveQueryKey(rawKey: string): boolean {
  const decoded = safeDecode(rawKey).toLowerCase();
  if (SENSITIVE_QUERY_SUFFIXES.some((s) => decoded.endsWith(s))) return true;
  const normalized = decoded.replace(/[-_]/g, "");
  return SENSITIVE_QUERY_KEYS.has(normalized);
}

function looksLikeJwt(val: string): boolean {
  if (!val.startsWith("eyJ")) return false;
  const parts = val.split(".");
  if (parts.length !== 3) return false;
  return parts.every((p) => p.length > 0 && /^[A-Za-z0-9_-]+$/.test(p));
}

function isSensitiveQueryValue(rawVal: string): boolean {
  const trimmed = safeDecode(rawVal).trim();
  if (!trimmed) return false;
  if (looksLikeJwt(trimmed)) return true;
  return (
    trimmed.startsWith("sk-") ||
    trimmed.startsWith("ghp_") ||
    trimmed.startsWith("gho_") ||
    trimmed.startsWith("github_pat_") ||
    trimmed.startsWith("AIza") ||
    trimmed.startsWith("AKIA") ||
    trimmed.toLowerCase().startsWith("bearer ")
  );
}

export function sanitizeSnapshotUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.host.includes("@") || !parsed.hostname) return null;
  parsed.hash = "";
  const rawQuery = parsed.search.startsWith("?") ? parsed.search.slice(1) : "";
  const kept: string[] = [];
  if (rawQuery) {
    for (const pair of rawQuery.split("&")) {
      if (!pair) continue;
      const eqIdx = pair.indexOf("=");
      const k = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
      const v = eqIdx >= 0 ? pair.slice(eqIdx + 1) : "";
      if (!isSensitiveQueryKey(k) && !isSensitiveQueryValue(v)) {
        kept.push(pair);
      }
    }
  }
  const pathPart = parsed.pathname || "/";
  const base = `${parsed.protocol}//${parsed.host.toLowerCase()}${pathPart}`;
  return kept.length > 0 ? `${base}?${kept.join("&")}` : base;
}

function normalizeUrlForCompare(sanitizedUrl: string): string {
  try {
    const parsed = new URL(sanitizedUrl);
    parsed.hash = "";
    const p = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${p}${parsed.search}`;
  } catch {
    return sanitizedUrl;
  }
}

export function buildSanitizedSnapshot(
  workspaceId: string,
  input: CreateSessionSnapshotInput,
  settings: ResearchSessionSettings,
  nowMs = Date.now(),
): { ok: true; snapshot: ResearchSessionSnapshot; excludedCount: number } | { ok: false; code: string; error: string } {
  if (input.privateSession === true || input.incognito === true) {
    return {
      ok: false,
      code: "private_session_excluded",
      error: "Private or incognito sessions cannot be saved as snapshots",
    };
  }
  const name = (input.name ?? "").trim().slice(0, MAX_SNAPSHOT_NAME_LEN);
  if (!name) {
    return { ok: false, code: "invalid_name", error: "Snapshot name cannot be empty" };
  }
  let excludedCount = 0;
  const kept: SessionSnapshotItem[] = [];
  const usedIds = new Set<string>();
  for (const candidate of Array.isArray(input.items) ? input.items : []) {
    if (kept.length >= MAX_ITEMS_PER_SNAPSHOT) {
      excludedCount += 1;
      continue;
    }
    if (candidate.private === true || candidate.incognito === true || candidate.agentOwned === true) {
      excludedCount += 1;
      continue;
    }
    const cleanUrl = typeof candidate.url === "string" ? sanitizeSnapshotUrl(candidate.url) : null;
    if (!cleanUrl) {
      excludedCount += 1;
      continue;
    }
    const requestedId = typeof candidate.id === "string" ? candidate.id.trim() : "";
    let id = requestedId && !usedIds.has(requestedId) ? requestedId : `snap-item-${randomUUID().replace(/-/g, "")}`;
    while (usedIds.has(id)) {
      id = `snap-item-${randomUUID().replace(/-/g, "")}`;
    }
    usedIds.add(id);
    const title = (typeof candidate.title === "string" && candidate.title.trim() ? candidate.title.trim() : cleanUrl).slice(0, MAX_TITLE_LEN);
    const group = typeof candidate.group === "string" && candidate.group.trim() ? candidate.group.trim().slice(0, MAX_GROUP_LEN) : undefined;
    kept.push({
      id,
      url: cleanUrl,
      title,
      order: kept.length,
      ...(group ? { group } : {}),
    });
  }
  if (kept.length === 0) {
    return {
      ok: false,
      code: "no_persistable_items",
      error: "No eligible http(s) tabs remain after sanitization",
    };
  }
  const activeItemId =
    typeof input.activeItemId === "string" && kept.some((i) => i.id === input.activeItemId?.trim())
      ? input.activeItemId.trim()
      : undefined;
  const clamped = clampSessionSettings(settings);
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + clamped.retentionDays * 86_400_000).toISOString();
  return {
    ok: true,
    snapshot: {
      version: SESSIONS_SCHEMA_VERSION,
      id: `snap-${randomUUID().replace(/-/g, "")}`,
      workspaceId,
      name,
      createdAt,
      expiresAt,
      ...(activeItemId ? { activeItemId } : {}),
      items: kept,
    },
    excludedCount,
  };
}

export function pruneAndSanitizeSnapshots(
  snapshots: ResearchSessionSnapshot[],
  nowMs: number,
  maxPerRoom: number,
): ResearchSessionSnapshot[] {
  const cap = clampInt(maxPerRoom, 1, 100, DEFAULT_MAX_SNAPSHOTS_PER_ROOM);
  const kept: ResearchSessionSnapshot[] = [];
  for (const snap of snapshots) {
    const expMs = Date.parse(snap.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
    const items: SessionSnapshotItem[] = [];
    for (const item of Array.isArray(snap.items) ? snap.items : []) {
      const cleanUrl = typeof item.url === "string" ? sanitizeSnapshotUrl(item.url) : null;
      if (!cleanUrl) continue;
      items.push({
        id: String(item.id),
        url: cleanUrl,
        title: String(item.title ?? cleanUrl).trim().slice(0, MAX_TITLE_LEN),
        order: items.length,
        ...(typeof item.group === "string" && item.group.trim()
          ? { group: item.group.trim().slice(0, MAX_GROUP_LEN) }
          : {}),
      });
    }
    const activeItemId = snap.activeItemId && items.some((i) => i.id === snap.activeItemId) ? snap.activeItemId : undefined;
    kept.push({
      version: SESSIONS_SCHEMA_VERSION,
      id: snap.id,
      workspaceId: snap.workspaceId,
      name: snap.name,
      createdAt: snap.createdAt,
      expiresAt: snap.expiresAt,
      ...(activeItemId ? { activeItemId } : {}),
      items,
    });
  }
  kept.sort((a, b) => {
    const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  });
  return kept.slice(0, cap);
}

export function buildSnapshotPreview(
  snapshot: ResearchSessionSnapshot,
  openUrls: string[],
): SessionSnapshotPreview {
  const openNorm = new Set<string>();
  for (const u of openUrls) {
    const clean = sanitizeSnapshotUrl(u);
    if (clean) openNorm.add(normalizeUrlForCompare(clean));
  }
  const seen = new Set<string>();
  let skippedUnsafeCount = 0;
  const items: SessionSnapshotPreviewItem[] = [];
  for (const item of snapshot.items) {
    const cleanUrl = sanitizeSnapshotUrl(item.url);
    if (!cleanUrl) {
      skippedUnsafeCount += 1;
      continue;
    }
    const norm = normalizeUrlForCompare(cleanUrl);
    const duplicateInSnapshot = seen.has(norm);
    seen.add(norm);
    items.push({
      id: item.id,
      url: cleanUrl,
      title: item.title,
      order: items.length,
      ...(item.group ? { group: item.group } : {}),
      isActive: snapshot.activeItemId === item.id,
      alreadyOpen: openNorm.has(norm),
      duplicateInSnapshot,
    });
  }
  const activeItemId =
    snapshot.activeItemId && items.some((i) => i.id === snapshot.activeItemId)
      ? snapshot.activeItemId
      : undefined;
  return {
    snapshotId: snapshot.id,
    name: snapshot.name,
    workspaceId: snapshot.workspaceId,
    createdAt: snapshot.createdAt,
    expiresAt: snapshot.expiresAt,
    ...(activeItemId ? { activeItemId } : {}),
    items,
    skippedUnsafeCount,
    reactivatesAgents: false,
  };
}

export type DiskStoreState =
  | { kind: "missing" }
  | { kind: "valid"; store: SessionSnapshotStoreFile }
  | { kind: "corrupted"; raw: string };

export async function readSessionsDiskState(filePath: string): Promise<DiskStoreState> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { kind: "missing" };
    }
    return { kind: "corrupted", raw: "" };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "corrupted", raw };
    }
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.snapshots)) {
      return { kind: "corrupted", raw };
    }
    return {
      kind: "valid",
      store: {
        version: typeof obj.version === "number" ? obj.version : SESSIONS_SCHEMA_VERSION,
        snapshots: obj.snapshots as ResearchSessionSnapshot[],
      },
    };
  } catch {
    return { kind: "corrupted", raw };
  }
}

export async function writeAtomicJsonFile(filePath: string, data: unknown, maxBytes = MAX_STORE_BYTES): Promise<void> {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf-8") > maxBytes) {
    throw new Error(`Session payload exceeds maximum allowed size (${maxBytes} bytes)`);
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomUUID()}`;
  try {
    await fs.writeFile(tmpPath, serialized, "utf-8");
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function readSessionSettingsFile(filePath: string): Promise<ResearchSessionSettings> {
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    return clampSessionSettings(JSON.parse(raw) as Partial<ResearchSessionSettings>);
  } catch {
    return { ...DEFAULT_SESSION_SETTINGS };
  }
}
