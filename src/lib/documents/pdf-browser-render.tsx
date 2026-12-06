"use client";

/**
 * Browser-side PDF composition renderer powered by `takumi-pdf` WebAssembly.
 * Mirrors `server/documents/pdf-generation.tsx` so PDF Components live preview
 * and publishing work directly in the Node-free desktop runtime.
 */
import { cloneElement, isValidElement, type ReactNode, type ReactElement } from "react";
import { render as takumiRender, measure } from "takumi-pdf";
import { fromJsx } from "@takumi-rs/helpers/jsx";
import type { Node as TakumiNode } from "@takumi-rs/helpers";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, rgb } from "pdf-lib";

import type { PdfComposition, PdfNode, JsonValue } from "@/lib/documents/pdf-composition";
import { componentSpec } from "@/lib/documents/pdf-component-catalog";
import type { PdfPreviewLayout } from "@/lib/documents/pdf-preview-layout";
import { effectivePdfTheme, PDF_FONT_ALIASES } from "@/lib/documents/pdf-theme-catalog";
import { runWithPdfcnTheme, usePdfcnTheme } from "@/vendor/pdfcn/registry/bases/takumi/components/theme-provider";
import type { PdfcnTheme } from "@/vendor/pdfcn/registry/bases/takumi/components/theme-provider";
import { professionalTheme } from "@/vendor/pdfcn/registry/themes/professional";
import { minimalTheme } from "@/vendor/pdfcn/registry/themes/minimal";
import { elegantTheme } from "@/vendor/pdfcn/registry/themes/elegant";
import {
  Document,
  Page,
  View,
  pointToCssPixel,
  normalizeTakumiStyle,
} from "@/vendor/pdfcn/registry/bases/takumi/lib/pdf-primitives";
import { Heading } from "@/vendor/pdfcn/registry/bases/takumi/components/heading/heading";
import { Text } from "@/vendor/pdfcn/registry/bases/takumi/components/text/text";
import { Section } from "@/vendor/pdfcn/registry/bases/takumi/components/section/section";
import { Stack } from "@/vendor/pdfcn/registry/bases/takumi/components/stack/stack";
import { Divider } from "@/vendor/pdfcn/registry/bases/takumi/components/divider/divider";
import { PageBreak } from "@/vendor/pdfcn/registry/bases/takumi/components/page-break/page-break";
import { KeepTogether } from "@/vendor/pdfcn/registry/bases/takumi/components/keep-together/keep-together";
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableRow,
} from "@/vendor/pdfcn/registry/bases/takumi/components/table/table";
import { KeyValue } from "@/vendor/pdfcn/registry/bases/takumi/components/key-value/key-value";
import { PdfImage } from "@/vendor/pdfcn/registry/bases/takumi/components/pdf-image/pdf-image";
import { Badge } from "@/vendor/pdfcn/registry/bases/takumi/components/badge/badge";
import { PdfAlert } from "@/vendor/pdfcn/registry/bases/takumi/components/alert/alert";
import { PdfCard } from "@/vendor/pdfcn/registry/bases/takumi/components/card/card";
import { PdfQRCode } from "@/vendor/pdfcn/registry/bases/takumi/components/qrcode/qrcode";
import { PageNumber } from "@/vendor/pdfcn/registry/bases/takumi/components/page-number/page-number";
import { PdfWatermark } from "@/vendor/pdfcn/registry/bases/takumi/components/watermark/watermark";
import { Link } from "@/vendor/pdfcn/registry/bases/takumi/components/link/link";
import { PdfList } from "@/vendor/pdfcn/registry/bases/takumi/components/list/list";
import { DataTable } from "@/vendor/pdfcn/registry/bases/takumi/components/data-table/data-table";
import { PdfForm } from "@/vendor/pdfcn/registry/bases/takumi/components/form/form";
import { PdfSignatureBlock } from "@/vendor/pdfcn/registry/bases/takumi/components/signature/signature";
import { PageHeader } from "@/vendor/pdfcn/registry/bases/takumi/components/page-header/page-header";
import { PageFooter } from "@/vendor/pdfcn/registry/bases/takumi/components/page-footer/page-footer";

