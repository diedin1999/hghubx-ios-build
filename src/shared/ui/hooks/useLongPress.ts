import {
  useCallback, useEffect, useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { triggerHaptic } from "../../lib/haptics";

export const LONG_PRESS_MS = 420;
const MOVE_CANCEL_PX = 10;
const SUPPRESS_CLICK_MS = 320;

type Options = {
  enabled: boolean;
  onLongPress: () => void;
  onLongPressStart?: () => void;
  delayMs?: number;
  allowContextMenu?: boolean;
  allowKeyboardMenu?: boolean;
};

/**
 * Shared long-press + optional context-menu / keyboard-menu gesture binding for
 * buttons that also have a regular tap/click action (e.g. Home tab refresh).
 */
export function useLongPress({
  enabled,
  onLongPress,
  onLongPressStart,
  delayMs = LONG_PRESS_MS,
  allowContextMenu = false,
  allowKeyboardMenu = false,
}: Options) {
  const timerRef = useRef<number | null>(null);
  const suppressTimerRef = useRef<number | null>(null);
  const originRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const firedRef = useRef(false);
  const suppressClickRef = useRef(false);
  const callbacksRef = useRef({ onLongPress, onLongPressStart });
  callbacksRef.current = { onLongPress, onLongPressStart };

  const clearHoldTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearSuppressTimer = useCallback(() => {
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
  }, []);

  const cancel = useCallback(() => {
    clearHoldTimer();
    originRef.current = null;
  }, [clearHoldTimer]);

  useEffect(() => {
    if (!enabled) cancel();
  }, [enabled, cancel]);

  useEffect(() => {
    const onBlurOrHide = () => {
      cancel();
      firedRef.current = false;
    };
    const onVis = () => { if (document.hidden) onBlurOrHide(); };
    window.addEventListener("blur", onBlurOrHide);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancel();
      clearSuppressTimer();
      window.removeEventListener("blur", onBlurOrHide);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [cancel, clearSuppressTimer]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    suppressClickRef.current = false;
    clearSuppressTimer();
    firedRef.current = false;
    if (!enabled || !event.isPrimary) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    clearHoldTimer();
    originRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      originRef.current = null;
      firedRef.current = true;
      suppressClickRef.current = true;
      clearSuppressTimer();
      callbacksRef.current.onLongPressStart?.();
      triggerHaptic("medium");
      callbacksRef.current.onLongPress();
    }, delayMs);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const origin = originRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > MOVE_CANCEL_PX) {
      cancel();
    }
  };

  const endPointer = (event: ReactPointerEvent<HTMLElement>, resetSuppress: boolean) => {
    const origin = originRef.current;
    if (origin && origin.pointerId === event.pointerId) {
      cancel();
    }
    if (firedRef.current) {
      clearSuppressTimer();
      suppressTimerRef.current = window.setTimeout(() => {
        suppressTimerRef.current = null;
        suppressClickRef.current = false;
        firedRef.current = false;
      }, SUPPRESS_CLICK_MS);
    } else if (resetSuppress) {
      suppressClickRef.current = false;
      clearSuppressTimer();
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLElement>) => endPointer(event, false);
  const onPointerCancel = (event: ReactPointerEvent<HTMLElement>) => endPointer(event, true);
  const onPointerLeave = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "mouse") endPointer(event, false);
  };

  const onContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (!enabled) return;
    event.preventDefault();
    if (!allowContextMenu) return;
    event.stopPropagation();
    cancel();
    firedRef.current = false;
    suppressClickRef.current = false;
    clearSuppressTimer();
    callbacksRef.current.onLongPressStart?.();
    callbacksRef.current.onLongPress();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!enabled || !allowKeyboardMenu) return;
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      callbacksRef.current.onLongPressStart?.();
      callbacksRef.current.onLongPress();
    }
  };

  const consumeSuppressedClick = (event?: ReactMouseEvent<HTMLElement>) => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    clearSuppressTimer();
    firedRef.current = false;
    event?.preventDefault();
    event?.stopPropagation();
    return true;
  };

  return {
    cancel,
    consumeSuppressedClick,
    bind: enabled
      ? {
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerCancel,
          onPointerLeave,
          onContextMenu,
          onKeyDown,
        }
      : {},
  };
}
