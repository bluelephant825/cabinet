import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PAK_VERSION_5 = 5;
const ENCODING_UTF8 = 1;
const ENCODING_UTF16 = 2;

const EXACT_REPLACEMENTS = new Map([
  ["Chromium", "Cabinet"],
  ["About Chromium", "About Cabinet"],
  ["About &Chromium", "About &Cabinet"],
  ["Hide Chromium", "Hide Cabinet"],
  ["Quit Chromium", "Quit Cabinet"],
  ["Quit Chromium anyway?", "Quit Cabinet anyway?"],
]);

/**
 * Rewrites product-name menu strings ("Chromium" -> "Cabinet") inside a
 * Chromium DataPack v5 buffer while preserving every other resource, the
 * resource-ID sort order, the alias table, and exact byte offsets.
 *
 * Returns `{ buffer, changed }` where `changed` is the number of entries
 * rewritten. Non-v5 or unrecognized buffers are returned unchanged.
 */
export function patchDataPackBranding(input) {
  if (!Buffer.isBuffer(input) || input.length < 18) {
    return { buffer: input, changed: 0 };
  }
  const version = input.readUInt32LE(0);
  if (version !== PAK_VERSION_5) {
    return { buffer: input, changed: 0 };
  }
  const encoding = input.readUInt8(4);
  if (encoding !== ENCODING_UTF8 && encoding !== ENCODING_UTF16) {
    return { buffer: input, changed: 0 };
  }
  const resourceCount = input.readUInt16LE(8);
  const aliasCount = input.readUInt16LE(10);

  const tableStart = 12;
  const sentinelOffsetPos = tableStart + resourceCount * 6;
  const aliasStart = tableStart + (resourceCount + 1) * 6;
  const dataStart = aliasStart + aliasCount * 4;
  if (dataStart > input.length) {
    return { buffer: input, changed: 0 };
  }

  const textEncoding = encoding === ENCODING_UTF16 ? "utf16le" : "utf8";
  const entries = [];
  let changed = 0;

  for (let i = 0; i < resourceCount; i++) {
    const entryPos = tableStart + i * 6;
    const id = input.readUInt16LE(entryPos);
    const start = input.readUInt32LE(entryPos + 2);
    const end = input.readUInt32LE(entryPos + 8);
    if (start < dataStart || end < start || end > input.length) {
      return { buffer: input, changed: 0 };
    }
    let slice = input.subarray(start, end);
    const text = slice.toString(textEncoding);
    const replacement = EXACT_REPLACEMENTS.get(text);
    if (replacement !== undefined) {
      slice = Buffer.from(replacement, textEncoding);
      changed++;
    }
    entries.push({ id, data: slice });
  }

  if (changed === 0) {
    return { buffer: input, changed: 0 };
  }

  let totalDataBytes = 0;
  for (const entry of entries) {
    totalDataBytes += entry.data.length;
  }

  const out = Buffer.allocUnsafe(dataStart + totalDataBytes);
  // Copy 12-byte header verbatim.
  input.copy(out, 0, 0, 12);

  // Copy alias table verbatim (indices remain identical).
  input.copy(out, aliasStart, aliasStart, dataStart);

  // Write resource table + sentinel + concatenated resource bytes.
  let writeCursor = dataStart;
  for (let i = 0; i < resourceCount; i++) {
    const entryPos = tableStart + i * 6;
    out.writeUInt16LE(entries[i].id, entryPos);
    out.writeUInt32LE(writeCursor, entryPos + 2);
    entries[i].data.copy(out, writeCursor);
    writeCursor += entries[i].data.length;
  }
  // Sentinel entry (id = 0, offset = end of buffer).
  out.writeUInt16LE(0, sentinelOffsetPos);
  out.writeUInt32LE(writeCursor, sentinelOffsetPos + 2);

  return { buffer: out, changed };
}

/**
 * Patches all `*.lproj/locale.pak` files inside a packaged `Cabinet.app`
 * Chromium Framework so macOS menu items ("About Cabinet", "Hide Cabinet",
 * "Quit Cabinet") use Cabinet branding across every locale.
 */
export function patchCabinetAppBranding(appPath) {
  const resourcesDir = join(
    appPath,
    "Contents",
    "Frameworks",
    "Chromium Framework.framework",
    "Resources",
  );
  if (!existsSync(resourcesDir)) {
    return { filesPatched: 0, entriesPatched: 0 };
  }

  let filesPatched = 0;
  let entriesPatched = 0;
  for (const entry of readdirSync(resourcesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".lproj")) continue;
    const pakPath = join(resourcesDir, entry.name, "locale.pak");
    if (!existsSync(pakPath)) continue;
    const raw = readFileSync(pakPath);
    const { buffer, changed } = patchDataPackBranding(raw);
    if (changed > 0) {
      writeFileSync(pakPath, buffer);
      filesPatched++;
      entriesPatched += changed;
    }
  }
  return { filesPatched, entriesPatched };
}
