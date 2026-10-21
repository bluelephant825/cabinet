/**
 * Composition → PDF renderer (worker side). Maps validated PdfNode trees onto
 * the vendored pdfcn components through a FIXED registry — a composition type
 * string is never resolved dynamically — and renders via takumi-pdf. Theme
 * state is request-local (runWithPdfcnTheme) so concurrent renders cannot
 * cross-contaminate.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { cloneElement, isValidElement, type ReactNode, type ReactElement } from "react";
import { render as takumiRender, measure } from "takumi-pdf";
import { fromJsx } from "@takumi-rs/helpers/jsx";

import { docResourceDir } from "./resource-paths";

import type { PdfComposition, PdfNode, JsonValue } from "@/lib/documents/pdf-composition";
import { PDFCN_RENDERER } from "@/lib/documents/pdf-component-catalog";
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
import { effectivePdfTheme, PDF_FONT_ALIASES } from "@/lib/documents/pdf-theme-catalog";
import { validateChart } from "@/lib/charts/schema";
import { chartTableRows } from "@/lib/charts/table";
import type { ChartSnapshot, ResolvedChart } from "@/lib/charts/types";
import { renderChartSvg } from "./charts/svg";
import { DocumentError } from "@/lib/documents/errors";
import type { PdfPreviewLayout } from "@/lib/documents/pdf-preview-layout";
import { completePdfLayout, extractPdfLayout, instrumentPdfTree } from "./pdf-preview-layout";

export const PDF_RENDERER = PDFCN_RENDERER;

const THEMES: Record<string, PdfcnTheme> = {
  professional: professionalTheme,
  minimal: minimalTheme,
  elegant: elegantTheme,
};

// Bundled OFL fonts registered under the family names the vendored themes
// request (Liberation faces are metric-compatible substitutes).
const FONT_DIR = docResourceDir("pdf-fonts");
const FONT_FILES: [string, string, number, string][] = [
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
  ...Object.entries(PDF_FONT_ALIASES).filter(([name]) => !["Helvetica", "Times-Roman", "Courier", "Lora", "Playfair Display"].includes(name)).flatMap(([name, alias]): [string, string, number, string][] => {
    const face = alias === "Liberation Serif" ? "Serif" : alias === "Liberation Mono" ? "Mono" : "Sans";
    return [[name, `Liberation${face}-Regular.ttf`, 400, "normal"], [name, `Liberation${face}-Bold.ttf`, 700, "normal"]];
  }),
];

let cachedFonts: { name: string; data: Buffer; weight: number; style: "normal" | "italic" }[] | null = null;
export function compositionFonts() {
  if (!cachedFonts) {
    cachedFonts = FONT_FILES.map(([name, file, weight, style]) => ({
      name,
      data: readFileSync(path.join(FONT_DIR, file)),
      weight,
      style: style as "normal" | "italic",
    }));
  }
  return cachedFonts;
}

export interface CompositionWarning {
  nodeId?: string;
  code: string;
  message: string;
}

export interface RenderCompositionInput {
  composition: PdfComposition;
  /** Absolute dir composition assets resolve against (already authorized). */
  assetsDir: string;
  outputPath?: string;
  mode: "preview" | "publish";
  /** Resolved chart snapshots keyed by node id, captured daemon-side. */
  chartSnapshots?: Record<string, ChartSnapshot>;
}

export interface RenderCompositionResult {
  layout?: PdfPreviewLayout;
  pageCount: number;
  pages: { index: number; widthPt: number; heightPt: number }[];
  warnings: CompositionWarning[];
  renderer: { id: string; version: string };
  fontsUsed: string[];
  /** Set on success; bytes also written to outputPath when given. */
  bytes?: Uint8Array;
}

const str = (v: JsonValue | undefined): string | undefined =>
  typeof v === "string" ? v : undefined;
const num = (v: JsonValue | undefined): number | undefined =>
  typeof v === "number" ? v : undefined;
const bool = (v: JsonValue | undefined): boolean | undefined =>
  typeof v === "boolean" ? v : undefined;

const PAGE_SIZES: Record<string, { width: number; height: number }> = {
  A4: { width: 595.28, height: 841.89 },
  Letter: { width: 612, height: 792 },
  Legal: { width: 612, height: 1008 },
};

