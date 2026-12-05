"use client";

import React from "react";
import { navigateSpa } from "./next-navigation";

export interface LinkProps
  extends Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  href: string | { pathname?: string; query?: Record<string, string> };
  replace?: boolean;
  prefetch?: boolean;
  scroll?: boolean;
}

function resolveHref(href: LinkProps["href"]): string {
  if (typeof href === "string") return href;
  const base = href.pathname ?? "/";
  if (!href.query) return base;
  const qs = new URLSearchParams(href.query).toString();
  return qs ? `${base}?${qs}` : base;
}

const Link = React.forwardRef<HTMLAnchorElement, LinkProps>(function Link(
  { href, replace, prefetch: _prefetch, scroll: _scroll, onClick, target, ...rest },
  ref,
) {
  void _prefetch;
  void _scroll;
  const url = resolveHref(href);

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey ||
      (target && target !== "_self") ||
      /^(?:https?:|mailto:|tel:|#)/i.test(url)
    ) {
      return;
    }
    e.preventDefault();
    navigateSpa(url, Boolean(replace));
  };

  return <a ref={ref} href={url} target={target} onClick={handleClick} {...rest} />;
});

export default Link;
