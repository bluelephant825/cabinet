import { build as bundle } from "esbuild";
import { existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire, isBuiltin } from "node:module";
import fs from "fs/promises";
import path from "path";
import { CHART_WORKER_EXTERNALS, stageChartRuntimeAssets } from "./chart-runtime-assets.mjs";
import { relocateStandaloneLinks } from "./relocate-standalone-links.mjs";

const projectRoot = process.cwd();
const outDir = path.join(projectRoot, "out");
const nextDir = path.join(projectRoot, ".next");
const standaloneDir = path.join(nextDir, "standalone");
const standaloneServerDir = path.join(standaloneDir, "server");
const standaloneNodeModulesDir = path.join(standaloneDir, "node_modules");
const standaloneBinDir = path.join(standaloneDir, "bin");
const daemonBundlePath = path.join(standaloneServerDir, "cabinet-daemon.cjs");
const workerBundlePath = path.join(standaloneServerDir, "document-worker.mjs");
const stagedDocsDir = path.join(standaloneDir, "documents");
const daemonMigrationsDir = path.join(standaloneServerDir, "migrations");
const stagedNativeDir = path.join(standaloneDir, ".native");
const stagedNodePtyDir = path.join(stagedNativeDir, "node-pty");
// Next.js output tracing writes hashed dedup symlinks here (e.g.
// node-pty-<hash> -> ../../node_modules/node-pty).
const tracedNodeModulesDir = path.join(standaloneDir, ".next", "node_modules");
const stagedSeedDir = path.join(standaloneDir, ".seed");
const targetPlatform =
  process.env.CABINET_ELECTRON_TARGET_PLATFORM ||
  process.env.npm_config_platform ||
  process.argv.find((arg) => arg.startsWith("--platform="))?.split("=", 2)[1] ||
  process.platform;
const bundledNodeBinaryName = targetPlatform === "win32" ? "node.exe" : "node";
const bundledNodeBinaryPath = path.join(standaloneBinDir, bundledNodeBinaryName);
const rootNodePtyDir = path.join(projectRoot, "node_modules", "node-pty");
const resourcesDir = path.join(projectRoot, "resources");
const agentLibraryDir = path.join(projectRoot, "src", "lib", "agents", "library");

const STANDALONE_PRUNE_PATHS = [
  ".agents",
  ".claude",
  ".github",
  ".git",
  "assets",
  "cli",
  "coverage",
  "data",
  "electron",
  "out",
  "scripts",
  "src",
  "test",
  ".dockerignore",
  ".env.example",
  ".env.local",
  ".gitignore",
  "AI-claude-editor.md",
  "CLAUDE.md",
  "LICENSE",
  "LICENSE.md",
  "PRD.md",
  "PROGRESS.md",
  "README.md",
  "components.json",
  "eslint.config.mjs",
  "forge.config.cjs",
  "next-env.d.ts",
  "next.config.ts",
  "package-lock.json",
  "postcss.config.mjs",
  "skills-lock.json",
  "tsconfig.json",
  "tsconfig.tsbuildinfo",
];

const SERVER_PRUNE_PATHS = [
  path.join("server", "cabinet-daemon.ts"),
  path.join("server", "db.ts"),
  path.join("server", "pty"),
  path.join("server", "cabinet-daemon.cjs"),
  path.join("server", "migrations"),
];

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function removePath(targetPath) {
  const maxAttempts = process.platform === "win32" ? 6 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.rm(targetPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error && typeof error === "object" ? error.code : undefined;
      if (
        attempt === maxAttempts ||
        (code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "EPERM")
      ) {
        throw error;
      }

      await new Promise((resolve) => setTimeout(resolve, attempt * 250));
    }
  }
}

// After we delete a traced module's real dir (e.g. node-pty), Next's hashed
// dedup symlink to it dangles, and electron-packager crashes stat-ing the dead
// link. Sweep any now-dangling symlinks in the traced node_modules dir.
async function removeDanglingTracedSymlinks(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    throw error;
  }
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isSymbolicLink()) return;
      const linkPath = path.join(dir, entry.name);
      try {
        await fs.stat(linkPath); // follows the link; ENOENT means it's dangling
      } catch (error) {
        if (error && error.code === "ENOENT") {
          await removePath(linkPath);
        }
      }
    })
  );
}

