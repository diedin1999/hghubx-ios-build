import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { registerOverlayBack } from "../../shared/lib/back";
import { setMobileImmersive, setMobileOrientation } from "../../shared/lib/mobileOrientation";
import {
  exitDocumentFullscreen, getFullscreenElement, onFullscreenChange,
  preferTauriWindowFullscreen, requestElementFullscreen, setTauriWindowFullscreen,
} from "../../shared/lib/fullscreen";
import { useFsOrientation } from "../playback/useFsOrientation";
import { isNativePipActive, subscribeNativePip } from "../playback/nativePip";
import type { VideoHandle } from "../playback";
import type { Detail } from "../../shared/api/types";
import { exitPortraitDock, getPortraitDockSnapshot } from "../../shared/model/portraitDock";
import type { Toast } from "../../shared/model/store";
import { resolveFullscreenEpisodeSwipe } from "./fullscreenEpisodeSwipe";
import {
  isAutoFullscreenSlab,
  resolveViewportLayout,
  useViewportLayout,
  type ViewportLayout,
} from "../../shared/lib/viewportLayout";
import { tr } from "../../shared/i18n";

export type PinchState = {
  d0: number;
  mx0: number;
  my0: number;
  s0: number;
  x0: number;
  y0: number;
  rect?: { left: number; top: number; width: number; height: number };
  rotation?: 0 | 90;
};
export type FeedPanel = "episodes" | "comments" | "article" | "detail" | "more" | null;

type DesktopStep = { kind: "episode"; ep: number } | { kind: "video" } | { kind: "blocked"; message: string };

/**
 * Measure the exact CSS layout height of the feed scroll container.
 * `clientHeight` rounds fractional CSS heights (e.g. 891.43px on 2.625x / 2.75x
 * Android or 125%/150% desktop DPI) to an integer, accumulating drift against
 * `%`-sized virtual spacers and `h-full` sections at deep indices.
 */
function measureFeedStepHeight(el: HTMLDivElement): number {
  const clientH = el.clientHeight;
  const rectH = el.getBoundingClientRect().height;
  if (Number.isFinite(rectH) && rectH > 0 && (clientH <= 0 || Math.abs(rectH - clientH) <= 1.5)) {
    return rectH;
  }
  return clientH > 0 ? clientH : 0;
}

function findFeedSection(el: HTMLDivElement, idx: number): HTMLElement | null {
  const target = String(idx);
  const children = el.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child instanceof HTMLElement && child.dataset.feedIndex === target) return child;
  }
  return null;
}

/**
 * Resolve the exact scrollTop that aligns `idx`'s rendered `<section>` flush with
 * the top of `el`, avoiding cumulative subpixel rounding across deep lists.
 */
function measureFeedItemTop(el: HTMLDivElement, idx: number, stepHeight?: number): number {
  if (idx <= 0) return 0;
  const h = stepHeight && stepHeight > 0 ? stepHeight : measureFeedStepHeight(el);
  const section = findFeedSection(el, idx);
  if (section && !section.classList.contains("hidden")) {
    const boxRect = el.getBoundingClientRect();
    const secRect = section.getBoundingClientRect();
    if (
      Number.isFinite(boxRect.height) && boxRect.height > 0
      && Number.isFinite(secRect.height) && secRect.height > 0
      && (el.clientHeight <= 0 || Math.abs(boxRect.height - el.clientHeight) <= 1.5)
    ) {
      const exact = el.scrollTop + (secRect.top - boxRect.top);
      if (Number.isFinite(exact) && exact >= 0) return exact;
    }
  }
  return h > 0 ? idx * h : 0;
}

function resolveFeedScrollIndex(el: HTMLDivElement, stepHeight: number, count: number): number {
  if (count <= 1 || stepHeight <= 0) return 0;
  const boxRect = el.getBoundingClientRect();
  if (
    Number.isFinite(boxRect.height) && boxRect.height > 0
    && (el.clientHeight <= 0 || Math.abs(boxRect.height - el.clientHeight) <= 1.5)
  ) {
    let bestIdx = -1;
    let bestDist = Infinity;
    const children = el.children;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (!(child instanceof HTMLElement) || child.dataset.feedIndex === undefined || child.classList.contains("hidden")) continue;
      const idx = Number(child.dataset.feedIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= count) continue;
      const dist = Math.abs(child.getBoundingClientRect().top - boxRect.top);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
      }
    }
    if (bestIdx >= 0 && bestDist <= stepHeight * 0.6) return bestIdx;
  }
  return Math.max(0, Math.min(count - 1, Math.round(el.scrollTop / stepHeight)));
}

type Args = {
  playerRootRef: RefObject<HTMLDivElement | null>;
  boxRef: RefObject<HTMLDivElement | null>;
  videoRef: RefObject<VideoHandle | null>;
  pinchRef: RefObject<PinchState | null>;
  videoIds: number[];
  effectiveVideoIds: number[];
  startIndex: number;
  mode: "home" | "context";
  kind: "video" | "post";
  active: boolean;
  isItemAllowed: (id: number | undefined) => boolean;
  isDesktop: boolean;
  iosDuoEnabled?: boolean;
  fs: boolean;
  setFs: (v: boolean) => void;
  setClean: (v: boolean) => void;
  paused: boolean;
  wake: () => void;
  swipeEp: boolean;
  curIdHint?: number;
  epMap: Record<number, number>;
  setEpMap: Dispatch<SetStateAction<Record<number, number>>>;
  details: Partial<Record<number, Detail>>;
  canSelectEpisodes: boolean;
  setPanel: Dispatch<SetStateAction<FeedPanel>>;
  onNearEnd?: () => void;
  toast?: (msg: string, icon?: Toast["icon"], tag?: string) => void;
};

