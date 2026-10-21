import crypto from "node:crypto";

import JSZip from "jszip";

import { DocumentError } from "@/lib/documents/errors";
import type { ChartSnapshot } from "@/lib/charts/types";

const SNAPSHOT_PART = "customXml/cabinetCharts.json";

interface SnapshotPackage {
  version: number;
  snapshots: Record<string, ChartSnapshot>;
}

export function snapshotPackageJson(snapshots: Record<string, ChartSnapshot>): string {
  return JSON.stringify({ version: 1, snapshots }, null, 2);
}

/**
 * Add (or merge into) the cabinetCharts custom-XML part of a .docx package.
 * Existing snapshot entries are preserved; new keys overwrite only their own
 * id. Returns the updated package buffer.
 */
export async function injectDocxChartSnapshots(
  buffer: Buffer,
  snapshots: Record<string, ChartSnapshot>,
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  const document = zip.file("word/document.xml");
  const types = zip.file("[Content_Types].xml");
  const rootRels = zip.file("_rels/.rels");
  if (!document || !types || !rootRels) {
    throw new DocumentError("invalid", "DOCX package lacks required parts");
  }

  const existing = zip.file(SNAPSHOT_PART);
  if (existing) {
    let merged: SnapshotPackage = { version: 1, snapshots: {} };
    try {
      const parsed = JSON.parse(await existing.async("string")) as Partial<SnapshotPackage>;
      if (parsed && typeof parsed === "object" && parsed.snapshots && typeof parsed.snapshots === "object") {
        merged = { version: 1, snapshots: { ...(parsed.snapshots as Record<string, ChartSnapshot>) } };
      }
    } catch {
      /* unreadable prior part is replaced wholesale */
    }
    Object.assign(merged.snapshots, snapshots);
    zip.file(SNAPSHOT_PART, snapshotPackageJson(merged.snapshots));
    return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  }

  zip.file(SNAPSHOT_PART, snapshotPackageJson(snapshots));
  let propsN = 1;
  while (zip.file(`customXml/itemProps${propsN}.xml`)) propsN++;
  const propsName = `itemProps${propsN}.xml`;
  zip.file(
    "customXml/_rels/cabinetCharts.json.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXmlProps" Target="${propsName}"/></Relationships>`,
  );
  zip.file(
    `customXml/${propsName}`,
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<ds:datastoreItem ds:itemID="{${crypto.randomUUID().toUpperCase()}}" xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml"><ds:schemaRefs/></ds:datastoreItem>`,
  );
  const typesXml = await types.async("string");
  zip.file(
    "[Content_Types].xml",
    typesXml.replace(
      "</Types>",
      `<Override PartName="/${SNAPSHOT_PART}" ContentType="application/json"/>` +
        `<Override PartName="/customXml/${propsName}" ContentType="application/vnd.openxmlformats-officedocument.customXmlProperties+xml"/></Types>`,
    ),
  );
  const rootXml = await rootRels.async("string");
  const usedIds = new Set([...rootXml.matchAll(/\bId="([^"]+)"/g)].map((m) => m[1]));
  let relN = 1;
  while (usedIds.has(`rId${relN}`)) relN++;
  zip.file(
    "_rels/.rels",
    rootXml.replace(
      "</Relationships>",
      `<Relationship Id="rId${relN}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXml" Target="${SNAPSHOT_PART}"/></Relationships>`,
    ),
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
