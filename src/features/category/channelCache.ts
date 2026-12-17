import type { Paged, VideoCard } from "../../shared/api/types";

export type ChannelPageSnapshot = {
  pageItems: VideoCard[][];
  page: number;
  pages: number;
  loadedAt: number;
};

const FRESH_MS = 60_000;
const MAX_ENTRIES = 16;

function createScope(key: string) {
  return {
    key,
    entries: new Map<string, ChannelPageSnapshot>(),
    inflight: new Map<string, Promise<Paged<VideoCard>>>(),
  };
}

let cache = createScope("");

if (typeof window !== "undefined") {
  window.addEventListener("hg:proxy-changed", () => {
    cache = createScope("");
  });
}

/** Keep channel page snapshots bound to the active source revision, account, and line. */
export function ensureChannelCacheScope(scope: string): void {
  if (cache.key !== scope) {
    cache = createScope(scope);
  }
}

export function getFreshChannelSnapshot(scope: string, boardKey: string): ChannelPageSnapshot | null {
  if (cache.key !== scope) return null;
  const entry = cache.entries.get(boardKey);
  if (!entry || Date.now() - entry.loadedAt >= FRESH_MS) return null;
  cache.entries.delete(boardKey);
  cache.entries.set(boardKey, entry);
  return entry;
}

export function writeChannelSnapshot(
  scope: string,
  boardKey: string,
  snapshot: Omit<ChannelPageSnapshot, "loadedAt">,
): void {
  if (cache.key !== scope) return;
  cache.entries.delete(boardKey);
  cache.entries.set(boardKey, { ...snapshot, loadedAt: Date.now() });
  while (cache.entries.size > MAX_ENTRIES) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
}

/** Coalesce overlapping page-1 reads for the same channel tab within the active scope. */
export function fetchChannelFirstPage(
  scope: string,
  boardKey: string,
  force: boolean,
  fetcher: () => Promise<Paged<VideoCard>>,
): Promise<Paged<VideoCard>> {
  ensureChannelCacheScope(scope);
  const current = cache;
  if (!force) {
    const existing = current.inflight.get(boardKey);
    if (existing) return existing;
  }
  const promise = fetcher().finally(() => {
    if (current.inflight.get(boardKey) === promise) {
      current.inflight.delete(boardKey);
    }
  });
  current.inflight.set(boardKey, promise);
  return promise;
}