export interface BrowserCompositionWarning {
  nodeId?: string;
  code: string;
  message: string;
}

export interface BrowserRenderResult {
  bytes: Uint8Array;
  pageCount: number;
  pages: { index: number; widthPt: number; heightPt: number }[];
  layout?: PdfPreviewLayout;
  warnings: BrowserCompositionWarning[];
}

const THEMES: Record<string, PdfcnTheme> = {
  professional: professionalTheme,
  minimal: minimalTheme,
  elegant: elegantTheme,
};

const FONT_FILES: [string, string, number, "normal" | "italic"][] = [
  ["Helvetica", "LiberationSans-Regular.ttf", 400, "normal"],
  ["Helvetica", "LiberationSans-Bold.ttf", 700, "normal"],
  ["Helvetica", "LiberationSans-Italic.ttf", 400, "italic"],
  ["Helvetica", "LiberationSans-BoldItalic.ttf", 700, "italic"],
  ["Times-Roman", "LiberationSerif-Regular.ttf", 400, "normal"],
  ["Times-Roman", "LiberationSerif-Bold.ttf", 700, "normal"],
  ["Courier", "LiberationMono-Regular.ttf", 400, "normal"],
  ["Courier", "LiberationMono-Bold.ttf", 700, "normal"],
  ["Lora", "LiberationSerif-Regular.ttf", 400, "normal"],
  ["Playfair Display", "LiberationSerif-Bold.ttf", 700, "normal"],
  ...Object.entries(PDF_FONT_ALIASES)
    .filter(([name]) => !["Helvetica", "Times-Roman", "Courier", "Lora", "Playfair Display"].includes(name))
    .flatMap(([name, alias]): [string, string, number, "normal" | "italic"][] => {
      const face = alias === "Liberation Serif" ? "Serif" : alias === "Liberation Mono" ? "Mono" : "Sans";
      return [
        [name, `Liberation${face}-Regular.ttf`, 400, "normal"],
        [name, `Liberation${face}-Bold.ttf`, 700, "normal"],
      ];
    }),
];

type LoadedFont = { name: string; data: Uint8Array; weight: number; style: "normal" | "italic" };
let fontsPromise: Promise<LoadedFont[]> | null = null;

async function loadBrowserFonts(): Promise<LoadedFont[]> {
  if (!fontsPromise) {
    fontsPromise = (async () => {
      const uniqueFiles = [...new Set(FONT_FILES.map(([, file]) => file))];
      const fileMap = new Map<string, Uint8Array>();
      await Promise.all(
        uniqueFiles.map(async (file) => {
          const res = await fetch(`/api/documents/pdf-composition/fonts/${encodeURIComponent(file)}`);
          if (!res.ok) throw new Error(`Failed to load PDF font ${file} (${res.status})`);
          fileMap.set(file, new Uint8Array(await res.arrayBuffer()));
        }),
      );
      return FONT_FILES.map(([name, file, weight, style]) => ({
        name,
        data: fileMap.get(file)!,
        weight,
        style,
      }));
    })().catch((err) => {
      fontsPromise = null;
      throw err;
    });
  }
  return fontsPromise;
}

const str = (v: JsonValue | undefined): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: JsonValue | undefined): number | undefined => (typeof v === "number" ? v : undefined);
const bool = (v: JsonValue | undefined): boolean | undefined => (typeof v === "boolean" ? v : undefined);

const PAGE_SIZES: Record<string, { width: number; height: number }> = {
  A4: { width: 595.28, height: 841.89 },
  Letter: { width: 612, height: 792 },
  Legal: { width: 612, height: 1008 },
};

const MARKER = "https://cabinet.invalid/pdf-node/";

function instrumentPdfTree(node: TakumiNode): TakumiNode {
  const copy = structuredClone(node);
  const walk = (n: TakumiNode) => {
    const id = n.attributes?.["data-cabinet-node"];
    if (id) n.attributes = { ...n.attributes, href: `${MARKER}${id}` };
    if (n.type === "container") n.children?.forEach(walk);
  };
  walk(copy);
  return copy;
}

