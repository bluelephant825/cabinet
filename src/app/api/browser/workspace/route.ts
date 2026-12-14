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
};

export type BrowserFolderTabItem = {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  tabId?: string;
};

export type BrowserTabFolder = {
  id: string;
  name: string;
  collapsed: boolean;
  color?: string;
  items: BrowserFolderTabItem[];
};

export type BrowserRoomOpenTab = {
  tabId?: string;
  url: string;
  title: string;
  faviconUrl?: string;
};

export type BrowserWorkspaceFile = {
  version: 1;
  favorites: BrowserFavoriteItem[];
  folders: BrowserTabFolder[];
  openTabs: BrowserRoomOpenTab[];
  lastActiveUrl: string | null;
};

function sanitizeWorkspace(input: unknown): BrowserWorkspaceFile {
  const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const favorites = Array.isArray(obj.favorites)
    ? (obj.favorites as BrowserFavoriteItem[]).filter(
        (f) => f && typeof f.id === "string" && typeof f.url === "string",
      )
    : [];
  const folders = Array.isArray(obj.folders)
    ? (obj.folders as BrowserTabFolder[])
        .filter((f) => f && typeof f.id === "string" && typeof f.name === "string")
        .map((f) => ({
          id: f.id,
          name: f.name,
          collapsed: Boolean(f.collapsed),
          ...(typeof f.color === "string" ? { color: f.color } : {}),
          items: Array.isArray(f.items)
            ? f.items.filter((i) => i && typeof i.id === "string" && typeof i.url === "string")
            : [],
        }))
    : [];
  const openTabs = Array.isArray(obj.openTabs)
    ? (obj.openTabs as BrowserRoomOpenTab[]).filter((t) => t && typeof t.url === "string")
    : [];
  const lastActiveUrl =
    typeof obj.lastActiveUrl === "string" && obj.lastActiveUrl.trim()
      ? obj.lastActiveUrl.trim()
      : null;
  return {
    version: 1,
    favorites,
    folders,
    openTabs,
    lastActiveUrl,
  };
}

export async function GET(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  try {
    const room = resolveBrowserRoom(request.nextUrl.searchParams.get("room"));
    const filePath = roomWorkspacePath(room);
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      return NextResponse.json(sanitizeWorkspace(JSON.parse(raw)));
    } catch {
      return NextResponse.json(sanitizeWorkspace(null));
    }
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
    const room = resolveBrowserRoom(roomParam);
    const workspace = sanitizeWorkspace(payload);
    const filePath = roomWorkspacePath(room);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}`;
    await fs.writeFile(tmpPath, `${JSON.stringify(workspace, null, 2)}\n`, "utf-8");
    await fs.rename(tmpPath, filePath);
    return NextResponse.json({ ok: true, workspace });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to save browser workspace";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
