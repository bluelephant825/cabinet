#!/usr/bin/env node
/**
 * Assemble the packaged Cabinet.app from a Chromium fork build.
 *
 * Layout (macOS):
 *   Cabinet.app/Contents/
 *     Info.plist                     CFBundleExecutable=Cabinet, com.runcabinet.cabinet
 *     MacOS/Cabinet                  Node SEA running launcher/cabinet-launcher.cjs
 *     MacOS/Chromium                 the fork's browser binary (spawned by the
 *                                    daemon via CABINET_CHROMIUM_PATH)
 *     Frameworks/Chromium Framework.framework/   (copied verbatim from the fork)
 *     Resources/app/                 the staged .next/standalone tree
 *                                    (server.js, server/cabinet-daemon.cjs,
 *                                    bin/node, .native/, .seed/, documents/)
 *     Resources/cabinet-icon.icns
 *
 * Keeping the Chromium binary inside this bundle (rather than a nested .app)
 * makes Cabinet.app its mainBundle — one Dock icon, "Cabinet" in the menu bar,
 * no second Chromium tile.
 *
 * Usage:
 *   node scripts/package-chromium-app.mjs \
 *     [--chromium-app /path/to/Chromium.app] \
 *     [--standalone /path/to/standalone] \
 *     [--out /path/to/Cabinet.app] \
 *     [--no-build]
 *
 * By default this runs `npm run build` + `npm run package:prep` first so the
 * staged .next/standalone tree always matches the current sources — a stale
 * standalone silently ships an outdated daemon (host-mode args and all).
 * --no-build skips that for iteration when the tree is already current.
 *
 * Prerequisites:
 *   cabinet-chromium/scripts/build.sh release (produces out/release/Chromium.app)
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, cpSync, rmSync, readFileSync, readdirSync, realpathSync, readlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { patchCabinetAppBranding } from "./patch-chromium-branding.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const chromiumApp = resolve(
  arg(
    "chromium-app",
    join(
      process.env.CABINET_CHROMIUM_SRC || join(process.env.HOME, "chromium"),
      "src",
      "out",
      "release",
      "Chromium.app",
    ),
  ),
);
const standalone = resolve(
  arg("standalone", join(projectRoot, ".next", "standalone")),
);
const outApp = resolve(arg("out", join(projectRoot, "dist", "Cabinet.app")));

const BUNDLE_ID = "com.runcabinet.cabinet";
const skipBuild = process.argv.includes("--no-build");
const useLegacyNodeSea = process.argv.includes("--legacy-node-sea");
const useWithNodeBackend = process.argv.includes("--with-node-backend");
const useRustSupervisor = !useLegacyNodeSea;
const useNodeFree = useRustSupervisor && !useWithNodeBackend;
const spaDir = resolve(arg("spa-dir", join(projectRoot, "dist", "spa")));

function die(msg) {
  console.error(`package-chromium-app: ${msg}`);
  process.exit(1);
}
function sh(cmd, args) {
  execFileSync(cmd, args, { stdio: "inherit", cwd: projectRoot });
}
function plistSet(plist, key, type, value) {
  try {
    execFileSync("/usr/libexec/PlistBuddy", [
      "-c", `Set :${key} ${value}`, plist,
    ], { stdio: "pipe" });
  } catch {
    execFileSync("/usr/libexec/PlistBuddy", [
      "-c", `Add :${key} ${type} ${value}`, plist,
    ], { stdio: "inherit" });
  }
}
function plistDelete(plist, key) {
  try {
    execFileSync("/usr/libexec/PlistBuddy", ["-c", `Delete :${key}`, plist], {
      stdio: "pipe",
    });
  } catch {
    // absent — fine
  }
}

// --- build frontend / backend inputs ----------------------------------------

if (useNodeFree) {
  if (!skipBuild || !existsSync(join(spaDir, "index.html"))) {
    console.log("==> building Vite React 19 SPA (Node-free bundle)");
    sh("npm", ["run", "spa:build"]);
  }
} else if (!skipBuild) {
  console.log("==> building Next standalone + daemon bundle");
  sh("npm", ["run", "build"]);
  sh("npm", ["run", "package:prep"]);
}

// --- verify inputs ----------------------------------------------------------

if (!existsSync(join(chromiumApp, "Contents", "MacOS", "Chromium"))) {
  die(`no Chromium.app at ${chromiumApp} — build the fork first (build.sh release)`);
}
if (useNodeFree) {
  if (!existsSync(join(spaDir, "index.html"))) {
    die(`SPA bundle missing ${join(spaDir, "index.html")} — run npm run spa:build`);
  }
} else {
  for (const rel of [
    "server.js",
    join("server", "cabinet-daemon.cjs"),
    join("server", "clipper-native-host.cjs"),
    join("bin", "node"),
  ]) {
    if (!existsSync(join(standalone, rel))) {
      die(`standalone tree missing ${rel} — run npm run build && npm run package:prep`);
    }
  }
  // Staleness guard: the packaged daemon must understand browser host mode.
  // (An older staged build launches Chromium without --cabinet-ui-url and the
  // app boots a plain Chromium window instead of the Cabinet shell.)
  const daemonBundle = readFileSync(join(standalone, "server", "cabinet-daemon.cjs"), "utf8");
  if (!daemonBundle.includes("cabinet-ui-url")) {
    die("staged cabinet-daemon.cjs lacks host-mode support — the standalone build is stale; drop --no-build");
  }
  if (!existsSync(join(standalone, ".native", "node-pty"))) {
    die("standalone tree missing .native/node-pty — run npm run package:prep");
  }
}

// --- assemble ---------------------------------------------------------------

console.log(`==> copying ${chromiumApp}`);
rmSync(outApp, { recursive: true, force: true });
mkdirSync(dirname(outApp), { recursive: true });
// ditto preserves the framework symlink structure exactly.
sh("ditto", [chromiumApp, outApp]);

const contents = join(outApp, "Contents");

// Component builds (out/dev) link the main binary against ~500 loose .dylib
// files that live NEXT TO Chromium.app, not inside it — dyld resolves their
// @rpath entries against Contents/Frameworks. Copy them in so a dev build
// still runs once moved away from the out dir. Release builds are statically
// linked and have no such siblings, so this is a no-op there.
const chromiumOutDir = dirname(chromiumApp);
const looseDylibs = readdirSync(chromiumOutDir).filter((f) => f.endsWith(".dylib"));
if (looseDylibs.length > 0) {
  console.log(`==> staging ${looseDylibs.length} component-build dylibs`);
  const frameworksDir = join(contents, "Frameworks");
  mkdirSync(frameworksDir, { recursive: true });
  for (const lib of looseDylibs) {
    cpSync(join(chromiumOutDir, lib), join(frameworksDir, lib), {
      dereference: true,
    });
  }
}
const plist = join(contents, "Info.plist");

const pkgVersion = JSON.parse(
  readFileSync(join(projectRoot, "package.json"), "utf8"),
).version;

console.log("==> rewriting Info.plist");
plistSet(plist, "CFBundleExecutable", "string", "Cabinet");
plistSet(plist, "CFBundleName", "string", "Cabinet");
plistSet(plist, "CFBundleDisplayName", "string", "Cabinet");
plistSet(plist, "CFBundleIdentifier", "string", BUNDLE_ID);
plistSet(plist, "CFBundleShortVersionString", "string", pkgVersion);
plistSet(plist, "CFBundleVersion", "string", pkgVersion);
plistSet(plist, "CFBundleIconFile", "string", "cabinet-icon");
// Chromium's AppIcon also lives in Assets.car, and CFBundleIconName wins
// over CFBundleIconFile — drop it or the Dock keeps showing Chromium.
plistDelete(plist, "CFBundleIconName");
plistSet(plist, "NSHumanReadableCopyright", "string", "Cabinet");
// NOTE: do NOT set LSUIElement on the outer bundle to hide the launcher's
// Dock tile — Chromium reads it in IsBackgroundOnlyProcess() to detect
// HELPER processes; with it set, the browser binary takes the helper path in
// GetFrameworkBundlePath(), computes a bogus framework bundle, and dies at
// startup with "icudtl.dat not found in bundle". The launcher never checks in
// with the WindowServer, so it gets no Dock tile anyway.
// Keystone/Sparkle keys advertise Chromium's updater; Cabinet ships its own.
for (const key of ["KSProductID", "KSVersion", "KSChannelID", "KSUpdateURL"]) {
  plistDelete(plist, key);
}

if (useRustSupervisor) {
  console.log("==> building native Rust CabinetSupervisor + cabinetd + cabinet-analysis");
  sh("cargo", [
    "build",
    "--release",
    "--bin",
    "cabinet-supervisor",
    "--bin",
    "cabinetd",
    "--bin",
    "cabinet-analysis",
  ]);
  const macosDir = join(contents, "MacOS");
  cpSync(
    join(projectRoot, "target", "release", "cabinet-supervisor"),
    join(macosDir, "CabinetSupervisor"),
  );
  cpSync(
    join(projectRoot, "target", "release", "cabinetd"),
    join(macosDir, "cabinetd"),
  );
  cpSync(
    join(projectRoot, "target", "release", "cabinet-analysis"),
    join(macosDir, "cabinet-analysis"),
  );
  if (process.platform === "darwin") {
    sh("swiftc", [
      "-O",
      "-framework", "AppKit",
      join(projectRoot, "launcher", "cabinet-protocol-bridge.swift"),
      "-o", join(macosDir, "Cabinet"),
    ]);
  }
} else {
  console.log("==> building launcher SEA");
  sh(process.execPath, [
    join(projectRoot, "scripts", "build-launcher-sea.mjs"),
    "--out",
    join(contents, "MacOS"),
  ]);
}

if (useNodeFree) {
  console.log("==> staging Node-free Vite SPA + native document sidecars");
  cpSync(spaDir, join(contents, "Resources", "spa"), { recursive: true });
  for (const sub of ["ocr", "xlsx", "pdf-fonts"]) {
    const src = join(projectRoot, "resources", "documents", sub);
    if (existsSync(src)) {
      cpSync(src, join(contents, "Resources", "documents", sub), { recursive: true });
    }
  }
  const skillsSrc = join(projectRoot, "skills");
  if (existsSync(skillsSrc)) {
    cpSync(skillsSrc, join(contents, "Resources", "skills"), { recursive: true });
  }
  const seedSrc = join(projectRoot, "data-seed");
  if (existsSync(seedSrc)) {
    cpSync(seedSrc, join(contents, "Resources", ".seed"), { recursive: true });
  }
} else {
  console.log("==> staging standalone app tree");
  // Turbopack's NFT ignores outputFileTracingExcludes (verified: test/, dist/,
  // .git/ and data-backup-*/ all land in .next/standalone anyway). Broad
  // dynamic fs patterns in the routes trace the whole project tree — and
  // data-backup-* dirs holding retired .app bundles amplify recursively
  // (standalone/dist/Cabinet.app → Resources/app/data-backup-* → …). Prune
  // the junk here so the shipped bundle can't balloon no matter what NFT
  // decided to include.
  for (const entry of readdirSync(standalone)) {
    if (/^data-backup-/.test(entry)) {
      rmSync(join(standalone, entry), { recursive: true, force: true });
    }
  }
  for (const junk of ["dist", "out", "test", "coverage", ".git", ".github", ".claude", ".agents"]) {
    rmSync(join(standalone, junk), { recursive: true, force: true });
  }
  // verbatimSymlinks: Next's output tracing emits RELATIVE dedup links in
  // .next/node_modules (<pkg>-<hash> -> ../../node_modules/<pkg>) which resolve
  // fine inside the bundle — but cpSync's default rewrites them to absolute
  // source paths, leaking the build dir into the shipped app and breaking on
  // any other machine. Copying the link text verbatim keeps them in-bundle.
  const redundantAssets = existsSync(join(standalone, "server.js"))
    ? ["public", join(".next", "static")]
      .filter((asset) => existsSync(join(standalone, asset)))
      .map((asset) => join(standalone, "cabinet", asset))
    : [];
  cpSync(standalone, join(contents, "Resources", "app"), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => !redundantAssets.some((asset) => source === asset || source.startsWith(`${asset}${sep}`)),
  });

  // The agent library templates are read at runtime via
  // PROJECT_ROOT/src/lib/agents/library (resolveAgentLibraryDir). The src/
  // tree is never traced into .next/standalone, so stage the templates
  // explicitly — without this, packaged builds ship an empty agent library
  // and every boot warns "library template for editor not found".
  cpSync(
    join(projectRoot, "src", "lib", "agents", "library"),
    join(contents, "Resources", "app", "src", "lib", "agents", "library"),
    { recursive: true },
  );

  // Guard: no symlink inside Resources/app may resolve to a path outside the
  // bundle. Catches leaks from any staging step, not just the one above.
  const stagedApp = join(contents, "Resources", "app");
  for (const entry of readdirSync(stagedApp, { recursive: true, withFileTypes: true })) {
    const p = join(entry.parentPath ?? stagedApp, entry.name);
    if (!entry.isSymbolicLink()) continue;
    let target;
    try {
      target = realpathSync(p);
    } catch {
      die(`staged symlink is dangling: ${p} -> ${readlinkSync(p)}`);
    }
    if (!target.startsWith(stagedApp)) {
      die(`staged symlink escapes the bundle: ${p} -> ${target}`);
    }
  }
}

const icon = join(projectRoot, "resources", "icons", "cabinet-icon.icns");
if (existsSync(icon)) {
  cpSync(icon, join(contents, "Resources", "cabinet-icon.icns"));
} else {
  console.warn("package-chromium-app: no cabinet-icon.icns — icon unchanged");
}

console.log("==> patching Chromium locale.pak menu branding (Cabinet)");
const branding = patchCabinetAppBranding(outApp);
console.log(
  `    patched ${branding.entriesPatched} entries across ${branding.filesPatched} locale packs`,
);

// Ad-hoc sign the whole bundle so Gatekeeper permits local runs. Real
// Developer ID signing + notarization is a separate release step.
console.log("==> ad-hoc signing");
try {
  sh("codesign", ["--force", "--deep", "--sign", "-", outApp]);
} catch {
  console.warn("package-chromium-app: ad-hoc codesign failed — continuing (dev only)");
}

console.log(`\n==> ${outApp}`);
console.log("Run it with:  open " + outApp);
