import fs from "fs";
import path from "path";
import { DATA_DIR, DATA_PARENT_DIR } from "@/lib/storage/path-utils";

export interface ResolvedBrowserRoom {
  roomKey: string;
  roomDir: string;
  isDefault: boolean;
}

function readDefaultRoomFromHome(): string | null {
  try {
    const homeJson = path.join(DATA_DIR, ".home", "home.json");
    if (!fs.existsSync(homeJson)) return null;
    const parsed = JSON.parse(fs.readFileSync(homeJson, "utf-8")) as {
      defaultRoom?: unknown;
    };
    if (typeof parsed.defaultRoom === "string" && parsed.defaultRoom.trim()) {
      return parsed.defaultRoom.trim();
    }
  } catch {
    // ignore
  }
  return null;
}

function sanitizeRoomSlug(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (trimmed === ".") return ".";
  if (trimmed.includes("\0") || trimmed.includes("\\")) return null;
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length === 0) return ".";
  for (const part of parts) {
    if (part === "." || part === ".." || part.startsWith(".")) return null;
  }
  return parts.join("/");
}

/**
 * Resolve a room path to its on-disk directory inside DATA_DIR (failing safely
 * to DATA_DIR for root/invalid inputs). Mirrors `resolve_browser_room_dir` in
 * `crates/cabinetd/src/spa_compat.rs`.
 */
export function resolveBrowserRoom(rawRoom: string | null | undefined): ResolvedBrowserRoom {
  const defaultRoom = readDefaultRoomFromHome();
  const safe = sanitizeRoomSlug(rawRoom);
  const chosen = safe ?? defaultRoom ?? ".";
  const isDefault = chosen === "." || (defaultRoom !== null && chosen === defaultRoom);

  if (chosen === ".") {
    return { roomKey: ".", roomDir: DATA_DIR, isDefault };
  }

  const candidate = path.resolve(DATA_DIR, chosen);
  const root = path.resolve(DATA_DIR);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    return { roomKey: ".", roomDir: DATA_DIR, isDefault: true };
  }

  return { roomKey: chosen, roomDir: candidate, isDefault };
}

export function roomBookmarksPath(room: ResolvedBrowserRoom): string {
  return path.join(room.roomDir, ".agents", ".config", "bookmarks.json");
}

export function legacyBookmarksPath(): string {
  return path.join(DATA_PARENT_DIR, "bookmarks.json");
}

export function roomWorkspacePath(room: ResolvedBrowserRoom): string {
  return path.join(room.roomDir, ".agents", ".config", "browser-workspace.json");
}

export function roomSessionsPath(room: ResolvedBrowserRoom): string {
  return path.join(room.roomDir, ".agents", ".config", "browser-sessions.json");
}

export function sessionSettingsPath(): string {
  return path.join(DATA_DIR, ".agents", ".config", "browser-sessions-settings.json");
}
