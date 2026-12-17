import { Button } from "../../shared/ui/ios/controls";
import { useCallback, useEffect, useRef, useState } from "react";
import { registerOverlayBack } from "../../shared/lib/back";
import { ILockF } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";

/** Shared anchor for the lock and unlock affordances, including the rotated landscape stage. */
export function playbackLockRightInset(rotated = false, _immersive = false) {
  return rotated
    ? "calc(max(var(--sab, 0px), var(--native-sab, 0px), env(safe-area-inset-bottom, 0px)) + 12px)"
    : "calc(max(var(--sar, 0px), var(--native-sar, 0px), env(safe-area-inset-right, 0px)) + 12px)";
}

/** Shield pointer input, hardware back, and playback/shell shortcuts without pausing the media. */
export default function PlaybackLock({
  active, onUnlock, onBlocked, rotated = false, immersive = false, hideUnlockUntilTapped = false,
}: {
  active: boolean; onUnlock: () => void; onBlocked?: () => void; rotated?: boolean; immersive?: boolean;
  /** Mobile clean mode: keep the shield invisible until the first tap reveals the unlock affordance. */
  hideUnlockUntilTapped?: boolean;
}) {
  const [nudge, setNudge] = useState(false);
  const [revealed, setRevealed] = useState(() => active && !hideUnlockUntilTapped);
  const [focused, setFocused] = useState(false);
  const nudgeTimer = useRef(0);
  const revealTimer = useRef(0);
  const shieldRevealTapTimer = useRef(0);
  const shieldRevealCleanupRef = useRef<(() => void) | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const shieldRevealTapRef = useRef(false);
  const hideUntilTapRef = useRef(hideUnlockUntilTapped);
  hideUntilTapRef.current = hideUnlockUntilTapped;
  const onBlockedRef = useRef(onBlocked);
  onBlockedRef.current = onBlocked;

  const clearShieldRevealTap = useCallback((resetFlag = true) => {
    shieldRevealCleanupRef.current?.();
    shieldRevealCleanupRef.current = null;
    window.clearTimeout(shieldRevealTapTimer.current);
    shieldRevealTapTimer.current = 0;
    if (resetFlag) shieldRevealTapRef.current = false;
  }, []);

  const scheduleHide = useCallback((ms = 2200) => {
    window.clearTimeout(revealTimer.current);
    revealTimer.current = 0;
    if (hoveredRef.current || focusedRef.current) return;
    revealTimer.current = window.setTimeout(() => {
      revealTimer.current = 0;
      setRevealed(false);
    }, ms);
  }, []);

  const reveal = useCallback((ms = 2200) => {
    setRevealed(true);
    scheduleHide(ms);
  }, [scheduleHide]);

  const pulse = useCallback((notify = false) => {
    if (!active) return;
    setNudge(true);
    if (notify) onBlockedRef.current?.();
    window.clearTimeout(nudgeTimer.current);
    // Match the screen-lock toast lifetime so the unlock affordance disappears with the hint.
    nudgeTimer.current = window.setTimeout(() => {
      nudgeTimer.current = 0;
      setNudge(false);
    }, hideUntilTapRef.current ? 2200 : 1200);
    if (!hideUntilTapRef.current) reveal(2200);
  }, [active, reveal]);

  useEffect(() => () => {
    window.clearTimeout(nudgeTimer.current);
    nudgeTimer.current = 0;
    window.clearTimeout(revealTimer.current);
    revealTimer.current = 0;
    clearShieldRevealTap();
  }, [clearShieldRevealTap]);

  useEffect(() => {
    if (!active) {
      window.clearTimeout(nudgeTimer.current);
      nudgeTimer.current = 0;
      window.clearTimeout(revealTimer.current);
      revealTimer.current = 0;
      clearShieldRevealTap();
      hoveredRef.current = false;
      focusedRef.current = false;
      if (buttonRef.current && document.activeElement === buttonRef.current) {
        buttonRef.current.blur();
      }
      setFocused(false);
      setNudge(false);
      setRevealed(false);
      return;
    }
    if (hideUnlockUntilTapped) {
      window.clearTimeout(revealTimer.current);
      revealTimer.current = 0;
      setRevealed(false);
      return;
    }
    reveal(2200);
    return () => {
      window.clearTimeout(revealTimer.current);
      revealTimer.current = 0;
    };
  }, [active, hideUnlockUntilTapped, reveal, clearShieldRevealTap]);

  useEffect(() => {
    if (!active) return;
    const removeBack = registerOverlayBack(() => { pulse(); return true; });
    const block = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        clearShieldRevealTap();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable='true'], [data-playback-unlock], [role='dialog']")) return;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if ([
        " ", "Enter", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
        "Home", "End", "PageUp", "PageDown", "/", "?", "1", "2", "3", "4",
        "f", "t", "m", "l", "s", "c", "e", "d", "k", "r", "[", "]",
      ].includes(key)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        pulse();
      }
    };
    window.addEventListener("keydown", block, true);
    return () => {
      removeBack();
      window.removeEventListener("keydown", block, true);
    };
  }, [active, pulse, clearShieldRevealTap]);

  const rightInset = playbackLockRightInset(rotated, immersive);
  const showUnlock = active && (focused || (hideUnlockUntilTapped ? nudge : (revealed || nudge)));

  return <div data-playback-lock-shield inert={!active || undefined} aria-hidden={!active || undefined}
    className="absolute inset-0 z-50" style={{ touchAction: "none" }}
    onPointerMove={e => { if (active && !hideUnlockUntilTapped && e.pointerType !== "touch") reveal(2200); }}
    onPointerDown={e => {
      e.stopPropagation();
      if (!active) return;
      clearShieldRevealTap();
      const wasHidden = !showUnlock;
      shieldRevealTapRef.current = wasHidden;
      if (wasHidden) {
        const onEnd = (ev: PointerEvent) => {
          clearShieldRevealTap(false);
          if (ev.type === "pointercancel") {
            shieldRevealTapRef.current = false;
            return;
          }
          shieldRevealTapTimer.current = window.setTimeout(() => {
            shieldRevealTapTimer.current = 0;
            shieldRevealTapRef.current = false;
          }, 50);
        };
        window.addEventListener("pointerup", onEnd, true);
        window.addEventListener("pointercancel", onEnd, true);
        shieldRevealCleanupRef.current = () => {
          window.removeEventListener("pointerup", onEnd, true);
          window.removeEventListener("pointercancel", onEnd, true);
        };
      }
      pulse(true);
    }}
    onClick={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}>
    {(!hideUnlockUntilTapped || showUnlock) && (
      <Button ref={buttonRef} type="button" data-playback-unlock aria-label={tr("player.unlockScreen")} title={tr("player.unlockScreen")} aria-pressed
        style={{ right: rightInset }}
        onPointerEnter={e => {
          if (!active || e.pointerType === "touch") return;
          hoveredRef.current = true;
          window.clearTimeout(revealTimer.current);
          revealTimer.current = 0;
        }}
        onPointerLeave={e => {
          if (!active || e.pointerType === "touch") return;
          hoveredRef.current = false;
          if (!hideUnlockUntilTapped) scheduleHide(1200);
        }}
        onFocus={e => {
          if (!active) return;
          if (shieldRevealTapRef.current) {
            e.currentTarget.blur();
            return;
          }
          focusedRef.current = true;
          setFocused(true);
          window.clearTimeout(revealTimer.current);
          revealTimer.current = 0;
          if (!hideUnlockUntilTapped) setRevealed(true);
        }}
        onBlur={() => {
          if (!focusedRef.current) return;
          focusedRef.current = false;
          setFocused(false);
          if (active && !hideUnlockUntilTapped) scheduleHide(1200);
        }}
        onPointerDown={e => {
          if (!active) return;
          e.stopPropagation();
          clearShieldRevealTap();
        }}
        onClick={() => {
          if (!active) return;
          if (shieldRevealTapRef.current) {
            clearShieldRevealTap();
            return;
          }
          onUnlock();
        }}
        className={`playback-unlock absolute top-1/2 -translate-y-1/2 w-11 h-11 rounded-full flex items-center justify-center ${nudge ? "is-nudged" : ""} ${showUnlock ? "" : "is-hidden"}`}>
        <ILockF size={19} />
      </Button>
    )}
  </div>;
}
