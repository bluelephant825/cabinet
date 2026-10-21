import { newComposition, newNodeId, type PdfComposition, type PdfNode, type JsonValue } from "./pdf-composition";
import { PDFCN_CATALOG_VERSION } from "./pdf-component-catalog";

export interface PdfBlock {
  id: string;
  label: string;
  category: string;
  description: string;
  composition: PdfComposition;
}
export const PDF_BLOCK_SOURCE = {
  upstream: "https://github.com/shadcn-labs/pdfcn",
  referenceCommit: "8e48bf83a0ce20326373f0b679ccdc9b91cb6683",
  format: "Cabinet editable component scaffolds",
} as const;
let scaffoldId = 0;
const node = (type: string, props?: Record<string, JsonValue>, children?: PdfNode[], data?: JsonValue): PdfNode => ({ type, id: `${type}-scaffold-${++scaffoldId}`, ...(props ? { props } : {}), ...(children ? { children } : {}), ...(data ? { data } : {}) });
const text = (value: string) => node("text", { text: value });
const heading = (value: string, level = 1) => node("heading", { text: value, level, color: "primary" });
const kv = (entries: string[][]) => node("key-value", undefined, undefined, { entries: entries.map(([key, value]) => ({ key, value })) });
const table = (columns: string[], rows: string[][]) => node("table", { variant: "line", header: true, columnAlignments: columns.map((c) => /qty|rate|amount|total|budget|actual|hours|price|leads/i.test(c) ? "right" : "left") }, undefined, { columns, rows });
const section = (title: string, children: PdfNode[]) => node("section", { title }, children);
const columns = (...children: PdfNode[]) => node("columns", { gap: 18 }, children);
const list = (...items: string[]) => node("list", { items });
const form = (title: string, fields: string[]) => node("form", { title, groups: [{ fields: fields.map((label) => ({ label })) }] });
const signature = (label = "Authorized signature") => node("signature", { label });
const chart = (title: string, values: number[]) => node("chart", { height: 160 }, undefined, {
  version: 1,
  type: "bar",
  title,
  data: { categories: ["Jan", "Feb", "Mar", "Apr"].slice(0, values.length), series: [{ name: title, values }] },
});
const footer = () => node("page-number", { align: "center", format: "Page {page} of {total}" });
const panel = (n: PdfNode, backgroundColor = "muted"): PdfNode => ({ ...n, layout: { padding: 12, backgroundColor, borderRadius: 4 } });
function block(id: string, label: string, category: string, description: string, body: PdfNode[], page?: PdfComposition["page"]): PdfBlock {
  const composition = newComposition({ documentId: `${id}-document` });
  composition.title = label;
  composition.catalogVersion = PDFCN_CATALOG_VERSION;
  composition.body = body;
  composition.footer = [footer()];
  if (page) composition.page = page;
  return { id, label, category, description, composition };
}
function invoice(style: string): PdfBlock {
  const bill = kv([["Bill to", "Acme Ltd"], ["Address", "42 Market Street"], ["Email", "accounts@example.com"]]);
  const details = kv([["Invoice", "INV-0001"], ["Issued", "19 October 2026"], ["Due", "18 November 2026"]]);
  const lines = table(["Description", "Qty", "Rate", "Amount"], [["Design consultation", "8", "125.00", "1,000.00"], ["Implementation", "16", "125.00", "2,000.00"]]);
  const total = kv([["Subtotal", "3,000.00"], ["Tax (10%)", "300.00"], ["Total due", "3,300.00"]]);
  const title = heading("Invoice");
  const company = node("page-header", { title: "Studio & Co.", subtitle: "Design and consulting", variant: style === "minimal" ? "minimal" : "simple" });
  const layouts: Record<string, PdfNode[]> = {
    classic: [company, title, columns(bill, details), node("divider"), lines, columns(text("Thank you for your business."), total)],
    consultant: [heading("Consulting services"), text("Statement of professional services"), details, section("Client", [bill]), lines, section("Amount payable", [total]), text("Payment by bank transfer within 30 days."), signature("Consultant")],
    corporate: [panel(company), columns(title, details), section("Customer", [bill]), lines, panel(total), text("Bank account: 0000 0000. Reference: INV-0001.")],
    creative: [columns(panel(heading("LET’S MAKE\nGREAT THINGS")), details), company, bill, lines, panel(total, "primaryForeground"), text("Questions? Contact your project lead.")],
    minimal: [columns(company, title), columns(bill, details), lines, columns(text("Payment terms: net 30."), total)],
    modern: [panel(columns(title, details)), columns(company, bill), lines, columns(node("card", { title: "Payment details" }, [text("Bank transfer · Net 30 days")]), panel(total))],
  };
  return block(`invoice-${style}`, `Invoice ${style[0].toUpperCase()}${style.slice(1)}`, "Invoices", `A ${style} invoice with billing details, line items, and totals.`, layouts[style]);
}
function report(kind: string): PdfBlock {
  const content: Record<string, PdfNode[]> = {
    financial: [columns(panel(kv([["Revenue", "$124,000"], ["Net income", "$28,600"]])), panel(kv([["Growth", "18%"], ["Margin", "23%"]]))), chart("Quarterly revenue", [24,28,32,40]), table(["Account", "Budget", "Actual"], [["Revenue", "120,000", "124,000"], ["Operating costs", "92,000", "95,400"]])],
    marketing: [chart("Campaign reach", [120,180,220,310]), columns(section("Audience", [list("New visitors: 12,400", "Returning visitors: 4,200")]), section("Channels", [table(["Channel", "Leads"], [["Search", "240"], ["Email", "180"], ["Social", "120"]])])), section("Next campaign", [text("Test new creative and optimize landing-page conversion.")])],
    operations: [table(["Workstream", "Owner", "Status"], [["Fulfillment", "Alex", "On track"], ["Support", "Sam", "Review"], ["Infrastructure", "Jordan", "On track"]]), chart("Orders fulfilled", [80,95,110,125]), section("Action plan", [list("Reduce handling time", "Publish the updated runbook", "Review service levels weekly")])],
    security: [node("callout", { title: "Risk posture", text: "Two medium findings require remediation.", variant: "warning" }), table(["Finding", "Severity", "Owner"], [["Access review", "Medium", "IT"], ["Backup verification", "Medium", "Operations"]]), section("Controls", [list("Multi-factor authentication enabled", "Backups encrypted", "Audit logging active")]), section("Remediation", [text("Complete access recertification and test restoration before the next review.")])],
  };
  return block(`report-${kind}`, `Report ${kind[0].toUpperCase()}${kind.slice(1)}`, "Reports", `A structured ${kind} report with metrics and actionable findings.`, [
    heading(`${kind[0].toUpperCase()}${kind.slice(1)} report`), text("Quarterly review · Prepared by the team"),
    section("Executive summary", [text("Review progress, key results, and priorities for the next quarter.")]), ...content[kind],
    section("Recommendations", [text("Assign owners to the next steps and review progress at the next meeting.")]),
  ]);
}
const smallPage = (widthPt: number, heightPt: number): PdfComposition["page"] => ({ size: { widthPt, heightPt }, orientation: "portrait", margins: { top: 18, right: 18, bottom: 18, left: 18 } });
export const PDF_BLOCKS: readonly PdfBlock[] = [
  block("gift-certificate", "Gift Certificate", "Events", "A gift amount, recipient, personal message, and redemption code.", [
    panel(heading("A gift for you")), heading("$100", 2), kv([["To", "Taylor"], ["From", "Morgan"], ["Certificate", "GIFT-0001"]]), text("Enjoy something special, on us."), node("divider"), text("Redeem before 31 December 2027."), signature("Issued by"),
  ], smallPage(595,420)),
  block("event-agenda", "Event Agenda", "Events", "A timed agenda with session topics, speakers, and venue details.", [
    heading("Team summit"), text("20 November 2026 · Main auditorium"), table(["Time", "Session", "Speaker"], [["09:00", "Welcome and introductions", "Alex"], ["09:30", "Strategy workshop", "Jordan"], ["11:00", "Break and networking", "All"], ["11:30", "Product roadmap", "Sam"]]), section("Venue", [text("42 Market Street. Registration opens at 08:30.")]),
  ]),
  block("event-ticket", "Event Ticket", "Events", "A compact admission ticket with attendee and QR code.", [
    heading("SUMMIT 2026", 2), text("20 November · 09:00"), columns(kv([["Guest", "Taylor Morgan"], ["Ticket", "VIP-0042"], ["Venue", "Main auditorium"]]), node("qr-code", { value: "VIP-0042", size: 64 })), text("Present this ticket at the entrance."),
  ], smallPage(504,252)),
  ...["classic", "consultant", "corporate", "creative", "minimal", "modern"].map(invoice),
  block("lesson-plan", "Lesson Plan", "Education", "Learning objectives, materials, timed activities, and assessment.", [
    heading("Lesson plan"), kv([["Subject", "Science"], ["Topic", "Ecosystems"], ["Grade", "6"], ["Duration", "60 minutes"]]), section("Learning objectives", [list("Identify producers and consumers", "Explain energy flow in a food chain")]), section("Materials", [text("Activity sheets, markers, ecosystem images.")]), table(["Minutes", "Activity"], [["10", "Introduce the topic"], ["30", "Build a food web in groups"], ["15", "Present and discuss"], ["5", "Exit ticket"]]), section("Assessment", [text("Students describe one connection in their food web.")]),
  ]),
  block("medical-intake-form", "Medical Intake Form", "Forms", "Patient details, medical history, consent, and signature areas.", [
    heading("Patient intake"), form("Personal information", ["Full name", "Date of birth", "Address", "Phone", "Email"]), form("Emergency contact", ["Contact name", "Relationship", "Contact phone"]), form("Medical history", ["Current medications", "Allergies", "Reason for visit"]), text("I consent to the collection of this information for my care."), signature("Patient or guardian"),
  ]),
  block("meeting-minutes", "Meeting Minutes", "Business", "Attendees, discussion notes, decisions, and assigned actions.", [
    heading("Meeting minutes"), kv([["Meeting", "Project review"], ["Date", "19 October 2026"], ["Chair", "Alex"]]), section("Attendees", [list("Alex", "Jordan", "Sam")]), section("Discussion", [text("Reviewed milestones, dependencies, and outstanding questions.")]), section("Decisions", [list("Proceed with the next milestone", "Schedule a stakeholder review")]), table(["Action", "Owner", "Due"], [["Share revised plan", "Jordan", "23 October"], ["Confirm budget", "Sam", "26 October"]]),
  ]),
  block("packing-slip", "Packing Slip", "Logistics", "Order, delivery address, and a checklist of packed items.", [
    heading("Packing slip"), columns(kv([["Order", "ORD-0042"], ["Packed", "19 October 2026"]]), kv([["Ship to", "Taylor Morgan"], ["Address", "42 Market Street"]])), table(["SKU", "Description", "Ordered", "Packed"], [["SKU-001", "Notebook", "3", "3"], ["SKU-002", "Pen set", "1", "1"]]), signature("Packed by"), text("Please check your delivery and contact us if anything is missing."),
  ]),
  block("press-release", "Press Release", "Business", "Publication details, headline, editorial body, and media contact.", [
    text("FOR IMMEDIATE RELEASE"), heading("Studio & Co. launches a new initiative"), text("A practical step toward a more connected community."), node("divider"), text("CITY, 19 October 2026. Studio & Co. today announced a new initiative designed to help local teams collaborate."), section("What this means", [text("The initiative brings resources, training, and support together in one place.")]), section("About Studio & Co.", [text("We build useful products and lasting partnerships.")]), kv([["Media contact", "Alex Morgan"], ["Email", "press@example.com"], ["Phone", "+1 555 0100"]]),
  ]),
  ...["financial", "marketing", "operations", "security"].map(report),
  block("shipping-label", "Shipping Label", "Logistics", "A 4 × 6 inch delivery label with routing and tracking details.", [
    heading("EXPRESS", 2), text("FROM: Studio & Co. · 10 Studio Lane"), node("divider"), heading("SHIP TO", 3), text("Taylor Morgan\n42 Market Street\nSan Francisco, CA 94103"), node("divider"), columns(node("qr-code", { value: "TRACK-000042", size: 80 }), kv([["Tracking", "TRACK-000042"], ["Weight", "1.2 kg"], ["Package", "1 of 1"]])),
  ], smallPage(288,432)),
  block("work-order", "Work Order", "Forms", "Job instructions, materials, labor, and sign-off.", [
    heading("Work order"), columns(kv([["Order", "WO-0042"], ["Requested", "19 October 2026"]]), kv([["Customer", "Acme Ltd"], ["Assigned to", "Jordan"]])), section("Job description", [text("Inspect the equipment and complete the scheduled maintenance.")]), table(["Task", "Hours", "Status"], [["Inspection", "1", "Pending"], ["Maintenance", "2", "Pending"]]), section("Materials", [list("Replacement filter", "Cleaning supplies")]), columns(signature("Technician"), signature("Customer approval")),
  ]),
];
export function compositionFromBlock(id: string): PdfComposition | null {
  const resolved = id === "invoice" ? "invoice-classic" : id === "report" ? "report-financial" : id;
  const source = PDF_BLOCKS.find((b) => b.id === resolved);
  if (!source) return null;
  const composition = structuredClone(source.composition);
  composition.documentId = newNodeId("doc");
  const reid = (nodes: PdfNode[]) => nodes.forEach((n) => { n.id = newNodeId(n.type); if (n.children) reid(n.children); });
  for (const region of ["header", "body", "footer"] as const) reid(composition[region] ?? []);
  return composition;
}
