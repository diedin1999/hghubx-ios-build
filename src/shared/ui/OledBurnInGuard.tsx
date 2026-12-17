import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isMobile } from "../api/api";
import { tr } from "../i18n";

const DEFAULT_DIM_MS = 180_000;
const PIXEL_SHIFT_MS = 60_000;
const HINT_DRIFT_MS = 30_000;
const POINTER_MOVE_THROTTLE_MS = 800;

/** Subtle ±2px pixel-shift orbit applied only to static HUD/nav chrome, never to <video>. */
const SHIFT_PATH: readonly (readonly [number, number])[] = [
  [0, 0], [2, 0], [2, 2], [0, 2], [-2, 2], [-2, 0], [-2, -2], [0, -2], [2, -2],
];

/** Low-luminance wake-hint positions (% viewport) so even the screensaver copy never stays static. */
const HINT_POSITIONS: readonly (readonly [number, number])[] = [
  [34, 34], [66, 38], [50, 56], [36, 66], [64, 64], [48, 38],
];

const STANDARD_SHIFT_SELECTOR = ".ios-mobile-nav .hg-glass, .mobile-video-action-rail, .desktop-social, .win-sidebar";
const TV_SHIFT_SELECTOR = ".tv-sidebar, .tv-player-controls";

function hasActiveVideoPlayback(): boolean {
  const videos = document.querySelectorAll("video");
  for (const video of videos) {
    if (!video.paused && !video.ended && video.readyState >= 2) return true;
  }
  return false;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function clearShiftTargets(targets: Set<HTMLElement>) {
  for (const el of targets) {
    el.style.removeProperty("--oled-shift-x");
    el.style.removeProperty("--oled-shift-y");
  }
  targets.clear();
}

function clearRootOledState(targets?: Set<HTMLElement>) {
  const root = document.documentElement;
  delete root.dataset.oledGuard;
  root.style.removeProperty("--oled-shift-x");
  root.style.removeProperty("--oled-shift-y");
  if (targets) clearShiftTargets(targets);
}

type Props = {
  enabled: boolean;
  /** Idle duration before black-curtain protection activates (ONLY when no video is playing). */
  dimAfterMs?: number;
  edition?: "standard" | "tv";
  /** Optional external activity source (e.g. TV remote controller that stops keydown propagation). */
  subscribeActivity?: (onActivity: () => void) => () => void;
  /** Optional top-level wake interceptor active only while dimmed (e.g. TV remote keys and native Back). */
  registerWakeInterceptor?: (onWake: () => boolean) => () => void;
};

export default function OledBurnInGuard({
  enabled,
  dimAfterMs = DEFAULT_DIM_MS,
  edition = "standard",
  subscribeActivity,
  registerWakeInterceptor,
}: Props) {
  // Desktop standard builds never run OLED pixel-shift or idle dim curtain,
  // even when a legacy localStorage preference still has oledGuard=true.
  const active = enabled && (edition === "tv" || isMobile);
  const [dimmed, setDimmed] = useState(false);
  const [hintIdx, setHintIdx] = useState(0);
  const dimmedRef = useRef(false);
  dimmedRef.current = dimmed;

  const dimTimerRef = useRef<number | undefined>(undefined);
  const lastMoveRef = useRef(0);
  const lastActivityRescheduleRef = useRef(0);
  const playingVideosRef = useRef<Set<HTMLVideoElement>>(new Set());
  const shiftTargetsRef = useRef<Set<HTMLElement>>(new Set());

  const clearTimers = useCallback(() => {
    window.clearTimeout(dimTimerRef.current);
    dimTimerRef.current = undefined;
  }, []);

  const hasTrackedPlayingVideo = useCallback(() => {
    const videos = playingVideosRef.current;
    if (videos.size === 0) return false;
    for (const v of videos) {
      if (!v.isConnected || v.paused || v.ended) {
        videos.delete(v);
      } else if (v.readyState >= 2) {
        return true;
      }
    }
    return false;
  }, []);

  const syncPlayingVideosFromDom = useCallback(() => {
    const videos = playingVideosRef.current;
    videos.clear();
    for (const video of document.querySelectorAll("video")) {
      if (!video.paused && !video.ended) videos.add(video);
    }
  }, []);

  const reschedule = useCallback((throttle = false) => {
    if (!active || document.hidden) {
      clearTimers();
      return;
    }

    if (hasTrackedPlayingVideo()) {
      clearTimers();
      if (dimmedRef.current) setDimmed(false);
      return;
    }

    if (throttle && dimTimerRef.current !== undefined) {
      const now = Date.now();
      if (now - lastActivityRescheduleRef.current < POINTER_MOVE_THROTTLE_MS) return;
      lastActivityRescheduleRef.current = now;
    } else {
      lastActivityRescheduleRef.current = Date.now();
    }

    clearTimers();
    if (dimAfterMs > 0 && !dimmedRef.current) {
      dimTimerRef.current = window.setTimeout(() => {
        dimTimerRef.current = undefined;
        if (!document.hidden && !hasActiveVideoPlayback()) {
          setDimmed(true);
        }
      }, dimAfterMs);
    }
  }, [active, clearTimers, dimAfterMs, hasTrackedPlayingVideo]);

  const wakeFromDim = useCallback(() => {
    dimmedRef.current = false;
    setDimmed(false);
    reschedule(false);
  }, [reschedule]);

  useEffect(() => {
    if (!active) {
      clearTimers();
      playingVideosRef.current.clear();
      clearRootOledState(shiftTargetsRef.current);
      setDimmed(false);
      return;
    }

    const root = document.documentElement;
    root.dataset.oledGuard = "on";
    const shiftSelector = edition === "tv" ? TV_SHIFT_SELECTOR : STANDARD_SHIFT_SELECTOR;
    let shiftIdx = 0;
    const applyShift = (idx: number) => {
      const [x, y] = SHIFT_PATH[idx % SHIFT_PATH.length];
      const sx = `${x}px`;
      const sy = `${y}px`;
      const tracked = shiftTargetsRef.current;
      for (const el of tracked) {
        if (!el.isConnected) tracked.delete(el);
      }
      // Write shift custom properties directly onto the few HUD chrome targets
      // instead of :root so each 60s tick avoids full-document style recalculation.
      const nodes = document.querySelectorAll<HTMLElement>(shiftSelector);
      for (const el of nodes) {
        tracked.add(el);
        el.style.setProperty("--oled-shift-x", sx);
        el.style.setProperty("--oled-shift-y", sy);
      }
    };
    applyShift(0);
    syncPlayingVideosFromDom();

    let shiftInterval: number | undefined;
    const stopShiftInterval = () => {
      if (shiftInterval !== undefined) {
        window.clearInterval(shiftInterval);
        shiftInterval = undefined;
      }
    };
    const startShiftInterval = () => {
      if (shiftInterval !== undefined || document.hidden) return;
      shiftInterval = window.setInterval(() => {
        if (document.hidden || prefersReducedMotion()) return;
        shiftIdx = (shiftIdx + 1) % SHIFT_PATH.length;
        applyShift(shiftIdx);
      }, PIXEL_SHIFT_MS);
    };
    startShiftInterval();

    const onActivity = () => {
      if (dimmedRef.current) return;
      reschedule(true);
    };
    const onThrottledActivity = () => {
      if (dimmedRef.current) return;
      const now = Date.now();
      if (now - lastMoveRef.current < POINTER_MOVE_THROTTLE_MS) return;
      lastMoveRef.current = now;
      reschedule(true);
    };
    const onMediaPlay = (event: Event) => {
      if (event.target instanceof HTMLVideoElement) {
        playingVideosRef.current.add(event.target);
      }
      reschedule(false);
    };
    const onMediaStop = (event: Event) => {
      if (event.target instanceof HTMLVideoElement) {
        playingVideosRef.current.delete(event.target);
      }
      reschedule(false);
    };
    const onVisibility = () => {
      if (document.hidden) {
        stopShiftInterval();
        clearTimers();
      } else {
        syncPlayingVideosFromDom();
        startShiftInterval();
        reschedule(false);
      }
    };

    const usePointer = typeof PointerEvent !== "undefined";
    const unsubscribeActivity = subscribeActivity?.(onActivity);
    if (usePointer) {
      window.addEventListener("pointerdown", onActivity, { passive: true, capture: true });
    } else {
      window.addEventListener("touchstart", onActivity, { passive: true, capture: true });
    }
    if (!subscribeActivity) {
      window.addEventListener("keydown", onActivity, { passive: true, capture: true });
    }
    window.addEventListener("wheel", onThrottledActivity, { passive: true, capture: true });
    window.addEventListener("scroll", onThrottledActivity, { passive: true, capture: true });
    window.addEventListener("pointermove", onThrottledActivity, { passive: true });
    document.addEventListener("play", onMediaPlay, true);
    document.addEventListener("playing", onMediaPlay, true);
    document.addEventListener("pause", onMediaStop, true);
    document.addEventListener("ended", onMediaStop, true);
    document.addEventListener("visibilitychange", onVisibility);

    reschedule(false);

    return () => {
      stopShiftInterval();
      clearTimers();
      playingVideosRef.current.clear();
      unsubscribeActivity?.();
      if (usePointer) {
        window.removeEventListener("pointerdown", onActivity, true);
      } else {
        window.removeEventListener("touchstart", onActivity, true);
      }
      if (!subscribeActivity) {
        window.removeEventListener("keydown", onActivity, true);
      }
      window.removeEventListener("wheel", onThrottledActivity, true);
      window.removeEventListener("scroll", onThrottledActivity, true);
      window.removeEventListener("pointermove", onThrottledActivity);
      document.removeEventListener("play", onMediaPlay, true);
      document.removeEventListener("playing", onMediaPlay, true);
      document.removeEventListener("pause", onMediaStop, true);
      document.removeEventListener("ended", onMediaStop, true);
      document.removeEventListener("visibilitychange", onVisibility);
      clearRootOledState(shiftTargetsRef.current);
    };
  }, [active, edition, clearTimers, reschedule, subscribeActivity, syncPlayingVideosFromDom]);

  // While dimmed, intercept the first key press (including TV remote / Escape / native Back) to wake cleanly.
  useLayoutEffect(() => {
    if (!dimmed) return;
    const wakeOnce = () => {
      if (!dimmedRef.current) return false;
      wakeFromDim();
      return true;
    };
    const unregisterWake = registerWakeInterceptor?.(wakeOnce);
    const onWakeKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      wakeOnce();
    };
    if (!registerWakeInterceptor) {
      window.addEventListener("keydown", onWakeKey, true);
    }
    let drift: number | undefined;
    const stopDrift = () => {
      if (drift !== undefined) {
        window.clearInterval(drift);
        drift = undefined;
      }
    };
    const startDrift = () => {
      if (drift !== undefined || document.hidden || prefersReducedMotion()) return;
      drift = window.setInterval(() => {
        if (!document.hidden && !prefersReducedMotion()) {
          setHintIdx((prev) => (prev + 1) % HINT_POSITIONS.length);
        }
      }, HINT_DRIFT_MS);
    };
    const onDriftVisibility = () => {
      if (document.hidden) stopDrift();
      else startDrift();
    };
    startDrift();
    document.addEventListener("visibilitychange", onDriftVisibility);
    return () => {
      unregisterWake?.();
      if (!registerWakeInterceptor) {
        window.removeEventListener("keydown", onWakeKey, true);
      }
      document.removeEventListener("visibilitychange", onDriftVisibility);
      stopDrift();
    };
  }, [dimmed, registerWakeInterceptor, wakeFromDim]);

  if (!active || !dimmed) return null;
  const [leftPct, topPct] = HINT_POSITIONS[hintIdx % HINT_POSITIONS.length];
  const title = tr("shared.oledBurnInProtection");
  const hint = edition === "tv" ? tr("tv.pressAnyKeyToWake") : tr("shared.tapOrPressAnyKeyTo");

  return (
    <div
      role="presentation"
      data-oled-dim-curtain="true"
      className="oled-dim-curtain"
      onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); wakeFromDim(); }}
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
    >
      <div className="oled-dim-hint" style={{ left: `${leftPct}%`, top: `${topPct}%` }}>
        <span>{title}</span>
        <small>{hint}</small>
      </div>
    </div>
  );
}
