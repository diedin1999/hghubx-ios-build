import { useSyncExternalStore } from "react";
import { STORAGE_KEYS } from "../storage/storage";

/** Natural width/height ratio above which a cover inside a portrait frame switches to scaled `contain`. */
export const WIDE_COVER_ASPECT_THRESHOLD = 1.1;

export type CoverAspect = "portrait" | "landscape" | "square";
export type CoverRole = "video" | "post";

const LANDSCAPE_CLASSIFY_MIN = 1.2;
const PORTRAIT_CLASSIFY_MAX = 0.85;
const LANDSCAPE_CONTAIN_MAX = 1.15;
const SQUARE_CONTAIN_MAX = 1.45;
const SQUARE_CONTAIN_MIN = 0.68;
const MIN_VOTE_DIMENSION_PX = 48;
const MAX_SAMPLES_PER_SOURCE = 12;
const MAX_COVER_FIT_CACHE_ENTRIES = 600;
const MAX_PERSISTED_SOURCES = 128;

const wideCoverCache = new Map<string, boolean>();
const coverRatioCache = new Map<string, number>();

type AspectCounts = { portrait: number; square: number; landscape: number };

type PersistedAspectStore = {
  version: 1;
  bySource: Record<string, CoverAspect>;
};

let activeSourceId: string | null = null;
let activeDeclaredAspect: CoverAspect | null = null;
let activeAspect: CoverAspect = "portrait";
let activeHasCachedAspect = false;
let activeSourceEpoch = 0;

let videoVotes: AspectCounts = { portrait: 0, square: 0, landscape: 0 };
let postVotes: AspectCounts = { portrait: 0, square: 0, landscape: 0 };
let videoTotal = 0;
let postTotal = 0;
const votedUrls = new Set<string>();

let persistedCache: Record<string, CoverAspect> | null = null;
let storageReadCorrupted = false;

const aspectListeners = new Set<() => void>();

export function normalizeCoverAspect(raw: unknown): CoverAspect | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "portrait" || v === "landscape" || v === "square") return v;
  return null;
}

export function isWideCoverDimensions(naturalWidth: number, naturalHeight: number): boolean {
  return (
    Number.isFinite(naturalWidth) &&
    Number.isFinite(naturalHeight) &&
    naturalWidth > 0 &&
    naturalHeight > 0 &&
    naturalWidth / naturalHeight > WIDE_COVER_ASPECT_THRESHOLD
  );
}

export function classifyCoverAspect(naturalWidth: number, naturalHeight: number): CoverAspect | null {
  if (
    !Number.isFinite(naturalWidth) ||
    !Number.isFinite(naturalHeight) ||
    naturalWidth < MIN_VOTE_DIMENSION_PX ||
    naturalHeight < MIN_VOTE_DIMENSION_PX
  ) {
    return null;
  }
  const ratio = naturalWidth / naturalHeight;
  if (ratio >= LANDSCAPE_CLASSIFY_MIN) return "landscape";
  if (ratio <= PORTRAIT_CLASSIFY_MAX) return "portrait";
  return "square";
}

export function shouldContainCoverForAspect(ratio: number, frameAspect: CoverAspect): boolean {
  if (!Number.isFinite(ratio) || ratio <= 0) return false;
  if (frameAspect === "landscape") return ratio < LANDSCAPE_CONTAIN_MAX;
  if (frameAspect === "square") return ratio > SQUARE_CONTAIN_MAX || ratio < SQUARE_CONTAIN_MIN;
  return ratio > WIDE_COVER_ASPECT_THRESHOLD;
}

export function tvGridColumnsForAspect(aspect: CoverAspect, wide = false): number {
  if (wide || aspect === "landscape") return 3;
  if (aspect === "square") return 4;
  return 5;
}