async function copyDirectory(fromPath, toPath) {
  if (!(await pathExists(fromPath))) {
    return;
  }

  await removePath(toPath);
  await fs.mkdir(path.dirname(toPath), { recursive: true });
  await fs.cp(fromPath, toPath, { recursive: true, force: true, dereference: true });
}

async function copyFileIfExists(fromPath, toPath) {
  if (!(await pathExists(fromPath))) {
    return;
  }
  await fs.mkdir(path.dirname(toPath), { recursive: true });
  await fs.copyFile(fromPath, toPath);
}

async function copyFile(fromPath, toPath) {
  await fs.mkdir(path.dirname(toPath), { recursive: true });
  await fs.copyFile(fromPath, toPath);
}

async function stageJsdomDependencies() {
  const sourceModules = await fs.realpath(path.join(projectRoot, "node_modules"));
  const visited = new Set();
  async function stage(packageDir) {
    if (visited.has(packageDir)) return;
    visited.add(packageDir);
    const relative = path.relative(sourceModules, packageDir);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`jsdom dependency outside node_modules: ${packageDir}`);
    }
    const manifestPath = path.join(packageDir, "package.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    await copyDirectory(packageDir, path.join(standaloneNodeModulesDir, relative));
    const resolve = createRequire(manifestPath);
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      if (isBuiltin(name)) continue;
      let dir = path.dirname(resolve.resolve(name));
      while (dir !== sourceModules && dir !== path.dirname(dir)) {
        const candidate = path.join(dir, "package.json");
        if (await pathExists(candidate)) {
          const dependency = JSON.parse(await fs.readFile(candidate, "utf8"));
          if (dependency.name === name) break;
        }
        dir = path.dirname(dir);
      }
      if (dir === sourceModules || dir === path.dirname(dir)) {
        throw new Error(`Cannot locate jsdom dependency ${name}`);
      }
      await stage(dir);
    }
  }
  await stage(path.join(sourceModules, "jsdom"));
}

async function bundleDaemon() {
  await fs.mkdir(standaloneServerDir, { recursive: true });
  await bundle({
    entryPoints: [path.join(projectRoot, "server", "cabinet-daemon.ts")],
    bundle: true,
    format: "cjs",
    outfile: daemonBundlePath,
    platform: "node",
    target: "node20",
    // The wasm packages stay external: the lazy worker-ops import pulls them
    // into the module graph, but their JS is only ever require()d inside the
    // worker process — and bundling them breaks their on-disk wasm loading.
    external: ["better-sqlite3", "node-pty", "takumi-pdf", "@takumi-rs/helpers", "@embedpdf/pdfium", "harfbuzzjs", "zod", ...CHART_WORKER_EXTERNALS],
    // CJS bundles emit `var import_meta = {}; import_meta.url` which is
    // undefined at runtime. createRequire(undefined) and fileURLToPath(undefined)
    // both crash the daemon at startup (v0.4.0/v0.4.1 Electron bug). Polyfill
    // by declaring a top-level helper in a banner and rewriting all
    // `import.meta.url` references to point at it.
    banner: {
      js: "var __cabinet_self_url = require('url').pathToFileURL(__filename).href;",
    },
    define: {
      "import.meta.url": "__cabinet_self_url",
    },
    logLevel: "silent",
  });
}

