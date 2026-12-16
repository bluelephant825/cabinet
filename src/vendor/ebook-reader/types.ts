export type HighlightColor = "yellow" | "green" | "blue" | "red" | "orange" | "purple";
export type ReaderTheme = "light" | "sepia" | "dark";
export type ReadingFlow = "paged" | "scroll";
export type PageLayout = "single" | "double";
export type FontFamilyOption = "original" | "serif" | "sans" | "mono";

export interface TocItem {
  label: string;
  href: string;
  subitems?: TocItem[];
}

export interface EpubPrefetchPayload {
  container?: string;
  opf_path?: string;
  opf?: string;
  nav_path?: string;
  nav?: string;
  ncx_path?: string;
  ncx?: string;
  encryption?: string;
  sizes: Record<string, number>;
  sections?: Record<string, string>;
  toc?: TocItem[];
}

export interface ReadingDocument {
  id: string;
  format: "epub" | "article";
  title: string;
  author?: string;
  virtualPath?: string;
  prefetch?: EpubPrefetchPayload;
  readEntry?: (entryPath: string) => Promise<Uint8Array | null>;
  loadBlob?: () => Promise<Blob>;
}

export interface ReadingProgress {
  itemId?: string;
  cfi: string | null;
  fraction: number;
  chapterHref?: string | null;
  chapterTitle?: string | null;
  currentPage?: number | null;
  totalPages?: number | null;
  updatedAt?: string;
}