function loadPersistedMap(): Record<string, CoverAspect> {
  if (persistedCache !== null) return persistedCache;
  persistedCache = {};
  storageReadCorrupted = false;
  try {
    if (typeof localStorage === "undefined") return persistedCache;
    const raw = localStorage.getItem(STORAGE_KEYS.sourceCoverAspect);
    if (raw === null) return persistedCache;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      storageReadCorrupted = true;
      return persistedCache;
    }
    const mapRaw = (parsed as { bySource?: unknown }).bySource;
    if (!mapRaw || typeof mapRaw !== "object" || Array.isArray(mapRaw)) {
      storageReadCorrupted = true;
      return persistedCache;
    }
    const entries = Object.entries(mapRaw as Record<string, unknown>);
    for (const [key, val] of entries) {
      const id = key.trim();
      const norm = normalizeCoverAspect(val);
      if (id && norm) persistedCache[id] = norm;
    }
  } catch {
    storageReadCorrupted = true;
  }
  return persistedCache;
}

function savePersistedAspect(sourceId: string, aspect: CoverAspect): void {
  const id = sourceId.trim();
  if (!id) return;
  const map = loadPersistedMap();
  if (map[id] === aspect) return;
  delete map[id];
  map[id] = aspect;
  const keys = Object.keys(map);
  if (keys.length > MAX_PERSISTED_SOURCES) {
    const drop = keys.length - MAX_PERSISTED_SOURCES;
    for (let i = 0; i < drop; i += 1) {
      delete map[keys[i]];
    }
  }
  if (storageReadCorrupted) return;
  try {
    if (typeof localStorage === "undefined") return;
    const payload: PersistedAspectStore = { version: 1, bySource: map };
    localStorage.setItem(STORAGE_KEYS.sourceCoverAspect, JSON.stringify(payload));
  } catch {
    /* 隐私模式或配额不足时保留内存态生效 */
  }
}

function syncDocumentCoverAspect(aspect: CoverAspect): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (aspect === "portrait") {
    if (root.dataset.coverAspect !== undefined) {
      delete root.dataset.coverAspect;
    }
  } else if (root.dataset.coverAspect !== aspect) {
    root.dataset.coverAspect = aspect;
  }
}

function emitAspectChange(): void {
  aspectListeners.forEach((listener) => listener());
}

function commitActiveAspect(next: CoverAspect, persist: boolean): void {
  const changed = activeAspect !== next;
  activeAspect = next;
  syncDocumentCoverAspect(next);
  if (persist && activeSourceId) {
    activeHasCachedAspect = true;
    savePersistedAspect(activeSourceId, next);
  }
  if (changed) emitAspectChange();
}

export function setActiveCoverAspectSource(
  sourceId: string | null,
  declaredAspect?: CoverAspect | string | null,
): void {
  const cleanId = sourceId?.trim() || null;
  const normalizedDeclared = normalizeCoverAspect(declaredAspect);
  const sameSource = cleanId === activeSourceId && normalizedDeclared === activeDeclaredAspect;
  if (sameSource) {
    syncDocumentCoverAspect(activeAspect);
    return;
  }

  activeSourceId = cleanId;
  activeDeclaredAspect = normalizedDeclared;
  activeSourceEpoch += 1;
  videoVotes = { portrait: 0, square: 0, landscape: 0 };
  postVotes = { portrait: 0, square: 0, landscape: 0 };
  videoTotal = 0;
  postTotal = 0;
  votedUrls.clear();

  if (normalizedDeclared) {
    activeHasCachedAspect = true;
    commitActiveAspect(normalizedDeclared, false);
    return;
  }

  const cached = cleanId ? loadPersistedMap()[cleanId] ?? null : null;
  activeHasCachedAspect = cached !== null;
  commitActiveAspect(cached ?? "portrait", false);
}

export function getActiveCoverAspect(): CoverAspect {
  return activeAspect;
}

export function getActiveCoverAspectEpoch(): number {
  return activeSourceEpoch;
}

export function subscribeCoverAspect(listener: () => void): () => void {
  aspectListeners.add(listener);
  return () => {
    aspectListeners.delete(listener);
  };
}

