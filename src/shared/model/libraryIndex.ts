import { readStorage, STORAGE_KEYS } from "../storage/storage";

/* 跨站点片库索引：只保留卡片渲染所需的标题/封面快照（不含播放直链、简介、账号互动态）。
 * 收藏/历史本体仍按 sourceId 存在 source_library 桶里；本索引只解决「全部站点」视图
 * 在没有切换到该站点时拿不到标题与封面的问题，以及点开条目时提供兜底标题。 */

export type LibraryMetaKind = "video" | "post";

export type LibraryMetaEntry = {
  id: number;
  kind: LibraryMetaKind;
  title: string;
  cover?: string;
  coverFallbacks?: string[];
  epCount?: number;
  updatedAt: number;
};

export type LibraryMetaInput = {
  id: number;
  kind?: LibraryMetaKind;
  title?: string | null;
  cover?: string | null;
  coverFallbacks?: readonly string[] | null;
  epCount?: number | null;
};

type SourceEntry = {
  name?: string;
  updatedAt: number;
  items: Record<number, LibraryMetaEntry>;
};

type Store = { version: 1; sources: Record<string, SourceEntry> };

const MAX_SOURCES = 16;
const MAX_ITEMS_PER_SOURCE = 500;
const WRITE_DEBOUNCE_MS = 1200;
const MAX_TITLE = 300;
const MAX_COVER = 1024;
const MAX_COVER_FALLBACKS = 3;

let cache: Store | null = null;
let revision = 0;
let flushTimer: number | undefined;
let listenersBound = false;
const listeners = new Set<() => void>();

function positiveId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function coverList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const url = text(item, MAX_COVER);
    if (!url) continue;
    if (out.includes(url)) continue;
    out.push(url);
    if (out.length >= MAX_COVER_FALLBACKS) break;
  }
  return out.length ? out : undefined;
}

function sanitizeEntry(id: number, raw: unknown): LibraryMetaEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const title = text(row.t, MAX_TITLE);
  if (!title) return null;
  const updatedAt = typeof row.u === "number" && Number.isFinite(row.u) ? row.u : 0;
  return {
    id,
    kind: row.k === "post" ? "post" : "video",
    title,
    cover: text(row.c, MAX_COVER),
    coverFallbacks: coverList(row.cf),
    epCount: typeof row.n === "number" && Number.isFinite(row.n) && row.n > 0 ? Math.floor(row.n) : undefined,
    updatedAt,
  };
}

function load(): Store {
  if (cache) return cache;
  cache = { version: 1, sources: {} };
  try {
    const raw = readStorage(STORAGE_KEYS.libraryIndex);
    if (!raw) return cache;
    const parsed = JSON.parse(raw) as { version?: unknown; sources?: unknown } | null;
    if (!parsed || parsed.version !== 1 || !parsed.sources || typeof parsed.sources !== "object") return cache;
    for (const [sourceId, value] of Object.entries(parsed.sources as Record<string, unknown>)) {
      if (!sourceId || !value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      const items: Record<number, LibraryMetaEntry> = {};
      const rawItems = entry.items && typeof entry.items === "object" ? entry.items as Record<string, unknown> : {};
      for (const [key, item] of Object.entries(rawItems)) {
        const id = positiveId(Number(key));
        if (id === null) continue;
        const sanitized = sanitizeEntry(id, item);
        if (sanitized) items[id] = sanitized;
      }
      cache.sources[sourceId] = {
        name: text(entry.name, 80),
        updatedAt: typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        items,
      };
    }
  } catch { /* 索引损坏按空处理，下次写入自然覆盖 */ }
  return cache;
}

function serialize(store: Store): string {
  const sources: Record<string, unknown> = {};
  const entries = Object.entries(store.sources)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_SOURCES);
  for (const [sourceId, entry] of entries) {
    const items: Record<string, unknown> = {};
    const rows = Object.values(entry.items)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_ITEMS_PER_SOURCE);
    for (const row of rows) {
      if (!row.title) continue;
      items[String(row.id)] = {
        k: row.kind,
        t: row.title.slice(0, MAX_TITLE),
        ...(row.cover ? { c: row.cover.slice(0, MAX_COVER) } : {}),
        ...(row.coverFallbacks?.length ? { cf: row.coverFallbacks.slice(0, MAX_COVER_FALLBACKS) } : {}),
        ...(row.epCount ? { n: row.epCount } : {}),
        u: Math.round(row.updatedAt),
      };
    }
    sources[sourceId] = {
      ...(entry.name ? { name: entry.name } : {}),
      updatedAt: Math.round(entry.updatedAt),
      items,
    };
  }
  return JSON.stringify({ version: 1, sources });
}

