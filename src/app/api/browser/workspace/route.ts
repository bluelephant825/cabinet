import { randomUUID } from "node:crypto";
import fs from "fs/promises";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth/request-gate";
import { resolveBrowserRoom, roomWorkspacePath } from "@/lib/browser/room-storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type BrowserFavoriteItem = {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  tabId?: string;
  targetId?: string;
  [key: string]: unknown;
};

export type BrowserFolderTabItem = {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  tabId?: string;
  targetId?: string;
  private?: boolean;
  incognito?: boolean;
  agentOwned?: boolean;
  [key: string]: unknown;
};

export type BrowserTabFolder = {
  id: string;
  name: string;
  collapsed: boolean;
  color?: string;
  items: BrowserFolderTabItem[];
  [key: string]: unknown;
};

export type BrowserRoomOpenTab = {
  id?: string;
  tabId?: string;
  targetId?: string;
  url: string;
  title: string;
  faviconUrl?: string;
  private?: boolean;
  incognito?: boolean;
  agentOwned?: boolean;
  [key: string]: unknown;
};

export type BrowserWorkspaceFile = {
  version: 1;
  generation: number;
  favorites: BrowserFavoriteItem[];
  folders: BrowserTabFolder[];
  openTabs: BrowserRoomOpenTab[];
  lastActiveUrl: string | null;
  [key: string]: unknown;
};

const RESERVED_TOP_KEYS = new Set([
  "version",
  "generation",
  "favorites",
  "folders",
  "openTabs",
  "lastActiveUrl",
  "room",
  "expectedGeneration",
  "corrupted",
  "recoveryAvailable",
  "error",
]);

function stripTransient<T extends Record<string, unknown>>(item: T): Record<string, unknown> {
  const { tabId: _t, targetId: _tg, ...rest } = item;
  void _t;
  void _tg;
  return rest;
}

function isDurableHttpItem(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== "object") return false;
  const rec = item as Record<string, unknown>;
  if (rec.private === true || rec.incognito === true || rec.agentOwned === true) return false;
  return typeof rec.url === "string" && /^https?:\/\//i.test(rec.url.trim());
}

function sanitizeWorkspace(input: unknown): BrowserWorkspaceFile {
  const obj = (
    input && typeof input === "object" && !Array.isArray(input) ? input : {}
  ) as Record<string, unknown>;
  const favorites = Array.isArray(obj.favorites)
    ? obj.favorites
        .filter(
          (f): f is Record<string, unknown> =>
            Boolean(f) &&
            typeof f === "object" &&
            typeof (f as Record<string, unknown>).id === "string" &&
            typeof (f as Record<string, unknown>).url === "string",
        )
        .map((f) => stripTransient(f) as BrowserFavoriteItem)
    : [];
  const folders = Array.isArray(obj.folders)
    ? obj.folders
        .filter(
          (f): f is Record<string, unknown> =>
            Boolean(f) &&
            typeof f === "object" &&
            typeof (f as Record<string, unknown>).id === "string" &&
            typeof (f as Record<string, unknown>).name === "string",
        )
        .map((f) => ({
          ...f,
          id: f.id as string,
          name: f.name as string,
          collapsed: Boolean(f.collapsed),
          ...(typeof f.color === "string" ? { color: f.color } : {}),
          items: Array.isArray(f.items)
            ? f.items
                .filter(isDurableHttpItem)
                .map((i) => stripTransient(i) as BrowserFolderTabItem)
            : [],
        }))
    : [];
  const openTabs = Array.isArray(obj.openTabs)
    ? obj.openTabs
        .filter(isDurableHttpItem)
        .map((t) => stripTransient(t) as BrowserRoomOpenTab)
    : [];
  const lastActiveUrl =
    typeof obj.lastActiveUrl === "string" && /^https?:\/\//i.test(obj.lastActiveUrl.trim())
      ? obj.lastActiveUrl.trim()
      : null;
  const generation =
    typeof obj.generation === "number" && Number.isInteger(obj.generation) && obj.generation >= 0
      ? obj.generation
      : 0;

  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!RESERVED_TOP_KEYS.has(k)) extras[k] = v;
  }

  return {
    ...extras,
    version: 1,
    generation,
    favorites,
    folders,
    openTabs,
    lastActiveUrl,
  };
}

