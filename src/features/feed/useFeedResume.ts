import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type Dispatch, type MutableRefObject, type RefObject, type SetStateAction,
} from "react";
import { fmtTime } from "../../shared/api/api";
import type { Detail } from "../../shared/api/types";
import { tr } from "../../shared/i18n";
import { getHistorySnapshot, hasHistoryStore } from "../../shared/model/accountData";
import { resolveResumeTarget } from "../../shared/model/favoriteProgress";
import type { WatchProgress } from "../../shared/model/store";
import type { PlaybackClock, VideoHandle } from "../playback";
import { addBoundedSet, MAX_RESUME_CACHE, setBoundedNumericRecord } from "./feedCache";
import type { FeedPanel } from "./useFeedViewport";

export type AutoResumePlan = {
  ep: number;
  resumeTime: number;
  toastMessage: string;
};

/** Resolve an automatic resume plan for a video with unfinished watch history. */
export function computeAutoResumePlan(
  progress: WatchProgress | undefined,
  detail: Detail | undefined,
): AutoResumePlan | null {
  if (!progress) return null;
  const target = resolveResumeTarget(detail, progress);
  const ep = target.startEp && target.startEp > 0 ? target.startEp : 1;
  const rawTime = target.startTime ?? 0;
  const hasRemainingTime = rawTime > 5 && (!progress.dur || rawTime < progress.dur - 3);
  if (ep <= 1 && !hasRemainingTime) return null;
  const resumeTime = hasRemainingTime ? rawTime : 0;
  const toastMessage = ep > 1
    ? (resumeTime > 0 ? tr("feed.resumedEpAt", ep, fmtTime(resumeTime)) : tr("feed.resumedEp", ep))
    : tr("feed.resumedAt", fmtTime(resumeTime));
  return { ep, resumeTime, toastMessage };
}

type ResumeTarget = { key: string; t: number; scope: string; dur?: number };
type PendingResumeToast = { key: string; msg: string };

type EpisodeRefs = {
  initialScope: string;
  accountScope: string;
  resume: ResumeTarget | null;
  manualEp: Set<string>;
  resolvedItems: Set<string>;
  pendingToast: PendingResumeToast | null;
  toasted: Set<string>;
};

export type FeedEpisodeState = {
  epMap: Record<number, number>;
  setEpMap: Dispatch<SetStateAction<Record<number, number>>>;
  setEpState: Dispatch<SetStateAction<{ scope: string; map: Record<number, number> }>>;
  refs: MutableRefObject<EpisodeRefs>;
};

/**
 * Owns per-accountScope episode selection state before useFeedViewport runs, so
 * user episode switches (viewport step, touch swipe, panel pick) immediately mark
 * manual intent and clear any pending auto-resume target for that video.
 */
