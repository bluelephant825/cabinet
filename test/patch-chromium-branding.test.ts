import test from "node:test";
import assert from "node:assert/strict";
import { patchDataPackBranding } from "../scripts/patch-chromium-branding.mjs";

function buildPakV5(
  entries: Array<{ id: number; text: string }>,
  aliases: Array<{ id: number; idx: number }> = [],
  encoding: 1 | 2 = 1,
): Buffer {
  const textEncoding = encoding === 2 ? "utf16le" : "utf8";
  const encoded = entries.map((e) => ({ id: e.id, data: Buffer.from(e.text, textEncoding) }));
  const tableStart = 12;
  const aliasStart = tableStart + (encoded.length + 1) * 6;
  const dataStart = aliasStart + aliases.length * 4;
  const totalData = encoded.reduce((sum, e) => sum + e.data.length, 0);

  const buf = Buffer.alloc(dataStart + totalData);
  buf.writeUInt32LE(5, 0);
  buf.writeUInt8(encoding, 4);
  buf.writeUInt16LE(encoded.length, 8);
  buf.writeUInt16LE(aliases.length, 10);

  let cursor = dataStart;
  for (let i = 0; i < encoded.length; i++) {
    const pos = tableStart + i * 6;
    buf.writeUInt16LE(encoded[i].id, pos);
    buf.writeUInt32LE(cursor, pos + 2);
    encoded[i].data.copy(buf, cursor);
    cursor += encoded[i].data.length;
  }
  buf.writeUInt16LE(0, tableStart + encoded.length * 6);
  buf.writeUInt32LE(cursor, tableStart + encoded.length * 6 + 2);

  for (let a = 0; a < aliases.length; a++) {
    const pos = aliasStart + a * 4;
    buf.writeUInt16LE(aliases[a].id, pos);
    buf.writeUInt16LE(aliases[a].idx, pos + 2);
  }
  return buf;
}

function readPakV5(buf: Buffer): {
  entries: Map<number, string>;
  aliases: Map<number, number>;
  sentinelOffset: number;
} {
  const encoding = buf.readUInt8(4) === 2 ? "utf16le" : "utf8";
  const count = buf.readUInt16LE(8);
  const aliasCount = buf.readUInt16LE(10);
  const entries = new Map<number, string>();
  for (let i = 0; i < count; i++) {
    const pos = 12 + i * 6;
    const id = buf.readUInt16LE(pos);
    const start = buf.readUInt32LE(pos + 2);
    const end = buf.readUInt32LE(pos + 8);
    entries.set(id, buf.subarray(start, end).toString(encoding));
  }
  const sentinelOffset = buf.readUInt32LE(12 + count * 6 + 2);
  const aliasStart = 12 + (count + 1) * 6;
  const aliases = new Map<number, number>();
  for (let a = 0; a < aliasCount; a++) {
    const pos = aliasStart + a * 4;
    aliases.set(buf.readUInt16LE(pos), buf.readUInt16LE(pos + 2));
  }
  return { entries, aliases, sentinelOffset };
}

test("patchDataPackBranding rewrites Chromium product name and menu entries while preserving structure and aliases", () => {
  const pak = buildPakV5(
    [
      { id: 102, text: "Chromium" },
      { id: 104, text: "About $1" },
      { id: 109, text: "Hide $1" },
      { id: 113, text: "Quit $1" },
      { id: 801, text: "About Chromium" },
      { id: 1069, text: "Quit Chromium anyway?" },
      { id: 2000, text: "Copyright The Chromium Authors" },
    ],
    [{ id: 103, idx: 0 }],
    1,
  );

  const { buffer, changed } = patchDataPackBranding(pak);
  assert.equal(changed, 3);
  const parsed = readPakV5(buffer);
  assert.equal(parsed.sentinelOffset, buffer.length);
  assert.equal(parsed.entries.get(102), "Cabinet");
  assert.equal(parsed.entries.get(104), "About $1");
  assert.equal(parsed.entries.get(109), "Hide $1");
  assert.equal(parsed.entries.get(113), "Quit $1");
  assert.equal(parsed.entries.get(801), "About Cabinet");
  assert.equal(parsed.entries.get(1069), "Quit Cabinet anyway?");
  assert.equal(parsed.entries.get(2000), "Copyright The Chromium Authors");
  assert.equal(parsed.aliases.get(103), 0);

  // Re-running is idempotent.
  const second = patchDataPackBranding(buffer);
  assert.equal(second.changed, 0);
});

test("patchDataPackBranding supports UTF-16LE packs and ignores non-v5 buffers", () => {
  const utf16 = buildPakV5([{ id: 102, text: "Chromium" }], [], 2);
  const { buffer, changed } = patchDataPackBranding(utf16);
  assert.equal(changed, 1);
  assert.equal(readPakV5(buffer).entries.get(102), "Cabinet");

  const invalid = Buffer.from("not-a-pak");
  const noop = patchDataPackBranding(invalid);
  assert.equal(noop.changed, 0);
  assert.equal(noop.buffer, invalid);
});
