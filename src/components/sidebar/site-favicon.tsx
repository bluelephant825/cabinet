"use client";

import { useState } from "react";
import { Globe } from "lucide-react";
import { displayDomainFor, faviconUrlFor } from "@/lib/browser/sidecar-client";
import { cn } from "@/lib/utils";

interface SiteFaviconProps {
  url: string;
  faviconUrl?: string | null;
  size?: "sm" | "md" | "lg";
  className?: string;
}

const SIZE_CLASSES = {
  sm: "h-3.5 w-3.5 text-[9px]",
  md: "h-4 w-4 text-[10px]",
  lg: "h-5 w-5 text-[11px]",
} as const;

export function SiteFavicon({ url, faviconUrl, size = "md", className }: SiteFaviconProps) {
  const src = faviconUrl || faviconUrlFor(url);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const domain = displayDomainFor(url);
  const letter = (domain[0] || "").toUpperCase();

  if (src && failedSrc !== src) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={src}
        alt=""
        loading="lazy"
        onError={() => setFailedSrc(src)}
        className={cn("shrink-0 rounded-xs object-contain", SIZE_CLASSES[size], className)}
      />
    );
  }

  if (letter && /[A-Z0-9]/.test(letter)) {
    return (
      <span
        aria-hidden
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-xs bg-muted-foreground/15 font-semibold text-foreground/80",
          SIZE_CLASSES[size],
          className,
        )}
      >
        {letter}
      </span>
    );
  }

  return <Globe className={cn("shrink-0 text-muted-foreground", SIZE_CLASSES[size], className)} />;
}
