"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { BookOpen, Library, Rss } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ContentSheet } from "@/components/layout/content-sheet";
import { NavArrows } from "@/components/layout/nav-arrows";
import { SafeHtml } from "@/components/ui/safe-html";
import { buildChromiumReaderUrl } from "@/lib/browser/reader-mode";
import { useAppStore } from "@/stores/app-store";
import { useRoomsStore } from "@/stores/rooms-store";
import { rssGet, RssRequestError, useRssState, useRssText } from "./use-rss";
import { isArticleDeleteKey, listingAfterDelete } from "./rss-reader-actions";
import { RSS_COLUMN_BOUNDS, useRssColumnResize } from "./rss-column-resize";
import type { RssArticle } from "@/lib/rss/types";

type Article = RssArticle & { excludedBy: string[]; feedName: string };
function RoomReader({ room }: { room: string }) {
  const text = useRssText();
  const columns = useRssColumnResize();
  const { state, error, busy, act, refresh } = useRssState(room);
  const [feedId, setFeedId] = useState("");
  const [unread, setUnread] = useState(false);
  const [excluded, setExcluded] = useState(false);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState("");
  const [listing, setListing] = useState<{ articles: Article[]; total: number }>({ articles: [], total: 0 });
  const [articleRevision, setArticleRevision] = useState(0);
  const [detail, setDetail] = useState<Article | null>(null);
  const [readError, setReadError] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Pick<Article, "id" | "feedId" | "title"> | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [savingToLibrary, setSavingToLibrary] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");
  const saveArticleToLibrary = async (article: Article) => {
    setSavingToLibrary(true);
    setSavedNotice("");
    try {
      const res = await fetch("/api/library/rss-articles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomPath: room,
          articleId: article.id,
          feedId: article.feedId,
          feedName: article.feedName,
          title: article.title,
          authors: article.authors,
          url: article.url,
          publishedAt: article.publishedAt,
          html: article.html,
          text: article.text,
        }),
      });
      if (!res.ok) throw new Error(`Save failed (${res.status})`);
      setSavedNotice("Saved to Library");
      window.setTimeout(() => setSavedNotice(""), 2400);
    } catch (failure) {
      setReadError(failure instanceof Error ? failure.message : "Failed to save article");
    } finally {
      setSavingToLibrary(false);
    }
  };
  const deletionPending = useRef(false);
  const viewVersion = useRef(0);
  const articlePanel = useRef<HTMLElement>(null);
  const selectedListing = useRef(listing);
  useEffect(() => { if (selected) articlePanel.current?.focus({ preventScroll: true }); }, [selected]);
  useEffect(() => () => { viewVersion.current++; }, [room, feedId, unread, excluded, offset, selected]);
  useEffect(() => { if (deleteTarget && error) setDeleteError(error); }, [deleteTarget, error]);
  const revision = state ? `${state.config.revision}:${state.feeds.map((f) => `${f.unread}:${f.checkedAt}`).join("|")}` : "";
  useEffect(() => {
    const controller = new AbortController();
    void rssGet<{ articles: Article[]; total: number }>("articles", room, { feedId, unread: unread ? "1" : "0", excluded: excluded ? "1" : "0", offset: String(offset) }, controller.signal).then((result) => { if (!controller.signal.aborted) { setListing(result); setReadError(""); } }).catch((failure) => { if (!controller.signal.aborted) setReadError(failure.message); });
    return () => controller.abort();
  }, [room, feedId, unread, excluded, offset, revision, articleRevision]);
  useEffect(() => {
    if (!selected || deleting) return;
    const controller = new AbortController();
    void rssGet<{ articles: Article[] }>("articles", room, { id: selected, excluded: excluded ? "1" : "0" }, controller.signal).then((result) => { if (!controller.signal.aborted) setDetail(result.articles[0] || null); }).catch((failure) => {
      if (controller.signal.aborted) return;
      if (failure instanceof RssRequestError && failure.status === 404) { setSelected(""); setDetail(null); setReadError(""); }
      else setReadError(failure.message);
    });
    return () => controller.abort();
  }, [room, selected, revision, excluded, deleting]);
  const deleteArticle = async (target = deleteTarget) => {
    if (!target || busy || deletionPending.current) return;
    deletionPending.current = true;
    const version = viewVersion.current;
    setDeleting(true); setDeleteError("");
    try {
      if (!await act({ action: "article-delete", feedId: target.feedId, id: target.id })) return;
      if (version !== viewVersion.current) return;
      setListing((current) => {
        const articles = current.articles.filter((article) => article.id !== target.id || article.feedId !== target.feedId);
        return { articles, total: Math.max(0, current.total - (current.articles.length - articles.length)) };
      });
      setDeleteTarget(null); setDetail(null);
      const before = listing.articles.some((article) => article.id === target.id && article.feedId === target.feedId)
        ? listing : selectedListing.current;
      const result = await listingAfterDelete(before, target, offset, (pageOffset) =>
        rssGet<{ articles: Article[]; total: number }>("articles", room, {
          feedId, unread: unread ? "1" : "0", excluded: excluded ? "1" : "0", offset: String(pageOffset),
        }));
      if (version !== viewVersion.current) return;
      selectedListing.current = result.listing;
      setListing(result.listing); setOffset(result.offset);
      setSelected(result.next?.id ?? ""); setDetail(null); setReadError("");
      setArticleRevision((value) => value + 1);
      articlePanel.current?.focus({ preventScroll: true });
      if (result.next) void act({ action: "read", id: result.next.id, read: true });
    } catch (failure) {
      if (version === viewVersion.current) {
        setSelected(""); setDetail(null);
        setReadError(failure instanceof Error ? failure.message : "RSS request failed");
        setArticleRevision((value) => value + 1);
      }
    } finally { deletionPending.current = false; setDeleting(false); }
  };
  const selectFeed = (id: string) => { setFeedId(id); setOffset(0); setSelected(""); };
  const selectArticle = (article: Article) => {
    selectedListing.current = listing;
    setDetail(null); setSelected(article.id);
    void act({ action: "read", id: article.id, read: true });
  };
  const openWebLink = (value: string) => {
    try {
      const url = new URL(value, window.location.href);
      if (["http:", "https:"].includes(url.protocol) && url.origin !== window.location.origin) useAppStore.getState().setAppMode("browse", url.toString());
    } catch { }
  };
  const openInReaderView = (value: string | null | undefined) => {
    if (!value) return;
    try {
      const url = new URL(value, window.location.href);
      if (!["http:", "https:"].includes(url.protocol) || url.origin === window.location.origin) return;
      const readerUrl = buildChromiumReaderUrl(url.toString());
      if (readerUrl) useAppStore.getState().setAppMode("browse", readerUrl);
    } catch { }
  };
  return <ContentSheet className="flex-1 min-h-0 overflow-hidden"><div className="h-full flex flex-col" onKeyDown={(event) => {
    if (!isArticleDeleteKey(event.nativeEvent) || !event.currentTarget.contains(event.target as Node) ||
      deleteTarget || document.querySelector("[role='dialog'], [role='alertdialog']") ||
      !detail || detail.id !== selected) return;
    event.preventDefault(); event.stopPropagation();
    if (!busy && !deleting) void deleteArticle(detail);
  }}>
    <div className="flex flex-wrap gap-2 items-center border-b p-3"><Button variant="outline" disabled={busy} onClick={() => void act({ action: "refresh", ...(feedId ? { feedId } : {}) })}>{text("refresh")}</Button><label className="flex gap-2 text-sm"><input type="checkbox" checked={unread} onChange={(event) => { setUnread(event.target.checked); setOffset(0); }} />{text("unread")}</label><label className="flex gap-2 text-sm"><input type="checkbox" checked={excluded} onChange={(event) => { setExcluded(event.target.checked); setOffset(0); }} />{text("excluded")}</label><Button variant="ghost" size="sm" disabled={busy} onClick={() => void act({ action: "read", feedId, read: true })}>{text("markAll")}</Button></div>
    {(error || readError) && <p role="alert" className="p-3 text-sm text-destructive">{error || readError}</p>}
    <div
      ref={columns.containerRef}
      data-rss-columns
      className="flex flex-1 min-h-0 flex-col md:flex-row"
      style={{
        "--rss-feeds-w": `${columns.effectiveWidths.feeds}px`,
        "--rss-articles-w": `${columns.effectiveWidths.articles}px`,
      } as CSSProperties}
    >
      <aside className="@container min-w-0 border-b md:border-b-0 p-2 md:w-(--rss-feeds-w) md:shrink-0 overflow-y-auto overflow-x-hidden overscroll-contain max-h-36 md:max-h-none">
        <button className="block w-full min-w-0 rounded p-2 text-start text-sm leading-snug wrap-break-word hover:bg-accent" onClick={() => selectFeed("")}>{text("allFeeds")}</button>
        {[...new Set(state?.feeds.map((feed) => feed.folder) || [])].sort().map((folder) => <div key={folder}>{folder && <h3 className="text-xs text-muted-foreground p-2 font-semibold wrap-break-word">{folder}</h3>}{state?.feeds.filter((feed) => feed.folder === folder).map((feed) => <button key={feed.id} className={`block w-full min-w-0 rounded p-2 text-start text-sm leading-snug wrap-break-word hover:bg-accent ${feedId === feed.id ? "bg-accent" : ""}`} onClick={() => selectFeed(feed.id)}>{feed.name} <span className="text-xs text-muted-foreground tabular-nums">{feed.unread}</span>{feed.error && <span className="block text-xs text-destructive wrap-break-word">{feed.error}</span>}</button>)}</div>)}
      </aside>
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={text("resizeFeedsColumn")}
        aria-valuemin={RSS_COLUMN_BOUNDS.feeds.min}
        aria-valuemax={columns.maxWidths.feeds}
        aria-valuenow={columns.effectiveWidths.feeds}
        title={text("resetColumnWidth")}
        data-rss-resizer="feeds"
        onPointerDown={(event) => columns.startResize("feeds", event)}
        onDoubleClick={() => columns.resetColumn("feeds")}
        onKeyDown={(event) => columns.handleResizeKeyDown("feeds", event)}
        className={`hidden md:block relative w-px shrink-0 cursor-col-resize select-none touch-none transition-colors before:content-[''] before:absolute before:inset-y-0 before:-inset-x-1.5 before:z-10 before:cursor-col-resize hover:bg-primary/50 focus-visible:outline-none focus-visible:bg-primary/60 ${columns.activeHandle === "feeds" ? "bg-primary/60" : "bg-border"}`}
      />
      <div className={`@container min-w-0 md:w-(--rss-articles-w) md:shrink-0 overflow-y-auto overflow-x-hidden overscroll-contain ${selected ? "hidden md:block" : "flex-1 md:flex-none"}`}>
        <div data-rss-article-area className="divide-y">{listing.articles.map((article) => <button key={article.id} className={`block w-full min-w-0 p-3 text-start hover:bg-accent ${selected === article.id ? "bg-accent" : ""}`} onClick={() => selectArticle(article)}><p className={`text-sm leading-snug wrap-break-word ${article.read ? "text-muted-foreground" : "font-semibold"}`}>{article.title}</p><p className="text-xs text-muted-foreground mt-1 wrap-break-word">{article.feedName} · {new Date(article.publishedAt || article.firstSeenAt).toLocaleDateString()}</p><p className="text-xs text-muted-foreground mt-2 line-clamp-2 wrap-break-word">{article.text}</p>{article.excludedBy.length > 0 && <p className="text-xs text-amber-600 mt-1 wrap-break-word">{text("excludedBy")}: {article.excludedBy.join(", ")}</p>}</button>)}</div>
        {!listing.total && <p className="p-3 text-sm text-muted-foreground wrap-break-word">{text("noArticles")}</p>}
        <div className="flex flex-wrap gap-2 p-3"><Button size="sm" variant="outline" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 50))}>{text("previous")}</Button><Button size="sm" variant="outline" disabled={offset + 50 >= listing.total} onClick={() => setOffset(offset + 50)}>{text("next")}</Button></div>
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={text("resizeArticlesColumn")}
        aria-valuemin={RSS_COLUMN_BOUNDS.articles.min}
        aria-valuemax={columns.maxWidths.articles}
        aria-valuenow={columns.effectiveWidths.articles}
        title={text("resetColumnWidth")}
        data-rss-resizer="articles"
        onPointerDown={(event) => columns.startResize("articles", event)}
        onDoubleClick={() => columns.resetColumn("articles")}
        onKeyDown={(event) => columns.handleResizeKeyDown("articles", event)}
        className={`hidden md:block relative w-px shrink-0 cursor-col-resize select-none touch-none transition-colors before:content-[''] before:absolute before:inset-y-0 before:-inset-x-1.5 before:z-10 before:cursor-col-resize hover:bg-primary/50 focus-visible:outline-none focus-visible:bg-primary/60 ${columns.activeHandle === "articles" ? "bg-primary/60" : "bg-border"}`}
      />
      <article data-rss-article-area ref={articlePanel} tabIndex={-1} onClick={(event) => {
        if (!(event.target as Element).closest("a, button, input, textarea, select, [contenteditable]")) event.currentTarget.focus({ preventScroll: true });
      }} className={`@container flex-1 min-w-0 overflow-y-auto overflow-x-hidden overscroll-contain p-4 @md:p-6 ${selected ? "block" : "hidden md:block"}`}>
        {selected && <Button size="sm" variant="ghost" className="md:hidden mb-3" onClick={() => setSelected("")}>{text("previous")}</Button>}
        {!selected ? <p className="text-sm text-muted-foreground wrap-break-word">{text("selectArticle")}</p> : !detail ? <p role="status">{text("loading")}</p> : <><h1 className="text-lg @sm:text-xl font-semibold leading-snug mb-2 wrap-break-word">{detail.title}</h1><p className="text-xs text-muted-foreground mb-3 wrap-break-word">{detail.feedName}{detail.authors.length ? ` · ${detail.authors.join(", ")}` : ""}</p><div className="flex flex-wrap gap-2 items-center mb-4"><Button size="sm" variant="outline" disabled={busy} onClick={async () => { await act({ action: "read", id: detail.id, read: !detail.read }); void refresh(); }}>{detail.read ? text("markUnread") : text("markRead")}</Button>{detail.url && <Button size="sm" variant="outline" onClick={() => openInReaderView(detail.url)}><BookOpen className="h-3.5 w-3.5 me-1.5" />Open in Reader</Button>}<Button size="sm" variant="outline" disabled={savingToLibrary} onClick={() => void saveArticleToLibrary(detail)}><Library className="h-3.5 w-3.5 me-1.5" />{savedNotice || "Save to Library"}</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => { setDeleteError(""); setDeleteTarget({ id: detail.id, feedId: detail.feedId, title: detail.title }); }}>{text("deleteArticle")}</Button>{detail.url && <a className="text-sm underline" href={detail.url} referrerPolicy="no-referrer" onClick={(event) => { event.preventDefault(); openWebLink(detail.url!); }}>{text("original")}</a>}</div>{detail.excludedBy.length > 0 && <p className="text-xs text-amber-600 mb-4 wrap-break-word">{text("excludedBy")}: {detail.excludedBy.join(", ")}</p>}<p className="text-xs text-muted-foreground mb-4 wrap-break-word">{text("privacy")}</p>{detail.html ? <SafeHtml html={detail.html} profile="rss" className="prose prose-sm dark:prose-invert max-w-none wrap-break-word [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto" onClick={(event) => { const link = (event.target as Element).closest("a"); if (!link) return; event.preventDefault(); openWebLink(link.href); }} /> : <p className="whitespace-pre-wrap wrap-break-word text-sm">{detail.text}</p>}</>}
      </article>
    </div>
    <Dialog open={!!deleteTarget} onOpenChange={(open) => { if (!open && !deleting) setDeleteTarget(null); }}>
      <DialogContent showCloseButton={!deleting}>
        <DialogHeader><DialogTitle>{text("deleteArticle")}</DialogTitle><DialogDescription>{text("deleteArticleConfirm")}</DialogDescription></DialogHeader>
        <p className="text-sm font-medium wrap-break-word">{deleteTarget?.title}</p>
        {deleteError && <p role="alert" className="text-sm text-destructive">{deleteError}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={deleting || busy} onClick={() => setDeleteTarget(null)}>{text("cancel")}</Button>
          <Button type="button" variant="destructive" disabled={deleting || busy} onClick={() => void deleteArticle()}>{deleting ? text("loading") : text("deleteArticle")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div></ContentSheet>;
}
export function RssReader() {
  const text = useRssText();
  const room = useAppStore((store) => store.section.cabinetPath) || ".";
  const rooms = useRoomsStore((store) => store.rooms);
  const load = useRoomsStore((store) => store.load);
  useEffect(() => { void load(); }, [load]);
  return <div className="flex-1 flex flex-col min-h-0 overflow-hidden"><header className="font-ui flex h-10 shrink-0 items-center justify-between gap-2 px-4 text-xs" style={{ paddingInlineStart: "calc(1rem + var(--sidebar-toggle-offset, 0px))" }}><div className="flex items-center gap-2"><Rss className="h-4 w-4" /><h1 className="font-ui text-xs font-semibold">{text("title")}</h1><select aria-label={text("room")} className="font-ui text-xs font-medium bg-transparent max-w-40" value={room} onChange={(event) => useAppStore.getState().setSection({ type: "rss", cabinetPath: event.target.value })}>{rooms.map((entry) => <option key={entry.path} value={entry.path}>{entry.name}</option>)}</select></div><div className="flex items-center gap-2"><Button variant="ghost" size="sm" className="h-7 text-xs font-medium" onClick={() => useAppStore.getState().setSection({ type: "settings", slug: "rss", cabinetPath: room })}>{text("settings")}</Button><NavArrows /></div></header><RoomReader key={room} room={room} /></div>;
}
