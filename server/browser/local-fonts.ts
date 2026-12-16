import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sanitizeLocalFontName } from "../../src/lib/browser/reader-appearance";

const execFileAsync = promisify(execFile);

let cachedFamilies: string[] | null = null;
let inflight: Promise<string[]> | null = null;

async function queryLocalFontFamilies(): Promise<string[]> {
  const seen = new Set<string>();
  try {
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync(
        "osascript",
        [
          "-l",
          "JavaScript",
          "-e",
          'ObjC.import("AppKit"); JSON.stringify(ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies))',
        ],
        { timeout: 4000, maxBuffer: 2 * 1024 * 1024 },
      );
      const parsed = JSON.parse(stdout.trim()) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item !== "string") continue;
          const safe = sanitizeLocalFontName(item);
          if (safe) seen.add(safe);
        }
      }
    } else if (process.platform === "linux") {
      const { stdout } = await execFileAsync("fc-list", [":", "family"], {
        timeout: 4000,
        maxBuffer: 2 * 1024 * 1024,
      });
      for (const line of stdout.split(/\r?\n/)) {
        for (const part of line.split(",")) {
          const safe = sanitizeLocalFontName(part);
          if (safe) seen.add(safe);
        }
      }
    }
  } catch {
    return [];
  }
  return [...seen].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export async function listLocalFontFamilies(): Promise<string[]> {
  if (cachedFamilies) return cachedFamilies;
  if (!inflight) {
    inflight = queryLocalFontFamilies()
      .then((families) => {
        if (families.length > 0) cachedFamilies = families;
        return families;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}
