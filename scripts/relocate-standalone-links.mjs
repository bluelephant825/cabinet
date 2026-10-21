import fs from "node:fs/promises";
import path from "node:path";

export async function relocateStandaloneLinks(standaloneDir) {
  const traceDir = path.join(standaloneDir, ".next", "node_modules");
  const entries = await fs.readdir(traceDir, { withFileTypes: true }).catch((err) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue;
    const link = path.join(traceDir, entry.name);
    const target = (await fs.readlink(link)).replace(/\\/g, "/");
    const marker = "/node_modules/";
    const offset = target.lastIndexOf(marker);
    if (offset < 0) {
      throw new Error(`Cannot relocate traced module ${entry.name}`);
    }
    const suffix = target.slice(offset + marker.length);
    if (!suffix || suffix.split("/").some((part) => part === ".." || part === "." || part === "")) {
      throw new Error(`Invalid traced module path for ${entry.name}`);
    }
    const local = path.join(standaloneDir, "node_modules", ...suffix.split("/"));
    const stat = await fs.stat(local).catch((err) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    await fs.unlink(link);
    if (stat) {
      await fs.symlink(path.relative(traceDir, local), link, stat.isDirectory() ? "dir" : "file");
    }
  }
}