async function extractPdfLayout(bytes: Uint8Array, composition: PdfComposition): Promise<PdfPreviewLayout> {
  const doc = await PDFDocument.load(bytes);
  const nodes = new Map<string, { parentId: string | null; region: "header" | "body" | "footer"; depth: number }>();
  const walk = (list: PdfNode[], region: "header" | "body" | "footer", parentId: string | null, depth: number) => {
    for (const node of list) {
      nodes.set(node.id, { parentId, region, depth });
      walk(node.children ?? [], region, node.id, depth + 1);
    }
  };
  for (const region of ["header", "body", "footer"] as const) walk(composition[region] ?? [], region, null, 0);
  const result: PdfPreviewLayout = { pages: [], fragments: [] };
  doc.getPages().forEach((page, index) => {
    result.pages.push({ index, widthPt: page.getWidth(), heightPt: page.getHeight() });
    for (const ref of page.node.Annots()?.asArray() ?? []) {
      const annot = doc.context.lookup(ref, PDFDict);
      const action = annot.lookupMaybe(PDFName.of("A"), PDFDict);
      const uri = action?.lookup(PDFName.of("URI"));
      if (!(uri instanceof PDFString || uri instanceof PDFHexString)) continue;
      const value = uri.decodeText();
      if (!value.startsWith(MARKER)) continue;
      const id = value.slice(MARKER.length);
      const node = nodes.get(id);
      if (!node) continue;
      const { x, y, width, height } = annot.lookup(PDFName.of("Rect"), PDFArray).asRectangle();
      result.fragments.push({
        nodeId: id,
        ...node,
        page: index,
        x,
        y: page.getHeight() - y - height,
        width,
        height,
      });
    }
  });
  return result;
}

function completePdfLayout(layout: PdfPreviewLayout, composition: PdfComposition): void {
  const known = new Map<string, typeof layout.fragments>();
  for (const fragment of layout.fragments) {
    known.set(fragment.nodeId, [...(known.get(fragment.nodeId) ?? []), fragment]);
  }
  const walk = (nodes: PdfNode[], region: "header" | "body" | "footer", parentId: string | null, depth: number) => {
    nodes.forEach((node, index) => {
      if (node.hidden) return;
      if (
        !known.has(node.id) &&
        (node.type === "page-break" || (componentSpec(node.type)?.allowsChildren && !node.children?.length))
      ) {
        const next = nodes.slice(index + 1).map((n) => known.get(n.id)?.[0]).find(Boolean);
        const previous = nodes.slice(0, index).reverse().map((n) => known.get(n.id)?.at(-1)).find(Boolean);
        const parent = parentId ? known.get(parentId)?.[0] : undefined;
        const page = next?.page ?? previous?.page ?? parent?.page ?? 0;
        const size = layout.pages[page];
        if (size) {
          layout.fragments.push({
            nodeId: node.id,
            parentId,
            region,
            depth,
            page,
            x: parent?.x ?? composition.page.margins.left,
            y: next?.y ?? (previous ? previous.y + previous.height : parent?.y ?? composition.page.margins.top),
            width: parent?.width ?? size.widthPt - composition.page.margins.left - composition.page.margins.right,
            height: 0,
          });
        }
      }
      walk(node.children ?? [], region, node.id, depth + 1);
    });
  };
  for (const region of ["header", "body", "footer"] as const) walk(composition[region] ?? [], region, null, 0);
}

interface RenderCtx {
  composition: PdfComposition;
  warnings: BrowserCompositionWarning[];
}

function assetUri(node: PdfNode, composition: PdfComposition, warnings: BrowserCompositionWarning[]): string | null {
  const key = str(node.props?.asset);
  const asset = key ? composition.assets?.[key] : undefined;
  if (!key || !asset) {
    warnings.push({ nodeId: node.id, code: "missing-asset", message: `image asset "${key ?? ""}" not declared` });
    return null;
  }
  return `asset://${key}`;
}

