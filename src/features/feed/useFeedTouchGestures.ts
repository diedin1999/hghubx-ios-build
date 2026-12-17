import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MouseEvent as ReactMouseEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type RefObject, type SetStateAction } from "react";
import type { PlaybackClock, VideoHandle } from "../playback";
import type { Toast } from "../../shared/model/store";
import {
  clampGestureSeek, getGestureZone, getHoldPoint, initialHoldSpeedStep, moveSpeedHold, startSpeedHold,
  DOUBLE_TAP_MS, HOLD_DELAY_MS, HOLD_SPEED_STEPS, TAP_JUMP_SECS,
  type GestureZone, type HoldRect, type HoldRotation, type MobileGestureCue, type SpeedHold,
} from "./mobileHold";
import { resolveFullscreenEpisodeSwipe } from "./fullscreenEpisodeSwipe";
import { createScrubPreviewStore } from "./scrubPreviewStore";
import type { FeedPanel, PinchState } from "./useFeedViewport";
import { triggerHaptic } from "../../shared/lib/haptics";
import { tr } from "../../shared/i18n";

type Args = {
  videoRef: RefObject<VideoHandle | null>;
  pinchRef: MutableRefObject<PinchState | null>;
  zoomStageRef: RefObject<HTMLDivElement | null>;
  playbackClock: PlaybackClock;
  isDesktop: boolean;
  active: boolean;
  controlsLocked: boolean;
  setControlsLocked: (value: boolean) => void;
  showHoldGuide: boolean;
  holdEnabled: boolean;
  rate: number;
  rotated: boolean;
  fs: boolean;
  clean: boolean;
  setClean: (v: boolean) => void;
  idle: boolean;
  autoIdle: boolean;
  setIdle: Dispatch<SetStateAction<boolean>>;
  arm: () => void;
  wake: () => void;
  swipeEp: boolean;
  kind: "video" | "post";
  curId: number;
  epMap: Record<number, number>;
  setEpMap: Dispatch<SetStateAction<Record<number, number>>>;
  episodesLength: number;
  go: (dir: number) => void;
  dragFeed?: (dy: number) => void;
  settleDrag?: (dir: -1 | 0 | 1) => void;
  duration: number;
  playUrl: string;
  playKey: string;
  setPanel: Dispatch<SetStateAction<FeedPanel>>;
  setTagMenu: Dispatch<SetStateAction<boolean>>;
  toast: (msg: string, icon?: Toast["icon"], tag?: string) => void;
  /** Episode changes in fullscreen wait for the incoming source's decoded size. */
  episodeToast: (msg: string, immediate?: boolean) => void;
};

