import { readStorage, STORAGE_KEYS } from "../storage/storage";
import { listFavoriteSnapshotBuckets } from "./favoriteDetailCache";
import { readLibrarySourceName, readSourceLibraryMeta, type LibraryMetaEntry } from "./libraryIndex";
import type { WatchProgress } from "./store";

/** 「全部站点」列表点开条目时派发；App 负责激活目标站点并导航。 */
export const OPEN_LIBRARY_ITEM_EVENT = "hg:open-library-item";

export type OpenLibraryItemDetail = {
  sourceId: string;
  kind: "video" | "post";
  id: number;
  title?: string;
  ep?: number;
  positionSecs?: number;
};

/* 「全部站点」片库聚合：把 source_library 里每个站点的收藏/历史合到一起，
 * 并用详情快照与片库索引补齐标题/封面。只读，不修改任何站点的数据。 */

export type LibraryRow = {
  key: string;
  sourceId: string;
  sourceName: string;
  kind: "video" | "post";
  id: number;
  title: string;
  cover: string;
  coverFallbacks?: string[];
  epCount?: number;
  progress?: WatchProgress;
  updatedAt: number;
};

export type LibrarySourceSummary = {
  id: string;
  name: string;
  favoriteCount: number;
  historyCount: number;
};

export type AggregatedLibrary = {
  sources: LibrarySourceSummary[];
  favoriteVideos: LibraryRow[];
  favoritePosts: LibraryRow[];
  history: LibraryRow[];
};

type SourceBucket = {
  favs: number[];
  postFavs: number[];
  history: WatchProgress[];
};

type Meta = { title: string; cover: string; coverFallbacks?: string[]; epCount?: number; updatedAt: number };

const MAX_ROWS = 4000;

function positiveIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of value) {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item <= 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_ROWS) break;
  }
  return out;
}

function historyRows(value: unknown): WatchProgress[] {
  if (!Array.isArray(value)) return [];
  const out: WatchProgress[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "number" && Number.isSafeInteger(row.id) && row.id > 0 ? row.id : 0;
    if (!id) continue;
    out.push({
      id,
      ep: typeof row.ep === "number" && Number.isFinite(row.ep) && row.ep > 0 ? Math.floor(row.ep) : 1,
      t: typeof row.t === "number" && Number.isFinite(row.t) && row.t >= 0 ? row.t : 0,
      dur: typeof row.dur === "number" && Number.isFinite(row.dur) && row.dur >= 0 ? row.dur : 0,
      at: typeof row.at === "number" && Number.isFinite(row.at) && row.at >= 0 ? row.at : 0,
    });
    if (out.length >= MAX_ROWS) break;
  }
  return out;
}

function readBuckets(): Record<string, SourceBucket> {
  const out: Record<string, SourceBucket> = {};
  let parsed: { version?: unknown; buckets?: unknown } | null = null;
  try {
    const raw = readStorage(STORAGE_KEYS.sourceLibrary);
    parsed = raw ? JSON.parse(raw) as { version?: unknown; buckets?: unknown } : null;
  } catch { return out; }
  if (!parsed || parsed.version !== 1 || !parsed.buckets || typeof parsed.buckets !== "object") return out;
  for (const [sourceId, value] of Object.entries(parsed.buckets as Record<string, unknown>)) {
    const id = sourceId.trim();
    if (!id || !value || typeof value !== "object") continue;
    const bucket = value as Record<string, unknown>;
    out[id] = {
      favs: positiveIds(bucket.favs),
      postFavs: positiveIds(bucket.postFavs),
      history: historyRows(bucket.history),
    };
  }
  return out;
}

function mergeProgress(rows: WatchProgress[]): Map<number, WatchProgress> {
  const map = new Map<number, WatchProgress>();
  for (const row of rows) {
    const existing = map.get(row.id);
    if (!existing || row.at > existing.at) map.set(row.id, row);
  }
  return map;
}

function metaFromIndex(entry: LibraryMetaEntry | undefined): Meta | undefined {
  if (!entry) return undefined;
  return {
    title: entry.title,
    cover: entry.cover ?? "",
    coverFallbacks: entry.coverFallbacks,
    epCount: entry.epCount,
    updatedAt: entry.updatedAt,
  };
}

/** 只统计数量，不构建行（供「我的」页头部卡片按范围显示总数）。 */
export function countAggregatedLibrary(input: {
  activeSourceId: string | null;
  activeFavs: readonly number[];
  activePostFavs: readonly number[];
  activeHistory: readonly WatchProgress[];
}): { sources: number; favorites: number; history: number } {
  const buckets = readBuckets();
  const activeId = input.activeSourceId?.trim() || "";
  if (activeId) {
    buckets[activeId] = {
      favs: positiveIds([...input.activeFavs]),
      postFavs: positiveIds([...input.activePostFavs]),
      history: historyRows([...input.activeHistory]),
    };
  }
  let favorites = 0;
  let history = 0;
  let sources = 0;
  for (const bucket of Object.values(buckets)) {
    favorites += bucket.favs.length + bucket.postFavs.length;
    history += bucket.history.length;
    if (bucket.favs.length || bucket.postFavs.length || bucket.history.length) sources += 1;
  }
  return { sources, favorites, history };
}