function persist(): void {
  if (!cache) return;
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEYS.libraryIndex, serialize(cache));
  } catch { /* 配额不足时保留内存态，下次写入再试 */ }
}

function schedulePersist(): void {
  if (typeof window === "undefined") {
    persist();
    return;
  }
  if (flushTimer !== undefined) window.clearTimeout(flushTimer);
  flushTimer = window.setTimeout(() => {
    flushTimer = undefined;
    persist();
  }, WRITE_DEBOUNCE_MS);
}

function bindFlushListeners(): void {
  if (listenersBound || typeof window === "undefined") return;
  listenersBound = true;
  window.addEventListener("pagehide", () => {
    if (flushTimer !== undefined) {
      window.clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    persist();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return;
    if (flushTimer !== undefined) {
      window.clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    persist();
  });
}

function notify(): void {
  revision += 1;
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* 单个订阅异常不影响其它订阅 */ }
  }
}

/** 立即落盘挂起的索引写入（如离开「我的」页或应用退到后台）。 */
export function flushLibraryIndex(): void {
  if (flushTimer === undefined) return;
  if (typeof window !== "undefined") window.clearTimeout(flushTimer);
  flushTimer = undefined;
  persist();
}

/** 记录一批来自当前站点的作品快照；缺标题的条目直接跳过，避免产生不可读的行。 */
export function recordLibraryMeta(
  sourceId: string | null | undefined,
  sourceName: string | null | undefined,
  entries: readonly LibraryMetaInput[],
): void {
  const id = typeof sourceId === "string" ? sourceId.trim() : "";
  if (!id || !entries.length) return;
  const store = load();
  const now = Date.now();
  const name = text(sourceName, 80);
  let entry = store.sources[id];
  if (!entry) {
    entry = { items: {}, updatedAt: now };
    store.sources[id] = entry;
  }
  if (name) entry.name = name;
  let changed = false;
  for (const input of entries) {
    const videoId = positiveId(input.id);
    const title = text(input.title, MAX_TITLE);
    if (videoId === null || !title) continue;
    const cover = text(input.cover, MAX_COVER);
    const coverFallbacks = coverList(input.coverFallbacks ?? undefined);
    const epCount = typeof input.epCount === "number" && Number.isFinite(input.epCount) && input.epCount > 0
      ? Math.floor(input.epCount)
      : undefined;
    const previous = entry.items[videoId];
    const next: LibraryMetaEntry = {
      id: videoId,
      kind: input.kind === "post" ? "post" : "video",
      title,
      cover,
      coverFallbacks,
      epCount,
      updatedAt: now,
    };
    if (
      previous
      && previous.title === next.title
      && previous.cover === next.cover
      && previous.epCount === next.epCount
      && previous.kind === next.kind
      && (previous.coverFallbacks ?? []).join("\n") === (coverFallbacks ?? []).join("\n")
    ) {
      continue;
    }
    entry.items[videoId] = next;
    changed = true;
  }
  if (!changed) return;
  entry.updatedAt = now;
  bindFlushListeners();
  schedulePersist();
  notify();
}

export function readLibraryMeta(sourceId: string | null | undefined, videoId: number): LibraryMetaEntry | undefined {
  const id = typeof sourceId === "string" ? sourceId.trim() : "";
  if (!id) return undefined;
  return load().sources[id]?.items[videoId];
}

export function readSourceLibraryMeta(sourceId: string | null | undefined): Record<number, LibraryMetaEntry> {
  const id = typeof sourceId === "string" ? sourceId.trim() : "";
  if (!id) return {};
  return load().sources[id]?.items ?? {};
}

export function readLibrarySourceName(sourceId: string | null | undefined): string | undefined {
  const id = typeof sourceId === "string" ? sourceId.trim() : "";
  if (!id) return undefined;
  return load().sources[id]?.name;
}

export function libraryIndexRevision(): number {
  return revision;
}

export function subscribeLibraryIndex(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}