import { useCallback, useRef, useState, type MutableRefObject } from "react";
import type { VideoCard } from "../../shared/api/types";

export const MAX_VIDEO_CACHE = 64;
export const MAX_SECONDARY_CACHE = 16;
export const MAX_TAG_STATE_CACHE = 128;
export const MAX_RESUME_CACHE = 128;
export const PLAY_URL_CACHE_TTL_MS = 180_000;
export const FEED_VIRTUALIZE_THRESHOLD = 60;
export const FEED_WINDOW_RADIUS = 10;

export function nearbyVideoIds(ids: readonly number[], index: number, radius = 20): Set<number> {
  const pinned = new Set<number>();
  if (!ids.length) return pinned;
  const center = Math.max(0, Math.min(ids.length - 1, index));
  const start = Math.max(0, center - radius);
  const end = Math.min(ids.length - 1, center + radius);
  for (let i = start; i <= end; i += 1) pinned.add(ids[i]);
  return pinned;
}

export function setBoundedNumericRecord<T>(
  map: Record<number, T>,
  key: number,
  value: T,
  max: number,
  pinned?: ReadonlySet<number>,
): Record<number, T> {
  const next: Record<number, T> = { ...map, [key]: value };
  const keys = Object.keys(next);
  if (keys.length <= max) return next;
  let excess = keys.length - max;
  for (const raw of keys) {
    if (excess <= 0) break;
    const id = Number(raw);
    if (id === key || pinned?.has(id)) continue;
    delete next[id];
    excess -= 1;
  }
  return next;
}

export function setBoundedStringRecord<T>(
  map: Record<string, T>,
  key: string,
  value: T,
  max: number,
  isPinned?: (candidate: string) => boolean,
): Record<string, T> {
  const next: Record<string, T> = { ...map, [key]: value };
  const keys = Object.keys(next);
  if (keys.length <= max) return next;
  let excess = keys.length - max;
  for (const candidate of keys) {
    if (excess <= 0) break;
    if (candidate === key || isPinned?.(candidate)) continue;
    delete next[candidate];
    excess -= 1;
  }
  return next;
}

