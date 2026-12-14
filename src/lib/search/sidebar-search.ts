import { createStore } from "zustand/vanilla";
import type { PageHit, SearchResponse } from "@/stores/search-store";

interface SidebarSearchState {
  query: string;
  room: string;
  hits: PageHit[];
  status: "idle" | "pending" | "ready" | "error";
  activeIndex: number;
  search: (query: string, room: string) => void;
  setActiveIndex: (index: number) => void;
  selectedHit: () => PageHit | null;
  dispose: () => void;
}

export function createSidebarSearch(request: typeof fetch = fetch) {
  return createStore<SidebarSearchState>((set, get) => {
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    const dispose = () => {
      generation++;
      clearTimeout(timer);
      controller?.abort();
    };
    return {
      query: "", room: "", hits: [], status: "idle", activeIndex: 0,
      dispose,
      selectedHit: () => get().status === "ready" ? get().hits[get().activeIndex] ?? null : null,
      setActiveIndex: (index) => set({ activeIndex: Math.max(0, Math.min(get().hits.length - 1, index)) }),
      search: (query, room) => {
        dispose();
        const trimmed = query.trim();
        set({ query, room, hits: [], activeIndex: 0, status: trimmed ? "pending" : "idle" });
        if (!trimmed) return;
        const current = generation;
        controller = new AbortController();
        const signal = controller.signal;
        timer = setTimeout(async () => {
          const params = new URLSearchParams({ q: trimmed, scope: "pages", limit: "30", cabinet: room });
          try {
            const response = await request(`/api/search?${params}`, { signal });
            if (!response.ok) throw new Error(`Search failed (${response.status})`);
            const data = await response.json() as SearchResponse;
            if (generation !== current) return;
            set({ hits: data.pages ?? [], status: "ready", activeIndex: 0 });
          } catch {
            if (generation === current) set({ hits: [], status: "error" });
          }
        }, 160);
      },
    };
  });
}