function renderComponent(node: PdfNode, ctx: RenderCtx): ReactNode {
  if (node.hidden) return null;
  const p = node.props ?? {};
  const kids = () => (node.children ?? []).map((c) => renderNode(c, ctx));
  switch (node.type) {
    case "heading":
      return (
        <Heading level={(num(p.level) ?? 1) as 1 | 2 | 3 | 4 | 5 | 6} align={str(p.align) as never} color={str(p.color)}>
          {str(p.text) ?? ""}
        </Heading>
      );
    case "text":
      return (
        <Text
          align={str(p.align) as never}
          color={str(p.color)}
          weight={bool(p.bold) ? "bold" : undefined}
          italic={bool(p.italic)}
          style={num(p.fontSize) ? { fontSize: num(p.fontSize) } : undefined}
        >
          {str(p.text) ?? ""}
        </Text>
      );
    case "list": {
      const items = Array.isArray(p.items) ? p.items : [];
      return (
        <PdfList
          variant={bool(p.ordered) ? "numbered" : "bullet"}
          items={items.map((i) => ({ text: String(i) }))}
        />
      );
    }
    case "link":
      return (
        <Link href={str(p.href) ?? "#"} color={str(p.color)}>
          {str(p.text) ?? str(p.href) ?? ""}
        </Link>
      );
    case "key-value": {
      const entries = (node.data as { entries?: { key: string; value: string }[] })?.entries ?? [];
      return <KeyValue items={entries.map((e) => ({ key: String(e.key), value: String(e.value) }))} />;
    }
    case "divider":
      return (
        <Divider
          color={str(p.color)}
          thickness={str(p.thickness) as never}
          style={num(p.spacing) ? { marginTop: num(p.spacing)! / 2, marginBottom: num(p.spacing)! / 2 } : undefined}
        />
      );
    case "section":
      return (
        <Section style={num(p.gap) ? { gap: num(p.gap) } : undefined}>
          {str(p.title) ? <Heading level={2}>{str(p.title)}</Heading> : null}
          {kids()}
        </Section>
      );
    case "stack":
      return (
        <Stack
          direction={str(p.direction) === "horizontal" ? "horizontal" : "vertical"}
          style={num(p.gap) ? { gap: num(p.gap) } : undefined}
        >
          {kids()}
        </Stack>
      );
    case "columns": {
      const weights = Array.isArray(p.weights) ? (p.weights as JsonValue[]).map((w) => Number(w) || 1) : [];
      return (
        <View style={{ display: "flex", flexDirection: "row", gap: num(p.gap) ?? 12 }}>
          {(node.children ?? []).map((c, i) => (
            <View key={c.id} style={{ flex: weights[i] ?? 1, flexDirection: "column" }}>
              {renderNode(c, ctx)}
            </View>
          ))}
        </View>
      );
    }
    case "keep-together":
      return <KeepTogether>{kids()}</KeepTogether>;
    case "page-break":
      return <PageBreak />;
    case "table": {
      const data = (node.data ?? {}) as { columns?: unknown[]; rows?: unknown[][] };
      const columns = (data.columns ?? []).map((c) => String(c));
      const rows = data.rows ?? [];
      const alignment = (index: number) =>
        (Array.isArray(p.columnAlignments) ? p.columnAlignments[index] : undefined) as "left" | "center" | "right" | undefined;
      const width = (index: number) => (Array.isArray(p.columnWidths) ? num(p.columnWidths[index]) : undefined);
      return (
        <Table variant={(str(p.variant) === "bordered" ? "grid" : str(p.variant)) as never} zebraStripe={bool(p.zebraStripe)}>
          {p.header !== false && columns.length > 0 && (
            <TableHeader>
              <TableRow header>
                {columns.map((c, i) => (
                  <TableCell key={i} header align={alignment(i)} width={width(i)}>{c}</TableCell>
                ))}
              </TableRow>
            </TableHeader>
          )}
          <TableBody>
            {rows.map((row, ri) => (
              <TableRow key={ri}>
                {(Array.isArray(row) ? row : []).map((cell, ci) => (
                  <TableCell key={ci} align={alignment(ci)} width={width(ci)}>{String(cell)}</TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      );
    }
    case "data-table": {
      const data = node.data as { columns: string[]; rows: JsonValue[][] };
      return (
        <DataTable
          columns={data.columns.map((header, i) => ({
            key: String(i),
            header,
            align: (Array.isArray(p.columnAlignments) ? p.columnAlignments[i] : undefined) as "left" | "center" | "right" | undefined,
            width: Array.isArray(p.columnWidths) ? num(p.columnWidths[i]) : undefined,
          }))}
          data={data.rows.map((row) => Object.fromEntries(row.map((value, i) => [String(i), String(value)])))}
          stripe={bool(p.stripe)}
          variant={str(p.variant) as never}
        />
      );
    }
    case "form":
      return <PdfForm title={str(p.title)} subtitle={str(p.subtitle)} variant={str(p.variant) as never} groups={p.groups as never} />;
    case "signature":
      return <PdfSignatureBlock variant={str(p.variant) as never} label={str(p.label)} name={str(p.name)} title={str(p.title)} date={str(p.date)} signers={p.signers as never} />;
    case "page-header":
      return <PageHeader title={str(p.title) ?? ""} subtitle={str(p.subtitle)} rightText={str(p.rightText)} variant={str(p.variant) as never} marginBottom={0} />;
    case "page-footer":
      return <PageFooter leftText={str(p.leftText)} centerText={str(p.centerText)} rightText={str(p.rightText)} variant={str(p.variant) as never} marginTop={0} />;
    case "image": {
      const uri = assetUri(node, ctx.composition, ctx.warnings);
      if (!uri) return null;
      return (
        <PdfImage
          src={{ uri }}
          width={num(p.width)}
          height={num(p.height)}
          fit={str(p.fit) as never}
          caption={str(p.caption)}
        />
      );
    }
    case "qr-code":
      if (!str(p.value)) {
        ctx.warnings.push({ nodeId: node.id, code: "empty-qr", message: "Enter a value for the QR code." });
        return null;
      }
      return <PdfQRCode value={str(p.value) ?? ""} size={num(p.size)} color={str(p.color)} caption={str(p.caption)} />;
    case "badge":
      return <Badge label={str(p.text) ?? ""} variant={str(p.variant) as never} color={str(p.color)} />;
    case "callout":
      return (
        <PdfAlert variant={str(p.variant) as never} title={str(p.title)}>
          {str(p.text) ?? kids()}
        </PdfAlert>
      );
    case "card":
      return (
        <PdfCard title={str(p.title)} style={num(p.padding) ? { padding: num(p.padding) } : undefined}>
          {kids()}
        </PdfCard>
      );
    case "page-number":
      return <PageNumber format={str(p.format)} align={str(p.align) as never} />;
    case "watermark":
      return <PdfWatermark text={str(p.text) ?? ""} color={str(p.color)} opacity={num(p.opacity)} angle={num(p.angle)} />;
    default:
      ctx.warnings.push({ nodeId: node.id, code: "unknown-type", message: `skipped unsupported type "${node.type}"` });
      return null;
  }
}

function NodeRoot({ element, node }: { element: ReactNode; node: PdfNode }): ReactNode {
  const theme = usePdfcnTheme();
  let root = element;
  while (isValidElement(root) && typeof root.type === "function") {
    root = (root.type as (props: unknown) => ReactNode)(root.props);
  }
  if (!isValidElement(root)) return root;
  const props = root.props as { style?: Record<string, unknown> };
  const style: Record<string, unknown> = {
    ...props.style,
    ...normalizeTakumiStyle(node.layout ?? {}),
    ...(node.type === "heading" ? { fontWeight: theme.typography.heading.fontWeight } : {}),
  };
  const alignment = node.layout?.textAlign;
  if (typeof alignment === "string" && style.display === "flex") {
    const axis = style.flexDirection === "row" ? "justifyContent" : "alignItems";
    style[axis] = alignment === "left" ? "flex-start" : alignment === "right" ? "flex-end" : "center";
  }
  return cloneElement(root as ReactElement<Record<string, unknown>>, {
    "data-cabinet-node": node.id,
    style,
  });
}

function renderNode(node: PdfNode, ctx: RenderCtx): ReactNode {
  if (node.hidden) return null;
  return <NodeRoot key={node.id} element={renderComponent(node, ctx)} node={node} />;
}

function band(nodes: PdfNode[] | undefined, ctx: RenderCtx, region: "header" | "footer"): ReactNode {
  if (!nodes || nodes.length === 0) return undefined;
  return (
    <View
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        paddingLeft: ctx.composition.page.margins.left,
        paddingRight: ctx.composition.page.margins.right,
        ...(region === "header"
          ? { paddingTop: Math.max(0, ctx.composition.page.margins.top - 15) }
          : { paddingBottom: Math.max(0, ctx.composition.page.margins.bottom - 15) }),
      }}
    >
      {nodes.map((n) => renderNode(n, ctx))}
    </View>
  );
}

// Serialize concurrent renders in the single-threaded browser so theme storage never overlaps.
let renderQueue: Promise<unknown> = Promise.resolve();

export function renderCompositionInBrowser(input: {
  composition: PdfComposition;
  sourceVirtualPath: string;
  mode: "preview" | "publish";
}): Promise<BrowserRenderResult> {
  const run = async (): Promise<BrowserRenderResult> => {
    const { composition, sourceVirtualPath, mode } = input;
    const effective = effectivePdfTheme(composition.theme, composition.themeOverrides);
    const base = THEMES[composition.theme] ?? professionalTheme;
    const theme: PdfcnTheme = {
      ...base,
      name: composition.theme,
      colors: effective.colors,
      typography: { body: effective.body, heading: effective.heading },
      spacing: {
        ...effective.spacing,
        page: {
          marginTop: composition.page.margins.top,
          marginRight: composition.page.margins.right,
          marginBottom: composition.page.margins.bottom,
          marginLeft: composition.page.margins.left,
        },
      },
    };
    const warnings: BrowserCompositionWarning[] = [];
    const ctx: RenderCtx = { composition, warnings };

    // Resolve declared assets relative to the source document's folder via /api/assets.
    const parentDir = sourceVirtualPath.includes("/")
      ? sourceVirtualPath.slice(0, sourceVirtualPath.lastIndexOf("/"))
      : "";
    const images: { src: string; data: Uint8Array }[] = [];
    for (const [key, asset] of Object.entries(composition.assets ?? {})) {
      const cleaned = asset.path.replace(/^\/+/, "");
      const vpath = parentDir ? `${parentDir}/${cleaned}` : cleaned;
      try {
        const encoded = vpath.split("/").map(encodeURIComponent).join("/");
        const res = await fetch(`/api/assets/${encoded}`);
        if (!res.ok) {
          warnings.push({ code: "missing-asset", message: `asset "${key}" not found: ${asset.path}` });
          continue;
        }
        const data = new Uint8Array(await res.arrayBuffer());
        images.push({ src: `asset://${key}`, data });
      } catch {
        warnings.push({ code: "missing-asset", message: `asset "${key}" not found: ${asset.path}` });
      }
    }

    const fonts = await loadBrowserFonts();
    const nominal =
      typeof composition.page.size === "string"
        ? PAGE_SIZES[composition.page.size]
        : { width: composition.page.size.widthPt, height: composition.page.size.heightPt };
    const cssSize = {
      width: pointToCssPixel(nominal.width),
      height: pointToCssPixel(nominal.height),
    };

    const Body = () => (
      <Document title={composition.title}>
        <Page style={{ display: "flex", flexDirection: "column" }}>
          {composition.body.map((n) => renderNode(n, ctx))}
        </Page>
      </Document>
    );

    const { bytes: renderedBytes, layout } = await runWithPdfcnTheme(theme, async () => {
      const [body, header, footer] = await Promise.all([
        fromJsx(<Body />),
        composition.header?.length ? fromJsx(band(composition.header, ctx, "header")) : null,
        composition.footer?.length ? fromJsx(band(composition.footer, ctx, "footer")) : null,
      ]);
      const resolveColors = (node: typeof body.node) => {
        if (node.style) {
          for (const key of ["color", "backgroundColor", "borderColor"]) {
            const token = node.style[key as keyof typeof node.style];
            if (typeof token === "string" && token in theme.colors) {
              Object.assign(node.style, { [key]: theme.colors[token as keyof typeof theme.colors] });
            }
          }
        }
        if (node.type === "container") node.children?.forEach(resolveColors);
      };
      for (const tree of [body, header, footer]) if (tree) resolveColors(tree.node);

      const resources = { fonts, images: { sources: images } };
      const bandHeight = async (tree: typeof header) =>
        tree
          ? (
              await measure(tree.node, {
                viewport: {
                  width: composition.page.orientation === "landscape" ? cssSize.height : cssSize.width,
                },
                ...resources,
              })
            ).height
          : 0;
      const [headerHeight, footerHeight] = await Promise.all([bandHeight(header), bandHeight(footer)]);

      const options = {
        size: cssSize,
        landscape: composition.page.orientation === "landscape",
        margin: {
          top: header
            ? headerHeight + pointToCssPixel(15 + effective.spacing.componentGap)
            : pointToCssPixel(composition.page.margins.top),
          right: pointToCssPixel(composition.page.margins.right),
          bottom: footer
            ? footerHeight + pointToCssPixel(15 + effective.spacing.componentGap)
            : pointToCssPixel(composition.page.margins.bottom),
          left: pointToCssPixel(composition.page.margins.left),
        },
        header: header?.node,
        footer: footer?.node,
        fonts,
        images: { sources: images },
        metadata: { title: composition.title, creator: "cabinet-documents" },
      };

      const rawBytes = await takumiRender(body.node, options);
      const previewLayout =
        mode === "preview"
          ? await extractPdfLayout(
              await takumiRender(instrumentPdfTree(body.node), {
                ...options,
                header: header ? instrumentPdfTree(header.node) : undefined,
                footer: footer ? instrumentPdfTree(footer.node) : undefined,
              }),
              composition,
            )
          : undefined;
      if (previewLayout) {
        const width = composition.page.orientation === "landscape" ? cssSize.height : cssSize.width;
        for (const [tree, height, region] of [
          [header, headerHeight, "header"],
          [footer, footerHeight, "footer"],
        ] as const) {
          if (!tree || !height) continue;
          const bandLayout = await extractPdfLayout(
            await takumiRender(instrumentPdfTree(tree.node), {
              ...resources,
              viewport: { width, height },
            }),
            composition,
          );
          for (const page of previewLayout.pages) {
            for (const fragment of bandLayout.fragments) {
              previewLayout.fragments.push({
                ...fragment,
                page: page.index,
                y: fragment.y + (region === "header" ? 15 : page.heightPt - 15 - height * 0.75),
              });
            }
          }
        }
        completePdfLayout(previewLayout, composition);
      }
      return { bytes: rawBytes, layout: previewLayout };
    });

    const doc = await PDFDocument.load(renderedBytes);
    let bytes = renderedBytes;
    const namedBackgrounds: Record<string, string> = {
      black: "#000000",
      white: "#ffffff",
      red: "#ff0000",
      green: "#008000",
      blue: "#0000ff",
      gray: "#808080",
      grey: "#808080",
      orange: "#ffa500",
      yellow: "#ffff00",
      purple: "#800080",
      pink: "#ffc0cb",
      brown: "#a52a2a",
    };
    let background = namedBackgrounds[theme.colors.background.toLowerCase()] ?? theme.colors.background;
    if (/^#[\da-f]{3}$/i.test(background)) {
      background = `#${background.slice(1).split("").map((v) => v + v).join("")}`;
    }
    if (/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(background) && background.toLowerCase() !== "#ffffff") {
      for (const page of doc.getPages()) {
        page.drawRectangle({
          x: 0,
          y: 0,
          width: page.getWidth(),
          height: page.getHeight(),
          color: rgb(
            parseInt(background.slice(1, 3), 16) / 255,
            parseInt(background.slice(3, 5), 16) / 255,
            parseInt(background.slice(5, 7), 16) / 255,
          ),
          opacity: background.length === 9 ? parseInt(background.slice(7, 9), 16) / 255 : 1,
        });
        const contents = page.node.Contents();
        if (contents instanceof PDFArray) {
          const last = contents.get(contents.size() - 1);
          contents.remove(contents.size() - 1);
          contents.insert(0, last);
        }
      }
      bytes = await doc.save();
    }

    const pages = doc.getPages().map((p, index) => ({
      index,
      widthPt: p.getWidth(),
      heightPt: p.getHeight(),
    }));
    return { bytes, pageCount: pages.length, pages, layout, warnings };
  };

  const next = renderQueue.then(run, run);
  renderQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}