type DiskState =
  | { kind: "missing" }
  | { kind: "valid"; value: Record<string, unknown> }
  | { kind: "corrupted"; raw: string };

async function readDiskState(filePath: string): Promise<DiskState> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "corrupted", raw };
    }
    return { kind: "valid", value: parsed as Record<string, unknown> };
  } catch {
    return { kind: "corrupted", raw };
  }
}

export async function GET(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  try {
    const room = resolveBrowserRoom(request.nextUrl.searchParams.get("room"));
    const filePath = roomWorkspacePath(room);
    const disk = await readDiskState(filePath);
    if (disk.kind === "missing") return NextResponse.json(sanitizeWorkspace(null));
    if (disk.kind === "valid") return NextResponse.json(sanitizeWorkspace(disk.value));
    return NextResponse.json({
      ...sanitizeWorkspace(null),
      corrupted: true,
      recoveryAvailable: true,
      error: "Workspace file is corrupted; explicit recovery required before saving",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to read browser workspace";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PUT(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  try {
    const payload = (await request.json()) as Record<string, unknown>;
    const roomParam =
      request.nextUrl.searchParams.get("room") ??
      (typeof payload.room === "string" ? payload.room : null);
    const recoverParam = request.nextUrl.searchParams.get("recover");
    const recover = recoverParam === "1" || recoverParam === "true";
    const expectedQuery = request.nextUrl.searchParams.get("expectedGeneration");
    const expectedGeneration =
      expectedQuery !== null && /^\d+$/.test(expectedQuery.trim())
        ? Number(expectedQuery.trim())
        : typeof payload.expectedGeneration === "number" &&
            Number.isInteger(payload.expectedGeneration) &&
            payload.expectedGeneration >= 0
          ? payload.expectedGeneration
          : null;

    const room = resolveBrowserRoom(roomParam);
    const filePath = roomWorkspacePath(room);
    const disk = await readDiskState(filePath);

    let currentGeneration = 0;
    if (disk.kind === "corrupted") {
      if (!recover) {
        return NextResponse.json(
          {
            error: "Workspace file is corrupted; explicit recovery required before saving",
            code: "corrupted_workspace",
            corrupted: true,
            recoveryAvailable: true,
          },
          { status: 409 },
        );
      }
      const backupPath = `${filePath}.corrupt-${Date.now()}`;
      await fs.writeFile(backupPath, disk.raw, "utf-8").catch(() => {});
    } else if (disk.kind === "valid") {
      const gen = disk.value.generation;
      currentGeneration = typeof gen === "number" && Number.isInteger(gen) && gen >= 0 ? gen : 0;
      if (expectedGeneration !== null && expectedGeneration !== currentGeneration) {
        return NextResponse.json(
          {
            error: "Workspace has been modified by a newer write",
            code: "conflict",
            currentGeneration,
            workspace: sanitizeWorkspace(disk.value),
          },
          { status: 409 },
        );
      }
    } else if (expectedGeneration !== null && expectedGeneration !== 0) {
      return NextResponse.json(
        {
          error: "Workspace has been modified by a newer write",
          code: "conflict",
          currentGeneration: 0,
          workspace: sanitizeWorkspace(null),
        },
        { status: 409 },
      );
    }

    const nextGeneration = currentGeneration + 1;
    const workspace: BrowserWorkspaceFile = {
      ...sanitizeWorkspace(payload),
      generation: nextGeneration,
    };
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${randomUUID()}`;
    try {
      await fs.writeFile(tmpPath, `${JSON.stringify(workspace, null, 2)}\n`, "utf-8");
      await fs.rename(tmpPath, filePath);
    } catch (writeErr) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw writeErr;
    }
    return NextResponse.json({ ok: true, generation: nextGeneration, workspace });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to save browser workspace";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
