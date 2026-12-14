"use client";

import { create } from "zustand";
import type { GraphScopeFilter } from "@/lib/core/generated/types";

export const ANALYZABLE_DATASET_RE = /\.(csv|tsv|parquet|pq|json|ndjson|jsonl|xlsx|xlsm)$/i;

export function isAnalyzableDatasetPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith("/wiki/graph.json") || lower === "wiki/graph.json") return false;
  return ANALYZABLE_DATASET_RE.test(lower);
}

export function isExcelDatasetPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".xlsx") || lower.endsWith(".xlsm");
}

export function isWikiGraphPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower === "wiki/graph.json" || lower.endsWith("/wiki/graph.json");
}

interface AnalysisDrawerState {
  isOpen: boolean;
  activeSessionId: string | null;
  datasets: string[];
  /** Selected sheet names/indices per `.xlsx`/`.xlsm` dataset path (empty = workbook default/active sheet). */
  datasetSheets: Record<string, string[]>;
  graphScope: GraphScopeFilter | null;
  draftQuestion: string;

  open: () => void;
  close: () => void;
  toggle: () => void;
  setActiveSessionId: (id: string | null) => void;
  setDraftQuestion: (q: string) => void;
  openWithDataset: (datasetPath: string) => void;
  addDataset: (datasetPath: string) => void;
  removeDataset: (datasetPath: string) => void;
  setDatasetSheets: (datasetPath: string, sheets: string[]) => void;
  openWithGraphScope: (scope: GraphScopeFilter, suggestedQuestion?: string) => void;
  clearGraphScope: () => void;
  resetSession: () => void;
}

export const useAnalysisStore = create<AnalysisDrawerState>((set) => ({
  isOpen: false,
  activeSessionId: null,
  datasets: [],
  datasetSheets: {},
  graphScope: null,
  draftQuestion: "",

  open: () => set({ isOpen: true }),
  close: () => set({ isOpen: false }),
  toggle: () => set((s) => ({ isOpen: !s.isOpen })),
  setActiveSessionId: (activeSessionId) => set({ activeSessionId }),
  setDraftQuestion: (draftQuestion) => set({ draftQuestion }),

  openWithDataset: (datasetPath) =>
    set((s) => ({
      isOpen: true,
      datasets: s.datasets.includes(datasetPath) ? s.datasets : [...s.datasets, datasetPath],
    })),

  addDataset: (datasetPath) =>
    set((s) => ({
      datasets: s.datasets.includes(datasetPath) ? s.datasets : [...s.datasets, datasetPath],
    })),

  removeDataset: (datasetPath) =>
    set((s) => {
      const nextSheets = { ...s.datasetSheets };
      delete nextSheets[datasetPath];
      return {
        datasets: s.datasets.filter((d) => d !== datasetPath),
        datasetSheets: nextSheets,
      };
    }),

  setDatasetSheets: (datasetPath, sheets) =>
    set((s) => ({
      datasetSheets: {
        ...s.datasetSheets,
        [datasetPath]: sheets,
      },
    })),

  openWithGraphScope: (graphScope, suggestedQuestion) =>
    set((s) => ({
      isOpen: true,
      graphScope,
      draftQuestion: suggestedQuestion ?? s.draftQuestion,
    })),

  clearGraphScope: () => set({ graphScope: null }),

  resetSession: () => set({ activeSessionId: null, draftQuestion: "" }),
}));
