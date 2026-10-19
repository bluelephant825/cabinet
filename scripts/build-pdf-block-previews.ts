import fs from "node:fs/promises";
import path from "node:path";
import { DocumentBroker } from "../server/documents/broker";
import { PDF_BLOCKS } from "../src/lib/documents/pdf-block-catalog";

async function main() {
  const directory = path.resolve("public/document-editor/pdf-blocks");
  await fs.mkdir(directory, { recursive: true });
  const broker = new DocumentBroker();
  try {
    for (const block of PDF_BLOCKS) {
      await broker.run("pdfCompositionRender", {
        composition: block.composition, assetsDir: directory, mode: "publish",
        thumbnailOutputPath: path.join(directory, `${block.id}.png`),
      });
      console.log(block.id);
    }
  } finally { await broker.shutdown(); }
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
