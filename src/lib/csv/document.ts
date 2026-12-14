import { createStore } from "zustand/vanilla";
import { parseCsv, rowsToCsv } from "./parse";
import type { SaveStatus } from "@/types";

export const csvAssetUrl = (path: string) => `/api/assets/${path.split("/").map(encodeURIComponent).join("/")}`;

type Request = (url: string, init?: RequestInit) => Promise<Response>;
interface CsvDocumentState {
  path: string;
  rows: string[][];
  rawText: string;
  sourceMode: boolean;
  revision: number;
  dirty: boolean;
  loadStatus: "loading" | "ready" | "error";
  saveStatus: SaveStatus;
  load: () => Promise<void>;
  close: () => Promise<boolean>;
  save: () => Promise<boolean>;
  updateCell: (row: number, column: number, value: string) => void;
  updateSource: (text: string) => void;
  addRow: () => void;
  addColumn: () => void;
  deleteRow: (row: number) => void;
  toggleSource: () => void;
  hold: (value: boolean) => void;
  relocate: (path: string) => void;
}

// Requests and drafts outlive the viewer. Save responses acknowledge a revision;
// they never replace rows or source text that the user may already have edited.
export function createCsvDocument(path: string, request: Request = fetch) {
  return createStore<CsvDocumentState>((set, get) => {
    let generation = 0;
    let read: AbortController | undefined;
    let writing: Promise<boolean> | undefined;
    let held = false;
    const change = (patch: Partial<CsvDocumentState>) => {
      if (get().loadStatus !== "ready") return;
      set({ ...patch, revision: get().revision + 1, dirty: true });
    };
    return {
      path, rows: [], rawText: "", sourceMode: false, revision: 0, dirty: false,
      loadStatus: "loading", saveStatus: "idle",
      load: async () => {
        if (get().dirty) return;
        read?.abort();
        read = new AbortController();
        const current = ++generation;
        const revision = get().revision;
        set({ loadStatus: "loading" });
        try {
          const response = await request(csvAssetUrl(get().path), { signal: read.signal, cache: "no-store" });
          if (!response.ok) throw new Error(`CSV read failed (${response.status})`);
          const text = await response.text();
          if (generation !== current || get().revision !== revision) return;
          set({ rows: parseCsv(text), rawText: text, loadStatus: "ready", saveStatus: "idle" });
        } catch {
          if (generation === current) set({ loadStatus: "error" });
        }
      },
      close: () => {
        generation++;
        read?.abort();
        return get().save();
      },
      save: () => {
        if (writing) return writing;
        if (!get().dirty) return Promise.resolve(true);
        if (held || get().loadStatus !== "ready") return Promise.resolve(false);
        set({ saveStatus: "saving" });
        writing = (async () => {
          while (get().dirty) {
            const snapshot = get();
            const csv = snapshot.sourceMode ? snapshot.rawText : rowsToCsv(snapshot.rows);
            try {
              const response = await request(csvAssetUrl(snapshot.path), {
                method: "PUT", headers: { "Content-Type": "text/plain" }, body: csv,
              });
              if (!response.ok) throw new Error(`CSV write failed (${response.status})`);
            } catch {
              set({ saveStatus: "error" });
              return false;
            }
            if (get().revision === snapshot.revision) set({ dirty: false, saveStatus: "saved" });
          }
          return true;
        })().finally(() => { writing = undefined; });
        return writing;
      },
      updateCell: (row, column, value) => {
        const current = get().rows;
        const target = current[row];
        if (!target || column < 0) return;
        if ((target[column] ?? "") === value && column < target.length) return;
        const nextRow = target.slice();
        while (nextRow.length <= column) nextRow.push("");
        nextRow[column] = value;
        const rows = current.slice();
        rows[row] = nextRow;
        change({ rows });
      },
      updateSource: (rawText) => change({ rawText }),
      addRow: () => change({ rows: [...get().rows, Array<string>(get().rows[0]?.length || 1).fill("")] }),
      addColumn: () => change({ rows: get().rows.map((row) => [...row, ""]) }),
      deleteRow: (row) => { if (row > 0) change({ rows: get().rows.filter((_, i) => i !== row) }); },
      toggleSource: () => {
        if (get().loadStatus !== "ready") return;
        const { sourceMode, rows, rawText } = get();
        set(sourceMode
          ? { sourceMode: false, rows: parseCsv(rawText) }
          : { sourceMode: true, rawText: rowsToCsv(rows) });
      },
      hold: (value) => { held = value; },
      relocate: (nextPath) => {
        generation++;
        read?.abort();
        set({ path: nextPath });
      },
    };
  });
}
