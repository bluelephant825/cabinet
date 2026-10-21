import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const isolatedDocumentDataRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "cabinet-document-test-"),
);
fs.cpSync(
  fileURLToPath(new URL("./fixtures/seed-cabinet", import.meta.url)),
  isolatedDocumentDataRoot,
  { recursive: true },
);
process.env.CABINET_DATA_DIR = isolatedDocumentDataRoot;
process.env.CABINET_DAEMON_TOKEN = "test-doc-token";

export async function cleanupIsolatedDocumentData(): Promise<void> {
  await fsp.rm(isolatedDocumentDataRoot, { recursive: true, force: true });
}
