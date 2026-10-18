import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const distDir = path.join(root, "node_modules/@excalidraw/excalidraw/dist/prod");
const publicDir = path.join(root, "public/excalidraw-assets");
const editorSource = fs.readFileSync(
  path.join(root, "src/components/excalidraw/excalidraw-editor.tsx"),
  "utf8",
);

test("the Excalidraw editor points the package at the vendored asset root", () => {
  assert.match(
    editorSource,
    /window\.EXCALIDRAW_ASSET_PATH\s*=\s*"\/excalidraw-assets"/,
  );
});

// Fonts, locales, the image data blob, and the SVG-export subsetting worker
// are all fetched through createUrls() — every relative URI in the dist
// bundle must have a vendored copy under public/excalidraw-assets/.
test("every Excalidraw asset URI is vendored under public/excalidraw-assets", () => {
  const chunks = fs
    .readdirSync(distDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => fs.readFileSync(path.join(distDir, name), "utf8"));
  const uris = new Set<string>();
  for (const chunk of chunks) {
    for (const match of chunk.matchAll(/"\.\/((?:fonts|locales|data|subset)[^"]+)"/g)) {
      uris.add(match[1]);
    }
  }
  // The package ships hashed .js locale chunks, not raw .json — dead strings.
  for (const uri of [...uris]) {
    if (uri.startsWith("locales/") && uri.endsWith(".json")) uris.delete(uri);
  }
  assert.ok(uris.size > 0, "expected to find asset URIs in the excalidraw bundle");

  const missing = [...uris].filter(
    (uri) => !fs.existsSync(path.join(publicDir, uri)),
  );
  assert.deepEqual(
    missing,
    [],
    "vendored assets are stale — re-copy @excalidraw/excalidraw/dist/prod/{fonts,locales,data,subset-*.js} into public/excalidraw-assets",
  );
});