export function useFeedTouchGestures({
  videoRef, pinchRef, zoomStageRef, playbackClock, isDesktop, active, controlsLocked, setControlsLocked, showHoldGuide, holdEnabled, rate,
  rotated, fs, clean, setClean, idle, autoIdle, setIdle, arm, wake, swipeEp, kind, curId, epMap, setEpMap,
  episodesLength, go, dragFeed, settleDrag, duration, playUrl, playKey, setPanel, setTagMenu, toast, episodeToast,
}: Args) {
  const activeRef = useRef(active);
  activeRef.current = active;
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const [holdSpeed, setHoldSpeed] = useState(0);
  const [locked, setLocked] = useState<{ playKey: string; rate: number } | null>(null);
  const lockedRate = active && locked?.playKey === playKey ? locked.rate : 0;
  const lockControls = () => {
    setPanel(null);
    setControlsLocked(true);
    toast(tr("feed.screenLocked"), "info", "playback-hint");
  };
  const [cue, setCue] = useState<MobileGestureCue | null>(null);
  const cueTimer = useRef<number | undefined>(undefined);
  const scrubPreview = useMemo(() => createScrubPreviewStore(), []);
  const [gestureScrubbing, setGestureScrubbing] = useState(false);
  const scrubTarget = useRef<number | null>(null);
  /* 进度条拖动 */
  const barRef = useRef<HTMLDivElement>(null);
  const barRectRef = useRef<DOMRect | null>(null);
  const barScrub = useRef(false);
  const barPointerId = useRef<number | null>(null);
  const [barDragging, setBarDragging] = useState(false);
  const scrubbing = gestureScrubbing || barDragging;
  const resetBarScrub = () => {
    barScrub.current = false;
    barPointerId.current = null;
    barRectRef.current = null;
    setBarDragging(false);
    if (gesture.current?.mode !== "scrub") scrubPreview.set(null);
  };
  const gesture = useRef<{
    pointerId: number; x: number; y: number; clientX: number; clientY: number; startY: number; t: number; panAt: number; timer: number | null;
    mode: "idle" | "hold" | "scrub" | "pan"; base: number; width: number; playing: boolean;
    revealOnly: boolean; dragged: boolean;
    zone: GestureZone; hold: SpeedHold | null; rect: HoldRect; rotation: HoldRotation;
  } | null>(null);
  const chromeSwipe = useRef<{
    pointerId: number; x: number; y: number; t: number; axisAt: number;
    axis: "none" | "vertical" | "horizontal"; dragged: boolean;
  } | null>(null);
  const suppressChromeClickUntil = useRef(0);
  const lastTapRef = useRef<{ timer: number; clean: boolean; idle: boolean; x: number; y: number; clientX: number; clientY: number; zone: GestureZone } | null>(null);
  const clearTap = () => {
    window.clearTimeout(lastTapRef.current?.timer);
    lastTapRef.current = null;
  };
  /* 双指缩放：scale 1~4，平移跟手指；拖动期间用 DOM ref + rAF 驱动，松手或跨过 1.05x 胶囊阈值再提交 React state */
  const [zoom, setZoomState] = useState({ s: 1, x: 0, y: 0, g: false });
  const liveZoomRef = useRef({ s: 1, x: 0, y: 0 });
  const capsuleShownRef = useRef(false);
  const zoomRafRef = useRef(0);
  const applyZoomTransform = useCallback((z: { s: number; x: number; y: number }, dragging: boolean) => {
    const el = zoomStageRef.current;
    if (!el || isDesktop) return;
    el.style.transition = dragging ? "none" : "transform .18s ease-out";
    el.style.transform = z.s === 1 && z.x === 0 && z.y === 0 ? "" : `translate3d(${z.x}px, ${z.y}px, 0) scale(${z.s})`;
  }, [zoomStageRef, isDesktop]);
  const setZoom = useCallback<Dispatch<SetStateAction<{ s: number; x: number; y: number; g: boolean }>>>((updater) => {
    if (zoomRafRef.current) {
      window.cancelAnimationFrame(zoomRafRef.current);
      zoomRafRef.current = 0;
    }
    setZoomState((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      liveZoomRef.current = { s: next.s, x: next.x, y: next.y };
      capsuleShownRef.current = next.s > 1.05;
      applyZoomTransform(liveZoomRef.current, next.g);
      return next;
    });
  }, [applyZoomTransform]);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const lastMoveArmAtRef = useRef(0);
  const lastBarWakeAtRef = useRef(0);
  const lastBarTraceAtRef = useRef(0);

  useEffect(() => {
    if (zoomRafRef.current) {
      window.cancelAnimationFrame(zoomRafRef.current);
      zoomRafRef.current = 0;
    }
    liveZoomRef.current = { s: 1, x: 0, y: 0 };
    capsuleShownRef.current = false;
    setZoomState({ s: 1, x: 0, y: 0, g: false });
    pinchRef.current = null;
    pointersRef.current.clear();
  }, [playKey, pinchRef]);

  useEffect(() => () => {
    if (zoomRafRef.current) window.cancelAnimationFrame(zoomRafRef.current);
  }, []);

  const updateHold = ({ step, armed }: SpeedHold) => {
    const temporaryRate = HOLD_SPEED_STEPS[step];
    setHoldSpeed(temporaryRate);
    setCue({
      kind: "fast",
      rate: temporaryRate,
      armed,
      canDecrease: step > 0,
      canIncrease: step < HOLD_SPEED_STEPS.length - 1,
    });
  };

  const stopHold = () => {
    setHoldSpeed(0);
    setCue(previous => previous?.kind === "fast" ? null : previous);
  };

  const jump = (zone: "left" | "right") => {
    const handle = videoRef.current;
    const video = handle?.el();
    if (!handle || !video || !handle.isActive() || document.hidden || !Number.isFinite(video.duration) || video.duration <= 0) return;
    const time = video.currentTime;
    const target = clampGestureSeek(time + (zone === "left" ? -TAP_JUMP_SECS : TAP_JUMP_SECS), video.duration);
    const delta = zone === "left" ? time - target : target - time;
    if (delta > 0.05) {
      try { handle.seek(target, "mobile_double_tap"); }
      catch { return; }
      playbackClock.publish(target);
      triggerHaptic("tick");
    }
    const seconds = delta > 0.05 ? Math.max(1, Math.round(delta)) : 0;
    setCue(previous => ({
      kind: "jump", zone, seconds: previous?.kind === "jump" && previous.zone === zone
        ? previous.seconds + seconds : seconds,
    }));
    window.clearTimeout(cueTimer.current);
    cueTimer.current = window.setTimeout(() => setCue(null), 760);
  };

  const unlockSpeed = () => {
    setLocked(null);
    wake();
  };

  const canSwipeEpisodeInDir = (dy: number) => {
    if (!swipeEp || kind !== "video") return false;
    const ep = epMap[curId] || 1;
    return dy < 0 ? (episodesLength > 1 && ep < episodesLength) : ep > 1;
  };

  const canScrollFeedForPan = (dy: number) =>
    !isDesktop && !fs && liveZoomRef.current.s <= 1.05 && !canSwipeEpisodeInDir(dy);

  /* 统一纵滑提交判定：支持常规滑动（>56px）与短距快划（>=28px 且速度 >=0.35px/ms），
     未达阈值时平滑回弹回当前页，避免在 iOS WKWebView 出现半屏停顿。 */
  const commitVerticalPan = (dy: number, dx: number, elapsedMs: number, dragged: boolean) => {
    const absY = Math.abs(dy);
    const absX = Math.abs(dx);
    const velocity = absY / Math.max(1, elapsedMs);
    const committed = absY > absX && (absY > 56 || (absY >= 28 && velocity >= 0.35));
    if (!committed) {
      if (dragged) settleDrag?.(0);
      return false;
    }
    const ep = epMap[curId] || 1;
    const total = episodesLength;
    if (fs && kind === "video") {
      const result = resolveFullscreenEpisodeSwipe(ep, total, dy);
      if (result && "message" in result) {
        /* Reuse the playback hint slot so repeated boundary swipes replace instead of stack. */
        episodeToast(result.message, true);
        return true;
      }
      if (result) {
        const want = result.target;
        setEpMap((m) => ({ ...m, [curId]: want }));
        episodeToast(tr("feed.ep2", want, total ? ` / ${total}` : ""));
        triggerHaptic("tick");
        return true;
      }
    }
    const dir: -1 | 1 = dy < 0 ? 1 : -1;
    const want = dir === 1 ? (total > 1 && ep < total ? ep + 1 : 0) : (ep > 1 ? ep - 1 : 0);
    if (swipeEp && kind === "video" && want) {
      if (dragged) settleDrag?.(0);
      setEpMap((m) => ({ ...m, [curId]: want }));
      episodeToast(tr("feed.ep2", want, total ? ` / ${total}` : ""));
      triggerHaptic("tick");
      return true;
    }
    if (!fs || swipeEp) {
      if (settleDrag) settleDrag(dir);
      else go(dir);
      return true;
    }
    if (dragged) settleDrag?.(0);
    return false;
  };

  /* —— 左右快进/回退，中间暂停；保持原有拖动、换集与缩放 —— */
  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (isDesktop || controlsLocked || !active || showHoldGuide || document.hidden || e.button !== 0) return;
    if (e.pointerType === "touch" && e.isPrimary && !pinchRef.current && !gesture.current && pointersRef.current.size > 0) {
      pointersRef.current.clear();
    }
    if (!pointersRef.current.has(e.pointerId) && pointersRef.current.size >= 2) return;
    const el = e.currentTarget;
    // Measure the stationary rotated stage root so CSS enter-landscape rotation
    // animations on [data-playback-surface] do not skew tap zones or proximity.
    const rect = (rotated ? el.closest<HTMLElement>(".player-root") : null)?.getBoundingClientRect() ?? el.getBoundingClientRect();
    const rotation: HoldRotation = rotated ? 90 : 0;
    const point = getHoldPoint(e.clientX, e.clientY, rect, rotation);
    pointersRef.current.set(e.pointerId, { x: point.x, y: point.y });
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    if (pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      const curZoom = liveZoomRef.current;
      pinchRef.current = {
        d0: d,
        mx0: (pts[0].x + pts[1].x) / 2,
        my0: (pts[0].y + pts[1].y) / 2,
        s0: curZoom.s,
        x0: curZoom.x,
        y0: curZoom.y,
        rect,
        rotation,
      };
      if (gesture.current?.timer) window.clearTimeout(gesture.current.timer);
      if (gesture.current?.mode === "scrub") {
        setGestureScrubbing(false);
        scrubPreview.set(null);
        scrubTarget.current = null;
        if (gesture.current.playing && activeRef.current) videoRef.current?.play();
      }
      if (gesture.current?.dragged) settleDrag?.(0);
      if (gesture.current?.hold) stopHold();
      gesture.current = null;
      clearTap();
      applyZoomTransform(curZoom, true);
      return;
    }
    if (gesture.current || e.button !== 0) return;
    const revealOnly = autoIdle && !clean && !idle;
    if (revealOnly) wake();
    else arm();
    lastMoveArmAtRef.current = Date.now();
    const width = point.width || 1;
    const zone = getGestureZone(point.x, point.width);
    const pointerId = e.pointerId;
    const g = {
      pointerId, x: point.x, y: point.y, clientX: e.clientX, clientY: e.clientY, startY: point.y, t: Date.now(), panAt: 0, base: videoRef.current?.el()?.currentTime ?? playbackClock.getSnapshot(), width,
      mode: "idle" as const,
      zone, hold: null as SpeedHold | null, rect, rotation,
      playing: videoRef.current?.el()?.paused === false,
      revealOnly, dragged: false,
      timer: holdEnabled ? window.setTimeout(() => {
        const cur = gesture.current;
        if (!cur || cur.pointerId !== pointerId || cur.mode !== "idle" || document.hidden) return;
        const handle = videoRef.current;
        const video = handle?.el();
        if (!handle || !video || !handle.isActive() || lockedRate || video.paused) return;
        const settled = pointersRef.current.get(pointerId);
        const startPoint = settled ? { ...point, x: settled.x, y: settled.y } : point;
        cur.x = startPoint.x;
        cur.y = startPoint.y;
        cur.mode = "hold";
        clearTap();
        cur.hold = startSpeedHold(startPoint, initialHoldSpeedStep(rateRef.current));
        window.clearTimeout(cueTimer.current);
        updateHold(cur.hold);
        triggerHaptic("medium");
      }, HOLD_DELAY_MS) : null,
    };
    gesture.current = g;
  };

  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (isDesktop || (!gesture.current && !pinchRef.current)) return;
    const g = gesture.current;
    const p = pinchRef.current;
    const rect = g?.rect ?? p?.rect;
    if (!rect) return;
    const rotation = g?.rotation ?? p?.rotation ?? (rotated ? 90 : 0);
    const point = getHoldPoint(e.clientX, e.clientY, rect, rotation);
    if (pointersRef.current.has(e.pointerId)) {
      const now = Date.now();
      if (now - lastMoveArmAtRef.current >= 200) {
        lastMoveArmAtRef.current = now;
        arm();
      }
      pointersRef.current.set(e.pointerId, { x: point.x, y: point.y });
    }
    if (p && pointersRef.current.size >= 2) {
      const pts = [...pointersRef.current.values()];
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      const mx = (pts[0].x + pts[1].x) / 2;
      const my = (pts[0].y + pts[1].y) / 2;
      const s = Math.min(4, Math.max(1, p.s0 * (d / p.d0)));
      const next = { s, x: p.x0 + (mx - p.mx0), y: p.y0 + (my - p.my0) };
      liveZoomRef.current = next;
      if (!zoomRafRef.current) {
        zoomRafRef.current = window.requestAnimationFrame(() => {
          zoomRafRef.current = 0;
          if (pinchRef.current) applyZoomTransform(liveZoomRef.current, true);
        });
      }
      const overCapsule = s > 1.05;
      if (overCapsule !== capsuleShownRef.current) {
        capsuleShownRef.current = overCapsule;
        setZoomState({ ...next, g: true });
      }
      return;
    }
    if (!g || !pointersRef.current.has(e.pointerId) || g.pointerId !== e.pointerId) return;
    const dx = point.x - g.x, dy = point.y - g.y;

    if (g.mode === "hold") {
      if (g.hold) {
        const before = g.hold;
        const hold = moveSpeedHold(before, point, HOLD_SPEED_STEPS.length - 1, true);
        g.hold = hold;
        if ((hold.armed && !before.armed) || hold.step !== before.step) triggerHaptic("tick");
        if (hold.step !== before.step || hold.armed !== before.armed) updateHold(hold);
      }
      return;
    }

    if (g.mode === "idle") {
      if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy)) {
        if (g.timer) window.clearTimeout(g.timer);
        g.mode = "scrub";
        clearTap();
        wake();
        videoRef.current?.pause();
      } else if (Math.abs(dy) > 14) {
        if (g.timer) window.clearTimeout(g.timer);
        g.mode = "pan";
        g.panAt = Date.now();
        clearTap();
      } else {
        return;
      }
    }

    if (g.mode === "pan") {
      const panDy = point.y - g.startY;
      if (canScrollFeedForPan(panDy)) {
        g.dragged = true;
        dragFeed?.(panDy);
      } else if (g.dragged) {
        g.dragged = false;
        dragFeed?.(0);
      }
      return;
    }

    if (g.mode === "scrub") {
      const rawTotal = duration || videoRef.current?.el()?.duration || 0;
      const total = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0;
      if (!total) return;
      const target = Math.max(0, Math.min(total, g.base + (dx / g.width) * total));
      scrubTarget.current = target;
      scrubPreview.set(target / total);
      setGestureScrubbing(true);
    }
  };

  const onUp = (cancelled = false, e?: ReactPointerEvent<HTMLDivElement>) => {
    if (e) {
      // A normal pointerup is followed by lostpointercapture; do not cancel its pending double tap.
      if (!pointersRef.current.delete(e.pointerId)) return;
      arm();
    }
    if (pointersRef.current.size < 2 && pinchRef.current) {
      pinchRef.current = null;
      if (zoomRafRef.current) {
        window.cancelAnimationFrame(zoomRafRef.current);
        zoomRafRef.current = 0;
      }
      // 松手后小于 1.05x 就归位，避免残留"歪着"的画面
      const cur = liveZoomRef.current;
      const committed = cur.s < 1.05 ? { s: 1, x: 0, y: 0, g: false } : { s: cur.s, x: cur.x, y: cur.y, g: false };
      liveZoomRef.current = { s: committed.s, x: committed.x, y: committed.y };
      capsuleShownRef.current = committed.s > 1.05;
      applyZoomTransform(liveZoomRef.current, false);
      setZoomState(committed);
    }
    const g = gesture.current;
    gesture.current = null;
    if (!g) {
      if (cancelled) clearTap();
      return;
    }
    window.clearTimeout(g.timer ?? undefined);
    if (cancelled) clearTap();
    if (g.mode === "hold") {
      if (!cancelled && e && g.hold && activeRef.current && !controlsLocked && !document.hidden && videoRef.current?.isActive()) {
        const point = getHoldPoint(e.clientX, e.clientY, g.rect, g.rotation);
        const hold = moveSpeedHold(g.hold, point, HOLD_SPEED_STEPS.length - 1, true);
        if (hold.armed) {
          setLocked({ playKey, rate: HOLD_SPEED_STEPS[hold.step] });
          triggerHaptic("medium");
        }
      }
      if (g.hold) stopHold();
      return;
    }
    if (g.mode === "scrub") {
      const target = scrubTarget.current;
      if (!cancelled && target != null) {
        videoRef.current?.seek(target, "mobile_gesture");
        playbackClock.publish(target);
      }
      setGestureScrubbing(false);
      scrubPreview.set(null);
      scrubTarget.current = null;
      if (g.playing && activeRef.current) videoRef.current?.play();
      return;
    }
    /* 手机画面由指针手势独占；只有未进入长按的普通纵滑可以在松手时切集或切剧。 */
    if (g.mode === "pan") {
      if (!cancelled && e) {
        const point = getHoldPoint(e.clientX, e.clientY, g.rect, g.rotation);
        const dy = point.y - g.startY;
        const dx2 = point.x - g.x;
        commitVerticalPan(dy, dx2, Math.max(1, Date.now() - (g.panAt || g.t)), g.dragged);
      } else if (g.dragged) {
        settleDrag?.(0);
      }
      return;
    }
    if (!cancelled && g.mode === "idle" && Date.now() - g.t < HOLD_DELAY_MS) {
      const first = lastTapRef.current;
      clearTap();
      if (first && first.zone === g.zone && Math.hypot(first.clientX - g.clientX, first.clientY - g.clientY) <= 48) {
        arm();
        if (g.zone === "center") videoRef.current?.toggle();
        else jump(g.zone);
      } else {
        const nextClean = !clean;
        const nextIdle = !idle;
        const wasFs = fs;
        const revealOnly = g.revealOnly;
        lastTapRef.current = {
          clean, idle, x: g.x, y: g.y, clientX: g.clientX, clientY: g.clientY, zone: g.zone,
          timer: window.setTimeout(() => {
            lastTapRef.current = null;
            if (revealOnly || !activeRef.current) return;
            setClean(nextClean);
            if (wasFs) setIdle(nextIdle);
          }, DOUBLE_TAP_MS),
        };
      }
    }
  };

  const cancelChromeSwipe = () => {
    const cur = chromeSwipe.current;
    chromeSwipe.current = null;
    if (cur?.dragged) settleDrag?.(0);
  };

  useEffect(() => {
    const cancel = () => {
      onUp(true);
      cancelChromeSwipe();
      resetBarScrub();
      pointersRef.current.clear();
      pinchRef.current = null;
      clearTap();
      window.clearTimeout(cueTimer.current);
      setCue(null);
    };
    if (!active) { setPanel(null); setTagMenu(false); }
    const onVisibility = () => {
      if (!document.hidden) return;
      cancel();
      setLocked(null);
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("orientationchange", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("orientationchange", cancel);
      window.removeEventListener("blur", cancel);
    };
    // Cancel in-flight touches when their player or geometry becomes stale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, controlsLocked, showHoldGuide, playKey, rotated, fs]);

  /* playUrl 解析完成只重置长按/横拖进度，不打断用户正在进行的纵向切滑。 */
  useEffect(() => {
    const g = gesture.current;
    if (!g || (g.mode !== "hold" && g.mode !== "scrub")) return;
    onUp(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playUrl]);

  useEffect(() => {
    if (holdEnabled) return;
    const g = gesture.current;
    if (!g) return;
    window.clearTimeout(g.timer ?? undefined);
    g.timer = null;
    if (g.mode === "hold") {
      gesture.current = null;
      if (g.hold) stopHold();
    }
  }, [holdEnabled]);

  useEffect(() => { setLocked(null); }, [playKey, active]);

  /* —— 进度条拖动（旋转舞台下按 Y 轴换算；pointerdown 缓存 rect 避免每帧强制回流） —— */
  const barPctAt = (clientX: number, clientY: number) => {
    const r = barRectRef.current ?? barRef.current?.getBoundingClientRect();
    if (!r) return null;
    const span = rotated ? r.height : r.width;
    if (!span) return null;
    const raw = rotated ? (clientY - r.top) / span : (clientX - r.left) / span;
    return Math.max(0, Math.min(1, raw));
  };
  const barSeekTo = (clientX: number, clientY: number) => {
    const pct = barPctAt(clientX, clientY);
    if (pct == null) return null;
    scrubPreview.set(pct);
    return pct;
  };
  useEffect(() => {
    resetBarScrub();
  }, [active, fs, clean, playKey]);

  const onBarDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType !== "touch") return;
    e.stopPropagation();
    barRef.current = e.currentTarget;
    barRectRef.current = e.currentTarget.getBoundingClientRect();
    videoRef.current?.trace("seek.input.down", { input: "mobile_bar" });
    barScrub.current = true;
    barPointerId.current = e.pointerId;
    setBarDragging(true);
    wake();
    lastBarWakeAtRef.current = Date.now();
    lastBarTraceAtRef.current = 0;
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* ignore */ }
    barSeekTo(e.clientX, e.clientY);
  };
  const onBarMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!barScrub.current || (barPointerId.current !== null && e.pointerId !== barPointerId.current)) return;
    e.stopPropagation();
    const now = Date.now();
    if (now - lastBarWakeAtRef.current >= 200) {
      lastBarWakeAtRef.current = now;
      wake();
    }
    if (now - lastBarTraceAtRef.current >= 200) {
      lastBarTraceAtRef.current = now;
      videoRef.current?.trace("seek.input.move", { input: "mobile_bar" });
    }
    barSeekTo(e.clientX, e.clientY);
  };
  const onBarUp = (e: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    if (!barScrub.current || (barPointerId.current !== null && e.pointerId !== barPointerId.current)) return;
    barScrub.current = false;
    barPointerId.current = null;
    e.stopPropagation();
    wake();
    const pct = !cancelled ? barPctAt(e.clientX, e.clientY) : null;
    barRectRef.current = null;
    if (pct != null && duration) {
      const target = pct * duration;
      videoRef.current?.trace("seek.input.up", { input: "mobile_bar", target });
      videoRef.current?.seek(target, "mobile_bar");
      playbackClock.publish(target);
    }
    setBarDragging(false);
    scrubPreview.set(null);
  };

  /* 移动端覆盖控件（标签、作者、集数、暂停钮、侧栏/底栏按钮）起手纵滑透传：
     点按与横向滚标签保持原行为，一旦锁定纵滑则接管跟手切页并抑制尾随 click。 */
  const onChromeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    suppressChromeClickUntil.current = 0;
    if (isDesktop || controlsLocked || !active || showHoldGuide || fs || document.hidden || e.button !== 0 || !e.isPrimary) return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target || target.closest("[data-playback-surface], [data-seek-bar], input, textarea, [contenteditable='true']")) return;
    chromeSwipe.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, t: Date.now(), axisAt: 0, axis: "none", dragged: false };
  };
  const onChromeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const s = chromeSwipe.current;
    if (!s || s.pointerId !== e.pointerId || s.axis === "horizontal") return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    if (s.axis === "none") {
      if (Math.abs(dx) > 10 && Math.abs(dx) >= Math.abs(dy)) {
        s.axis = "horizontal";
        return;
      }
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        s.axis = "vertical";
        s.axisAt = Date.now();
        wake();
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      } else {
        return;
      }
    }
    if (canScrollFeedForPan(dy)) {
      s.dragged = true;
      dragFeed?.(dy);
    } else if (s.dragged) {
      s.dragged = false;
      dragFeed?.(0);
    }
  };
  const onChromeUp = (e: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const s = chromeSwipe.current;
    if (!s || s.pointerId !== e.pointerId) return;
    chromeSwipe.current = null;
    if (s.axis !== "vertical") return;
    suppressChromeClickUntil.current = performance.now() + 400;
    if (cancelled) {
      if (s.dragged) settleDrag?.(0);
      return;
    }
    commitVerticalPan(e.clientY - s.y, e.clientX - s.x, Math.max(1, Date.now() - (s.axisAt || s.t)), s.dragged);
  };
  const onChromeClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!isDesktop && performance.now() < suppressChromeClickUntil.current) {
      suppressChromeClickUntil.current = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const chromeSwipeProps = isDesktop
    ? {}
    : {
        onPointerDown: onChromeDown,
        onPointerMove: onChromeMove,
        onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => onChromeUp(e, false),
        onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => onChromeUp(e, true),
        onLostPointerCapture: (e: ReactPointerEvent<HTMLDivElement>) => onChromeUp(e, true),
        onClickCapture: onChromeClickCapture,
      };

  return {
    zoom,
    liveZoomRef,
    setZoom,
    holdSpeed, lockedRate, cue, unlockSpeed,
    lockControls,
    scrubbing,
    scrubPreview,
    barRef,
    onDown,
    onMove,
    onUp,
    onBarDown,
    onBarMove,
    onBarUp,
    chromeSwipeProps,
  };
}