export function useFeedViewport({
  playerRootRef, boxRef, videoRef, pinchRef, videoIds, effectiveVideoIds, startIndex, mode, kind, active, isItemAllowed,
  isDesktop, iosDuoEnabled = !isDesktop, fs, setFs, setClean, paused, wake, swipeEp, epMap, setEpMap, details, canSelectEpisodes, setPanel, onNearEnd, toast,
}: Args) {
  const [position, setPosition] = useState(() => ({ id: videoIds[startIndex], index: startIndex }));
  const index = useMemo(() => {
    if (!effectiveVideoIds.length) return -1;
    const anchored = effectiveVideoIds.indexOf(position.id);
    if (anchored >= 0) return anchored;
    // Only find a replacement after removal, not on every playback/UI update.
    const source = videoIds.indexOf(position.id);
    if (source >= 0) {
      const visible = new Set(effectiveVideoIds);
      for (let i = source + 1; i < videoIds.length; i++) {
        if (visible.has(videoIds[i])) return effectiveVideoIds.indexOf(videoIds[i]);
      }
      for (let i = source - 1; i >= 0; i--) {
        if (visible.has(videoIds[i])) return effectiveVideoIds.indexOf(videoIds[i]);
      }
    }
    return Math.max(0, Math.min(position.index, effectiveVideoIds.length - 1));
  }, [effectiveVideoIds, videoIds, position.id, position.index]);

  const idsRef = useRef(effectiveVideoIds);
  idsRef.current = effectiveVideoIds;
  const setIndex = useCallback((next: number) => {
    const id = idsRef.current[next];
    if (id !== undefined) setPosition({ id, index: next });
  }, []);

  const [renderIndex, setRenderIndex] = useState(startIndex);
  const renderIndexRef = useRef(renderIndex);
  renderIndexRef.current = renderIndex;
  const onNearEndRef = useRef(onNearEnd);
  onNearEndRef.current = onNearEnd;
  const [nativeFs, setNativeFs] = useState(() => !!getFullscreenElement());
  const [fallbackFs, setFallbackFs] = useState(false);
  const fallbackFsRef = useRef(false);
  const fsTokenRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const mountedRef = useRef(true);
  const fullscreen = nativeFs || (isDesktop && active && fallbackFs);
  /* 系统是否真的转成了横屏（iOS 原生旋转后为 true） */
  const [vpLandscape, setVpLandscape] = useState(
    () => typeof window !== "undefined" && window.innerWidth > window.innerHeight,
  );
  const forcedOrientationRef = useRef(false);
  const duo = useViewportLayout(!isDesktop && iosDuoEnabled);
  const lastDuoRef = useRef<ViewportLayout>(duo);
  const viewportRef = useRef({
    w: typeof window !== "undefined" ? window.innerWidth : 0,
    h: typeof window !== "undefined" ? window.innerHeight : 0,
    isLand: typeof window !== "undefined" && window.innerWidth > window.innerHeight,
    canAutoFs: typeof window !== "undefined"
      ? isAutoFullscreenSlab(window.innerWidth, window.innerHeight, !isDesktop && iosDuoEnabled ? duo.splitMode : "none")
      : false,
  });
  const manualExitInLandRef = useRef(false);
  const exitedByViewportRef = useRef(false);
  const suppressAndroidBounceUntilRef = useRef(0);
  const onViewportChangeRef = useRef<(() => void) | null>(null);
  const syncViewportIfChanged = useCallback(() => {
    if (isDesktop || typeof window === "undefined") return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (vw > 0 && vh > 0 && (Math.abs(vw - viewportRef.current.w) > 1 || Math.abs(vh - viewportRef.current.h) > 1)) {
      onViewportChangeRef.current?.();
    }
  }, [isDesktop]);
  const [orientTransition, setOrientTransition] = useState<"idle" | "enter-landscape" | "settling">("idle");
  const orientTimerRef = useRef(0);
  const startOrientTransition = useCallback((kind: "enter-landscape" | "settling", ms: number) => {
    if (isDesktop) return;
    window.clearTimeout(orientTimerRef.current);
    setOrientTransition(kind);
    orientTimerRef.current = window.setTimeout(() => setOrientTransition("idle"), ms);
  }, [isDesktop]);
  /* 进出全屏过渡期多次续播，防止 iOS 把播放打断 */
  const keepAliveTimers = useRef<number[]>([]);
  /* 竖屏下看横屏视频：contain = 完整显示，cover = 放大铺满 */
  const [portraitFit, setPortraitFit] = useState<"contain" | "cover">("contain");

  const curId = effectiveVideoIds[index];
  const allowed = isItemAllowed(curId);
  const episodes = curId !== undefined ? details[curId]?.episodes : undefined;
  const totalEpisodes = episodes?.length ?? 0;
  const currentEpisode = curId !== undefined ? epMap[curId] || 1 : 1;
  const desktopEpisodeIndex = useMemo(
    () => isDesktop ? episodes?.findIndex((ep) => ep.ep_num === currentEpisode) ?? -1 : -1,
    [isDesktop, episodes, currentEpisode],
  );

  /* 移动画面上的纵划由手势 hook 在抬手时判定，优先切集还是切剧取决于设置。
     这里仍处理列表平滑定位、桌面滚动和画面以外的列表滚动。 */
  const idxRef = useRef(index);
  idxRef.current = index;
  const anchoredScroll = useRef<number | null>(null);
  const fsRef = useRef(fs);
  fsRef.current = fs;
  const lastBoxHeightRef = useRef(0);
  const suppressScrollUntilRef = useRef(0);
  /* 桌面原生/回退全屏由 fullscreen 跟踪，不经过 store.fs；滚动判定与重锚都要认它，
     否则全屏改变容器高度后 onScroll 会按旧像素偏移算出别的条目（#180-3）。 */
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const swipeTimer = useRef(0);
  const goSettleTimer = useRef(0);
  const pendingGoRef = useRef<{ target: number; id: number; el: HTMLDivElement; height: number; targetTop: number; deadline: number } | null>(null);
  const scrollAnimRef = useRef<{ raf: number; target: number; id: number; el: HTMLDivElement; height: number } | null>(null);
  const draggingRef = useRef(false);
  const dragRafRef = useRef(0);
  const dragHeightRef = useRef(0);
  const dragBaseTopRef = useRef<number | null>(null);
  const dragPendingRef = useRef<{ el: HTMLDivElement; top: number } | null>(null);
  const cancelDragRaf = useCallback(() => {
    if (dragRafRef.current) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = 0;
    }
    dragPendingRef.current = null;
  }, []);
  const clearGoSettle = useCallback(() => {
    window.clearTimeout(goSettleTimer.current);
    goSettleTimer.current = 0;
    pendingGoRef.current = null;
    if (scrollAnimRef.current) {
      window.cancelAnimationFrame(scrollAnimRef.current.raf);
      scrollAnimRef.current = null;
    }
    cancelDragRaf();
    dragHeightRef.current = 0;
    dragBaseTopRef.current = null;
    draggingRef.current = false;
  }, [cancelDragRaf]);
  const suppressScroll = useCallback((ms = 450) => {
    window.clearTimeout(swipeTimer.current);
    clearGoSettle();
    suppressScrollUntilRef.current = Math.max(suppressScrollUntilRef.current, performance.now() + ms);
  }, [clearGoSettle]);
  const lastAnchorRef = useRef<{
    box: HTMLDivElement | null;
    index: number;
    fs: boolean;
    fullscreen: boolean;
    vpLandscape: boolean;
    pose: ViewportLayout["pose"];
    orientTransition: "idle" | "enter-landscape" | "settling";
    allowed: boolean;
  } | null>(null);
  const needsReanchorRef = useRef(true);
  const anchorVerifyRafRef = useRef(0);
  useEffect(() => () => {
    if (anchorVerifyRafRef.current) {
      window.cancelAnimationFrame(anchorVerifyRafRef.current);
      anchorVerifyRafRef.current = 0;
    }
  }, []);
  useLayoutEffect(() => {
    const id = effectiveVideoIds[index];
    if (id !== undefined && (position.id !== id || position.index !== index)) {
      setPosition({ id, index });
      setRenderIndex(index);
    }
    clearGoSettle();
    if (!active) return;
    const box = boxRef.current;
    if (!box) return;
    const prev = lastAnchorRef.current;
    const geometryUnchanged = Boolean(
      !needsReanchorRef.current
      && prev
      && prev.box === box
      && prev.index === index
      && prev.fs === fs
      && prev.fullscreen === fullscreen
      && prev.vpLandscape === vpLandscape
      && prev.pose === duo.pose
      && prev.orientTransition === orientTransition
      && prev.allowed === allowed
      && lastBoxHeightRef.current > 0,
    );
    const anchorNow = (targetBox: HTMLDivElement) => {
      const h = measureFeedStepHeight(targetBox);
      if (h > 0) lastBoxHeightRef.current = h;
      const isFs = fsRef.current || fullscreenRef.current;
      if (!isFs && h <= 0) return;
      const top = isFs ? 0 : measureFeedItemTop(targetBox, idxRef.current, h);
      if (Math.abs(targetBox.scrollTop - top) > 1) {
        anchoredScroll.current = top;
        targetBox.scrollTop = top;
      }
    };
    if (geometryUnchanged) {
      // Returning to an unchanged warm tab must not trigger a synchronous reflow inside commitLayoutEffects;
      // verify scrollTop asynchronously on the next frame in case the browser reset scroll while hibernated.
      if (!anchorVerifyRafRef.current && typeof window.requestAnimationFrame === "function") {
        anchorVerifyRafRef.current = window.requestAnimationFrame(() => {
          anchorVerifyRafRef.current = 0;
          if (!activeRef.current || boxRef.current !== box) return;
          anchorNow(box);
        });
      }
      return;
    }
    if (anchorVerifyRafRef.current) {
      window.cancelAnimationFrame(anchorVerifyRafRef.current);
      anchorVerifyRafRef.current = 0;
    }
    needsReanchorRef.current = false;
    lastAnchorRef.current = { box, index, fs, fullscreen, vpLandscape, pose: duo.pose, orientTransition, allowed };
    // The scroll container is recreated after the tag gate/one-time prompt.
    // Anchor by content ID before paint, including a nonzero starting position.
    anchorNow(box);
  }, [boxRef, effectiveVideoIds, index, position.id, position.index, allowed, active, fs, fullscreen, vpLandscape, duo.pose, orientTransition, clearGoSettle]);

  /* 容器高度变化（横竖屏旋转、进出全屏、地址栏/分屏缩放）时立刻按当前 index 重锚 scrollTop，
     防止浏览器在布局重排期间派发的 scroll 事件拿旧 scrollTop / 新 clientHeight 错切视频（#337）。 */
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => {
      if (!activeRef.current) {
        needsReanchorRef.current = true;
        return;
      }
      syncViewportIfChanged();
      const box = boxRef.current;
      if (!box) return;
      const h = measureFeedStepHeight(box);
      if (h <= 0) return;
      const heightDelta = Math.abs(h - lastBoxHeightRef.current);
      if (lastBoxHeightRef.current > 0 && heightDelta <= 0.01) return;
      lastBoxHeightRef.current = h;
      const top = (fsRef.current || fullscreenRef.current) ? 0 : measureFeedItemTop(box, idxRef.current, h);
      if (heightDelta > 1 || Math.abs(box.scrollTop - top) > 1) {
        suppressScroll(350);
        if (Math.abs(box.scrollTop - top) > 1) {
          anchoredScroll.current = top;
          box.scrollTop = top;
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [boxRef, syncViewportIfChanged, suppressScroll, allowed]);

  const resolveSwipe = useCallback((target: number) => {
    const prev = idxRef.current;
    if (target === prev) return;
    clearGoSettle();
    idxRef.current = target;
    setIndex(target);
  }, [clearGoSettle, setIndex]);

  /* 移动端容器改为程序化 overflow-hidden，通过确定性 rAF 动画完成切页与回弹，
     彻底规避 iOS WKWebView 原生 UIScrollView 与 scroll-snap-mandatory 冲突导致的半屏停顿。 */
  const animateMobileScroll = useCallback((el: HTMLDivElement, target: number, targetId: number, durationMs?: number) => {
    window.clearTimeout(swipeTimer.current);
    clearGoSettle();
    const h = measureFeedStepHeight(el);
    if (h <= 0) return;
    const targetTop = measureFeedItemTop(el, target, h);
    const startTop = el.scrollTop;
    const dist = targetTop - startTop;
    const finish = () => {
      scrollAnimRef.current = null;
      anchoredScroll.current = targetTop;
      if (Math.abs(el.scrollTop - targetTop) > 0.5) el.scrollTop = targetTop;
      setRenderIndex(target);
      if (onNearEndRef.current && mode === "home" && target >= idsRef.current.length - 3) onNearEndRef.current();
      resolveSwipe(target);
    };
    const reduced = typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    const hidden = typeof document !== "undefined" && document.hidden;
    if (Math.abs(dist) <= 1 || reduced || hidden || typeof window.requestAnimationFrame !== "function") {
      finish();
      return;
    }
    const dur = durationMs ?? Math.round(Math.max(140, Math.min(240, (Math.abs(dist) / h) * 200 + 40)));
    const startTime = performance.now();
    const anim = { raf: 0, target, id: targetId, el, height: h };
    scrollAnimRef.current = anim;
    const step = (now: number) => {
      if (scrollAnimRef.current !== anim) return;
      const liveH = measureFeedStepHeight(el);
      if (!activeRef.current || fsRef.current || fullscreenRef.current || pinchRef.current
        || performance.now() < suppressScrollUntilRef.current
        || boxRef.current !== el || liveH <= 0 || Math.abs(liveH - h) > 1
        || idsRef.current[target] !== targetId) {
        scrollAnimRef.current = null;
        return;
      }
      const progress = Math.min(1, (now - startTime) / dur);
      const eased = 1 - Math.pow(1 - progress, 3);
      const nextTop = progress >= 1 ? targetTop : startTop + dist * eased;
      anchoredScroll.current = nextTop;
      el.scrollTop = nextTop;
      if (progress < 1) {
        anim.raf = window.requestAnimationFrame(step);
      } else {
        finish();
      }
    };
    anim.raf = window.requestAnimationFrame(step);
  }, [boxRef, pinchRef, clearGoSettle, mode, resolveSwipe]);

  /* 若桌面端或其他引擎的 smooth scrollTo 与 snap-mandatory 冲突在中途停住，
     在滚动停顿或超时上限后把位置收敛回目标整数页。 */
  const scheduleGoSettle = useCallback((delayMs: number) => {
    window.clearTimeout(goSettleTimer.current);
    goSettleTimer.current = window.setTimeout(() => {
      const pending = pendingGoRef.current;
      pendingGoRef.current = null;
      goSettleTimer.current = 0;
      if (!pending || !activeRef.current || fsRef.current || fullscreenRef.current || pinchRef.current
        || performance.now() < suppressScrollUntilRef.current) return;
      const { target, id, el, height } = pending;
      const liveH = measureFeedStepHeight(el);
      if (boxRef.current !== el || liveH <= 0 || Math.abs(liveH - height) > 1) return;
      if (idsRef.current[target] !== id) return;
      const targetTop = measureFeedItemTop(el, target, liveH);
      if (Math.abs(el.scrollTop - targetTop) > 1) {
        anchoredScroll.current = targetTop;
        el.scrollTop = targetTop;
      }
      window.clearTimeout(swipeTimer.current);
      setRenderIndex(target);
      if (onNearEndRef.current && mode === "home" && target >= idsRef.current.length - 3) onNearEndRef.current();
      resolveSwipe(target);
    }, Math.max(0, delayMs));
  }, [boxRef, pinchRef, mode, resolveSwipe]);

  /* 滚动定位 */
  const onScroll = useCallback(() => {
    if (!activeRef.current || fsRef.current || fullscreenRef.current || pinchRef.current || isNativePipActive()) return;
    const el = boxRef.current;
    if (!el) return;
    const h = measureFeedStepHeight(el);
    if (h <= 0) return;
    if (performance.now() < suppressScrollUntilRef.current) {
      const top = measureFeedItemTop(el, idxRef.current, h);
      if (Math.abs(el.scrollTop - top) > 1) {
        anchoredScroll.current = top;
        el.scrollTop = top;
      }
      return;
    }
    if (lastBoxHeightRef.current > 0 && Math.abs(h - lastBoxHeightRef.current) > 1) {
      lastBoxHeightRef.current = h;
      suppressScroll(350);
      const top = measureFeedItemTop(el, idxRef.current, h);
      anchoredScroll.current = top;
      el.scrollTop = top;
      return;
    }
    lastBoxHeightRef.current = h;
    if (scrollAnimRef.current || draggingRef.current) return;
    if (anchoredScroll.current !== null) {
      const top = anchoredScroll.current;
      anchoredScroll.current = null;
      if (Math.abs(el.scrollTop - top) <= 1) return;
    }
    const pending = pendingGoRef.current;
    if (pending) {
      if (pending.el !== el || Math.abs(h - pending.height) > 1 || idsRef.current[pending.target] !== pending.id) {
        clearGoSettle();
      } else if (Math.abs(el.scrollTop - pending.targetTop) <= 1) {
        const target = pending.target;
        clearGoSettle();
        window.clearTimeout(swipeTimer.current);
        if (renderIndexRef.current !== target) {
          renderIndexRef.current = target;
          setRenderIndex(target);
        }
        if (onNearEndRef.current && mode === "home" && target >= idsRef.current.length - 3) onNearEndRef.current();
        resolveSwipe(target);
        return;
      } else {
        /* 保持待定切页守卫直到到达目标或超时收敛，避免 150ms swipeTimer 抢跑清掉守卫。 */
        window.clearTimeout(swipeTimer.current);
        scheduleGoSettle(Math.min(260, Math.max(0, pending.deadline - performance.now())));
        return;
      }
    }
    const i = resolveFeedScrollIndex(el, h, effectiveVideoIds.length);
    const id = idsRef.current[i];
    if (id === undefined) return;
    if (renderIndexRef.current !== i) {
      renderIndexRef.current = i;
      setRenderIndex(i);
    }
    if (onNearEndRef.current && mode === "home" && i >= effectiveVideoIds.length - 3) onNearEndRef.current();
    window.clearTimeout(swipeTimer.current);
    swipeTimer.current = window.setTimeout(() => {
      // A layout transition can change the geometry before resize/scroll is delivered.
      // A queued scroll may only commit against the same active, stable list.
      const liveH = boxRef.current === el ? measureFeedStepHeight(el) : 0;
      if (!activeRef.current || fsRef.current || fullscreenRef.current || pinchRef.current
        || scrollAnimRef.current || draggingRef.current
        || performance.now() < suppressScrollUntilRef.current || boxRef.current !== el
        || liveH <= 0 || Math.abs(liveH - h) > 1
        || resolveFeedScrollIndex(el, liveH, idsRef.current.length) !== i
        || idsRef.current[i] !== id) return;
      const targetTop = measureFeedItemTop(el, i, liveH);
      if (Math.abs(el.scrollTop - targetTop) > 1) {
        anchoredScroll.current = targetTop;
        el.scrollTop = targetTop;
      }
      resolveSwipe(i);
    }, 150);
  }, [boxRef, pinchRef, effectiveVideoIds.length, resolveSwipe, suppressScroll, clearGoSettle, scheduleGoSettle, mode]);

  const go = useCallback((delta: number) => {
    if (!effectiveVideoIds.length) return;
    const base = scrollAnimRef.current?.target ?? pendingGoRef.current?.target ?? idxRef.current;
    const next = Math.max(0, Math.min(effectiveVideoIds.length - 1, base + delta));
    if (fs || fullscreenRef.current || isNativePipActive() || (typeof document !== "undefined" && document.hidden)) {
      clearGoSettle();
      resolveSwipe(next);
      return;
    }
    const el = boxRef.current;
    if (!el) return;
    const h = measureFeedStepHeight(el);
    if (h <= 0) return;
    const targetId = idsRef.current[next];
    if (targetId === undefined) return;
    if (!isDesktop) {
      animateMobileScroll(el, next, targetId, next === idxRef.current ? 160 : undefined);
      return;
    }
    const targetTop = measureFeedItemTop(el, next, h);
    if (next === idxRef.current) {
      clearGoSettle();
      if (Math.abs(el.scrollTop - targetTop) > 1) {
        anchoredScroll.current = targetTop;
        el.scrollTop = targetTop;
      }
      return;
    }
    anchoredScroll.current = null;
    pendingGoRef.current = { target: next, id: targetId, el, height: h, targetTop, deadline: performance.now() + 900 };
    el.scrollTo({ top: targetTop, behavior: "smooth" });
    scheduleGoSettle(550);
  }, [boxRef, fs, isDesktop, effectiveVideoIds.length, resolveSwipe, clearGoSettle, animateMobileScroll, scheduleGoSettle]);

  const dragFeed = useCallback((dy: number) => {
    if (isDesktop || !activeRef.current || fsRef.current || fullscreenRef.current || pinchRef.current
      || scrollAnimRef.current || performance.now() < suppressScrollUntilRef.current) return;
    const el = boxRef.current;
    if (!el) return;
    const baseIdx = idxRef.current;
    const maxIdx = Math.max(0, idsRef.current.length - 1);
    let h = draggingRef.current && dragHeightRef.current > 0 ? dragHeightRef.current : 0;
    let baseTop = draggingRef.current && dragBaseTopRef.current !== null ? dragBaseTopRef.current : -1;
    if (h <= 0 || baseTop < 0) {
      h = measureFeedStepHeight(el);
      if (h <= 0) return;
      baseTop = measureFeedItemTop(el, baseIdx, h);
      if (dy !== 0) {
        dragHeightRef.current = h;
        dragBaseTopRef.current = baseTop;
      }
    }
    if (dy === 0) {
      cancelDragRaf();
      dragHeightRef.current = 0;
      dragBaseTopRef.current = null;
      draggingRef.current = false;
      if (Math.abs(el.scrollTop - baseTop) > 0.5) {
        anchoredScroll.current = baseTop;
        el.scrollTop = baseTop;
      }
      return;
    }
    draggingRef.current = true;
    window.clearTimeout(swipeTimer.current);
    const clampedOffset = Math.max(-h * 0.92, Math.min(h * 0.92, -dy));
    const maxTop = baseIdx >= maxIdx ? baseTop : baseTop + h;
    const nextTop = Math.max(0, Math.min(maxTop, baseTop + clampedOffset));
    if (typeof window.requestAnimationFrame !== "function") {
      anchoredScroll.current = nextTop;
      el.scrollTop = nextTop;
      return;
    }
    dragPendingRef.current = { el, top: nextTop };
    if (!dragRafRef.current) {
      dragRafRef.current = window.requestAnimationFrame(() => {
        dragRafRef.current = 0;
        const pending = dragPendingRef.current;
        dragPendingRef.current = null;
        if (!pending || !draggingRef.current || !activeRef.current || fsRef.current || fullscreenRef.current
          || pinchRef.current || scrollAnimRef.current || performance.now() < suppressScrollUntilRef.current
          || boxRef.current !== pending.el) return;
        anchoredScroll.current = pending.top;
        pending.el.scrollTop = pending.top;
      });
    }
  }, [boxRef, isDesktop, pinchRef, cancelDragRaf]);

  const settleDrag = useCallback((dir: -1 | 0 | 1) => {
    const pending = dragPendingRef.current;
    cancelDragRaf();
    dragHeightRef.current = 0;
    dragBaseTopRef.current = null;
    draggingRef.current = false;
    if (dir !== 0) {
      if (pending && !isDesktop && activeRef.current && !fsRef.current && !fullscreenRef.current
        && !pinchRef.current && !scrollAnimRef.current && performance.now() >= suppressScrollUntilRef.current
        && boxRef.current === pending.el) {
        anchoredScroll.current = pending.top;
        pending.el.scrollTop = pending.top;
      }
      go(dir);
      return;
    }
    if (isDesktop || !activeRef.current || fsRef.current || fullscreenRef.current) return;
    const el = boxRef.current;
    const curIdx = idxRef.current;
    const curId = idsRef.current[curIdx];
    const h = el ? measureFeedStepHeight(el) : 0;
    if (!el || h <= 0 || curId === undefined) return;
    const curTop = measureFeedItemTop(el, curIdx, h);
    if (Math.abs(el.scrollTop - curTop) > 1) {
      animateMobileScroll(el, curIdx, curId, 160);
    }
  }, [boxRef, isDesktop, pinchRef, cancelDragRaf, go, animateMobileScroll]);

  const resolveDesktopStep = useCallback((dir: number, inFullscreen: boolean): DesktopStep => {
    // Fullscreen on desktop has always kept a multi-episode video in its series.
    const episodeMode = swipeEp || (inFullscreen && (!episodes || totalEpisodes > 1));
    if (kind !== "video" || curId === undefined || !canSelectEpisodes || !episodeMode) return { kind: "video" };
    if (!episodes) return { kind: "blocked", message: tr("feed.episodesAreNotAvailableYet") };
    if (!totalEpisodes) return { kind: "video" };
    if (desktopEpisodeIndex < 0) return { kind: "blocked", message: tr("feed.selectAnEpisodeFirst") };
    const next = episodes[desktopEpisodeIndex + dir];
    if (next) return { kind: "episode", ep: next.ep_num };
    if (inFullscreen) {
      return { kind: "blocked", message: dir < 0 ? tr("feed.alreadyAtTheFirstEpisode") : tr("feed.alreadyAtTheLastEpisode") };
    }
    return { kind: "video" };
  }, [swipeEp, kind, curId, canSelectEpisodes, episodes, totalEpisodes, desktopEpisodeIndex]);

  const stepDir = useCallback((dir: number) => {
    if (isDesktop) {
      const step = resolveDesktopStep(dir, fs || fullscreenRef.current);
      if (step.kind === "video") go(dir);
      else if (step.kind === "blocked") toast?.(step.message, "info", "playback-hint");
      else if (curId !== undefined) {
        setEpMap((m) => ({ ...m, [curId]: step.ep }));
        setPanel(null);
        toast?.(tr("feed.ep2", step.ep, ` / ${totalEpisodes}`), "info", "playback-hint");
      }
      return;
    }
    if ((fs || fullscreenRef.current) && kind === "video" && curId !== undefined && (swipeEp || totalEpisodes > 1)) {
      const ep = epMap[curId] || 1;
      const result = resolveFullscreenEpisodeSwipe(ep, totalEpisodes, dir === 1 ? -1 : 1);
      if (result && "message" in result) {
        toast?.(result.message, "info", "playback-hint");
        return;
      }
      if (result) {
        setEpMap((m) => ({ ...m, [curId]: result.target }));
        setPanel(null);
        toast?.(tr("feed.ep2", result.target, totalEpisodes ? ` / ${totalEpisodes}` : ""), "info", "playback-hint");
        return;
      }
    }
    if (swipeEp && kind === "video" && curId !== undefined) {
      const ep = epMap[curId] || 1;
      const want = dir === 1 ? (totalEpisodes > 1 && ep < totalEpisodes ? ep + 1 : 0) : (ep > 1 ? ep - 1 : 0);
      if (want) {
        setEpMap((m) => ({ ...m, [curId]: want }));
        setPanel(null);
        toast?.(tr("feed.ep2", want, totalEpisodes ? ` / ${totalEpisodes}` : ""), "info", "playback-hint");
        return;
      }
    }
    go(dir);
  }, [isDesktop, resolveDesktopStep, fs, swipeEp, kind, epMap, curId, totalEpisodes, setEpMap, setPanel, go, toast]);

  /* 移动端（overflow-hidden）与桌面端开启「上下划切集」或全屏时，拦截播放区滚轮/触控板纵向滚动并转为 stepDir：
     桌面端 touch-action:none 不影响 wheel 事件，移动端则兼容外接触控板/鼠标滚轮切剧。 */
  const stepDirRef = useRef(stepDir);
  stepDirRef.current = stepDir;
  const wheelStateRef = useRef({ acc: 0, lastAt: 0, lockedUntil: 0, lockDir: 0 });
  useEffect(() => {
    if (!active) return undefined;
    const el = boxRef.current;
    if (!el) return undefined;
    const intercept = !isDesktop || fullscreen || (swipeEp && kind === "video");
    if (!intercept) return undefined;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * (el.clientHeight || 600) : e.deltaY;
      const dx = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaMode === 2 ? e.deltaX * (el.clientWidth || 800) : e.deltaX;
      if (Math.abs(dy) <= Math.abs(dx)) return;
      e.preventDefault();
      window.clearTimeout(swipeTimer.current);
      const now = Date.now();
      const s = wheelStateRef.current;
      const dir = dy > 0 ? 1 : -1;
      if (now - s.lastAt > 180 || (s.lockDir !== 0 && dir !== s.lockDir)) {
        s.acc = 0;
        s.lockedUntil = 0;
        s.lockDir = 0;
      }
      s.lastAt = now;
      if (now < s.lockedUntil) return;
      s.acc += dy;
      if (Math.abs(s.acc) < 36) return;
      s.acc = 0;
      s.lockedUntil = now + 260;
      s.lockDir = dir;
      stepDirRef.current(dir);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [boxRef, isDesktop, active, allowed, fullscreen, swipeEp, kind]);

  const hasAdjacentVideo = (dir: number) => index + dir >= 0 && index + dir < effectiveVideoIds.length;
  const canStep = (dir: number) => {
    const step = resolveDesktopStep(dir, fs || fullscreen);
    return step.kind === "episode" || (step.kind === "video" && hasAdjacentVideo(dir));
  };
  const nextStep = isDesktop ? resolveDesktopStep(1, fs || fullscreen) : null;
  const desktopNext = {
    disabled: !nextStep || nextStep.kind === "blocked" || (nextStep.kind === "video" && !hasAdjacentVideo(1)),
    title: nextStep?.kind === "blocked" ? nextStep.message
      : nextStep?.kind === "episode" ? tr("feed.nextEp") : tr("feed.nextVideo"),
  };

  /* 进出全屏：iOS 会在这时把播放打断，过渡期多补几次 play()（用户主动暂停时不恢复） */
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const keepAlive = useCallback(() => {
    for (const t of keepAliveTimers.current) window.clearTimeout(t);
    keepAliveTimers.current = [];
    if (pausedRef.current) return;
    for (const delay of [50, 150, 300, 500, 800, 1200]) {
      keepAliveTimers.current.push(window.setTimeout(() => {
        const v = videoRef.current?.el();
        if (!pausedRef.current && v && v.paused) videoRef.current?.play();
      }, delay) as unknown as number);
    }
  }, [videoRef]);

  const closeFallbackFs = useCallback(() => {
    fsTokenRef.current++;
    if (!fallbackFsRef.current) return;
    fallbackFsRef.current = false;
    setFallbackFs(false);
    if (typeof document !== "undefined") delete document.documentElement.dataset.desktopFs;
    setTauriWindowFullscreen(false);
  }, []);

  useEffect(() => onFullscreenChange(() => {
    const on = !!getFullscreenElement();
    suppressScroll();
    setNativeFs(on);
    if (on && fallbackFsRef.current) closeFallbackFs();
  }), [closeFallbackFs, suppressScroll]);

  useLayoutEffect(() => {
    if (!active || !isDesktop) closeFallbackFs();
  }, [active, isDesktop, closeFallbackFs]);

  useLayoutEffect(() => {
    if (!isDesktop || !active || !fallbackFs) return undefined;
    document.documentElement.dataset.desktopFs = "true";
    const removeBack = registerOverlayBack(() => {
      closeFallbackFs();
      keepAlive();
      return true;
    });
    return () => {
      removeBack();
      delete document.documentElement.dataset.desktopFs;
    };
  }, [isDesktop, active, fallbackFs, closeFallbackFs, keepAlive]);

  const toggleFull = useCallback(() => {
    const el = playerRootRef.current ?? boxRef.current?.parentElement;
    if (!el) return;
    suppressScroll(500);
    if (getFullscreenElement() || fallbackFsRef.current) {
      fsTokenRef.current++;
      closeFallbackFs();
      if (getFullscreenElement()) void exitDocumentFullscreen().catch(() => {});
      keepAlive();
      return;
    }
    /* 固定已经生效的当前条目，不让待定滚动影响窗口全屏切换。 */
    const box = boxRef.current;
    if (box) {
      const h = measureFeedStepHeight(box);
      const top = measureFeedItemTop(box, idxRef.current, h || 1);
      anchoredScroll.current = top;
      box.scrollTop = top;
    }
    wake();
    keepAlive();
    const token = ++fsTokenRef.current;
    const dock = isDesktop ? getPortraitDockSnapshot() : null;
    const needExitPortraitDock = Boolean(dock && (dock.active || dock.busy));
    const enterDesktopFullscreen = () => {
      if (!mountedRef.current || fsTokenRef.current !== token || !activeRef.current) return;
      if (isDesktop && preferTauriWindowFullscreen()) {
        fallbackFsRef.current = true;
        setFallbackFs(true);
        setTauriWindowFullscreen(true);
        return;
      }
      void (async () => {
        try {
          await requestElementFullscreen(el);
          if (!mountedRef.current || fsTokenRef.current !== token || !activeRef.current) return;
          if (getFullscreenElement() === el) return;
        } catch {
          /* WebView without Element Fullscreen API falls back to window fullscreen. */
        }
        if (!mountedRef.current || fsTokenRef.current !== token || !activeRef.current || !isDesktop) return;
        fallbackFsRef.current = true;
        setFallbackFs(true);
        setTauriWindowFullscreen(true);
      })();
    };
    if (needExitPortraitDock) {
      void exitPortraitDock({ restoreMaximized: false }).then(() => {
        enterDesktopFullscreen();
      });
      return;
    }
    enterDesktopFullscreen();
  }, [playerRootRef, boxRef, closeFallbackFs, keepAlive, wake, isDesktop, suppressScroll]);

  const requestLandscapeOrientation = useCallback(() => {
    if (isDesktop || viewportRef.current.isLand) return;
    forcedOrientationRef.current = true;
    setMobileOrientation(true);
  }, [isDesktop]);

  const hasAndroidOrientationBridge = () =>
    typeof window !== "undefined"
    && typeof (window as Window & { __HG_ANDROID__?: { setOrientation?: unknown } }).__HG_ANDROID__?.setOrientation === "function";

  const enterFs = useCallback((landscape: boolean) => {
    /* 全屏按钮属于当前已激活条目。即使高度未变，系统回弹或待定吸附的
       scrollTop 也不代表已切剧；取消待定滚动，保留当前条目（#350、#337）。 */
    manualExitInLandRef.current = false;
    suppressAndroidBounceUntilRef.current = 0;
    fsRef.current = true;
    suppressScroll(500);
    setClean(false);
    setFs(true);
    if (!isDesktop) {
      const cssRotate = landscape && !viewportRef.current.isLand;
      startOrientTransition(cssRotate ? "enter-landscape" : "settling", cssRotate ? 300 : 180);
      setMobileImmersive(true);
    }
    wake();
    keepAlive();
    if (!isDesktop && landscape) requestLandscapeOrientation();
  }, [isDesktop, keepAlive, suppressScroll, setClean, setFs, wake, requestLandscapeOrientation, startOrientTransition]);

  const exitFs = useCallback(() => {
    manualExitInLandRef.current = viewportRef.current.isLand;
    if (hasAndroidOrientationBridge() && (viewportRef.current.isLand || forcedOrientationRef.current)) {
      suppressAndroidBounceUntilRef.current = performance.now() + 1200;
    }
    fsRef.current = false;
    suppressScroll(500);
    setClean(false);
    setFs(false);
    if (!isDesktop) {
      startOrientTransition("settling", 200);
      setMobileImmersive(false);
    }
    keepAlive();
    wake();
  }, [isDesktop, setClean, setFs, keepAlive, suppressScroll, wake, startOrientTransition]);

  const prevFsRef = useRef(fs);
  useEffect(() => {
    const wasFs = prevFsRef.current;
    prevFsRef.current = fs;
    if (!wasFs || fs || isDesktop) {
      exitedByViewportRef.current = false;
      return;
    }
    if (viewportRef.current.isLand && !exitedByViewportRef.current) {
      manualExitInLandRef.current = true;
    }
    if (!exitedByViewportRef.current && hasAndroidOrientationBridge()
      && (viewportRef.current.isLand || forcedOrientationRef.current)) {
      suppressAndroidBounceUntilRef.current = Math.max(suppressAndroidBounceUntilRef.current, performance.now() + 1200);
    }
    exitedByViewportRef.current = false;
  }, [fs, isDesktop]);

  useFsOrientation(fs, isDesktop, keepAlive, active, forcedOrientationRef);

  const applyDuoTransition = useCallback((prevDuo: ViewportLayout, nextDuo: ViewportLayout, fromInactiveWake = false): boolean => {
    lastDuoRef.current = nextDuo;
    if (!iosDuoEnabled) return false;
    if (prevDuo.isInner && !nextDuo.isInner) {
      setPanel(null);
      if (fsRef.current) {
        exitedByViewportRef.current = true;
        fsRef.current = false;
        setFs(false);
      }
      if (!fromInactiveWake) {
        keepAlive();
        wake();
      }
      return true;
    }
    if (nextDuo.pose === "inner-seated" || nextDuo.splitMode === "seated") {
      if (fsRef.current) {
        exitedByViewportRef.current = true;
        fsRef.current = false;
        setFs(false);
      }
      if (!fromInactiveWake) keepAlive();
      return true;
    }
    if (nextDuo.isInner) {
      if (!fromInactiveWake && prevDuo.pose !== nextDuo.pose) keepAlive();
      return true;
    }
    return false;
  }, [iosDuoEnabled, setPanel, setFs, keepAlive, wake]);

  const prevActiveForDuoRef = useRef(active);
  useEffect(() => {
    const wasActive = prevActiveForDuoRef.current;
    prevActiveForDuoRef.current = active;
    if (isDesktop || !iosDuoEnabled) {
      lastDuoRef.current = duo;
      return;
    }
    if (!active) return;
    const prevDuo = lastDuoRef.current;
    if (prevDuo.pose !== duo.pose || prevDuo.isInner !== duo.isInner) {
      applyDuoTransition(prevDuo, duo, !wasActive);
    } else {
      lastDuoRef.current = duo;
    }
  }, [duo, iosDuoEnabled, isDesktop, active, applyDuoTransition]);

  /* 仅在播放页处于活跃态且使用过程中发生真实旋转时同步全屏：
     - 竖屏旋转至横屏 → 自动进入全屏；横屏旋转回竖屏 → 自动退出全屏；
     - 横屏平板冷启动、从其他页面切回首页或点开视频时不主动全屏；
     - 过滤输入法弹出导致的纯高度变化（width 未变或聚焦输入框），避免误触全屏；
     - 旋转回调发生时容器高度往往已变化（或手动全屏已将 scrollTop 归零），绝不用 scrollTop/clientHeight
       反算 index，只清掉待定防抖并锁住滚动抑制窗口（#337）。 */
  useEffect(() => {
    if (isDesktop) return undefined;
    let followUpRaf = 0;
    let followUpTimer = 0;
    let blockedNarrowLand = false;
    const onViewportChange = (ev?: Event | MediaQueryListEvent) => {
      if (isNativePipActive()) {
        suppressScroll(550);
        return;
      }
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (w <= 0 || h <= 0) return;
      const isLand = w > h;
      const prev = viewportRef.current;
      const widthChanged = Math.abs(w - prev.w) > 1;
      const heightChanged = Math.abs(h - prev.h) > 1;
      const orientationFlipped = prev.isLand !== isLand;
      const el = document.activeElement as HTMLElement | null;
      const editing = !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
      const isOrientationEvent = ev?.type === "orientationchange";
      const isMediaOrientationChange = ev?.type === "change";
      const mediaMatchesLand = ev && "matches" in ev ? ev.matches : isLand;
      const liveDuo = iosDuoEnabled ? resolveViewportLayout(true) : lastDuoRef.current;
      const nextCanAutoFs = isAutoFullscreenSlab(w, h, iosDuoEnabled ? liveDuo.splitMode : "none");
      const prevCanAutoFs = prev.canAutoFs;
      if (!isLand || (widthChanged && !editing)) blockedNarrowLand = false;
      if (!isLand) manualExitInLandRef.current = false;
      const coalescedMediaFlip =
        nextCanAutoFs
        && isMediaOrientationChange
        && !orientationFlipped
        && !blockedNarrowLand
        && !editing
        && !manualExitInLandRef.current
        && mediaMatchesLand === isLand
        && fsRef.current !== isLand;
      viewportRef.current = { w, h, isLand, canAutoFs: nextCanAutoFs };
      setVpLandscape(isLand);
      if (!active) return;
      if (isOrientationEvent) {
        cancelAnimationFrame(followUpRaf);
        window.clearTimeout(followUpTimer);
        followUpRaf = requestAnimationFrame(() => onViewportChange());
        followUpTimer = window.setTimeout(() => onViewportChange(), 80);
      }
      const prevDuo = lastDuoRef.current;
      const nextDuo = iosDuoEnabled ? liveDuo : prevDuo;
      const duoPoseChanged = iosDuoEnabled && prevDuo.pose !== nextDuo.pose;
      if (orientationFlipped || coalescedMediaFlip || heightChanged || isOrientationEvent || duoPoseChanged) suppressScroll(550);
      if ((orientationFlipped || coalescedMediaFlip || isOrientationEvent || duoPoseChanged) && !editing) {
        startOrientTransition("settling", 200);
      }
      if (applyDuoTransition(prevDuo, nextDuo, false)) return;
      if (!orientationFlipped && !coalescedMediaFlip) return;
      if (isLand && !isOrientationEvent && !coalescedMediaFlip && (!widthChanged || editing)) {
        blockedNarrowLand = true;
        return;
      }
      if (isLand && performance.now() < suppressAndroidBounceUntilRef.current) {
        manualExitInLandRef.current = true;
        return;
      }
      if (isLand) {
        if (!nextCanAutoFs) return;
        manualExitInLandRef.current = false;
        fsRef.current = true;
        setClean(false);
        setFs(true);
      } else {
        if (!nextCanAutoFs && !prevCanAutoFs) return;
        exitedByViewportRef.current = true;
        fsRef.current = false;
        setFs(false);
      }
      keepAlive();
      wake();
    };
    onViewportChangeRef.current = () => onViewportChange();
    const vv = window.visualViewport;
    const mql = typeof window.matchMedia === "function" ? window.matchMedia("(orientation: landscape)") : null;
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("orientationchange", onViewportChange);
    window.addEventListener("hg:ios-duo-metrics", onViewportChange);
    vv?.addEventListener("resize", onViewportChange);
    if (mql) {
      if (typeof mql.addEventListener === "function") mql.addEventListener("change", onViewportChange);
      else mql.addListener?.(onViewportChange);
    }
    const unsubNativePip = subscribeNativePip(({ active: pipActive }) => {
      suppressScroll(550);
      if (pipActive) return;
      cancelAnimationFrame(followUpRaf);
      followUpRaf = requestAnimationFrame(() => {
        if (isNativePipActive()) return;
        const box = boxRef.current;
        const h = box ? measureFeedStepHeight(box) : 0;
        if (box && h > 0) {
          lastBoxHeightRef.current = h;
          const top = (fsRef.current || fullscreenRef.current) ? 0 : measureFeedItemTop(box, idxRef.current, h);
          anchoredScroll.current = top;
          box.scrollTop = top;
        }
      });
    });
    return () => {
      unsubNativePip();
      onViewportChangeRef.current = null;
      cancelAnimationFrame(followUpRaf);
      window.clearTimeout(followUpTimer);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("orientationchange", onViewportChange);
      window.removeEventListener("hg:ios-duo-metrics", onViewportChange);
      vv?.removeEventListener("resize", onViewportChange);
      if (mql) {
        if (typeof mql.removeEventListener === "function") mql.removeEventListener("change", onViewportChange);
        else mql.removeListener?.(onViewportChange);
      }
    };
  }, [isDesktop, iosDuoEnabled, active, suppressScroll, startOrientTransition, applyDuoTransition, setClean, setFs, keepAlive, wake]);

  /* 页面重新变为活跃时仅同步视口方向基线，不自动切换全屏，
     确保横屏进入或从其他页面切回首页时保持常规界面，同时为后续旋转提供准确基线。 */
  const prevActiveForLand = useRef(false);
  useEffect(() => {
    const wasActive = prevActiveForLand.current;
    prevActiveForLand.current = active;
    if (isDesktop || !active || wasActive) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (w <= 0 || h <= 0) return;
    const isLand = w > h;
    const splitMode = iosDuoEnabled ? resolveViewportLayout(true).splitMode : "none";
    viewportRef.current = { w, h, isLand, canAutoFs: isAutoFullscreenSlab(w, h, splitMode) };
    setVpLandscape(isLand);
  }, [isDesktop, iosDuoEnabled, active]);

  /* 全屏切换或视口旋转后校准滚动容器 scrollTop：
     - 进入全屏时非当前项已隐藏，当前项位于顶部 scrollTop = 0；
     - 退出全屏回到竖屏列表时，立即把 scrollTop 对齐到 index * clientHeight，
       防止错位到其它视频封面（「横屏播放变成别的剧集」的根因）。 */
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el || !active) return undefined;
    if (fs || fullscreen) {
      anchoredScroll.current = 0;
      el.scrollTop = 0;
      return undefined;
    }
    suppressScroll(400);
    const syncScroll = () => {
      syncViewportIfChanged();
      const box = boxRef.current;
      const h = box ? measureFeedStepHeight(box) : 0;
      if (!box || !active || fsRef.current || fullscreenRef.current || h <= 0) return;
      lastBoxHeightRef.current = h;
      const top = measureFeedItemTop(box, idxRef.current, h);
      if (Math.abs(box.scrollTop - top) > 0.5) {
        anchoredScroll.current = top;
        box.scrollTop = top;
      }
    };
    syncScroll();
    const raf = requestAnimationFrame(syncScroll);
    const t1 = window.setTimeout(syncScroll, 120);
    const t2 = window.setTimeout(syncScroll, 350);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [boxRef, active, fs, fullscreen, vpLandscape, duo.pose, suppressScroll, syncViewportIfChanged]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      closeFallbackFs();
      window.clearTimeout(orientTimerRef.current);
      window.clearTimeout(swipeTimer.current);
      clearGoSettle();
      for (const t of keepAliveTimers.current) window.clearTimeout(t);
      keepAliveTimers.current = [];
    };
  }, [closeFallbackFs, clearGoSettle]);

  return {
    idsRef,
    index,
    renderIndex,
    fullscreen,
    vpLandscape,
    duo,
    orientTransition,
    portraitFit,
    setPortraitFit,
    onScroll,
    go,
    dragFeed,
    settleDrag,
    stepDir,
    canStep,
    desktopNext,
    toggleFull,
    enterFs,
    exitFs,
    requestLandscapeOrientation,
  };
}
