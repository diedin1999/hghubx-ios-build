import { useEffect, useRef, type MutableRefObject } from "react";
import type { Detail, PlayInfo } from "../../shared/api/types";
import { shouldPrefetchNextUrl } from "../playback/nextEpisodePreheat";
import type { PlaybackClock } from "../playback/playbackClock";
import { sanitizePlayQualities } from "../playback/qualityPolicy";

type PlayGuard = { allowed: boolean; id: number | undefined; permissionKey: string; playKey: string };

/** 在临近当前集有效结尾（或短视频起播）时预取下一集播放地址，避免长视频过早预取在片尾前过期。 */
export function useNextEpisodeUrlPrefetch(opts: {
  active: boolean;
  curId: number | undefined;
  nextEpisode?: number;
  kind: "video" | "post";
  allowed: boolean;
  playingKey: string;
  playKey: string;
  accountScope: string;
  permissionKey: string;
  clock: PlaybackClock;
  duration: number;
  skipIntroSecs?: number;
  skipOutroSecs?: number;
  skipOutroEnabled?: boolean;
  isNextUrlFresh: () => boolean;
  playGuard: MutableRefObject<PlayGuard>;
  requestPlay: (id: number, ep: number) => Promise<PlayInfo>;
  putPlayUrl: (key: string, url: string) => void;
  putHevcUrl: (key: string, url: string) => void;
}) {
  const {
    active, curId, nextEpisode, kind, allowed, playingKey, playKey,
    accountScope, permissionKey, clock, duration,
    skipIntroSecs = 0, skipOutroSecs = 0, skipOutroEnabled = false,
    isNextUrlFresh, playGuard, requestPlay, putPlayUrl, putHevcUrl,
  } = opts;
  const inFlightKeyRef = useRef("");
  const failedAtRef = useRef(new Map<string, number>());
  const isNextUrlFreshRef = useRef(isNextUrlFresh);
  isNextUrlFreshRef.current = isNextUrlFresh;

  useEffect(() => {
    if (!active || !curId || kind !== "video" || !allowed || playingKey !== playKey || nextEpisode === undefined || duration <= 0) return;
    let alive = true;
    const key = `${accountScope}:${curId}:${nextEpisode}`;
    const maybePrefetch = () => {
      if (!alive || (typeof document !== "undefined" && document.hidden)) return;
      if (isNextUrlFreshRef.current() || inFlightKeyRef.current === key) return;
      const failedAt = failedAtRef.current.get(key);
      if (failedAt !== undefined && Date.now() - failedAt < 30_000) return;
      const t = clock.getSnapshot();
      if (!shouldPrefetchNextUrl(t, duration, skipOutroSecs, skipIntroSecs, skipOutroEnabled)) return;
      inFlightKeyRef.current = key;
      requestPlay(curId, nextEpisode)
        .then((info) => {
          failedAtRef.current.delete(key);
          if (!alive || !playGuard.current.allowed || playGuard.current.permissionKey !== permissionKey) return;
          const qualities = sanitizePlayQualities(info?.qualities);
          const h = info?.streams?.hevc || info?.video_url_hevc || "";
          const u = info?.streams?.main || info?.video_url || h || qualities[0]?.url || "";
          if (u) putPlayUrl(key, u);
          if (h) putHevcUrl(key, h);
        })
        .catch(() => {
          if (failedAtRef.current.size >= 32) {
            const oldest = failedAtRef.current.keys().next().value;
            if (oldest !== undefined) failedAtRef.current.delete(oldest);
          }
          failedAtRef.current.set(key, Date.now());
        })
        .finally(() => {
          if (inFlightKeyRef.current === key) inFlightKeyRef.current = "";
        });
    };

    maybePrefetch();
    const unsub = clock.subscribe(maybePrefetch);
    return () => {
      alive = false;
      unsub();
      if (inFlightKeyRef.current === key) inFlightKeyRef.current = "";
    };
  }, [
    active, curId, nextEpisode, kind, allowed, playingKey, playKey,
    accountScope, permissionKey, clock, duration,
    skipIntroSecs, skipOutroSecs, skipOutroEnabled,
    playGuard, requestPlay, putPlayUrl, putHevcUrl,
  ]);
}

