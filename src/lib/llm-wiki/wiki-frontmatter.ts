import yaml from "js-yaml";

/** Readable lowercase-hyphen slugs; deterministic and filesystem friendly. */
export function slugify(title: string): string {
  const slug = title.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-")
    .slice(0, 80).replace(/-+$/g, "");
  return slug;
}

export interface WikiFrontmatter {
  title?: string;
  type?: string;
  created?: string;
  updated?: string;
  sources?: string[];
  tags?: string[];
  aliases?: string[];
  subtype?: string;
  category?: string;
  [key: string]: unknown;
}

const expectRecord = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an object");
  }
  return value as Record<string, unknown>;
};

/** Tolerant reader: returns null when frontmatter is absent or unparsable. */
export function readWikiFrontmatter(markdown: string): WikiFrontmatter | null {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return null;
  const end = normalized.indexOf("\n---", 4);
  if (end < 0 || end > 16_384) return null;
  try {
    const data = expectRecord(yaml.load(normalized.slice(4, end), { schema: yaml.JSON_SCHEMA }));
    return data as WikiFrontmatter;
  } catch {
    return null;
  }
}