export function addBoundedSet(set: Set<string>, key: string, max = MAX_RESUME_CACHE): void {
  if (set.has(key)) return;
  if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

/** Extract the numeric video id from a scoped play-url key (`${scope}:${id}:${ep}`). */
export function isPlayKeyPinned(key: string, pinnedIds: ReadonlySet<number>): boolean {
  const parts = key.split(":");
  if (parts.length < 2) return false;
  const id = Number(parts[parts.length - 2]);
  return Number.isFinite(id) && pinnedIds.has(id);
}

export function computeFeedWindow(
  total: number,
  index: number,
  renderIndex: number,
  fullscreen: boolean,
): { virtualized: boolean; start: number; end: number } {
  if (total <= 0) return { virtualized: false, start: 0, end: -1 };
  if (fullscreen || total <= FEED_VIRTUALIZE_THRESHOLD) {
    return { virtualized: false, start: 0, end: total - 1 };
  }
  const safeIndex = Math.max(0, Math.min(total - 1, index));
  const safeRender = Math.max(0, Math.min(total - 1, renderIndex));
  const start = Math.max(0, Math.min(safeIndex, safeRender) - FEED_WINDOW_RADIUS);
  const end = Math.min(total - 1, Math.max(safeIndex, safeRender) + FEED_WINDOW_RADIUS);
  return { virtualized: true, start, end };
}

/**
 * Bounded per-Feed caches (play URLs, tag-gate status, related recommendations) with
 * synchronous refs so effects never re-fire on every resolved key.
 */
export function useFeedMediaCache(
  idsRef: MutableRefObject<number[]>,
  indexRef: MutableRefObject<number>,
  activeKeysRef: MutableRefObject<{ tagKey: string; playKey: string; relatedKey: string }>,
) {
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const checkedRef = useRef(checked);
  checkedRef.current = checked;
  const [tagErrors, setTagErrors] = useState<Record<string, string>>({});
  const tagErrorsRef = useRef(tagErrors);
  tagErrorsRef.current = tagErrors;
  const [playUrls, setPlayUrls] = useState<Record<string, string>>({});
  const playUrlsRef = useRef(playUrls);
  playUrlsRef.current = playUrls;
  const playUrlAtRef = useRef<Record<string, number>>({});
  const [hevcUrls, setHevcUrls] = useState<Record<string, string>>({});
  const [relatedByVideo, setRelatedByVideo] = useState<Record<string, VideoCard[]>>({});
  const relatedByVideoRef = useRef(relatedByVideo);
  relatedByVideoRef.current = relatedByVideo;

  const pinnedIds = useCallback(() => nearbyVideoIds(idsRef.current, indexRef.current), [idsRef, indexRef]);

  const markChecked = useCallback((key: string) => {
    setChecked((prev) => {
      const tagKey = activeKeysRef.current.tagKey;
      const next = setBoundedStringRecord(prev, key, true, MAX_TAG_STATE_CACHE, (k) => k === tagKey);
      checkedRef.current = next;
      return next;
    });
  }, [activeKeysRef]);

  const setTagError = useCallback((key: string, msg: string) => {
    setTagErrors((prev) => {
      const tagKey = activeKeysRef.current.tagKey;
      const next = setBoundedStringRecord(prev, key, msg, MAX_TAG_STATE_CACHE, (k) => k === tagKey);
      tagErrorsRef.current = next;
      return next;
    });
  }, [activeKeysRef]);

  const clearTagError = useCallback((key: string) => {
    setTagErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      tagErrorsRef.current = next;
      return next;
    });
  }, []);

  const putPlayUrl = useCallback((key: string, url: string) => {
    const pinned = pinnedIds();
    const playKey = activeKeysRef.current.playKey;
    const now = Date.now();
    playUrlAtRef.current[key] = now;
    setPlayUrls((prev) => {
      const next = setBoundedStringRecord(prev, key, url, MAX_VIDEO_CACHE, (k) => k === playKey || isPlayKeyPinned(k, pinned));
      for (const candidate of Object.keys(playUrlAtRef.current)) {
        if (!(candidate in next)) delete playUrlAtRef.current[candidate];
      }
      playUrlsRef.current = next;
      return next;
    });
  }, [pinnedIds, activeKeysRef]);

  const putHevcUrl = useCallback((key: string, url: string) => {
    const pinned = pinnedIds();
    const playKey = activeKeysRef.current.playKey;
    setHevcUrls((prev) => setBoundedStringRecord(prev, key, url, MAX_VIDEO_CACHE, (k) => k === playKey || isPlayKeyPinned(k, pinned)));
  }, [pinnedIds, activeKeysRef]);

  const clearPlayUrl = useCallback((key: string) => {
    delete playUrlAtRef.current[key];
    setPlayUrls((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      playUrlsRef.current = next;
      return next;
    });
    setHevcUrls((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const clearAllPlayUrls = useCallback(() => {
    playUrlAtRef.current = {};
    playUrlsRef.current = {};
    setPlayUrls({});
    setHevcUrls({});
  }, []);

  const keepOnlyPlayUrl = useCallback((key: string) => {
    const keptAt = playUrlAtRef.current[key];
    playUrlAtRef.current = keptAt !== undefined ? { [key]: keptAt } : {};
    setPlayUrls((prev) => {
      const next = prev[key] ? { [key]: prev[key] } : {};
      playUrlsRef.current = next;
      return next;
    });
    setHevcUrls((prev) => (prev[key] ? { [key]: prev[key] } : {}));
  }, []);

  const putRelated = useCallback((key: string, items: VideoCard[]) => {
    setRelatedByVideo((prev) => {
      const relatedKey = activeKeysRef.current.relatedKey;
      const next = setBoundedStringRecord(prev, key, items, MAX_SECONDARY_CACHE, (k) => k === relatedKey);
      relatedByVideoRef.current = next;
      return next;
    });
  }, [activeKeysRef]);

  const isPlayUrlFresh = useCallback((key: string, ttlMs = PLAY_URL_CACHE_TTL_MS) => {
    if (!playUrlsRef.current[key]) return false;
    const storedAt = playUrlAtRef.current[key];
    return typeof storedAt === "number" && Date.now() - storedAt < ttlMs;
  }, []);

  const hasPlayUrl = useCallback((key: string) => isPlayUrlFresh(key), [isPlayUrlFresh]);

  return {
    checked, checkedRef, markChecked,
    tagErrors, tagErrorsRef, setTagError, clearTagError,
    playUrls, playUrlsRef, putPlayUrl, clearPlayUrl, clearAllPlayUrls, keepOnlyPlayUrl, isPlayUrlFresh, hasPlayUrl,
    hevcUrls, putHevcUrl,
    relatedByVideo, relatedByVideoRef, putRelated,
    pinnedIds,
  };
}
