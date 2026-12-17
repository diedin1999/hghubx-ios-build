import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { triggerHaptic } from "../../shared/lib/haptics";

export const MIN_BRIGHTNESS = 0.2;
export const MAX_BRIGHTNESS = 1.0;
export const BRIGHTNESS_MAX_DIM_OPACITY = 0.78;

const SESSION_BRIGHTNESS_KEY = "hghubx_session_brightness";
const EDGE_GUARD_PX = 32;
const DEADZONE_PX = 14;
const AXIS_LOCK_RATIO = 1.25;
const LEFT_ZONE_MAX = 0.45;
const RIGHT_ZONE_MIN = 0.55;
const HUD_HIDE_DELAY_MS = 650;
const STEP_HAPTIC_MIN_INTERVAL_MS = 48;
const CLICK_SUPPRESS_MS = 450;

const INTERACTIVE_TARGET_SELECTOR = [
  "[data-no-gesture]",
  "[data-seek-bar]",
  "button",
  "input",
  "select",
  "textarea",
  "a",
  "[role='button']",
  "[role='slider']",
  "[role='menu']",
  "[role='menuitem']",
  "[role='menuitemradio']",
  "[role='dialog']",
].join(", ");

export type LandscapeGestureKind = "brightness" | "volume";

export type LandscapeGestureHudState = {
  kind: LandscapeGestureKind;
  /** Fill fraction: 0.20..1.00 for brightness, 0..1 for volume. */
  value: number;
  /** Integer display percentage 0..100. */
  percent: number;
  muted: boolean;
  /** True while finger is actively dragging; false during post-release fadeout hold. */
  active: boolean;
};

export type VisualRect = { left: number; top: number; width: number; height: number };
export type VisualPoint = { vx: number; vy: number; vw: number; vh: number };

/**
 * Map physical viewport pointer coordinates into the player's visual coordinate frame.
 * When mobile fullscreen uses a 90deg clockwise CSS rotation (`.fs-landscape`), visual X
 * runs along physical top->bottom and visual Y runs along physical right->left.
 */
