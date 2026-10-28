import fs from "node:fs/promises";
import path from "node:path";

export const CHART_WORKER_EXTERNALS = ["@resvg/resvg-wasm", "mystmd"];

export async function stageChartRuntimeAssets(projectRoot, standaloneDir, runtimePath, glRuntimeOverride) {
  await fs.mkdir(standaloneDir, { recursive: true });
  const runtimeRoot = await fs.realpath(standaloneDir);
  const assertOwnedDestination = async (destination) => {
    let current = destination;
    while (true) {
      const real = await fs.realpath(current).catch((err) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (!real && (await fs.lstat(current).catch(() => null))?.isSymbolicLink()) {
        throw new Error("Chart asset destination contains a dangling symlink");
      }
      if (real) {
        const relative = path.relative(runtimeRoot, real);
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error("Chart asset destination resolves outside the standalone runtime");
        }
      }
      if (current === standaloneDir) break;
      const parent = path.dirname(current);
      if (parent === current) throw new Error("Chart asset destination is outside the runtime");
      current = parent;
    }
  };
  for (const name of CHART_WORKER_EXTERNALS) {
    const source = path.join(projectRoot, "node_modules", name);
    const destination = path.join(standaloneDir, "node_modules", name);
    await fs.access(path.join(source, "package.json"));
    await assertOwnedDestination(destination);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.cp(source, destination, {
      recursive: true,
      dereference: true,
    });
  }
  const npmCandidates = [
    path.resolve(path.dirname(process.execPath), "..", "lib", "node_modules", "npm"),
    path.join(path.dirname(process.execPath), "node_modules", "npm"),
  ];
  let npmSource;
  for (const candidate of npmCandidates) {
    const manifest = await fs.readFile(path.join(candidate, "package.json"), "utf8").catch(() => null);
    if (manifest && JSON.parse(manifest).name === "npm") {
      npmSource = candidate;
      break;
    }
  }
  if (!npmSource) throw new Error("The installed Node runtime must provide npm for MyST exports");
  const npmDestination = path.join(standaloneDir, "node_modules", "npm");
  await assertOwnedDestination(npmDestination);
  await fs.cp(npmSource, npmDestination, { recursive: true, dereference: true });
  const bin = path.join(standaloneDir, "bin");
  for (const name of ["npm", "npm.cmd"]) await assertOwnedDestination(path.join(bin, name));
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, "npm"), '#!/usr/bin/env node\nrequire("../node_modules/npm/bin/npm-cli.js");\n', { mode: 0o755 });
  await fs.writeFile(path.join(bin, "npm.cmd"), '@"%~dp0node.exe" "%~dp0..\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n');
  const chartDir = path.join(standaloneDir, "documents", "charts");
  await assertOwnedDestination(path.join(chartDir, "chart-runtime.js"));
  await fs.mkdir(chartDir, { recursive: true });
  await fs.copyFile(
    runtimePath ?? path.join(projectRoot, "dist", "chart-runtime.js"),
    path.join(chartDir, "chart-runtime.js"),
  );
  const glRuntimePath = glRuntimeOverride ?? (runtimePath
    ? path.join(path.dirname(runtimePath), "chart-gl-runtime.js")
    : path.join(projectRoot, "dist", "chart-gl-runtime.js"));
  await assertOwnedDestination(path.join(chartDir, "chart-gl-runtime.js"));
  await fs.copyFile(glRuntimePath, path.join(chartDir, "chart-gl-runtime.js"));
  await assertOwnedDestination(path.join(standaloneDir, "documents", "pdf-fonts"));
  await fs.cp(
    path.join(projectRoot, "resources", "documents", "pdf-fonts"),
    path.join(standaloneDir, "documents", "pdf-fonts"),
    { recursive: true, dereference: true },
  );
}
