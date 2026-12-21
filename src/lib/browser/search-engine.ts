export type BrowserSearchEngine = {
  id: string;
  label: string;
  homeUrl: string;
  searchUrlTemplate: string;
};

export const BROWSER_SEARCH_ENGINES: readonly BrowserSearchEngine[] = [
  {
    id: "google",
    label: "Google",
    homeUrl: "https://www.google.com",
    searchUrlTemplate: "https://www.google.com/search?q={q}",
  },
  {
    id: "duckduckgo",
    label: "DuckDuckGo",
    homeUrl: "https://duckduckgo.com",
    searchUrlTemplate: "https://duckduckgo.com/?q={q}",
  },
  {
    id: "kagi",
    label: "Kagi",
    homeUrl: "https://kagi.com",
    searchUrlTemplate: "https://kagi.com/search?q={q}",
  },
  {
    id: "brave",
    label: "Brave Search",
    homeUrl: "https://search.brave.com",
    searchUrlTemplate: "https://search.brave.com/search?q={q}",
  },
  {
    id: "ecosia",
    label: "Ecosia",
    homeUrl: "https://www.ecosia.org",
    searchUrlTemplate: "https://www.ecosia.org/search?q={q}",
  },
  {
    id: "startpage",
    label: "Startpage",
    homeUrl: "https://www.startpage.com",
    searchUrlTemplate: "https://www.startpage.com/do/search?q={q}",
  },
  {
    id: "bing",
    label: "Bing",
    homeUrl: "https://www.bing.com",
    searchUrlTemplate: "https://www.bing.com/search?q={q}",
  },
  {
    id: "perplexity",
    label: "Perplexity",
    homeUrl: "https://www.perplexity.ai",
    searchUrlTemplate: "https://www.perplexity.ai/search?q={q}",
  },
];

export const DEFAULT_SEARCH_ENGINE_ID = "google";
export const SEARCH_ENGINE_STORAGE_KEY = "cabinet.browser.searchEngine";

export function findSearchEngineById(id: string | null | undefined): BrowserSearchEngine {
  if (id) {
    const found = BROWSER_SEARCH_ENGINES.find((e) => e.id === id);
    if (found) return found;
  }
  return BROWSER_SEARCH_ENGINES[0];
}

export function getDefaultSearchEngine(): BrowserSearchEngine {
  if (typeof window === "undefined") {
    return findSearchEngineById(DEFAULT_SEARCH_ENGINE_ID);
  }
  try {
    const stored = window.localStorage.getItem(SEARCH_ENGINE_STORAGE_KEY);
    return findSearchEngineById(stored);
  } catch {
    return findSearchEngineById(DEFAULT_SEARCH_ENGINE_ID);
  }
}

export function setDefaultSearchEngineId(id: string): BrowserSearchEngine {
  const chosen = findSearchEngineById(id);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SEARCH_ENGINE_STORAGE_KEY, chosen.id);
    } catch {
      // ignore storage quota errors
    }
  }
  return chosen;
}

export function getDefaultNewTabUrl(): string {
  return getDefaultSearchEngine().homeUrl;
}

/**
 * Resolve address-bar input: keeps explicit schemes/paths/hostnames as URLs,
 * and sends plain search terms to the configured default search engine.
 */
export function resolveAddressBarInput(
  raw: string,
  engine: BrowserSearchEngine = getDefaultSearchEngine(),
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../")
  ) {
    if (typeof window !== "undefined") {
      try {
        return new URL(trimmed, window.location.origin).toString();
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  const hasWhitespace = /\s/.test(trimmed);
  if (!hasWhitespace) {
    const hostPart = trimmed.split(/[/?#]/)[0];
    if (
      /^localhost(:\d+)?$/i.test(hostPart) ||
      /^127\.0\.0\.1(:\d+)?$/.test(hostPart) ||
      /^\[::1\](:\d+)?$/.test(hostPart)
    ) {
      return `http://${trimmed}`;
    }
  }
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {
    return trimmed;
  }
  if (!hasWhitespace) {
    const hostPart = trimmed.split(/[/?#]/)[0];
    if (hostPart.includes(".")) {
      return `https://${trimmed}`;
    }
  }
  return engine.searchUrlTemplate.replace("{q}", encodeURIComponent(trimmed));
}