export function useFeedEpisodeState(
  accountScope: string,
  initialVideoId: number | undefined,
  startEp: number | undefined,
  startTime: number | undefined,
): FeedEpisodeState {
  const [epState, setEpState] = useState<{ scope: string; map: Record<number, number> }>(() => ({
    scope: accountScope,
    map: startEp && initialVideoId !== undefined ? { [initialVideoId]: startEp } : {},
  }));

  const refs = useRef<EpisodeRefs | null>(null);
  if (!refs.current) {
    const resolvedItems = new Set<string>();
    if (initialVideoId !== undefined && (startEp !== undefined || startTime !== undefined)) {
      resolvedItems.add(`${accountScope}:${initialVideoId}`);
    }
    refs.current = {
      initialScope: accountScope,
      accountScope,
      resume: startTime && startTime > 1 && initialVideoId !== undefined
        ? { key: `${initialVideoId}:${startEp || 1}`, t: startTime, scope: accountScope }
        : null,
      manualEp: new Set<string>(),
      resolvedItems,
      pendingToast: null,
      toasted: new Set<string>(),
    };
  }
  refs.current.accountScope = accountScope;

  const epMap = useMemo(
    () => (epState.scope === accountScope ? epState.map : {}),
    [epState, accountScope],
  );

  const setEpMap = useCallback<Dispatch<SetStateAction<Record<number, number>>>>((updater) => {
    const stateRefs = refs.current!;
    const scope = stateRefs.accountScope;
    setEpState((prev) => {
      const base = prev.scope === scope ? prev.map : {};
      const next = typeof updater === "function" ? updater(base) : updater;
      let bounded = next;
      for (const [rawId, ep] of Object.entries(next)) {
        const id = Number(rawId);
        if (Number.isSafeInteger(id) && ep > 0 && base[id] !== ep) {
          addBoundedSet(stateRefs.manualEp, `${scope}:${id}`);
          addBoundedSet(stateRefs.resolvedItems, `${scope}:${id}`);
          if (stateRefs.resume?.key.startsWith(`${id}:`)) stateRefs.resume = null;
          if (stateRefs.pendingToast?.key.startsWith(`${scope}:${id}:`)) stateRefs.pendingToast = null;
          bounded = setBoundedNumericRecord(bounded, id, ep, MAX_RESUME_CACHE);
        }
      }
      return { scope, map: bounded };
    });
  }, []);

  return useMemo(
    () => ({ epMap, setEpMap, setEpState, refs: refs as MutableRefObject<EpisodeRefs> }),
    [epMap, setEpMap],
  );
}

type UseFeedResumeArgs = {
  episodeState: FeedEpisodeState;
  kind: "video" | "post";
  active: boolean;
  allowed: boolean;
  accountScope: string;
  history: WatchProgress[];
  addHistory: (id: number, ep?: number, t?: number, dur?: number) => void;
  curId: number | undefined;
  detail: Detail | undefined;
  initialVideoId: number | undefined;
  startEp: number | undefined;
  permissionKey: string;
  duration: number;
  setDuration: (d: number) => void;
  videoRef: RefObject<VideoHandle | null>;
  playbackClock: PlaybackClock;
  playGuard: MutableRefObject<{ allowed: boolean; id: number | undefined; permissionKey: string; playKey: string }>;
  actionContext: MutableRefObject<{ accountScope: string; lineEpoch: number; id: number | undefined; ep: number; kind: "video" | "post" }>;
  setPanel: Dispatch<SetStateAction<FeedPanel>>;
};

