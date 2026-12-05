"use client";

import { useEffect, useMemo, useState } from "react";

const NAV_EVENT = "cabinet:spa-navigate";

export function navigateSpa(href: string, replace = false): void {
  if (typeof window === "undefined") return;
  if (replace) {
    window.history.replaceState(null, "", href);
  } else {
    window.history.pushState(null, "", href);
  }
  window.dispatchEvent(new Event(NAV_EVENT));
}

function useLocationSnapshot(): { pathname: string; search: string } {
  const read = () =>
    typeof window === "undefined"
      ? { pathname: "/", search: "" }
      : { pathname: window.location.pathname, search: window.location.search };

  const [loc, setLoc] = useState(read);

  useEffect(() => {
    const sync = () => setLoc(read());
    window.addEventListener("popstate", sync);
    window.addEventListener(NAV_EVENT, sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener(NAV_EVENT, sync);
    };
  }, []);

  return loc;
}

export function usePathname(): string {
  return useLocationSnapshot().pathname;
}

export function useSearchParams(): URLSearchParams {
  const { search } = useLocationSnapshot();
  return useMemo(() => new URLSearchParams(search), [search]);
}

export function useParams<
  T extends Record<string, string | string[]> = Record<string, string>,
>(): T {
  const pathname = usePathname();
  return useMemo(() => {
    const segments = pathname.split("/").filter(Boolean);
    const out: Record<string, string | string[]> = {};
    if (segments[0] === "tasks" && segments[1]) {
      out.id = decodeURIComponent(segments[1]);
    } else if (
      segments[0] === "agents" &&
      segments[1] === "conversations" &&
      segments[2]
    ) {
      out.id = decodeURIComponent(segments[2]);
    }
    return out as T;
  }, [pathname]);
}

export function useRouter() {
  return useMemo(
    () => ({
      push: (href: string) => navigateSpa(href, false),
      replace: (href: string) => navigateSpa(href, true),
      back: () => window.history.back(),
      forward: () => window.history.forward(),
      refresh: () => window.dispatchEvent(new Event(NAV_EVENT)),
      prefetch: async () => {},
    }),
    [],
  );
}

export function redirect(url: string): never {
  if (typeof window !== "undefined") {
    navigateSpa(url, true);
  }
  throw new Error(`SPA_REDIRECT:${url}`);
}

export function notFound(): never {
  throw new Error("SPA_NOT_FOUND");
}