export interface ReadingAnnotation {
  id: string;
  itemId: string;
  itemTitle?: string | null;
  itemAuthor?: string | null;
  itemVirtualPath?: string | null;
  itemKind?: string | null;
  kind: "highlight" | "note" | "bookmark";
  cfi: string;
  chapterHref?: string | null;
  chapterTitle?: string | null;
  quote: string;
  note?: string | null;
  color?: HighlightColor | string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReaderAppearanceSettings {
  theme: ReaderTheme;
  fontFamily: FontFamilyOption;
  fontSize: number;
  lineHeight: number;
  flow: ReadingFlow;
  layout: PageLayout;
  textAlign: "left" | "justify";
}

export const DEFAULT_READER_APPEARANCE: ReaderAppearanceSettings = {
  theme: "light",
  fontFamily: "serif",
  fontSize: 18,
  lineHeight: 1.65,
  flow: "paged",
  layout: "single",
  textAlign: "left",
};

export interface BookSearchMatch {
  cfi?: string;
  href?: string;
  spineIndex?: number;
  excerpt: {
    pre?: string;
    match?: string;
    post?: string;
  };
  chapterTitle?: string;
}

export interface ReadingDocumentSource {
  open(documentId: string): Promise<ReadingDocument>;
  search?(
    documentId: string,
    query: string,
    opts?: { matchCase?: boolean; wholeWord?: boolean; limit?: number }
  ): Promise<BookSearchMatch[]>;
}

export interface ReadingProgressStore {
  load(documentId: string): Promise<ReadingProgress | null>;
  save(documentId: string, progress: ReadingProgress): Promise<void>;
  loadLocations?(documentId: string): Promise<Uint8Array | null>;
  saveLocations?(documentId: string, data: Uint8Array): Promise<void>;
}

export interface ReadingAnnotationStore {
  list(documentId: string): Promise<ReadingAnnotation[]>;
  save(
    documentId: string,
    annotation: Omit<ReadingAnnotation, "id" | "itemId" | "createdAt" | "updatedAt"> & {
      id?: string;
    }
  ): Promise<ReadingAnnotation>;
  delete(documentId: string, annotationId: string): Promise<void>;
}

export interface ReaderSettingsStore {
  load(): ReaderAppearanceSettings;
  save(patch: Partial<ReaderAppearanceSettings>): ReaderAppearanceSettings;
}

export interface DictionaryDefinition {
  definition: string;
  example?: string;
}

export interface DictionaryMeaning {
  partOfSpeech: string;
  definitions: DictionaryDefinition[];
}

export interface DictionaryLookupResult {
  word: string;
  phonetic?: string;
  audioUrl?: string;
  meanings: DictionaryMeaning[];
  source: "cache" | "online";
}

export interface FootnotePeekData {
  label: string;
  text: string;
  href: string;
  anchorRect: {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

export interface OpdsCatalogRecord {
  id: string;
  name: string;
  url: string;
  description?: string | null;
  kind: string;
  createdAt: string;
}

export interface OpdsEntryRecord {
  id: string;
  title: string;
  author: string;
  summary?: string | null;
  coverUrl?: string | null;
  epubUrl?: string | null;
  navigationUrl?: string | null;
  published?: string | null;
  language?: string | null;
  categories: string[];
}

export interface OpdsFeedRecord {
  title: string;
  feedUrl: string;
  nextUrl?: string | null;
  searchUrl?: string | null;
  entries: OpdsEntryRecord[];
}

export interface ReaderHostActions {
  onAskAgent?: (ctx: {
    documentId: string;
    virtualPath?: string;
    cfi?: string;
    chapterTitle?: string;
    selection?: string;
  }) => void;
  onExportNotes?: (documentId: string) => Promise<string | null>;
  onOpenNotesFile?: (notesPath: string) => void;
  onSaveWord?: (ctx: {
    documentId: string;
    word: string;
    phonetic?: string;
    definition?: string;
    contextQuote?: string;
    cfi?: string;
  }) => Promise<void>;
  onLookupWord?: (word: string) => Promise<DictionaryLookupResult | null>;
  onNativeTtsSpeak?: (text: string, opts?: { rate?: number; voice?: string }) => Promise<boolean>;
  onNativeTtsStop?: () => Promise<void>;
  onOpenExternalUrl?: (url: string) => void;
}

// ── Library & Workbench Storage-Agnostic Contracts ──────────────────────────

export interface LibraryItemRecord {
  id: string;
  kind: "epub" | "pdf" | "rss_article";
  roomPath: string;
  virtualPath: string | null;
  title: string;
  author: string;
  description?: string | null;
  series?: string | null;
  seriesIndex?: number | null;
  coverUrl?: string | null;
  status: "unread" | "reading" | "finished";
  favorite: boolean;
  rating?: number | null;
  tags: string[];
  notesMdPath?: string | null;
  addedAt: string;
  lastOpenedAt?: string | null;
  updatedAt: string;
  progress?: ReadingProgress | null;
  shelfIds: string[];
  annotationCount: number;
}

export interface LibraryShelfRecord {
  id: string;
  roomPath: string;
  name: string;
  sortOrder: number;
  itemIds: string[];
  coverUrls: string[];
  createdAt: string;
  updatedAt: string;
}

export interface VocabularyRecord {
  id: string;
  itemId?: string | null;
  itemTitle?: string | null;
  itemVirtualPath?: string | null;
  roomPath: string;
  word: string;
  phonetic?: string | null;
  definition?: string | null;
  contextQuote?: string | null;
  cfi?: string | null;
  createdAt: string;
}

export interface LibraryDataAdapter {
  listLibrary(opts?: { room?: string; sync?: boolean }): Promise<{
    items: LibraryItemRecord[];
    shelves: LibraryShelfRecord[];
    sync?: { complete: boolean; failedPaths: string[]; itemErrors: { path: string; message: string }[] } | null;
  }>;
  updateItem(
    itemId: string,
    patch: Partial<Pick<LibraryItemRecord, "title" | "author" | "status" | "favorite" | "rating" | "tags">>
  ): Promise<LibraryItemRecord>;
  deleteItem?(itemId: string): Promise<void>;
  resolveItemCover?(itemId: string): Promise<LibraryItemRecord | null>;
  listAnnotations(opts?: { room?: string; kind?: string }): Promise<ReadingAnnotation[]>;
  updateAnnotationNote(annotation: ReadingAnnotation, note: string): Promise<ReadingAnnotation>;
  deleteAnnotation(itemId: string, annotationId: string): Promise<void>;
  createShelf(roomPath: string, name: string): Promise<LibraryShelfRecord>;
  renameShelf(shelfId: string, name: string): Promise<void>;
  deleteShelf(shelfId: string): Promise<void>;
  setShelfMembership(shelfId: string, itemId: string, present: boolean): Promise<void>;
  listVocabulary(room?: string): Promise<VocabularyRecord[]>;
  createVocabulary(entry: {
    itemId?: string | null;
    roomPath: string;
    word: string;
    phonetic?: string | null;
    definition?: string | null;
    contextQuote?: string | null;
    cfi?: string | null;
  }): Promise<VocabularyRecord>;
  deleteVocabulary(id: string): Promise<void>;
  importFiles(files: FileList | File[]): Promise<void>;
  openItem(item: LibraryItemRecord, cfi?: string): void;
  openNotesFile?(notesPath: string): void;
  askAgentAboutAnnotation?(annotation: ReadingAnnotation): void;
  lookupWord?(word: string): Promise<DictionaryLookupResult | null>;
  listOpdsCatalogs?(): Promise<OpdsCatalogRecord[]>;
  addOpdsCatalog?(input: {
    name: string;
    url: string;
    description?: string;
  }): Promise<OpdsCatalogRecord>;
  deleteOpdsCatalog?(id: string): Promise<void>;
  browseOpdsFeed?(url: string): Promise<OpdsFeedRecord>;
  downloadOpdsBook?(input: {
    url: string;
    title: string;
    roomPath?: string;
  }): Promise<LibraryItemRecord>;
}