export function useFeedResume({
  episodeState, kind, active, allowed, accountScope, history, addHistory,
  curId, detail, initialVideoId, startEp, permissionKey, duration, setDuration,
  videoRef, playbackClock, playGuard, actionContext, setPanel,
}: UseFeedResumeArgs) {
  const { refs, setEpState } = episodeState;
  const historyRef = useRef(history);
  historyRef.current = history;
  const readLiveHistory = () => (hasHistoryStore() ? getHistorySnapshot() : historyRef.current);

  /* 观看进度：onTime 里节流写回 store，卸载时再兜一次 */
  const liveRef = useRef({ id: 0, ep: 1, dur: 0, t: 0, permissionKey: "", accountScope: "" });
  const playDurationRef = useRef<{ key: string; dur: number }>({ key: "", dur: 0 });
  const historyWriter = useRef(addHistory);
  const lastSaveRef = useRef(0);
  const progressScope = useRef(accountScope);

  useLayoutEffect(() => {
    if (progressScope.current === accountScope) return;
    progressScope.current = accountScope;
    refs.current.resume = null;
    refs.current.pendingToast = null;
    lastSaveRef.current = 0;
    playDurationRef.current = { key: "", dur: 0 };
    liveRef.current = { id: 0, ep: 1, dur: 0, t: 0, permissionKey: "", accountScope };
    setEpState((prev) => (prev.scope === accountScope ? prev : { scope: accountScope, map: {} }));
  }, [accountScope, refs, setEpState]);

  const itemKey = curId !== undefined ? `${accountScope}:${curId}` : "";
  const canAutoResume = active
    && allowed
    && kind === "video"
    && curId !== undefined
    && !refs.current.manualEp.has(itemKey)
    && !refs.current.resolvedItems.has(itemKey)
    && episodeState.epMap[curId] === undefined;
  const currentHistory = hasHistoryStore() ? getHistorySnapshot() : history;
  const currentHistoryRow = curId !== undefined ? currentHistory.find((row) => row.id === curId) : undefined;
  const autoPlan = canAutoResume
    ? computeAutoResumePlan(currentHistoryRow, detail)
    : null;

  /* Synchronously derive curEp & epMap so requestPlay never fires Ep 1 when Ep N exists. */
  const curEp = curId !== undefined
    ? (episodeState.epMap[curId] ?? autoPlan?.ep ?? 1)
    : 1;
  const epMap = useMemo(
    () => (curId !== undefined && autoPlan && episodeState.epMap[curId] === undefined
      ? { ...episodeState.epMap, [curId]: autoPlan.ep }
      : episodeState.epMap),
    [episodeState.epMap, curId, autoPlan],
  );
  const playKey = `${accountScope}:${curId}:${curEp}`;
  const pendingResume = refs.current.resume;
  const matchingPendingResume = pendingResume && pendingResume.scope === accountScope
    && pendingResume.key === `${curId}:${curEp}` && pendingResume.t > 1
    ? pendingResume : null;
  const initialStart = matchingPendingResume
    ? { key: playKey, time: matchingPendingResume.t, duration: matchingPendingResume.dur ?? currentHistoryRow?.dur }
    : (autoPlan && autoPlan.resumeTime > 1
      ? { key: playKey, time: autoPlan.resumeTime, duration: currentHistoryRow?.dur }
      : null);

  useLayoutEffect(() => {
    if (!active || !allowed || kind !== "video" || curId === undefined || !autoPlan) return;
    const key = `${accountScope}:${curId}`;
    if (refs.current.manualEp.has(key) || refs.current.resolvedItems.has(key)) return;
    addBoundedSet(refs.current.resolvedItems, key);
    if (autoPlan.ep > 1) {
      setEpState((prev) => {
        const base = prev.scope === accountScope ? prev.map : {};
        if (base[curId] === autoPlan.ep) return prev.scope === accountScope ? prev : { scope: accountScope, map: base };
        return { scope: accountScope, map: setBoundedNumericRecord(base, curId, autoPlan.ep, MAX_RESUME_CACHE) };
      });
    }
    if (autoPlan.resumeTime > 1) {
      refs.current.resume = { key: `${curId}:${autoPlan.ep}`, t: autoPlan.resumeTime, scope: accountScope, dur: currentHistoryRow?.dur };
    }
    const toastKey = `${accountScope}:${curId}:${autoPlan.ep}`;
    if (!refs.current.toasted.has(toastKey)) {
      refs.current.pendingToast = { key: toastKey, msg: autoPlan.toastMessage };
    }
  }, [active, allowed, kind, curId, accountScope, autoPlan, currentHistoryRow?.dur, refs, setEpState]);

  useEffect(() => {
    lastSaveRef.current = Date.now();
  }, [playKey]);

  const wouldClobberEpisode = (id: number, ep: number): boolean => {
    if (ep !== 1) return false;
    const scope = refs.current.accountScope;
    const isExplicit = refs.current.manualEp.has(`${scope}:${id}`)
      || (id === initialVideoId && scope === refs.current.initialScope && startEp !== undefined);
    if (isExplicit) return false;
    const previous = readLiveHistory().find((row) => row.id === id);
    return Boolean(previous && previous.ep > 1);
  };

  const isCurrentPlayback = () => playGuard.current.allowed && playGuard.current.id === curId
    && playGuard.current.permissionKey === permissionKey && playGuard.current.playKey === playKey;

  const resolveFallbackDuration = (): number => {
    if (kind !== "video" || curId === undefined) return 0;
    const fromPlay = playDurationRef.current.key === playKey ? playDurationRef.current.dur : 0;
    if (fromPlay > 0) return fromPlay;
    const epDur = detail?.episodes?.find((item) => item.ep_num === curEp)?.duration ?? 0;
    if (Number.isFinite(epDur) && epDur > 0) return epDur;
    if ((detail?.episodes?.length ?? 0) <= 1 && detail?.duration && Number.isFinite(detail.duration) && detail.duration > 0) {
      return detail.duration;
    }
    return 0;
  };

  const recordPlayStart = (id: number, ep: number, metaDuration?: number) => {
    if (kind !== "video") return;
    if (metaDuration && Number.isFinite(metaDuration) && metaDuration > 0) {
      playDurationRef.current = { key: `${accountScope}:${id}:${ep}`, dur: metaDuration };
    }
    if (wouldClobberEpisode(id, ep)) return;
    addHistory(id, ep);
  };

  const onTimeTick = (t: number) => {
    if (!isCurrentPlayback() || curId === undefined) return;
    // Keep the writer from this observation; a later clear must invalidate old cleanup data.
    if (active) historyWriter.current = addHistory;
    let effectiveDur = duration;
    if (effectiveDur <= 0) {
      const fallback = resolveFallbackDuration();
      if (fallback > 0) {
        effectiveDur = fallback;
        setDuration(fallback);
      }
    }
    const pendingResume = refs.current.resume;
    if (pendingResume && pendingResume.scope === accountScope && pendingResume.key === `${curId}:${curEp}`) {
      playbackClock.publish(t);
      return;
    }
    liveRef.current = { id: curId, ep: curEp, dur: effectiveDur, t, permissionKey, accountScope };
    playbackClock.publish(t);
    const now = Date.now();
    if (effectiveDur > 0 && now - lastSaveRef.current > 5000) {
      lastSaveRef.current = now;
      if (kind === "video" && active && !wouldClobberEpisode(curId, curEp)) {
        addBoundedSet(refs.current.resolvedItems, `${accountScope}:${curId}`);
        addHistory(curId, curEp, t, effectiveDur);
      }
    }
  };

  /* 拿到时长后再续播（history_resume 优先于 skipIntroSecs），且不跳到片尾 */
  const onDurationTick = (d: number) => {
    if (!isCurrentPlayback() || curId === undefined) return;
    const el = videoRef.current?.el();
    const fallback = resolveFallbackDuration();
    const mediaDur = Number.isFinite(d) && d > 0 ? d : 0;
    // If native GStreamer reports 0 at loadedmetadata or lags duration behind currentTime,
    // use source/episode metadata duration until the real container duration catches up.
    const lagging = mediaDur > 0 && fallback > mediaDur && el != null && mediaDur < el.currentTime - 0.5;
    const resolved = mediaDur > 0 && !lagging ? mediaDur : fallback;
    setDuration(resolved);
    const keepT = historyWriter.current === addHistory && liveRef.current.id === curId
      && liveRef.current.ep === curEp && liveRef.current.accountScope === accountScope
      ? liveRef.current.t : 0;
    liveRef.current = { id: curId, ep: curEp, dur: resolved, t: keepT, permissionKey, accountScope };
    const r = refs.current.resume;
    if (r && r.scope === accountScope && r.key === `${curId}:${curEp}`) {
      refs.current.resume = null;
      if (r.t > 1 && (!resolved || r.t < resolved - 3)) {
        const clamped = resolved > 0 ? Math.min(resolved - 0.15, r.t) : r.t;
        lastSaveRef.current = Date.now();
        if (el && Math.abs(el.currentTime - clamped) <= 0.75) {
          liveRef.current = { id: curId, ep: curEp, dur: resolved, t: el.currentTime, permissionKey, accountScope };
          playbackClock.publish(el.currentTime);
        } else {
          liveRef.current = { id: curId, ep: curEp, dur: resolved, t: r.t, permissionKey, accountScope };
          videoRef.current?.seek(r.t, "history_resume");
          playbackClock.publish(r.t);
        }
      } else if (resolved > 0 && r.t >= resolved - 3 && el && el.currentTime > 3) {
        videoRef.current?.seek(0, "history_resume_fallback");
        playbackClock.publish(0);
      }
    }
  };

  /* 离开播放页时把最后位置落盘 */
  useEffect(() => () => {
    const s = liveRef.current;
    const pendingResume = refs.current.resume;
    const waitingForResume = Boolean(
      pendingResume && pendingResume.scope === s.accountScope && pendingResume.key === `${s.id}:${s.ep}`,
    );
    if (kind === "video" && s.id && s.dur && !waitingForResume && !wouldClobberEpisode(s.id, s.ep)
      && playGuard.current.allowed && playGuard.current.id === s.id
      && actionContext.current.accountScope === s.accountScope
      && playGuard.current.permissionKey === s.permissionKey) {
      historyWriter.current(s.id, s.ep, s.t, s.dur);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickEp = (ep: number) => {
    if (curId === undefined) return;
    const scope = refs.current.accountScope;
    addBoundedSet(refs.current.manualEp, `${scope}:${curId}`);
    addBoundedSet(refs.current.resolvedItems, `${scope}:${curId}`);
    if (refs.current.resume?.key.startsWith(`${curId}:`)) refs.current.resume = null;
    if (refs.current.pendingToast?.key.startsWith(`${scope}:${curId}:`)) refs.current.pendingToast = null;
    setEpState((prev) => {
      const base = prev.scope === scope ? prev.map : {};
      return { scope, map: setBoundedNumericRecord(base, curId, ep, MAX_RESUME_CACHE) };
    });
    setPanel(null);
  };

  const hasHistoryFor = useCallback((id: number | undefined): boolean => {
    if (kind !== "video" || id === undefined) return false;
    if (episodeState.epMap[id] !== undefined) return true;
    return readLiveHistory().some((row) => row.id === id);
  }, [kind, episodeState.epMap]);

  const resolvePrefetchEp = useCallback((id: number | undefined, itemDetail?: Detail): number => {
    if (kind !== "video" || id === undefined) return 1;
    if (episodeState.epMap[id] !== undefined) return episodeState.epMap[id];
    const plan = computeAutoResumePlan(readLiveHistory().find((row) => row.id === id), itemDetail);
    return plan?.ep ?? 1;
  }, [kind, episodeState.epMap]);

  return {
    curEp,
    epMap,
    playKey,
    initialStart,
    isCurrentPlayback,
    recordPlayStart,
    onTimeTick,
    onDurationTick,
    pickEp,
    hasHistoryFor,
    resolvePrefetchEp,
  };
}

/** Emit the deduplicated auto-resume hint once playback URL resolves without error. */
export function useFeedResumeToast(
  episodeState: FeedEpisodeState,
  { active, allowed, kind, curId, curEp, accountScope, playUrl, err, showEpisodeToast }: {
    active: boolean;
    allowed: boolean;
    kind: "video" | "post";
    curId: number | undefined;
    curEp: number;
    accountScope: string;
    playUrl: string;
    err: string;
    showEpisodeToast: (msg: string, immediate?: boolean) => void;
  },
) {
  const { refs } = episodeState;
  useEffect(() => {
    if (!active || !allowed || kind !== "video" || curId === undefined || !playUrl || err) return;
    const key = `${accountScope}:${curId}:${curEp}`;
    const pending = refs.current.pendingToast;
    if (!pending || pending.key !== key) return;
    refs.current.pendingToast = null;
    if (refs.current.toasted.has(key)) return;
    addBoundedSet(refs.current.toasted, key);
    showEpisodeToast(pending.msg);
  }, [active, allowed, kind, curId, curEp, accountScope, playUrl, err, showEpisodeToast, refs]);
}