export function buildAggregatedLibrary(input: {
  activeSourceId: string | null;
  activeSourceName?: string | null;
  activeFavs: readonly number[];
  activePostFavs: readonly number[];
  activeHistory: readonly WatchProgress[];
  sourceNames?: ReadonlyMap<string, string>;
}): AggregatedLibrary {
  const buckets = readBuckets();
  const activeId = input.activeSourceId?.trim() || "";
  if (activeId) {
    buckets[activeId] = {
      favs: positiveIds([...input.activeFavs]),
      postFavs: positiveIds([...input.activePostFavs]),
      history: historyRows(input.activeHistory),
    };
  }

  /* 详情快照按站点归档；访客桶优先，账号桶只补缺。 */
  const snapshotVideos = new Map<string, Map<number, { title: string; cover: string; coverFallbacks?: string[] }>>();
  const snapshotPosts = new Map<string, Map<number, { title: string; cover: string; coverFallbacks?: string[] }>>();
  for (const bucket of listFavoriteSnapshotBuckets()) {
    const videos = snapshotVideos.get(bucket.sourceId) ?? new Map();
    const posts = snapshotPosts.get(bucket.sourceId) ?? new Map();
    for (const [id, detail] of Object.entries(bucket.videos)) {
      const numeric = Number(id);
      if (!Number.isSafeInteger(numeric) || numeric <= 0) continue;
      if (!videos.has(numeric) || bucket.accountKey === "guest") {
        videos.set(numeric, {
          title: detail.title ?? "",
          cover: detail.cover ?? "",
          coverFallbacks: detail.cover_fallbacks,
        });
      }
    }
    for (const [id, post] of Object.entries(bucket.posts)) {
      const numeric = Number(id);
      if (!Number.isSafeInteger(numeric) || numeric <= 0) continue;
      if (!posts.has(numeric) || bucket.accountKey === "guest") {
        posts.set(numeric, {
          title: post.title ?? "",
          cover: post.cover ?? "",
          coverFallbacks: post.cover_fallbacks,
        });
      }
    }
    snapshotVideos.set(bucket.sourceId, videos);
    snapshotPosts.set(bucket.sourceId, posts);
  }

  const nameOf = (sourceId: string): string => {
    const live = input.sourceNames?.get(sourceId)?.trim();
    if (live) return live;
    if (sourceId === activeId && input.activeSourceName?.trim()) return input.activeSourceName.trim();
    const indexed = readLibrarySourceName(sourceId)?.trim();
    if (indexed) return indexed;
    return sourceId;
  };

  const favoriteVideos: LibraryRow[] = [];
  const favoritePosts: LibraryRow[] = [];
  const history: LibraryRow[] = [];
  const summaries: LibrarySourceSummary[] = [];

  for (const [sourceId, bucket] of Object.entries(buckets)) {
    const indexMeta = readSourceLibraryMeta(sourceId);
    const videoFallback = snapshotVideos.get(sourceId);
    const postFallback = snapshotPosts.get(sourceId);
    const progress = mergeProgress(bucket.history);
    const sourceName = nameOf(sourceId);

    const buildRow = (id: number, kind: "video" | "post"): LibraryRow => {
      const index = metaFromIndex(indexMeta[id]);
      const snapshot = (kind === "post" ? postFallback : videoFallback)?.get(id);
      /* 索引里的封面可能带时效签名，优先用较新的详情快照封面。 */
      const cover = snapshot?.cover || index?.cover || "";
      const rowProgress = kind === "video" ? progress.get(id) : undefined;
      const row: LibraryRow = {
        key: `${encodeURIComponent(sourceId)}:${kind}:${id}`,
        sourceId,
        sourceName,
        kind,
        id,
        title: snapshot?.title || index?.title || "",
        cover,
        coverFallbacks: snapshot?.coverFallbacks ?? index?.coverFallbacks,
        epCount: index?.epCount,
        progress: rowProgress,
        updatedAt: Math.max(rowProgress?.at ?? 0, index?.updatedAt ?? 0),
      };
      return row;
    };

    for (const id of bucket.favs) favoriteVideos.push(buildRow(id, "video"));
    for (const id of bucket.postFavs) favoritePosts.push(buildRow(id, "post"));

    const seenHistory = new Set<number>();
    const sortedHistory = [...bucket.history].sort((a, b) => b.at - a.at);
    for (const row of sortedHistory) {
      if (seenHistory.has(row.id)) continue;
      seenHistory.add(row.id);
      const libraryRow = buildRow(row.id, "video");
      history.push({ ...libraryRow, progress: row, updatedAt: row.at });
    }

    const favoriteCount = bucket.favs.length + bucket.postFavs.length;
    if (favoriteCount || sortedHistory.length) {
      summaries.push({ id: sourceId, name: sourceName, favoriteCount, historyCount: sortedHistory.length });
    }
  }

  const sortByUpdated = (rows: LibraryRow[]) => rows.sort((a, b) => b.updatedAt - a.updatedAt);
  sortByUpdated(favoriteVideos);
  sortByUpdated(favoritePosts);
  sortByUpdated(history);
  summaries.sort((a, b) => (b.favoriteCount + b.historyCount) - (a.favoriteCount + a.historyCount));

  return { sources: summaries, favoriteVideos, favoritePosts, history };
}