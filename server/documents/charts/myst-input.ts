import * as parse5 from "parse5";

import { parseMarkdownAst } from "@/lib/charts/document";
import { DocumentError } from "@/lib/documents/errors";

interface MdNode {
  type: string;
  lang?: string | null;
  value?: string;
  position?: { start?: { offset?: number; line?: number }; end?: { offset?: number } };
  children?: MdNode[];
}

const ALLOWED_HTML_TAGS = new Set([
  "a", "abbr", "b", "blockquote", "br", "caption", "center", "cite", "code",
  "dd", "del", "details", "dfn", "div", "dl", "dt", "em", "figcaption",
  "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins",
  "kbd", "li", "mark", "ol", "p", "pre", "q", "s", "samp", "small", "span",
  "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th",
  "thead", "tr", "u", "ul", "var", "wbr",
]);

const COMMON_HTML_ATTRS = new Set(["class", "id", "title", "align", "width", "height"]);
const TAG_ATTRS: Record<string, ReadonlySet<string>> = {
  img: new Set(["src", "alt"]),
  a: new Set(["href", "rel", "target"]),
  td: new Set(["colspan", "rowspan"]),
  th: new Set(["colspan", "rowspan"]),
  details: new Set(["open"]),
};

const MATH_LANGS = new Set(["math", "amsmath"]);

const BANNED_TEX = new Set([
  "input", "include", "openin", "openout", "read", "write", "immediate",
  "special", "csname", "def", "gdef", "edef", "xdef", "let", "futurelet",
  "catcode", "usepackage", "documentclass", "directlua", "luaexec",
  "newread", "newwrite", "scantokens", "endlinechar",
]);

const ROLE_SYNTAX = /\{[a-zA-Z][\w.:-]*\}`/;
const ROLE_HEAD = /\{[a-zA-Z][\w.:-]*\}$/;
const COLON_DIRECTIVE = /(^|\n)[ \t]*:{3,}[ \t]*(\{[^}\n]*\}|[\w#.-]|(?=\n|$))/;

function lineOf(markdown: string, offset: number | undefined): string {
  if (typeof offset !== "number") return "";
  let line = 1;
  for (let i = 0; i < offset && i < markdown.length; i++) {
    if (markdown[i] === "\n") line += 1;
  }
  return ` (line ${line})`;
}

function unsupported(reason: string, markdown: string, offset?: number): never {
  throw new DocumentError("unsupported", `${reason}${lineOf(markdown, offset)}`);
}

function scanMathText(tex: string, markdown: string, offset?: number): void {
  const stripped = tex.replace(/(?<!\\)%(?:[^\n]*)/g, "");
  if (/\^\^/.test(stripped)) {
    unsupported("Math uses TeX character escapes that are not allowed in exports", markdown, offset);
  }
  const control = /\\([a-zA-Z@]+)/g;
  let m: RegExpExecArray | null;
  while ((m = control.exec(stripped)) !== null) {
    if (BANNED_TEX.has(m[1]!.toLowerCase())) {
      unsupported(`Math uses a TeX command that is not allowed in exports: \\${m[1]}`, markdown, offset);
    }
  }
}

function scanTextForMath(text: string, markdown: string, offset?: number): void {
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "$" || text[i - 1] === "\\") {
      i += 1;
      continue;
    }
    const dbl = text[i + 1] === "$";
    const openLen = dbl ? 2 : 1;
    const close = dbl ? "$$" : "$";
    let j = i + openLen;
    let end = -1;
    while (j < text.length) {
      const at = text.indexOf(close, j);
      if (at < 0) break;
      if (text[at - 1] === "\\") {
        j = at + close.length;
        continue;
      }
      end = at;
      break;
    }
    if (end < 0) {
      i += openLen;
      continue;
    }
    scanMathText(text.slice(i + openLen, end), markdown, offset);
    i = end + close.length;
  }
}

function checkHtmlFragment(fragment: string, markdown: string, offset?: number): void {
  const visit = (node: parse5.DefaultTreeAdapterMap["node"]): void => {
    const element = node as parse5.DefaultTreeAdapterMap["element"];
    if (element.tagName) {
      if (!ALLOWED_HTML_TAGS.has(element.tagName)) {
        unsupported(
          `HTML element <${element.tagName}> can load external or executable content and is not allowed in exports`,
          markdown,
          offset,
        );
      }
      for (const attr of element.attrs ?? []) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on") || name === "style" || name === "srcset" || name === "data"
          || name === "poster" || name === "srcdoc" || name === "formaction" || name === "action"
          || name === "background" || name === "xlink:href" || name === "content") {
          unsupported(`HTML attribute '${name}' is not allowed in exports`, markdown, offset);
        }
        if (!COMMON_HTML_ATTRS.has(name) && !TAG_ATTRS[element.tagName]?.has(name)) {
          unsupported(`HTML attribute '${name}' on <${element.tagName}> is not allowed in exports`, markdown, offset);
        }
      }
    }
    const parent = node as { childNodes?: parse5.DefaultTreeAdapterMap["node"][] };
    if (parent.childNodes) for (const child of parent.childNodes) visit(child);
  };
  visit(parse5.parseFragment(fragment) as unknown as parse5.DefaultTreeAdapterMap["node"]);
}

export function maskChartRanges(
  markdown: string,
  charts: readonly { start: number; end: number }[],
): string {
  const chars = markdown.split("");
  for (const chart of charts) {
    for (let i = chart.start; i < chart.end && i < chars.length; i++) {
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    }
  }
  return chars.join("");
}

export function assertMystExportCompatible(markdown: string): void {
  const root = parseMarkdownAst(markdown) as MdNode;
  const walk = (node: MdNode, visit: (n: MdNode) => void): void => {
    visit(node);
    if (node.children) for (const child of node.children) walk(child, visit);
  };

  walk(root, (node) => {
    const start = node.position?.start?.offset;
    if (node.type === "code") {
      const lang = (node.lang ?? "").trim();
      if (lang.startsWith("{")) {
        unsupported("MyST fenced directives (```{name}) are not allowed in exports", markdown, start);
      }
      if (MATH_LANGS.has(lang.toLowerCase())) {
        scanMathText(node.value ?? "", markdown, start);
      }
      return;
    }
    if (node.type === "html" && typeof node.value === "string") {
      checkHtmlFragment(node.value, markdown, start);
      return;
    }
    if (node.type === "text" && typeof node.value === "string") {
      if (ROLE_SYNTAX.test(node.value)) {
        unsupported("MyST roles ({name}`...`) are not allowed in exports", markdown, start);
      }
      if (COLON_DIRECTIVE.test(node.value)) {
        unsupported("MyST colon-fence directives (:::) are not allowed in exports", markdown, start);
      }
      scanTextForMath(node.value, markdown, start);
    }
    const children = node.children;
    if (children) {
      for (let i = 0; i + 1 < children.length; i++) {
        const head = children[i];
        const tail = children[i + 1];
        if (
          head?.type === "text" && typeof head.value === "string"
          && tail?.type === "inlineCode"
          && ROLE_HEAD.test(head.value)
        ) {
          unsupported(
            "MyST roles ({name}`...`) are not allowed in exports",
            markdown,
            head.position?.start?.offset,
          );
        }
      }
    }
  });
}
