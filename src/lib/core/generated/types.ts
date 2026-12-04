/* eslint-disable */
// AUTO-GENERATED from openapi/cabinet-core.openapi.json by scripts/generate-core-openapi.mjs.
// Do not edit manually; run `npm run core:openapi` after changing Rust core API schemas.

export interface AgentHit {
  department?: string | null;
  id: string;
  kind: string;
  matches: SearchMatch[];
  provider?: string | null;
  role?: string | null;
  slug: string;
  tags?: string[] | null;
  title: string;
}

export interface ApiErrorBody {
  code: string;
  error: string;
}

export interface DirectoryEntry {
  isDir: boolean;
  modified?: string | null;
  name: string;
  path: string;
  size: number;
}

export interface DirectoryListing {
  entries: DirectoryEntry[];
  path: string;
}

export interface FrontmatterData {
  department?: string | null;
  displayName?: string | null;
  icon?: string | null;
  modified?: string | null;
  provider?: string | null;
  public?: boolean | null;
  role?: string | null;
  slug?: string | null;
  tags?: string[];
  title?: string | null;
}

export interface HealthResponse {
  indexReady: boolean;
  indexedPages: number;
  status: string;
  version: string;
  watcher: WatcherStatus;
}

export interface PageDocument {
  content: string;
  frontmatter: FrontmatterData;
  modified?: string | null;
  path: string;
  raw: string;
  size: number;
}

export interface PageHit {
  icon?: string | null;
  id: string;
  kind: string;
  matchCount: number;
  matchedFields: string[];
  matches: SearchMatch[];
  modified?: string | null;
  path: string;
  tags: string[];
  title: string;
}

export interface ReindexStats {
  indexedPages: number;
  removedPages: number;
  tookMs: number;
  updatedPages: number;
}

export interface SearchMatch {
  column: number;
  context: string;
  length: number;
  line: number;
}

export interface SearchResponse {
  agents: AgentHit[];
  indexReady: boolean;
  pages: PageHit[];
  query: string;
  scope: SearchScope;
  tasks: TaskHit[];
  tookMs: number;
}

export type SearchScope = "all" | "pages" | "agents" | "tasks";

export interface TaskHit {
  agent?: string | null;
  createdAt?: string | null;
  id: string;
  kind: string;
  matches: SearchMatch[];
  status?: string | null;
  title: string;
  trigger?: string | null;
}

export interface WatcherStatus {
  active: boolean;
  backend: string;
  eventsProcessed: number;
}

export interface WritePageRequest {
  content: string;
  path: string;
}

export interface WritePageResponse {
  bytesWritten: number;
  ok: boolean;
  path: string;
}

export type CoreApiPath = "/health" | "/v1/files/list" | "/v1/files/page" | "/v1/search" | "/v1/search/reindex";
