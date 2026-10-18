interface RenderMermaidOptions {
  idPrefix: string;
  fontFamily?: string;
}

export async function renderMermaid(
  source: string,
  options: RenderMermaidOptions,
): Promise<string> {
  if (!source.trim()) return "";
  const { renderAsync, PeleError } = await import("pele/lazy");
  if (typeof document !== "undefined" && document.fonts) {
    await document.fonts.ready;
  }
  try {
    const { svg } = await renderAsync(source.trim(), {
      idPrefix: options.idPrefix,
      fontFamily: options.fontFamily,
    });
    return svg;
  } catch (error) {
    if (error instanceof PeleError) {
      const snippet = error.message.includes(error.snippet) ? "" : error.snippet;
      throw new Error(
        [error.message, snippet].filter(Boolean).join("\n"),
        { cause: error },
      );
    }
    throw error;
  }
}
