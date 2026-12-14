export type BookmarkUrlNode = {
  id: string;
  name: string;
  type: "url";
  date_added: string;
  date_last_used: string;
  url: string;
  tags: string[];
};

export type BookmarkFolderNode = {
  id: string;
  name: string;
  type: "folder";
  date_added: string;
  date_modified: string;
  children: BookmarkNode[];
};

export type BookmarkNode = BookmarkUrlNode | BookmarkFolderNode;

export type BookmarkFile = {
  checksum: string;
  roots: {
    bookmark_bar: BookmarkFolderNode;
    other: BookmarkFolderNode;
  };
  version: 1;
};

export type BookmarkFolderOption = {
  id: string;
  label: string;
};

export function normalizeBookmarkUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "about:blank";
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed) || trimmed.startsWith("//")) return trimmed;
  return `https://${trimmed}`;
}

export function normalizeBookmarkNodes(nodes: BookmarkNode[]): BookmarkNode[] {
  return [...nodes].sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === "folder" ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function canonicalUrlForCompare(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    parsed.hash = "";
    const normalizedPath = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin.toLowerCase()}${normalizedPath}${parsed.search}`;
  } catch {
    return raw.trim().replace(/\/+$/, "");
  }
}

export function findBookmarkByUrl(
  bookmarks: BookmarkFile | null | undefined,
  url: string | null | undefined,
): { node: BookmarkUrlNode; parentId: string } | null {
  if (!bookmarks || !url) return null;
  const target = canonicalUrlForCompare(url);
  if (!target) return null;

  const walk = (folder: BookmarkFolderNode): { node: BookmarkUrlNode; parentId: string } | null => {
    for (const child of folder.children) {
      if (child.type === "url") {
        if (canonicalUrlForCompare(child.url) === target) {
          return { node: child, parentId: folder.id };
        }
      } else {
        const hit = walk(child);
        if (hit) return hit;
      }
    }
    return null;
  };

  return walk(bookmarks.roots.bookmark_bar) ?? walk(bookmarks.roots.other);
}

export function collectBookmarkFolderOptions(
  bookmarks: BookmarkFile | null | undefined,
): BookmarkFolderOption[] {
  if (!bookmarks) return [];
  const options: BookmarkFolderOption[] = [];
  const pushFolders = (nodes: BookmarkNode[], parentLabel: string) => {
    for (const node of normalizeBookmarkNodes(nodes)) {
      if (node.type !== "folder") continue;
      const label = `${parentLabel} / ${node.name}`;
      options.push({ id: node.id, label });
      pushFolders(node.children, label);
    }
  };
  options.push({ id: bookmarks.roots.bookmark_bar.id, label: bookmarks.roots.bookmark_bar.name });
  pushFolders(bookmarks.roots.bookmark_bar.children, bookmarks.roots.bookmark_bar.name);
  options.push({ id: bookmarks.roots.other.id, label: bookmarks.roots.other.name });
  pushFolders(bookmarks.roots.other.children, bookmarks.roots.other.name);
  return options;
}

export function filterBookmarkNodes(nodes: BookmarkNode[], rawQuery: string): BookmarkNode[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return normalizeBookmarkNodes(nodes);
  const tagQuery = q.startsWith("#") ? q.slice(1) : null;

  const out: BookmarkNode[] = [];
  for (const node of normalizeBookmarkNodes(nodes)) {
    if (node.type === "folder") {
      const matchedChildren = filterBookmarkNodes(node.children, q);
      if (matchedChildren.length > 0 || (!tagQuery && node.name.toLowerCase().includes(q))) {
        out.push({ ...node, children: matchedChildren });
      }
    } else {
      const tags = (node.tags ?? []).map((t) => t.toLowerCase());
      const matches = tagQuery
        ? tags.some((t) => t.includes(tagQuery))
        : node.name.toLowerCase().includes(q) ||
          node.url.toLowerCase().includes(q) ||
          tags.some((t) => t.includes(q));
      if (matches) out.push(node);
    }
  }
  return out;
}
