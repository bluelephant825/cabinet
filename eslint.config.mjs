import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import reactHooks from "eslint-plugin-react-hooks";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-require-imports": "warn",
      "@typescript-eslint/no-unused-vars": "warn",
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/static-components": "warn",
    },
  },
  // Vendored GenOffice document engines are worker-only: nothing outside
  // server/documents/worker*.ts + server/documents/markdown/** (worker-side
  // converters, and tests) may import them — except the
  // embedded document-editor frame, which may import the vendored RENDERER
  // (apps/docs/src/renderer/**) but never the engines (packages/**, pdf main).
  {
    files: ["src/**/*.ts", "src/**/*.tsx", "server/**/*.ts", "scripts/**/*.ts"],
    ignores: [
      "src/vendor/**",
      "server/documents/worker.ts",
      "server/documents/worker-ops.ts",
      "server/documents/xlsx-worker.ts",
      "server/documents/pptx-worker.ts",
      "server/documents/markdown/**",
      "server/documents/pdf-generation.tsx",
      "src/lib/documents/pdf-browser-render.tsx",
      "test/fixtures/pdfcn-gate-render.tsx",
      "test/pdf-generation-gate.test.ts",
      "test/pdf-generation.test.ts",
      "src/app/document-editor/**",
      "src/components/editor/documents/**",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/vendor/genoffice/**", "*/vendor/genoffice/*", "**/src/vendor/genoffice/**"],
              message:
                "GenOffice engines run only in server/documents/worker*.ts — call the document service instead.",
            },
            {
              group: ["**/vendor/pdfcn/**", "*/vendor/pdfcn/*", "**/src/vendor/pdfcn/**", "takumi-pdf"],
              message:
                "PDFCN/Takumi renders only in server/documents/pdf-generation.tsx (worker) — call the document service instead.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "src/app/document-editor/**/*.ts",
      "src/app/document-editor/**/*.tsx",
      "src/components/editor/documents/**/*.ts",
      "src/components/editor/documents/**/*.tsx",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/vendor/genoffice/packages/**",
                "**/vendor/genoffice/apps/pdf/main/**",
              ],
              message:
                "GenOffice engines must not be imported client-side — import the renderer modules instead.",
            },
          ],
        },
      ],
    },
  },
  // Keep `src/vendor/ebook-reader/**` strictly storage-agnostic (no Cabinet app
  // store/lib imports) so it can be lifted into a standalone shared repo later.
  {
    files: ["src/vendor/ebook-reader/**/*.ts", "src/vendor/ebook-reader/**/*.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/*", "@tauri-apps/*"],
              message:
                "src/vendor/ebook-reader must remain host-agnostic; inject Cabinet capabilities via adapter props instead.",
            },
          ],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "coverage/**",
    "next-env.d.ts",
    // Upstream vendored Foliate runtime JS
    "src/vendor/ebook-reader/foliate-js-runtime/**",
    // User data / archives / generated outputs are not app source code.
    ".audit-shots/**",
    "data/**",
    "data-old*/**",
    "old-data/**",
    "cabinetai/dist/**",
  ]),
]);

export default eslintConfig;