async function stageDaemonRuntime() {
  await Promise.all([
    removePath(daemonBundlePath),
    removePath(daemonMigrationsDir),
    removePath(stagedNativeDir),
    removePath(bundledNodeBinaryPath),
    // Remove any node-pty from node_modules so the daemon can only find
    // it via NODE_PATH (pointing outside the .app bundle at runtime).
    removePath(path.join(standaloneNodeModulesDir, "node-pty")),
  ]);

  // Removing node-pty's real dir orphans Next's traced node-pty-<hash> symlink;
  // sweep it (and any other dangling traced link) so packaging doesn't ENOENT.
  await removeDanglingTracedSymlinks(tracedNodeModulesDir);

  await bundleDaemon();
  await copyFile(path.join(projectRoot, "launcher", "clipper-native-host.cjs"), path.join(standaloneServerDir, "clipper-native-host.cjs"));
  // The `cabinet-documents` / `cabinet-browser` agent helpers: staged next to
  // the daemon bundle — the tool-shim modules resolve these siblings at
  // runtime.
  const toolAtAlias = {
    name: "at-alias",
    setup(b) {
      b.onResolve({ filter: /^@\// }, (args) => {
        const base = path.join(projectRoot, "src", args.path.slice(2));
        for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
          if (existsSync(candidate) && statSync(candidate).isFile()) {
            return { path: candidate };
          }
        }
        return { path: `${base}.ts` };
      });
    },
  };
  for (const tool of ["document-tool", "browser-tool", "genoffice-tool"]) {
    await bundle({
      entryPoints: [path.join(projectRoot, "scripts", `${tool}.ts`)],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      outfile: path.join(standaloneServerDir, `${tool}.mjs`),
      plugins: [toolAtAlias],
      external: ["zod"],
      logLevel: "silent",
    });
  }
  await copyDirectory(path.join(projectRoot, "server", "migrations"), daemonMigrationsDir);

  // Document worker bundle (all ops incl. pdfium/takumi renderers). Packages
  // that load wasm bytes from disk at runtime stay external and are staged
  // into standalone/node_modules below — Node resolves them normally from
  // there, so no CABINET_WASM_DIR is needed.
  await bundle({
    entryPoints: [path.join(projectRoot, "server", "documents", "worker.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    outfile: workerBundlePath,
    jsx: "automatic",
    external: ["takumi-pdf", "@takumi-rs/helpers", "@embedpdf/pdfium", "harfbuzzjs", "zod", ...CHART_WORKER_EXTERNALS],
    banner: {
      js: "import { createRequire as __cabinet_cr } from 'node:module';\nconst require = __cabinet_cr(import.meta.url);",
    },
    plugins: [
      {
        name: "at-alias",
        setup(b) {
          b.onResolve({ filter: /^@\// }, (args) => {
            const base = path.join(projectRoot, "src", args.path.slice(2));
            for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
              if (existsSync(candidate) && statSync(candidate).isFile()) {
                return { path: candidate };
              }
            }
            return { path: `${base}.ts` };
          });
        },
      },
    ],
    logLevel: "silent",
  });

  // Wasm-bearing runtime packages (pdfium, harfbuzz subset, takumi) must be
  // resolvable from the worker bundle — stage them as real node_modules.
  // zod also stays external: bundling v3-compat + v4 together creates a
  // circular-init bug (ZodCustom referenced before its class initializer
  // runs — "Class2 is not a constructor" at daemon startup).
  for (const pkgName of ["takumi-pdf", "@takumi-rs/helpers", "@embedpdf/pdfium", "harfbuzzjs", "zod"]) {
    await copyDirectory(
      path.join(projectRoot, "node_modules", pkgName),
      path.join(standaloneNodeModulesDir, pkgName)
    );
  }

  // Document resources: PDFCN fonts + built OCR helpers. The worker resolves
  // this as <standalone>/documents/<subdir> (see server/documents/resource-paths.ts).
  await copyDirectory(path.join(resourcesDir, "documents"), stagedDocsDir);
  await stageChartRuntimeAssets(projectRoot, standaloneDir);

  await copyDirectory(
    path.join(projectRoot, "src", "vendor", "genoffice", "skills", "genoffice"),
    path.join(standaloneDir, "skills", "genoffice")
  );

  // Third-party notices ship with every packaged artifact.
  await copyFileIfExists(
    path.join(projectRoot, "THIRD_PARTY_NOTICES.md"),
    path.join(standaloneDir, "THIRD_PARTY_NOTICES.md")
  );

  // Stage node-pty into .native/ (NOT node_modules/) so it ships inside the
  // app bundle but is not resolvable by require(). On macOS main.cjs copies it
  // to userData for Gatekeeper; on Windows/Linux the packaged .native directory
  // is used directly via NODE_PATH — also how the zero-install standalone
  // bundle resolves it, with no npm install.
  await Promise.all([
    copyDirectory(path.join(rootNodePtyDir, "lib"), path.join(stagedNodePtyDir, "lib")),
    copyFile(path.join(rootNodePtyDir, "package.json"), path.join(stagedNodePtyDir, "package.json")),
  ]);

  if (targetPlatform === "linux") {
    // Linux node-pty has no prebuilds/ dir — ship the compiled binding directly.
    await copyFile(
      path.join(rootNodePtyDir, "build", "Release", "pty.node"),
      path.join(stagedNodePtyDir, "build", "Release", "pty.node")
    );
  } else {
    const prebuildDirs =
      targetPlatform === "win32"
        ? ["win32-x64", "win32-arm64"]
        : ["darwin-arm64", "darwin-x64"];

    await Promise.all(
      prebuildDirs.map((dirName) =>
        copyDirectory(
          path.join(rootNodePtyDir, "prebuilds", dirName),
          path.join(stagedNodePtyDir, "prebuilds", dirName)
        )
      )
    );

    if (targetPlatform === "darwin") {
      for (const dirName of prebuildDirs) {
        const helperPath = path.join(stagedNodePtyDir, "prebuilds", dirName, "spawn-helper");
        if (await pathExists(helperPath)) {
          await fs.chmod(helperPath, 0o755);
        }
      }
    }
  }
}