/** 当前视频首帧完成后预取下一部；开启标签过滤或存在观看历史时严格串行校验，否则并行拉详情与首集地址。 */
export function useNextVideoPrefetch(opts: {
  active: boolean;
  mounted: MutableRefObject<boolean>;
  curId: number | undefined;
  index: number;
  nextVideoId: number | undefined;
  kind: "video" | "post";
  mode: "home" | "context";
  allowed: boolean;
  playingKey: string;
  playKey: string;
  nextFeedKey: string;
  hasNextFeedUrl: boolean;
  permissionKey: string;
  accountScope: string;
  lineEpoch: number;
  filtering: boolean;
  blockReason: (tags: readonly string[] | undefined) => string | null;
  onBlocked?: (id: number) => void;
  requestDetail: (id: number) => Promise<Detail>;
  requestPlay: (id: number, ep: number) => Promise<PlayInfo>;
  hasHistoryFor: (id: number | undefined) => boolean;
  resolvePrefetchEp: (id: number | undefined, itemDetail?: Detail) => number;
  idsRef: MutableRefObject<number[]>;
  detailsRef: MutableRefObject<Record<number, Detail>>;
  playGuard: MutableRefObject<PlayGuard>;
  putDetail: (id: number, value: Detail) => void;
  markChecked: (key: string) => void;
  putPlayUrl: (key: string, url: string) => void;
  putHevcUrl: (key: string, url: string) => void;
  hasPlayUrl: (key: string) => boolean;
}) {
  const {
    active, mounted, curId, index, nextVideoId, kind, mode, allowed, playingKey, playKey,
    nextFeedKey, hasNextFeedUrl, permissionKey, accountScope, lineEpoch, filtering,
    blockReason, onBlocked, requestDetail, requestPlay, hasHistoryFor, resolvePrefetchEp,
    idsRef, detailsRef, playGuard, putDetail, markChecked, putPlayUrl, putHevcUrl, hasPlayUrl,
  } = opts;

  useEffect(() => {
    const nextId = nextVideoId;
    if (!active || !curId || !nextId || kind !== "video" || !allowed || playingKey !== playKey) return;
    if (detailsRef.current[nextId] && hasNextFeedUrl) return;
    let alive = true;
    const currentId = curId;
    const currentPermission = permissionKey;
    const stillRelevant = () => alive && mounted.current && playGuard.current.id === currentId
      && playGuard.current.permissionKey === currentPermission && idsRef.current[index + 1] === nextId;
    const storePlayInfo = (key: string, info: PlayInfo) => {
      const qualities = sanitizePlayQualities(info?.qualities);
      const hevc = info?.streams?.hevc || info?.video_url_hevc || "";
      const url = info?.streams?.main || info?.video_url || hevc || qualities[0]?.url || "";
      if (url) putPlayUrl(key, url);
      if (hevc) putHevcUrl(key, hevc);
    };
    const checkedKey = `${accountScope}:${lineEpoch}:${kind}:${nextId}`;
    const canParallel = !filtering && !hasHistoryFor(nextId);

    void (async () => {
      try {
        if (canParallel) {
          const detailPromise = detailsRef.current[nextId]
            ? Promise.resolve(detailsRef.current[nextId])
            : requestDetail(nextId).then((nextDetail) => {
                if (stillRelevant() && !detailsRef.current[nextId]) {
                  putDetail(nextId, nextDetail);
                  markChecked(checkedKey);
                }
                return nextDetail;
              });
          const nextKey = `${accountScope}:${nextId}:1`;
          const playPromise = hasPlayUrl(nextKey)
            ? Promise.resolve()
            : requestPlay(nextId, 1).then((info) => {
                if (stillRelevant()) storePlayInfo(nextKey, info);
              });
          await Promise.allSettled([detailPromise, playPromise]);
          return;
        }
        const nextDetail = detailsRef.current[nextId] || await requestDetail(nextId);
        if (!stillRelevant()) return;
        if (!detailsRef.current[nextId]) {
          putDetail(nextId, nextDetail);
          markChecked(checkedKey);
        }
        if (filtering && blockReason(nextDetail.tags)) {
          if (mode === "home") onBlocked?.(nextId);
          return;
        }
        const targetEp = resolvePrefetchEp(nextId, nextDetail);
        const nextKey = `${accountScope}:${nextId}:${targetEp}`;
        if (hasPlayUrl(nextKey)) return;
        const info = await requestPlay(nextId, targetEp);
        if (!stillRelevant()) return;
        storePlayInfo(nextKey, info);
      } catch {
        // The next item resolves normally when selected.
      }
    })();
    return () => { alive = false; };
  }, [
    active, mounted, curId, index, nextVideoId, kind, mode, allowed, playingKey, playKey,
    nextFeedKey, hasNextFeedUrl, permissionKey, accountScope, lineEpoch, filtering,
    blockReason, onBlocked, requestDetail, requestPlay, hasHistoryFor, resolvePrefetchEp,
    idsRef, detailsRef, playGuard, putDetail, markChecked, putPlayUrl, putHevcUrl, hasPlayUrl,
  ]);
}