const NOOP_COVER_ASPECT_SUBSCRIBE = () => () => {};
const DEFAULT_COVER_ASPECT = (): CoverAspect => "portrait";

export function useCoverAspect(enabled = true): CoverAspect {
  return useSyncExternalStore(
    enabled ? subscribeCoverAspect : NOOP_COVER_ASPECT_SUBSCRIBE,
    enabled ? getActiveCoverAspect : DEFAULT_COVER_ASPECT,
    enabled ? getActiveCoverAspect : DEFAULT_COVER_ASPECT,
  );
}

function evaluateVotes(counts: AspectCounts, total: number): void {
  const ordered: [CoverAspect, number][] = [
    ["landscape", counts.landscape],
    ["portrait", counts.portrait],
    ["square", counts.square],
  ];
  ordered.sort((a, b) => b[1] - a[1]);
  const [winner, top] = ordered[0];
  if (top === 0) return;
  const share = top / total;

  if (!activeHasCachedAspect) {
    if (total >= 2 && top >= 2 && share >= 0.65) {
      commitActiveAspect(winner, true);
    }
    return;
  }

  if (winner !== activeAspect && total >= 4 && share >= 0.75) {
    commitActiveAspect(winner, true);
  }
}

function voteSourceCoverAspect(
  url: string,
  naturalWidth: number,
  naturalHeight: number,
  role: CoverRole,
  expectedEpoch?: number,
): void {
  if (activeDeclaredAspect !== null) return;
  if (expectedEpoch !== undefined && expectedEpoch !== activeSourceEpoch) return;
  if (!url || votedUrls.has(url)) return;
  if (role === "post" && videoTotal > 0) return;
  if (role === "video" && videoTotal >= MAX_SAMPLES_PER_SOURCE) return;
  if (role === "post" && postTotal >= MAX_SAMPLES_PER_SOURCE) return;

  const bucket = classifyCoverAspect(naturalWidth, naturalHeight);
  if (!bucket) return;

  votedUrls.add(url);
  if (role === "video") {
    videoVotes[bucket] += 1;
    videoTotal += 1;
    evaluateVotes(videoVotes, videoTotal);
  } else {
    postVotes[bucket] += 1;
    postTotal += 1;
    evaluateVotes(postVotes, postTotal);
  }
}

export function getCachedWideCover(url: string): boolean | undefined {
  return url ? wideCoverCache.get(url) : undefined;
}

export function getCachedCoverRatio(url: string): number | undefined {
  return url ? coverRatioCache.get(url) : undefined;
}

function touchCacheEntry<T>(cache: Map<string, T>, url: string, value: T): void {
  if (cache.has(url)) {
    cache.delete(url);
  } else if (cache.size >= MAX_COVER_FIT_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(url, value);
}

export function recordCoverDimensions(
  url: string,
  naturalWidth: number,
  naturalHeight: number,
  options?: { vote?: boolean; role?: CoverRole; sourceEpoch?: number },
): boolean {
  const wide = isWideCoverDimensions(naturalWidth, naturalHeight);
  if (url && Number.isFinite(naturalWidth) && Number.isFinite(naturalHeight) && naturalWidth > 0 && naturalHeight > 0) {
    const ratio = naturalWidth / naturalHeight;
    touchCacheEntry(wideCoverCache, url, wide);
    touchCacheEntry(coverRatioCache, url, ratio);
    if (options?.vote !== false) {
      voteSourceCoverAspect(url, naturalWidth, naturalHeight, options?.role ?? "video", options?.sourceEpoch);
    }
  }
  return wide;
}

export function clearCoverFitCache(): void {
  wideCoverCache.clear();
  coverRatioCache.clear();
}

export function cssBackgroundUrl(url: string): string {
  const escaped = url.replace(/[\\"\n\r\f]/g, (char) => `\\${char.codePointAt(0)!.toString(16)} `);
  return `url("${escaped}")`;
}
