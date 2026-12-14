"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, BookOpen, Library, Rss } from "lucide-react";
import { useTheme } from "next-themes";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ContentSheet } from "@/components/layout/content-sheet";
import { NavArrows } from "@/components/layout/nav-arrows";
import { SafeHtml } from "@/components/ui/safe-html";
import { EbookReaderView, type LibraryItemRecord } from "@/vendor/ebook-reader";
import {
  createCabinetAnnotationStore,
  createCabinetProgressStore,
  createCabinetRssDocumentSource,
  createCabinetSettingsStore,
  openMarkdownNotesInCabinet,
} from "@/lib/library/cabinet-reader-adapters";
import { useAppStore } from "@/stores/app-store";
import { useRoomsStore } from "@/stores/rooms-store";
import { rssGet, RssRequestError, useRssState, useRssText } from "./use-rss";
import { isArticleDeleteKey, listingAfterDelete } from "./rss-reader-actions";
import type { RssArticle } from "@/lib/rss/types";

type Article = RssArticle & { excludedBy: string[]; feedName: string };
function RoomReader({ room }: { room: string }) {
  const text = useRssText();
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
  const { resolvedTheme } = useTheme();
  const [deleteTarget, setDeleteTarget] = useState<Pick<Article, "id" | "feedId" | "title"> | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [savingToLibrary, setSavingToLibrary] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");
  const [readerItem, setReaderItem] = useState<LibraryItemRecord | null>(null);
  const readerDocSource = useMemo(
    () => (readerItem ? createCabinetRssDocumentSource(readerItem.title) : null),
    [readerItem]
  );
  const progressStore = useMemo(() => createCabinetProgressStore(), []);
  const annotationStore = useMemo(() => createCabinetAnnotationStore(), []);
  const settingsStore = useMemo(
    () => createCabinetSettingsStore(resolvedTheme === "dark" ? "dark" : "light"),
    [resolvedTheme]
  );
  const saveArticleToLibrary = async (article: Article, openInReader = false) => {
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
      const data = (await res.json()) as { item?: LibraryItemRecord };
      if (data.item) {
        if (openInReader) {
          setReaderItem(data.item);
        } else {
          setSavedNotice("Saved to Library");
          window.setTimeout(() => setSavedNotice(""), 2400);
        }
      }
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
  if (readerItem && readerDocSource) {
    return (
      <ContentSheet className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="flex items-center gap-2 border-b bg-muted/30 px-3 py-1.5 text-xs">
          <button
            type="button"
            onClick={() => setReaderItem(null)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to Feeds</span>
          </button>
          <span className="truncate font-medium text-foreground">{readerItem.title}</span>
        </div>
        <EbookReaderView
          documentId={readerItem.id}
          documentSource={readerDocSource}
          progressStore={progressStore}
          annotationStore={annotationStore}
          settingsStore={settingsStore}
          hostActions={{
            onExportNotes: async (docId) => {
              const res = await fetch(
                `/api/library/items/${encodeURIComponent(docId)}/export-notes`,
                { method: "POST" }
              );
              if (!res.ok) return null;
              const data = (await res.json()) as { notesPath?: string | null };
              return data.notesPath ?? null;
            },
            onOpenNotesFile: (notesPath) => {
              void openMarkdownNotesInCabinet(notesPath);
            },
            onSaveWord: async (ctx) => {
              await fetch("/api/library/vocabulary", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  itemId: ctx.documentId,
                  roomPath: room,
                  word: ctx.word,
                  contextQuote: ctx.contextQuote ?? null,
                  cfi: ctx.cfi ?? null,
                }),
              });
            },
            onAskAgent: (ctx) => {
              window.dispatchEvent(
                new CustomEvent("cabinet:open-editor-chat", {
                  detail: {
                    pagePath: readerItem.notesMdPath || "",
                    initialPrompt: ctx.selection
                      ? `Explain and connect this passage from "${readerItem.title}":\n\n> ${ctx.selection}`
                      : `Let's discuss the RSS article "${readerItem.title}".`,
                  },
                })
              );
            },
          }}
          className="flex-1"
        />
      </ContentSheet>
    );
  }
  return <ContentSheet className="flex-1 min-h-0 overflow-hidden"><div className="h-full flex flex-col" onKeyDown={(event) => {
    if (!isArticleDeleteKey(event.nativeEvent) || !event.currentTarget.contains(event.target as Node) ||
      deleteTarget || document.querySelector("[role='dialog'], [role='alertdialog']") ||
      !detail || detail.id !== selected) return;
    event.preventDefault(); event.stopPropagation();
    if (!busy && !deleting) void deleteArticle(detail);
  }}>
    <div className="flex flex-wrap gap-2 items-center border-b p-3"><Button variant="outline" disabled={busy} onClick={() => void act({ action: "refresh", ...(feedId ? { feedId } : {}) })}>{text("refresh")}</Button><label className="flex gap-2 text-sm"><input type="checkbox" checked={unread} onChange={(event) => { setUnread(event.target.checked); setOffset(0); }} />{text("unread")}</label><label className="flex gap-2 text-sm"><input type="checkbox" checked={excluded} onChange={(event) => { setExcluded(event.target.checked); setOffset(0); }} />{text("excluded")}</label><Button variant="ghost" size="sm" disabled={busy} onClick={() => void act({ action: "read", feedId, read: true })}>{text("markAll")}</Button></div>
    {(error || readError) && <p role="alert" className="p-3 text-sm text-destructive">{error || readError}</p>}
    <div className="flex flex-1 min-h-0 flex-col md:flex-row">
      <aside className="border-b md:border-b-0 md:border-e p-2 md:w-44 md:shrink-0 overflow-auto max-h-36 md:max-h-none"><button className="block w-full rounded p-2 text-start text-sm hover:bg-accent" onClick={() => selectFeed("")}>{text("allFeeds")}</button>{[...new Set(state?.feeds.map((feed) => feed.folder) || [])].sort().map((folder) => <div key={folder}>{folder && <h3 className="text-xs text-muted-foreground p-2 font-semibold">{folder}</h3>}{state?.feeds.filter((feed) => feed.folder === folder).map((feed) => <button key={feed.id} className={`block w-full rounded p-2 text-start text-sm hover:bg-accent ${feedId === feed.id ? "bg-accent" : ""}`} onClick={() => selectFeed(feed.id)}>{feed.name} <span className="text-xs text-muted-foreground">{feed.unread}</span>{feed.error && <span className="block text-xs text-destructive">{feed.error}</span>}</button>)}</div>)}</aside>
      <div className={`md:w-72 md:shrink-0 border-e overflow-auto ${selected ? "hidden md:block" : "flex-1 md:flex-none"}`}><div data-rss-article-area className="divide-y">{listing.articles.map((article) => <button key={article.id} className={`block w-full p-3 text-start hover:bg-accent ${selected === article.id ? "bg-accent" : ""}`} onClick={() => selectArticle(article)}><p className={`text-sm ${article.read ? "text-muted-foreground" : "font-semibold"}`}>{article.title}</p><p className="text-xs text-muted-foreground mt-1">{article.feedName} · {new Date(article.publishedAt || article.firstSeenAt).toLocaleDateString()}</p><p className="text-xs text-muted-foreground mt-2 line-clamp-2">{article.text}</p>{article.excludedBy.length > 0 && <p className="text-xs text-amber-600 mt-1">{text("excludedBy")}: {article.excludedBy.join(", ")}</p>}</button>)}</div>{!listing.total && <p className="p-3 text-sm text-muted-foreground">{text("noArticles")}</p>}<div className="flex gap-2 p-3"><Button size="sm" variant="outline" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 50))}>{text("previous")}</Button><Button size="sm" variant="outline" disabled={offset + 50 >= listing.total} onClick={() => setOffset(offset + 50)}>{text("next")}</Button></div></div>
      <article data-rss-article-area ref={articlePanel} tabIndex={-1} onClick={(event) => {
        if (!(event.target as Element).closest("a, button, input, textarea, select, [contenteditable]")) event.currentTarget.focus({ preventScroll: true });
      }} className={`flex-1 min-w-0 overflow-auto p-5 ${selected ? "block" : "hidden md:block"}`}>
        {selected && <Button size="sm" variant="ghost" className="md:hidden mb-3" onClick={() => setSelected("")}>{text("previous")}</Button>}
        {!selected ? <p className="text-sm text-muted-foreground">{text("selectArticle")}</p> : !detail ? <p role="status">{text("loading")}</p> : <><h1 className="text-xl font-semibold mb-2">{detail.title}</h1><p className="text-xs text-muted-foreground mb-3">{detail.feedName}{detail.authors.length ? ` · ${detail.authors.join(", ")}` : ""}</p><div className="flex flex-wrap gap-2 items-center mb-4"><Button size="sm" variant="outline" disabled={busy} onClick={async () => { await act({ action: "read", id: detail.id, read: !detail.read }); void refresh(); }}>{detail.read ? text("markUnread") : text("markRead")}</Button><Button size="sm" variant="outline" disabled={savingToLibrary} onClick={() => void saveArticleToLibrary(detail, true)}><BookOpen className="h-3.5 w-3.5 me-1.5" />Open in Reader</Button><Button size="sm" variant="outline" disabled={savingToLibrary} onClick={() => void saveArticleToLibrary(detail, false)}><Library className="h-3.5 w-3.5 me-1.5" />{savedNotice || "Save to Library"}</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => { setDeleteError(""); setDeleteTarget({ id: detail.id, feedId: detail.feedId, title: detail.title }); }}>{text("deleteArticle")}</Button>{detail.url && <a className="text-sm underline" href={detail.url} referrerPolicy="no-referrer" onClick={(event) => { event.preventDefault(); openWebLink(detail.url!); }}>{text("original")}</a>}</div>{detail.excludedBy.length > 0 && <p className="text-xs text-amber-600 mb-4">{text("excludedBy")}: {detail.excludedBy.join(", ")}</p>}<p className="text-xs text-muted-foreground mb-4">{text("privacy")}</p>{detail.html ? <SafeHtml html={detail.html} profile="rss" className="prose prose-sm dark:prose-invert max-w-none" onClick={(event) => { const link = (event.target as Element).closest("a"); if (!link) return; event.preventDefault(); openWebLink(link.href); }} /> : <p className="whitespace-pre-wrap text-sm">{detail.text}</p>}</>}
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