function assetUri(
  node: PdfNode,
  composition: PdfComposition,
  warnings: CompositionWarning[],
): string | null {
  const key = str(node.props?.asset);
  const asset = key ? composition.assets?.[key] : undefined;
  if (!key || !asset) {
    warnings.push({ nodeId: node.id, code: "missing-asset", message: `image asset "${key ?? ""}" not declared` });
    return null;
  }
  return `asset://${key}`;
}

interface PreparedChart {
  chart: ResolvedChart;
  widthPt: number;
  heightPt: number;
  showDataTable: boolean;
  uri?: string;
  error?: string;
}

interface RenderCtx {
  composition: PdfComposition;
  warnings: CompositionWarning[];
  charts: Map<string, PreparedChart>;
  widthPt: number;
  mode: "preview" | "publish";
}

function nodeWidthPt(node: PdfNode, widthPt: number): number {
  const explicit = num(node.layout?.width);
  return explicit !== undefined ? Math.min(explicit, widthPt) : widthPt;
}

function innerWidthPt(node: PdfNode, widthPt: number): number {
  const pad = num(node.layout?.padding) ?? 0;
  const padLeft = num(node.layout?.paddingLeft) ?? pad;
  const padRight = num(node.layout?.paddingRight) ?? pad;
  const marginLeft = num(node.layout?.marginLeft) ?? 0;
  const marginRight = num(node.layout?.marginRight) ?? 0;
  return Math.max(0, widthPt - padLeft - padRight - marginLeft - marginRight);
}

function columnWidths(node: PdfNode, widthPt: number): number[] {
  const children = node.children ?? [];
  const weights = Array.isArray(node.props?.weights)
    ? node.props.weights.map((w) => Number(w) || 1)
    : [];
  const total = children.reduce((sum, _c, i) => sum + (weights[i] ?? 1), 0) || 1;
  const gap = num(node.props?.gap) ?? 12;
  const usable = Math.max(0, widthPt - gap * Math.max(0, children.length - 1));
  return children.map((_c, i) => usable * ((weights[i] ?? 1) / total));
}

function collectChartPlacements(
  nodes: PdfNode[] | undefined,
  widthPt: number,
  out: Map<string, { node: PdfNode; widthPt: number }>,
): void {
  for (const node of nodes ?? []) {
    if (node.hidden) continue;
    const w = nodeWidthPt(node, widthPt);
    if (node.type === "chart") out.set(node.id, { node, widthPt: w });
    const inner = innerWidthPt(node, w);
    if (node.type === "columns") {
      const widths = columnWidths(node, inner);
      (node.children ?? []).forEach((c, i) => collectChartPlacements([c], widths[i] ?? 0, out));
      continue;
    }
    if (node.children) collectChartPlacements(node.children, inner, out);
  }
}

