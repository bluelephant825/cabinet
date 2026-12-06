import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const coreOrigin = process.env.CABINET_RUST_CORE_URL || "http://127.0.0.1:3002";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      { find: "@", replacement: path.resolve(__dirname, "src") },
      {
        find: "@genoffice/i18n",
        replacement: path.resolve(__dirname, "src/vendor/genoffice/packages/i18n/src/index.ts"),
      },
      {
        find: "@genoffice/ui",
        replacement: path.resolve(__dirname, "src/vendor/genoffice/packages/ui/src/index.ts"),
      },
      {
        find: "@genoffice/docx-engine",
        replacement: path.resolve(__dirname, "src/vendor/genoffice/packages/docx-engine/src/index.ts"),
      },
      {
        find: "@genoffice/pptx-engine",
        replacement: path.resolve(__dirname, "src/vendor/genoffice/packages/pptx-engine/src/index.ts"),
      },
      {
        find: /^@genoffice\/pptx-render\/(.*)/,
        replacement: `${path.resolve(__dirname, "src/vendor/genoffice/packages/pptx-render/src")}/$1`,
      },
      {
        find: /^@genoffice\/xlsx-gateway\/(.*)/,
        replacement: `${path.resolve(__dirname, "src/vendor/genoffice/packages/xlsx-gateway/src")}/$1`,
      },
      {
        find: "next/navigation",
        replacement: path.resolve(__dirname, "src/spa/shims/next-navigation.ts"),
      },
      {
        find: "next/link",
        replacement: path.resolve(__dirname, "src/spa/shims/next-link.tsx"),
      },
      {
        find: "next/image",
        replacement: path.resolve(__dirname, "src/spa/shims/next-image.tsx"),
      },
      {
        find: "next/dynamic",
        replacement: path.resolve(__dirname, "src/spa/shims/next-dynamic.tsx"),
      },
      {
        find: "node:async_hooks",
        replacement: path.resolve(__dirname, "src/spa/shims/node-async-hooks.ts"),
      },
    ],
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV || "production"),
    "process.env.NEXT_PUBLIC_POSTHOG_KEY": JSON.stringify(
      process.env.NEXT_PUBLIC_POSTHOG_KEY || "",
    ),
    "process.env.NEXT_PUBLIC_POSTHOG_HOST": JSON.stringify(
      process.env.NEXT_PUBLIC_POSTHOG_HOST || "",
    ),
  },
  build: {
    target: "es2022",
    outDir: "dist/spa",
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/v1": { target: coreOrigin, changeOrigin: false },
      "/health": { target: coreOrigin, changeOrigin: false },
      "/openapi.json": { target: coreOrigin, changeOrigin: false },
      "/api": { target: coreOrigin, changeOrigin: false, ws: true },
    },
  },
});
