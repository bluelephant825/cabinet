/**
 * Shared EmbedPDF viewer config for Cabinet's two PDF surfaces: the editable
 * `/document-editor` frame (`pdf-embed-frame.tsx`) and the read-only fallback
 * in `pdf-viewer.tsx`. Both get the same theme, locale mapping, single-document
 * policy and Cabinet commands; the editable frame additionally mounts the
 * "Edit content" command that hands off to the GenOffice editor.
 */
import type {
  CommandDefinition,
  Layout,
  ThemeConfig,
} from "@embedpdf/viewer-react";

export const PDF_SAVE_COMMAND = "cabinet:save";
export const PDF_EDIT_CONTENT_COMMAND = "cabinet:edit-content";

/**
 * State passed to the viewer's `appState` — how EmbedPDF commands reach back
 * into the frame. Read live by command `run`/`enabled`/`visible` derivations,
 * so the functions are resolved at click time, not config time.
 */
export interface CabinetPdfAppState {
  /** Flush the document's bytes through the revision-checked save route. */
  save?: () => void | Promise<unknown>;
  /** Switch to the GenOffice content editor (absent in read-only surfaces). */
  editContent?: () => void | Promise<unknown>;
  /** The host opened this document read-only: keep Save off. */
  readOnly?: boolean;
}

/** Locales the viewer ships, as named by its lazy string chunks. */
const EMBEDPDF_LOCALES = new Set([
  "ar",
  "de",
  "en",
  "es",
  "fr",
  "he",
  "it",
  "ja",
  "ko",
  "nl",
  "pl",
  "pt",
  "sv",
  "zh-CN",
  "zh-TW",
]);

/** Map a BCP-47 tag (Cabinet locale or navigator.language) to a viewer locale. */
export function embedpdfLocale(locale: string | undefined): string {
  if (!locale) return "en";
  const tag = locale.trim();
  if (EMBEDPDF_LOCALES.has(tag)) return tag;
  const lower = tag.toLowerCase();
  if (lower === "zh-cn" || lower === "zh-hans") return "zh-CN";
  if (lower.startsWith("zh-") || lower === "zh") return "zh-TW";
  const primary = lower.split("-")[0];
  for (const code of EMBEDPDF_LOCALES) {
    if (code.toLowerCase() === primary) return code;
  }
  return "en";
}

/**
 * Cabinet's light/dark onto the viewer theme. The accents are the PDF app's
 * own `--accent` values (light/dark) from the vendored renderer stylesheet,
 * kept so the viewer chrome matches the rest of the PDF surface.
 */
export function embedpdfTheme(mode: "light" | "dark"): ThemeConfig {
  return {
    preference: mode,
    accent: mode === "dark" ? "#e8663f" : "#c43e1c",
  };
}

/** Cabinet's commands beside the built-in ones. */
export function cabinetPdfCommands(strings: {
  save: string;
  editContent: string;
}): CommandDefinition<CabinetPdfAppState>[] {
  return [
    {
      id: PDF_SAVE_COMMAND,
      label: strings.save,
      icon: "save",
      shortcut: "Mod+S",
      enabled: (ctx) => ctx.documentId != null && !ctx.appState?.readOnly,
      run: (ctx) => ctx.appState?.save?.(),
    },
    {
      id: PDF_EDIT_CONTENT_COMMAND,
      label: strings.editContent,
      icon: "pencilMarker",
      enabled: (ctx) => ctx.documentId != null,
      visible: (ctx) => ctx.appState?.editContent != null,
      run: (ctx) => ctx.appState?.editContent?.(),
    },
  ];
}

/**
 * Cabinet's layout over the default: `cabinet:save` takes `document:download`'s
 * seat in the document menu (Download stays reachable right below it), tabs are
 * off (Cabinet owns multi-document state), and "Edit content" joins the main
 * toolbar on editable surfaces.
 */
export function cabinetPdfLayout(
  layout: Layout,
  opts: { editContent: boolean },
): Layout {
  let next = layout
    .replace("document:download", PDF_SAVE_COMMAND)
    .add("document:download", { to: "document", after: PDF_SAVE_COMMAND })
    .tabs("never");
  if (opts.editContent) {
    next = next.add(
      { command: PDF_EDIT_CONTENT_COMMAND, variants: ["icon+label", "icon"] },
      { to: "main", section: "end" },
    );
  }
  return next;
}
