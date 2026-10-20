type ArticleIdentity = { id: string; feedId: string };
export type ArticleListing<T> = { articles: T[]; total: number };

export function isArticleDeleteKey(event: KeyboardEvent): boolean {
  if (!["Delete", "Backspace"].includes(event.key) || event.defaultPrevented ||
    event.repeat || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  const target = event.target as HTMLElement | null;
  return !!target?.closest?.("[data-rss-article-area]") &&
    !target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='dialog'], [role='alertdialog']");
}

// Reload the current page so deleting its last row can advance onto the next page.
export async function listingAfterDelete<T extends ArticleIdentity>(
  before: ArticleListing<T>,
  target: ArticleIdentity,
  offset: number,
  load: (offset: number) => Promise<ArticleListing<T>>,
): Promise<{ listing: ArticleListing<T>; offset: number; next: T | null }> {
  const index = before.articles.findIndex((article) => article.id === target.id && article.feedId === target.feedId);
  let listing = await load(offset);
  const lastPage = Math.max(0, Math.floor((listing.total - 1) / 50) * 50);
  if (offset > lastPage) {
    offset = lastPage;
    listing = await load(offset);
    return { listing, offset, next: listing.articles.at(-1) ?? null };
  }
  const successor = before.articles[index + 1];
  const next = index >= 0 && successor
    ? listing.articles.find((article) => article.id === successor.id && article.feedId === successor.feedId)
    : undefined;
  return { listing, offset, next: next ?? listing.articles[Math.min(Math.max(0, index), listing.articles.length - 1)] ?? null };
}
