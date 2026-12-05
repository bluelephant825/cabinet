"use client";

import React from "react";

interface StaticImport {
  src: string;
  height?: number;
  width?: number;
}

export interface ImageProps
  extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, "src"> {
  src: string | StaticImport;
  alt: string;
  fill?: boolean;
  priority?: boolean;
  unoptimized?: boolean;
  quality?: number;
  placeholder?: "blur" | "empty" | `data:image/${string}`;
  blurDataURL?: string;
  loader?: unknown;
}

const Image = React.forwardRef<HTMLImageElement, ImageProps>(function Image(
  {
    src,
    alt,
    fill,
    priority,
    unoptimized: _unoptimized,
    quality: _quality,
    placeholder: _placeholder,
    blurDataURL: _blurDataURL,
    loader: _loader,
    style,
    width,
    height,
    ...rest
  },
  ref,
) {
  void _unoptimized;
  void _quality;
  void _placeholder;
  void _blurDataURL;
  void _loader;

  const resolvedSrc = typeof src === "string" ? src : src.src;
  const fillStyle: React.CSSProperties | undefined = fill
    ? {
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        ...style,
      }
    : style;

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={ref}
      src={resolvedSrc}
      alt={alt}
      width={fill ? undefined : width}
      height={fill ? undefined : height}
      loading={priority ? "eager" : rest.loading}
      style={fillStyle}
      {...rest}
    />
  );
});

export default Image;