function renderComponent(
  node: PdfNode,
  ctx: RenderCtx,
): ReactNode {
  if (node.hidden) return null;
  const p = node.props ?? {};
  const kids = () => (node.children ?? []).map((c) => renderNode(c, { ...ctx, widthPt: innerWidthPt(node, ctx.widthPt) }));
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
      const widths = columnWidths(node, innerWidthPt(node, ctx.widthPt));
      return (
        <View style={{ display: "flex", flexDirection: "row", gap: num(p.gap) ?? 12 }}>
          {(node.children ?? []).map((c, i) => (
            <View key={c.id} style={{ flex: weights[i] ?? 1, flexDirection: "column" }}>
              {renderNode(c, { ...ctx, widthPt: widths[i] ?? 0 })}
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
      const alignment = (index: number) => (Array.isArray(p.columnAlignments) ? p.columnAlignments[index] : undefined) as "left" | "center" | "right" | undefined;
      const width = (index: number) => Array.isArray(p.columnWidths) ? num(p.columnWidths[index]) : undefined;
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
      return <DataTable
        columns={data.columns.map((header, i) => ({ key: String(i), header,
          align: (Array.isArray(p.columnAlignments) ? p.columnAlignments[i] : undefined) as "left" | "center" | "right" | undefined,
          width: Array.isArray(p.columnWidths) ? num(p.columnWidths[i]) : undefined,
        }))}
        data={data.rows.map((row) => Object.fromEntries(row.map((value, i) => [String(i), String(value)])))}
        stripe={bool(p.stripe)} variant={str(p.variant) as never}
      />;
    }
    case "form":
      return <PdfForm title={str(p.title)} subtitle={str(p.subtitle)} variant={str(p.variant) as never} groups={p.groups as never} />;
    case "signature":
      return <PdfSignatureBlock variant={str(p.variant) as never} label={str(p.label)} name={str(p.name)} title={str(p.title)} date={str(p.date)} signers={p.signers as never} />;
    case "page-header":
      return <PageHeader title={str(p.title) ?? ""} subtitle={str(p.subtitle)} rightText={str(p.rightText)} variant={str(p.variant) as never} marginBottom={0} />;
    case "page-footer":
      return <PageFooter leftText={str(p.leftText)} centerText={str(p.centerText)} rightText={str(p.rightText)} variant={str(p.variant) as never} marginTop={0} />;
    case "chart": {
      const prepared = ctx.charts.get(node.id);
      if (!prepared || !prepared.uri) {
        ctx.warnings.push({
          nodeId: node.id,
          code: "missing-chart-data",
          message: prepared?.error ?? "chart has no resolved source data",
        });
        return null;
      }
      const rows = prepared.showDataTable ? chartTableRows(prepared.chart) : null;
      return (
        <View style={{ display: "flex", flexDirection: "column", width: prepared.widthPt }}>
          <PdfImage
            src={{ uri: prepared.uri }}
            width={prepared.widthPt}
            height={prepared.heightPt}
            fit="contain"
            caption={prepared.chart.caption}
          />
          {rows ? (
            <Table variant="line">
              <TableHeader>
                <TableRow header>
                  {rows.header.map((c, i) => <TableCell key={i} header>{c}</TableCell>)}
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.body.map((row, ri) => (
                  <TableRow key={ri}>
                    {row.map((cell, ci) => <TableCell key={ci}>{cell}</TableCell>)}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}
        </View>
      );
    }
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
      return (
        <PdfQRCode
          value={str(p.value) ?? ""}
          size={num(p.size)}
          color={str(p.color)}
          caption={str(p.caption)}
        />
      );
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
      return (
        <PdfWatermark
          text={str(p.text) ?? ""}
          color={str(p.color)}
          opacity={num(p.opacity)}
          angle={num(p.angle)}
        />
      );
    default:
      ctx.warnings.push({ nodeId: node.id, code: "unknown-type", message: `skipped unknown type "${node.type}"` });
      return null;
  }
}

function NodeRoot({ element, node }: { element: ReactNode; node: PdfNode }): ReactNode {
  const theme = usePdfcnTheme();
  let root = element;
  while (isValidElement(root) && typeof root.type === "function") root = (root.type as (props: unknown) => ReactNode)(root.props);
  if (!isValidElement(root)) return root;
  const props = root.props as { style?: Record<string, unknown> };
  const style: Record<string, unknown> = { ...props.style, ...normalizeTakumiStyle(node.layout ?? {}), ...(node.type === "heading" ? { fontWeight: theme.typography.heading.fontWeight } : {}) };
  const alignment = node.layout?.textAlign;
  if (typeof alignment === "string" && style.display === "flex") {
    // Text alignment alone cannot position images or other flex children.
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
  return <NodeRoot key={node.id} element={renderComponent(node, { ...ctx, widthPt: nodeWidthPt(node, ctx.widthPt) })} node={node} />;
}

function band(nodes: PdfNode[] | undefined, ctx: RenderCtx, region: "header" | "footer"): ReactNode {
  if (!nodes || nodes.length === 0) return undefined;
  return (
    <View style={{ display: "flex", flexDirection: "column", width: "100%", paddingLeft: ctx.composition.page.margins.left, paddingRight: ctx.composition.page.margins.right,
      ...(region === "header" ? { paddingTop: Math.max(0, ctx.composition.page.margins.top - 15) } : { paddingBottom: Math.max(0, ctx.composition.page.margins.bottom - 15) }) }}>
      {nodes.map((n) => renderNode(n, ctx))}
    </View>
  );
}

export async function renderComposition(input: RenderCompositionInput): Promise<RenderCompositionResult> {
  const { composition } = input;
  const effective = effectivePdfTheme(composition.theme, composition.themeOverrides);
  const base = THEMES[composition.theme] ?? professionalTheme;
  const theme: PdfcnTheme = { ...base, name: composition.theme, colors: effective.colors,
    typography: { body: effective.body, heading: effective.heading },
    spacing: { ...effective.spacing, page: { marginTop: composition.page.margins.top, marginRight: composition.page.margins.right, marginBottom: composition.page.margins.bottom, marginLeft: composition.page.margins.left } },
  };
  const warnings: CompositionWarning[] = [];
  const charts = new Map<string, PreparedChart>();
  const ctx: RenderCtx = { composition, warnings, charts, widthPt: 0, mode: input.mode };

  // Resolve declared assets server-side: asset://<key> → bytes from the
  // authorized assets directory. No remote URLs, no fs access in the tree.
  const images: { src: string; data: Uint8Array }[] = [];
  for (const [key, asset] of Object.entries(composition.assets ?? {})) {
    const abs = path.resolve(input.assetsDir, asset.path);
    if (!abs.startsWith(path.resolve(input.assetsDir) + path.sep)) {
      warnings.push({ code: "bad-asset", message: `asset "${key}" escapes the assets directory` });
      continue;
    }
    try {
      const data = readFileSync(abs);
      if (data.length > 20 * 1024 * 1024) {
        warnings.push({ code: "bad-asset", message: `asset "${key}" exceeds 20MB` });
        continue;
      }
      images.push({ src: `asset://${key}`, data });
    } catch {
      warnings.push({ code: "missing-asset", message: `asset "${key}" not found: ${asset.path}` });
    }
  }

  const nominal = typeof composition.page.size === "string"
    ? PAGE_SIZES[composition.page.size]
    : { width: composition.page.size.widthPt, height: composition.page.size.heightPt };
  const landscape = composition.page.orientation === "landscape";
  const physical = landscape ? { width: nominal.height, height: nominal.width } : nominal;
  const cssSize = {
    width: pointToCssPixel(nominal.width),
    height: pointToCssPixel(nominal.height),
  };
  const contentWidthPt = physical.width - composition.page.margins.left - composition.page.margins.right;
  const contentHeightPt = physical.height - composition.page.margins.top - composition.page.margins.bottom;
  ctx.widthPt = Math.max(0, contentWidthPt);

  const placements = new Map<string, { node: PdfNode; widthPt: number }>();
  collectChartPlacements(composition.body, ctx.widthPt, placements);
  collectChartPlacements(composition.header, ctx.widthPt, placements);
  collectChartPlacements(composition.footer, ctx.widthPt, placements);
  const chartFailures: string[] = [];
  for (const [id, { node, widthPt }] of placements) {
    let chart: ResolvedChart | null = null;
    const snap = input.chartSnapshots?.[id];
    if (snap && snap.version === 1) {
      chart = snap.chart;
    } else if (!snap) {
      const result = validateChart(node.data);
      if (result.ok && "data" in result.value && result.value.data !== undefined) {
        chart = result.value as unknown as ResolvedChart;
      }
    }
    if (!chart) {
      chartFailures.push(`chart "${id}" has no resolved source data`);
      continue;
    }
    const captionReserve = chart.caption ? 18 : 0;
    const heightPt = Math.min(num(node.props?.height) ?? 240, Math.max(24, contentHeightPt - captionReserve));
    const prepared: PreparedChart = {
      chart,
      widthPt,
      heightPt,
      showDataTable: bool(node.props?.showDataTable) === true,
    };
    charts.set(id, prepared);
    try {
      const svg = await renderChartSvg(chart, {
        width: pointToCssPixel(widthPt),
        height: pointToCssPixel(heightPt),
        theme: "light",
      });
      prepared.uri = `asset://chart-${id}`;
      images.push({ src: prepared.uri, data: new TextEncoder().encode(svg) });
    } catch (err) {
      prepared.error = `chart render failed: ${err instanceof Error ? err.message : String(err)}`;
      chartFailures.push(prepared.error);
    }
  }
  if (chartFailures.length > 0 && input.mode === "publish") {
    throw new DocumentError("invalid", `Chart render failed: ${chartFailures.join("; ")}`);
  }

  const Body = () => (
    <Document title={composition.title}>
      <Page style={{ display: "flex", flexDirection: "column" }}>
        {composition.body.map((n) => renderNode(n, ctx))}
      </Page>
    </Document>
  );

  const timeoutMs = input.mode === "preview" ? 20_000 : 60_000;
  const renderPromise = runWithPdfcnTheme(theme, async () => {
    const [body, header, footer] = await Promise.all([
      fromJsx(<Body />), composition.header?.length ? fromJsx(band(composition.header, ctx, "header")) : null,
      composition.footer?.length ? fromJsx(band(composition.footer, ctx, "footer")) : null,
    ]);
    const resolveColors = (node: typeof body.node) => {
      if (node.style) for (const key of ["color", "backgroundColor", "borderColor"]) {
        const token = node.style[key as keyof typeof node.style];
        if (typeof token === "string" && token in theme.colors) Object.assign(node.style, { [key]: theme.colors[token as keyof typeof theme.colors] });
      }
      if (node.type === "container") node.children?.forEach(resolveColors);
    };
    for (const tree of [body, header, footer]) if (tree) resolveColors(tree.node);
    const resources = { fonts: compositionFonts(), images: { sources: images } };
    const bandHeight = async (tree: typeof header) => tree ? (await measure(tree.node, { viewport: { width: composition.page.orientation === "landscape" ? cssSize.height : cssSize.width }, ...resources })).height : 0;
    const [headerHeight, footerHeight] = await Promise.all([bandHeight(header), bandHeight(footer)]);
    const options = {
        size: cssSize,
        landscape: composition.page.orientation === "landscape",
        margin: {
          top: header ? headerHeight + pointToCssPixel(15 + effective.spacing.componentGap) : pointToCssPixel(composition.page.margins.top),
          right: pointToCssPixel(composition.page.margins.right),
          bottom: footer ? footerHeight + pointToCssPixel(15 + effective.spacing.componentGap) : pointToCssPixel(composition.page.margins.bottom),
          left: pointToCssPixel(composition.page.margins.left),
        },
        header: header?.node,
        footer: footer?.node,
        fonts: compositionFonts(),
        images: { sources: images },
        metadata: { title: composition.title, creator: "cabinet-documents" },
    };
    const bytes = await takumiRender(body.node, options);
    const layout = input.mode === "preview" ? await extractPdfLayout(await takumiRender(instrumentPdfTree(body.node), {
      ...options, header: header ? instrumentPdfTree(header.node) : undefined, footer: footer ? instrumentPdfTree(footer.node) : undefined,
    }), composition) : undefined;
    if (layout) {
      const width = composition.page.orientation === "landscape" ? cssSize.height : cssSize.width;
      for (const [tree, height, region] of [[header, headerHeight, "header"], [footer, footerHeight, "footer"]] as const) {
        if (!tree || !height) continue;
        const bandLayout = await extractPdfLayout(await takumiRender(instrumentPdfTree(tree.node), { ...resources, viewport: { width, height } }), composition);
        for (const page of layout.pages) for (const fragment of bandLayout.fragments) {
          layout.fragments.push({ ...fragment, page: page.index, y: fragment.y + (region === "header" ? 15 : page.heightPt - 15 - height * 0.75) });
        }
      }
      completePdfLayout(layout, composition);
    }
    return { bytes, layout };
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const { bytes: renderedBytes, layout } = await Promise.race([renderPromise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`render timed out after ${timeoutMs}ms`)), timeoutMs);
  })]).finally(() => clearTimeout(timer));

  // Exact page geometry from the produced bytes (pdf-lib is already a
  // worker-side dep; Takumi exposes no per-page or per-node boxes).
  const { PDFArray, PDFDocument, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.load(renderedBytes);
  let bytes = renderedBytes;
  const namedBackgrounds: Record<string, string> = { black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff", gray: "#808080", grey: "#808080", orange: "#ffa500", yellow: "#ffff00", purple: "#800080", pink: "#ffc0cb", brown: "#a52a2a" };
  let background = namedBackgrounds[theme.colors.background.toLowerCase()] ?? theme.colors.background;
  if (/^#[\da-f]{3}$/i.test(background)) background = `#${background.slice(1).split("").map((v) => v + v).join("")}`;
  if (/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(background) && background.toLowerCase() !== "#ffffff") {
    for (const page of doc.getPages()) {
      page.drawRectangle({ x: 0, y: 0, width: page.getWidth(), height: page.getHeight(), color: rgb(parseInt(background.slice(1,3),16)/255, parseInt(background.slice(3,5),16)/255, parseInt(background.slice(5,7),16)/255), opacity: background.length === 9 ? parseInt(background.slice(7),16)/255 : 1 });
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

  if (input.outputPath) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(input.outputPath, bytes);
  }
  return {
    layout,
    pageCount: pages.length,
    pages,
    warnings,
    renderer: { ...PDF_RENDERER },
    fontsUsed: [...new Set(FONT_FILES.map(([n]) => n))],
    bytes,
  };
}