export function mapVisualPoint(
  clientX: number,
  clientY: number,
  rect: VisualRect,
  rotated: boolean,
): VisualPoint {
  if (rotated) {
    return {
      vx: clientY - rect.top,
      vy: rect.left + rect.width - clientX,
      vw: rect.height,
      vh: rect.width,
    };
  }
  return {
    vx: clientX - rect.left,
    vy: clientY - rect.top,
    vw: rect.width,
    vh: rect.height,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function readInitialBrightness(): number {
  if (typeof sessionStorage === "undefined") return MAX_BRIGHTNESS;
  try {
    const raw = sessionStorage.getItem(SESSION_BRIGHTNESS_KEY);
    if (!raw) return MAX_BRIGHTNESS;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clamp(parsed, MIN_BRIGHTNESS, MAX_BRIGHTNESS) : MAX_BRIGHTNESS;
  } catch {
    return MAX_BRIGHTNESS;
  }
}

let sessionBrightness = readInitialBrightness();
const brightnessListeners = new Set<() => void>();

function subscribeBrightness(listener: () => void): () => void {
  brightnessListeners.add(listener);
  return () => { brightnessListeners.delete(listener); };
}

function getBrightnessSnapshot(): number {
  return sessionBrightness;
}

export function setSessionBrightness(next: number): void {
  const clamped = clamp(next, MIN_BRIGHTNESS, MAX_BRIGHTNESS);
  if (Math.abs(clamped - sessionBrightness) < 0.0005) return;
  sessionBrightness = clamped;
  try {
    sessionStorage.setItem(SESSION_BRIGHTNESS_KEY, clamped.toFixed(3));
  } catch {
    /* sessionStorage can be unavailable */
  }
  brightnessListeners.forEach((fn) => fn());
}

let sessionMobileVolumeAdjusted = false;
const mobileVolumeListeners = new Set<() => void>();

function subscribeMobileVolumeAdjusted(listener: () => void): () => void {
  mobileVolumeListeners.add(listener);
  return () => { mobileVolumeListeners.delete(listener); };
}

function getMobileVolumeAdjustedSnapshot(): boolean {
  return sessionMobileVolumeAdjusted;
}

function markMobileVolumeAdjusted(): void {
  if (sessionMobileVolumeAdjusted) return;
  sessionMobileVolumeAdjusted = true;
  mobileVolumeListeners.forEach((fn) => fn());
}

export type SurfacePointerDelegate = {
  onPointerDown?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerCancel?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onLostPointerCapture?: (e: ReactPointerEvent<HTMLDivElement>) => void;
};

export type TouchGestureHandlers = {
  onDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onUp: (cancelled?: boolean, e?: ReactPointerEvent<HTMLDivElement>) => void;
};

export type UseLandscapeGesturesOptions = {
  enabled: boolean;
  rotated: boolean;
  isDesktop: boolean;
  volume: number;
  muted: boolean;
  setVolume: (v: number) => void;
  setMuted: (v: boolean) => void;
  onWake?: () => void;
  /** Invoked once on vertical gesture lock-in so competing surface gestures abort cleanly. */
  onLockIn?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  delegate?: SurfacePointerDelegate;
  touchHandlers?: TouchGestureHandlers;
};

type GestureSession = {
  pointerId: number;
  side: LandscapeGestureKind;
  state: "pending" | "locked" | "rejected";
  startVx: number;
  startVy: number;
  lockVy: number;
  startValue: number;
  rect: VisualRect;
  rotated: boolean;
  lastStepBucket: number;
  lastStepAt: number;
  hitMin: boolean;
  hitMax: boolean;
  capturedEl: HTMLDivElement | null;
};

export function useLandscapeGestures({
  enabled,
  rotated,
  isDesktop,
  volume,
  muted,
  setVolume,
  setMuted,
  onWake,
  onLockIn,
  delegate,
  touchHandlers,
}: UseLandscapeGesturesOptions) {
  const effectiveDelegate: SurfacePointerDelegate | undefined = delegate ?? (touchHandlers
    ? {
        onPointerDown: touchHandlers.onDown,
        onPointerMove: touchHandlers.onMove,
        onPointerUp: (e) => touchHandlers.onUp(false, e),
        onPointerCancel: (e) => touchHandlers.onUp(true, e),
        onLostPointerCapture: (e) => touchHandlers.onUp(true, e),
      }
    : undefined);
  const effectiveOnLockIn = onLockIn ?? (touchHandlers ? (e: ReactPointerEvent<HTMLDivElement>) => touchHandlers.onUp(true, e) : undefined);
  const brightness = useSyncExternalStore(subscribeBrightness, getBrightnessSnapshot, getBrightnessSnapshot);
  const mobileVolumeAdjusted = useSyncExternalStore(
    subscribeMobileVolumeAdjusted,
    getMobileVolumeAdjustedSnapshot,
    getMobileVolumeAdjustedSnapshot,
  );
  const effectiveVolume = isDesktop || mobileVolumeAdjusted ? volume : 1;

  const [hud, setHud] = useState<LandscapeGestureHudState | null>(null);
  const [dragging, setDragging] = useState(false);

  const hudTimerRef = useRef<number | undefined>(undefined);
  const activePointersRef = useRef<Set<number>>(new Set());
  const sessionRef = useRef<GestureSession | null>(null);
  const suppressClickUntilRef = useRef(0);

  const latestRef = useRef({
    enabled,
    rotated,
    effectiveVolume,
    muted,
    setVolume,
    setMuted,
    onWake,
    onLockIn: effectiveOnLockIn,
    delegate: effectiveDelegate,
  });
  latestRef.current = {
    enabled,
    rotated,
    effectiveVolume,
    muted,
    setVolume,
    setMuted,
    onWake,
    onLockIn: effectiveOnLockIn,
    delegate: effectiveDelegate,
  };

  const scheduleHudHide = useCallback(() => {
    window.clearTimeout(hudTimerRef.current);
    setHud((prev) => (prev ? { ...prev, active: false } : null));
    hudTimerRef.current = window.setTimeout(() => {
      hudTimerRef.current = undefined;
      setHud(null);
    }, HUD_HIDE_DELAY_MS);
  }, []);

  const abortSession = useCallback((hideImmediately = false) => {
    const cur = sessionRef.current;
    sessionRef.current = null;
    if (cur?.capturedEl) {
      try {
        if (cur.capturedEl.hasPointerCapture(cur.pointerId)) {
          cur.capturedEl.releasePointerCapture(cur.pointerId);
        }
      } catch {
        /* ignore */
      }
    }
    if (cur?.state === "locked") {
      setDragging(false);
      if (hideImmediately) {
        window.clearTimeout(hudTimerRef.current);
        hudTimerRef.current = undefined;
        setHud(null);
      } else {
        scheduleHudHide();
      }
    }
  }, [scheduleHudHide]);

  useEffect(() => {
    if (!enabled) {
      abortSession(true);
      activePointersRef.current.clear();
    }
  }, [enabled, abortSession]);

  useEffect(() => {
    const cancel = () => {
      abortSession(true);
      activePointersRef.current.clear();
    };
    const onVisibility = () => { if (document.hidden) cancel(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("orientationchange", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      cancel();
      window.clearTimeout(hudTimerRef.current);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("orientationchange", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, [abortSession]);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const cur = latestRef.current;
    if (!cur.enabled || document.hidden) {
      cur.delegate?.onPointerDown?.(e);
      return;
    }

    if (e.pointerType === "touch" && e.isPrimary && !sessionRef.current && activePointersRef.current.size > 0) {
      activePointersRef.current.clear();
    }
    activePointersRef.current.add(e.pointerId);

    // Multi-touch (e.g. pinch-to-zoom): abort any landscape gesture and let delegate handle it.
    if (activePointersRef.current.size > 1) {
      abortSession(false);
      cur.delegate?.onPointerDown?.(e);
      return;
    }

    if (e.button !== 0 || sessionRef.current) {
      cur.delegate?.onPointerDown?.(e);
      return;
    }

    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest(INTERACTIVE_TARGET_SELECTOR)) {
      cur.delegate?.onPointerDown?.(e);
      return;
    }

    const el = e.currentTarget;
    const rect = (cur.rotated ? el.closest<HTMLElement>(".player-root") : null)?.getBoundingClientRect()
      ?? el.getBoundingClientRect();
    const pt = mapVisualPoint(e.clientX, e.clientY, rect, cur.rotated);

    const inVerticalSafeBand = pt.vw > 0
      && pt.vh > EDGE_GUARD_PX * 2
      && pt.vy >= EDGE_GUARD_PX
      && pt.vy <= pt.vh - EDGE_GUARD_PX;

    if (inVerticalSafeBand) {
      const fracX = pt.vx / pt.vw;
      const side: LandscapeGestureKind | null = fracX < LEFT_ZONE_MAX
        ? "brightness"
        : fracX > RIGHT_ZONE_MIN
          ? "volume"
          : null;
      if (side) {
        sessionRef.current = {
          pointerId: e.pointerId,
          side,
          state: "pending",
          startVx: pt.vx,
          startVy: pt.vy,
          lockVy: pt.vy,
          startValue: 0,
          rect,
          rotated: cur.rotated,
          lastStepBucket: -1,
          lastStepAt: 0,
          hitMin: false,
          hitMax: false,
          capturedEl: null,
        };
      }
    }

    // Always forward pointerdown while pending so taps, double-taps, hold-2x and scrub still arm.
    cur.delegate?.onPointerDown?.(e);
  }, [abortSession]);

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const cur = latestRef.current;
    const s = sessionRef.current;

    if (activePointersRef.current.size > 1) {
      if (s) abortSession(false);
      cur.delegate?.onPointerMove?.(e);
      return;
    }

    if (!s || s.pointerId !== e.pointerId || s.state === "rejected" || !cur.enabled) {
      cur.delegate?.onPointerMove?.(e);
      return;
    }

    const pt = mapVisualPoint(e.clientX, e.clientY, s.rect, s.rotated);
    const dvx = pt.vx - s.startVx;
    const dvy = pt.vy - s.startVy;
    const absX = Math.abs(dvx);
    const absY = Math.abs(dvy);

    if (s.state === "pending") {
      // Horizontal movement dominates -> reject immediately so scrub-seeking never collides.
      if (absX > DEADZONE_PX && absX >= absY) {
        s.state = "rejected";
        cur.delegate?.onPointerMove?.(e);
        return;
      }
      if (absY > DEADZONE_PX && absY > absX * AXIS_LOCK_RATIO) {
        s.state = "locked";
        s.lockVy = pt.vy;
        const startVal = s.side === "brightness"
          ? sessionBrightness
          : (cur.muted ? 0 : cur.effectiveVolume);
        s.startValue = startVal;
        const startPct = Math.round(startVal * 100);
        s.lastStepBucket = Math.floor(startPct / 10);
        s.hitMin = s.side === "brightness"
          ? startVal <= MIN_BRIGHTNESS + 0.001
          : startVal <= 0.001;
        s.hitMax = startVal >= 0.999;

        try {
          e.currentTarget.setPointerCapture(e.pointerId);
          s.capturedEl = e.currentTarget;
        } catch {
          /* ignore */
        }

        cur.onLockIn?.(e);
        cur.onWake?.();
        suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS;
        window.clearTimeout(hudTimerRef.current);
        hudTimerRef.current = undefined;
        setDragging(true);
        triggerHaptic("tick");
      } else {
        cur.delegate?.onPointerMove?.(e);
        return;
      }
    }

    // Locked in brightness or volume drag: swallow event from competing gestures & page scroll.
    if (e.cancelable) e.preventDefault();

    const visualHeight = s.rotated ? s.rect.width : s.rect.height;
    const travelSpan = Math.max(180, Math.min(340, visualHeight * 0.62));
    const deltaNorm = (s.lockVy - pt.vy) / travelSpan;
    const now = Date.now();

    if (s.side === "brightness") {
      const span = MAX_BRIGHTNESS - MIN_BRIGHTNESS;
      const raw = clamp(s.startValue + deltaNorm * span, MIN_BRIGHTNESS, MAX_BRIGHTNESS);
      const next = raw <= MIN_BRIGHTNESS + 0.004
        ? MIN_BRIGHTNESS
        : raw >= MAX_BRIGHTNESS - 0.004
          ? MAX_BRIGHTNESS
          : raw;
      const pct = Math.round(next * 100);
      setSessionBrightness(next);

      if (next <= MIN_BRIGHTNESS + 0.001) {
        if (!s.hitMin) {
          s.hitMin = true;
          s.hitMax = false;
          s.lastStepBucket = Math.floor(pct / 10);
          s.lastStepAt = now;
          triggerHaptic("medium");
        }
      } else if (next >= MAX_BRIGHTNESS - 0.001) {
        if (!s.hitMax) {
          s.hitMax = true;
          s.hitMin = false;
          s.lastStepBucket = Math.floor(pct / 10);
          s.lastStepAt = now;
          triggerHaptic("medium");
        }
      } else {
        if (next > MIN_BRIGHTNESS + 0.02) s.hitMin = false;
        if (next < MAX_BRIGHTNESS - 0.02) s.hitMax = false;
        const bucket = Math.floor(pct / 10);
        if (bucket !== s.lastStepBucket) {
          s.lastStepBucket = bucket;
          if (now - s.lastStepAt >= STEP_HAPTIC_MIN_INTERVAL_MS) {
            s.lastStepAt = now;
            triggerHaptic("tick");
          }
        }
      }

      setHud({
        kind: "brightness",
        value: next,
        percent: pct,
        muted: false,
        active: true,
      });
      return;
    }

    // Volume drag (0..1): dragging up from muted unmutes cleanly; dragging down to 0 mutes cleanly.
    const raw = clamp(s.startValue + deltaNorm, 0, 1);
    const next = raw <= 0.005 ? 0 : raw >= 0.995 ? 1 : raw;
    const pct = Math.round(next * 100);
    markMobileVolumeAdjusted();
    cur.setVolume(next);
    if (next === 0 && !cur.muted) {
      cur.setMuted(true);
    } else if (next > 0 && cur.muted) {
      cur.setMuted(false);
    }

    if (next <= 0.001) {
      if (!s.hitMin) {
        s.hitMin = true;
        s.hitMax = false;
        s.lastStepBucket = 0;
        s.lastStepAt = now;
        triggerHaptic("medium");
      }
    } else if (next >= 0.999) {
      if (!s.hitMax) {
        s.hitMax = true;
        s.hitMin = false;
        s.lastStepBucket = 10;
        s.lastStepAt = now;
        triggerHaptic("medium");
      }
    } else {
      if (next > 0.02) s.hitMin = false;
      if (next < 0.98) s.hitMax = false;
      const bucket = Math.floor(pct / 10);
      if (bucket !== s.lastStepBucket) {
        s.lastStepBucket = bucket;
        if (now - s.lastStepAt >= STEP_HAPTIC_MIN_INTERVAL_MS) {
          s.lastStepAt = now;
          triggerHaptic("tick");
        }
      }
    }

    setHud({
      kind: "volume",
      value: next,
      percent: pct,
      muted: next === 0,
      active: true,
    });
  }, [abortSession]);

  const finishPointer = useCallback((
    e: ReactPointerEvent<HTMLDivElement>,
    kind: "up" | "cancel" | "lost",
  ) => {
    const cur = latestRef.current;
    activePointersRef.current.delete(e.pointerId);
    const s = sessionRef.current;
    if (s && s.pointerId === e.pointerId) {
      const wasLocked = s.state === "locked";
      sessionRef.current = null;
      if (wasLocked) {
        suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS;
        if (s.capturedEl) {
          try {
            if (s.capturedEl.hasPointerCapture(s.pointerId)) {
              s.capturedEl.releasePointerCapture(s.pointerId);
            }
          } catch {
            /* ignore */
          }
        }
        setDragging(false);
        scheduleHudHide();
        return;
      }
    }
    if (kind === "up") cur.delegate?.onPointerUp?.(e);
    else if (kind === "cancel") cur.delegate?.onPointerCancel?.(e);
    else cur.delegate?.onLostPointerCapture?.(e);
  }, [scheduleHudHide]);

  const onPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => finishPointer(e, "up"), [finishPointer]);
  const onPointerCancel = useCallback((e: ReactPointerEvent<HTMLDivElement>) => finishPointer(e, "cancel"), [finishPointer]);
  const onLostPointerCapture = useCallback((e: ReactPointerEvent<HTMLDivElement>) => finishPointer(e, "lost"), [finishPointer]);

  const onClickCapture = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    if (performance.now() < suppressClickUntilRef.current) {
      suppressClickUntilRef.current = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  }, []);

  return {
    brightness,
    effectiveVolume,
    hud,
    dragging,
    surfaceProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture,
      onClickCapture,
    },
  };
}