async function stageBundledNodeRuntime() {
  await copyFile(process.execPath, bundledNodeBinaryPath);
  await fs.chmod(bundledNodeBinaryPath, 0o755);
}

async function stageSeedContent() {
  await removePath(stagedSeedDir);

  // Default pages — seed from resources/ (canonical location). data/ is local
  // runtime state and isn't tracked in git, so it's not present in CI checkouts.
  await Promise.all([
    copyDirectory(path.join(resourcesDir, "getting-started"), path.join(stagedSeedDir, "getting-started")),
    copyDirectory(path.join(resourcesDir, "example-cabinet-carousel-factory"), path.join(stagedSeedDir, "example-cabinet-carousel-factory")),
    copyFileIfExists(path.join(resourcesDir, "index.md"), path.join(stagedSeedDir, "index.md")),
    copyFileIfExists(path.join(resourcesDir, "CLAUDE.md"), path.join(stagedSeedDir, "CLAUDE.md")),
  ]);

  // Agent library templates
  await copyDirectory(
    agentLibraryDir,
    path.join(stagedSeedDir, ".agents", ".library")
  );

  // Playbook catalog — also moved to resources/
  if (await pathExists(path.join(resourcesDir, ".playbooks", "catalog"))) {
    await copyDirectory(
      path.join(resourcesDir, ".playbooks", "catalog"),
      path.join(stagedSeedDir, ".playbooks", "catalog")
    );
  }

  // Remove .DS_Store files
  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.name === ".DS_Store") await removePath(fullPath);
    }
  };
  await walk(stagedSeedDir);
}

async function main() {
  if (!(await pathExists(standaloneDir))) {
    throw new Error("Expected .next/standalone to exist. Run `npm run build` first.");
  }

  // OCR helpers are compiled binaries — build what the toolchain can produce
  // and warn (never fail) when it is absent; OCR degrades to "none".
  try {
    execFileSync(process.execPath, [path.join(projectRoot, "scripts", "build-ocr-helpers.mjs")], {
      stdio: "inherit",
    });
  } catch (error) {
    console.warn(`[cabinet] ocr:build failed (continuing without helpers): ${error.message}`);
  }

  // XLSX editing is a shipped capability, so unlike optional OCR this fails
  // packaging when the host build (or an explicit cross-platform prebuilt)
  // cannot be staged.
  execFileSync(process.execPath, [path.join(projectRoot, "scripts", "build-xlsx-sidecar.mjs")], {
    stdio: "inherit",
    env: {
      ...process.env,
      CABINET_ELECTRON_TARGET_PLATFORM: targetPlatform,
      CABINET_ELECTRON_TARGET_ARCH:
        process.env.CABINET_ELECTRON_TARGET_ARCH || process.env.npm_config_arch || process.arch,
    },
  });
  execFileSync(process.execPath, [path.join(projectRoot, "scripts", "stage-genoffice-cli.mjs")], {
    stdio: "inherit",
  });

  await removePath(outDir);

  await Promise.all([
    removePath(path.join(standaloneDir, ".next", "cache")),
    removePath(path.join(standaloneDir, ".next", "dev")),
    ...STANDALONE_PRUNE_PATHS.map((relativePath) =>
      removePath(path.join(standaloneDir, relativePath))
    ),
    ...SERVER_PRUNE_PATHS.map((relativePath) =>
      removePath(path.join(standaloneDir, relativePath))
    ),
  ]);

  await copyDirectory(path.join(projectRoot, "public"), path.join(standaloneDir, "public"));
  await copyDirectory(path.join(nextDir, "static"), path.join(standaloneDir, ".next", "static"));
  await stageDaemonRuntime();
  await stageJsdomDependencies();
  await stageBundledNodeRuntime();
  await stageSeedContent();
  await relocateStandaloneLinks(standaloneDir);
}

await main();
