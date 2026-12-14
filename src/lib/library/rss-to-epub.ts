import JSZip from "jszip";
import DOMPurify from "isomorphic-dompurify";

export interface ArticleForReader {
  id: string;
  title: string;
  author?: string;
  feedName?: string;
  url?: string | null;
  publishedAt?: string | null;
  html?: string;
  text?: string;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeAndSerializeXhtml(htmlOrText: string, isHtml: boolean): string {
  if (!isHtml) {
    const paragraphs = htmlOrText
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => `<p>${escapeXml(p).replace(/\n/g, "<br/>")}</p>`)
      .join("\n");
    return paragraphs || "<p></p>";
  }

  const clean = DOMPurify.sanitize(htmlOrText, {
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "input"],
    FORBID_ATTR: ["onerror", "onload", "onclick", "style"],
  });

  if (typeof DOMParser !== "undefined" && typeof XMLSerializer !== "undefined") {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(`<body>${clean}</body>`, "text/html");
      const serializer = new XMLSerializer();
      let out = "";
      for (const node of Array.from(doc.body.childNodes)) {
        out += serializer.serializeToString(node);
      }
      if (out.trim()) return out;
    } catch {
      // fall through to escaped fallback
    }
  }
  return `<div>${escapeXml(clean.replace(/<[^>]+>/g, " "))}</div>`;
}

/**
 * Convert a Cabinet RSS article (live or saved snapshot) into a valid EPUB 3 Blob
 * so it opens inside the exact same Foliate reader with identical themes, TOC,
 * search, highlights, notes, and CFI anchors as imported ebooks.
 *
 * Adapted from Theorem's `src/core/lib/rss-epub.ts` (MIT).
 */
export async function convertArticleToEpubBlob(article: ArticleForReader): Promise<Blob> {
  const title = (article.title || "Untitled Article").trim();
  const author = (article.author || article.feedName || "RSS Feed").trim();
  const escapedTitle = escapeXml(title);
  const escapedAuthor = escapeXml(author);
  const escapedFeed = article.feedName ? escapeXml(article.feedName) : "";

  const hasHtml = Boolean(article.html && article.html.trim());
  const xhtmlBody = sanitizeAndSerializeXhtml(
    hasHtml ? article.html! : article.text || "",
    hasHtml
  );

  const dateLine = article.publishedAt
    ? (() => {
        const d = new Date(article.publishedAt);
        return Number.isNaN(d.getTime()) ? article.publishedAt : d.toLocaleDateString();
      })()
    : "";

  const metaParts = [escapedFeed, escapedAuthor, dateLine ? escapeXml(dateLine) : ""].filter(
    Boolean
  );
  const metaHtml =
    metaParts.length > 0 ? `<p class="article-meta">${metaParts.join(" · ")}</p>` : "";
  const sourceLinkHtml =
    article.url && /^https?:\/\//i.test(article.url)
      ? `<p class="article-source"><a href="${escapeXml(article.url)}">Original source</a></p>`
      : "";

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="pub-id" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">cabinet-rss:${escapeXml(article.id)}</dc:identifier>
    <dc:title>${escapedTitle}</dc:title>
    <dc:creator>${escapedAuthor}</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="article" href="article.xhtml" media-type="application/xhtml+xml"/>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="style" href="style.css" media-type="text/css"/>
  </manifest>
  <spine>
    <itemref idref="article"/>
  </spine>
</package>`;

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Contents</title></head>
  <body>
    <nav epub:type="toc"><ol><li><a href="article.xhtml">${escapedTitle}</a></li></ol></nav>
  </body>
</html>`;

  const styleCss = `
body { line-height: 1.65; }
h1 { font-size: 1.6em; font-weight: 700; line-height: 1.25; margin: 0 0 0.35em 0; }
.article-meta { opacity: 0.7; font-size: 0.85em; margin: 0 0 0.5em 0; }
.article-source { font-size: 0.85em; margin: 0 0 1.25em 0; }
blockquote { border-left: 3px solid currentColor; padding-left: 1em; opacity: 0.85; margin: 1em 0; }
pre, code { font-family: ui-monospace, monospace; font-size: 0.9em; }
img { max-width: 100%; height: auto; border-radius: 4px; }
`;

  const articleXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>${escapedTitle}</title>
    <link rel="stylesheet" type="text/css" href="style.css"/>
  </head>
  <body>
    <article>
      <header>
        <h1>${escapedTitle}</h1>
        ${metaHtml}
        ${sourceLinkHtml}
      </header>
      <section class="article-body">
        ${xhtmlBody}
      </section>
    </article>
  </body>
</html>`;

  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", containerXml);
  zip.file("OEBPS/content.opf", contentOpf);
  zip.file("OEBPS/nav.xhtml", navXhtml);
  zip.file("OEBPS/style.css", styleCss);
  zip.file("OEBPS/article.xhtml", articleXhtml);

  const bytes = await zip.generateAsync({ type: "uint8array", mimeType: "application/epub+zip" });
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type: "application/epub+zip" });
}
