import { createCsvDocument } from "@/lib/csv/document";
import { useCabinetsStore } from "./cabinets-store";

const documents = new Map<string, ReturnType<typeof createCsvDocument>>();
const keyOf = (cabinet: string | null, path: string) => JSON.stringify([cabinet, path]);
const contains = (parent: string, path: string) => path === parent || path.startsWith(`${parent}/`);

export function getCsvDocument(path: string, cabinet: string | null) {
  const key = keyOf(cabinet, path);
  let document = documents.get(key);
  if (!document) {
    document = createCsvDocument(path, (url, init) => {
      if (useCabinetsStore.getState().activeCabinet !== cabinet) {
        return Promise.reject(new Error("The active cabinet changed"));
      }
      return fetch(url, init);
    });
    documents.set(key, document);
    // Bound the clean cache. Failed or unsaved drafts always remain recoverable.
    if (documents.size > 8) {
      for (const [oldKey, old] of documents) {
        if (oldKey !== key && !old.getState().dirty) documents.delete(oldKey);
        if (documents.size <= 8) break;
      }
    }
  }
  return document;
}

export const hasUnsavedCsv = () => [...documents.values()].some((doc) => doc.getState().dirty);
export const flushCsvDocuments = async () => (await Promise.all([...documents.values()].map((doc) => doc.getState().save()))).every(Boolean);

export async function mutateCsvPath(path: string, operation: () => Promise<string | null>) {
  const affected = [...documents.entries()].filter(([, doc]) => contains(path, doc.getState().path));
  if (!(await Promise.all(affected.map(([, doc]) => doc.getState().save()))).every(Boolean)) {
    throw new Error("Save failed. Retry saving the CSV before moving or deleting it.");
  }
  for (const [, doc] of affected) doc.getState().hold(true);
  try {
    const destination = await operation();
    for (const [key, doc] of affected) {
      documents.delete(key);
      if (destination !== null) {
        const [cabinet] = JSON.parse(key) as [string | null, string];
        const nextPath = destination + doc.getState().path.slice(path.length);
        doc.getState().relocate(nextPath);
        documents.set(keyOf(cabinet, nextPath), doc);
      } else {
        doc.setState({ dirty: false });
      }
    }
    return destination;
  } finally {
    for (const [, doc] of affected) {
      doc.getState().hold(false);
      if (doc.getState().dirty) void doc.getState().save();
    }
  }
}
