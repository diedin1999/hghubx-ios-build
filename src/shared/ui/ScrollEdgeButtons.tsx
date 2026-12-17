import { useCallback, useContext, useEffect, useRef, useState, type FocusEvent, type PointerEvent, type RefObject } from "react";
import { tr } from "../i18n";
import { triggerHaptic } from "../lib/haptics";
import { PageCoveredContext } from "../model/pageVisibility";
import { IToBottom, IToTop } from "./icons";
import { Button } from "./ios/controls";
import "../../styles/scroll-edge-buttons.css";

export type ScrollEdgeInset = "tab" | "page" | "panel";

export interface ScrollEdgeButtonsProps {
  target: RefObject<HTMLElement | null>;
  active?: boolean;
  inset?: ScrollEdgeInset;
}

const MIN_OVERFLOW_PX = 320;
const MIN_OVERFLOW_RATIO = 0.55;
const EDGE_THRESHOLD_PX = 160;
const IDLE_HIDE_MS = 2500;
const HIDE_REARM_THROTTLE_MS = 250;

type EdgeMetrics = {
  scrollable: boolean;
  canTop: boolean;
  canBottom: boolean;
};

const EMPTY_METRICS: EdgeMetrics = {
  scrollable: false,
  canTop: false,
  canBottom: false,
};

function measureEdges(el: HTMLElement): { metrics: EdgeMetrics; maxScroll: number; minOverflow: number } {
  const clientHeight = el.clientHeight;
  const maxScroll = Math.max(0, el.scrollHeight - clientHeight);
  const minOverflow = Math.max(MIN_OVERFLOW_PX, clientHeight * MIN_OVERFLOW_RATIO);
  if (clientHeight <= 0 || maxScroll <= minOverflow) {
    return { metrics: EMPTY_METRICS, maxScroll, minOverflow };
  }
  const top = Math.max(0, el.scrollTop);
  return {
    metrics: {
      scrollable: true,
      canTop: top > EDGE_THRESHOLD_PX,
      canBottom: maxScroll - top > EDGE_THRESHOLD_PX,
    },
    maxScroll,
    minOverflow,
  };
}

function sameMetrics(a: EdgeMetrics, b: EdgeMetrics): boolean {
  return a.scrollable === b.scrollable && a.canTop === b.canTop && a.canBottom === b.canBottom;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function safeMatches(el: Element | null | undefined, selector: string): boolean {
  if (!el || typeof el.matches !== "function") return false;
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

export function ScrollEdgeButtons({ target, active = true, inset = "page" }: ScrollEdgeButtonsProps) {
  const covered = useContext(PageCoveredContext);
  const effectiveActive = active && !covered;
  const [metrics, setMetrics] = useState<EdgeMetrics>(EMPTY_METRICS);
  const [revealed, setRevealed] = useState(false);
  const [engaged, setEngaged] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const lastArmAtRef = useRef(0);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const engagedRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const activeRef = useRef(effectiveActive);
  activeRef.current = effectiveActive;
  const dirtyRef = useRef(true);
  const boundRef = useRef<{
    el: HTMLElement;
    scheduleMeasure: () => void;
    cancelRafs: () => void;
    dispose: () => void;
  } | null>(null);

  const clearHideTimer = useCallback(() => {
    lastArmAtRef.current = 0;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const armHideTimer = useCallback((throttle = false) => {
    if (engagedRef.current) {
      clearHideTimer();
      return;
    }
    const now = Date.now();
    if (throttle && timerRef.current !== null && now - lastArmAtRef.current < HIDE_REARM_THROTTLE_MS) {
      return;
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    lastArmAtRef.current = now;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      lastArmAtRef.current = 0;
      if (!engagedRef.current) {
        setRevealed(false);
      }
    }, IDLE_HIDE_MS);
  }, [clearHideTimer]);

  const syncEngaged = useCallback(() => {
    const next = hoveredRef.current || focusedRef.current;
    if (engagedRef.current === next) return;
    engagedRef.current = next;
    setEngaged(next);
  }, []);

  const disposeBound = useCallback(() => {
    const bound = boundRef.current;
    if (!bound) return;
    boundRef.current = null;
    bound.dispose();
  }, []);

  useEffect(() => disposeBound, [disposeBound]);

  useEffect(() => {
    if (!effectiveActive) {
      boundRef.current?.cancelRafs();
      clearHideTimer();
      hoveredRef.current = false;
      focusedRef.current = false;
      engagedRef.current = false;
      setEngaged(false);
      setRevealed(false);
      return;
    }

    const el = target.current;
    if (!el) {
      disposeBound();
      return;
    }

    // Reuse listeners and observers across tab switches while the scroll container stays mounted.
    if (boundRef.current && boundRef.current.el === el) {
      if (dirtyRef.current) boundRef.current.scheduleMeasure();
      return;
    }

    disposeBound();
    dirtyRef.current = true;
    let measureRafId: number | null = null;
    let scrollRafId: number | null = null;
    let childDebounceTimer: number | null = null;
    let lastMetrics: EdgeMetrics = EMPTY_METRICS;
    let lastMaxScroll = 0;
    let lastMinOverflow = MIN_OVERFLOW_PX;

    const cancelRafs = () => {
      if (measureRafId !== null) {
        window.cancelAnimationFrame(measureRafId);
        measureRafId = null;
      }
      if (scrollRafId !== null) {
        window.cancelAnimationFrame(scrollRafId);
        scrollRafId = null;
      }
      if (childDebounceTimer !== null) {
        window.clearTimeout(childDebounceTimer);
        childDebounceTimer = null;
      }
    };

    const updateMetrics = () => {
      if (!activeRef.current) {
        dirtyRef.current = true;
        return EMPTY_METRICS;
      }
      const { metrics: next, maxScroll, minOverflow } = measureEdges(el);
      lastMetrics = next;
      lastMaxScroll = maxScroll;
      lastMinOverflow = minOverflow;
      lastScrollTopRef.current = el.scrollTop;
      dirtyRef.current = el.clientHeight <= 0;
      setMetrics((prev) => (sameMetrics(prev, next) ? prev : next));
      return next;
    };

    const scheduleMeasure = () => {
      if (!activeRef.current) {
        dirtyRef.current = true;
        return;
      }
      if (measureRafId !== null) return;
      measureRafId = window.requestAnimationFrame(() => {
        measureRafId = null;
        updateMetrics();
      });
    };

    const onScroll = () => {
      if (!activeRef.current || scrollRafId !== null) return;
      scrollRafId = window.requestAnimationFrame(() => {
        scrollRafId = null;
        if (!activeRef.current) return;
        if (measureRafId !== null) {
          window.cancelAnimationFrame(measureRafId);
          measureRafId = null;
        }
        if (childDebounceTimer !== null) {
          window.clearTimeout(childDebounceTimer);
          childDebounceTimer = null;
        }
        const top = el.scrollTop;
        const moved = Math.abs(top - lastScrollTopRef.current) >= 1;
        lastScrollTopRef.current = top;
        const next = updateMetrics();
        if (!moved) return;
        if (next.scrollable && (next.canTop || next.canBottom)) {
          setRevealed(true);
          armHideTimer(true);
        } else {
          clearHideTimer();
          setRevealed(false);
        }
      });
    };

    el.addEventListener("scroll", onScroll, { passive: true });

    let resizeObserver: ResizeObserver | null = null;
    const observedChildren = new Set<Element>();
    const childHeights = new WeakMap<Element, number>();
    const syncObservedChildren = () => {
      if (!resizeObserver) return;
      const current = new Set<Element>(Array.from(el.children));
      for (const child of observedChildren) {
        if (!current.has(child)) {
          resizeObserver.unobserve(child);
          observedChildren.delete(child);
          childHeights.delete(child);
        }
      }
      for (const child of current) {
        if (!observedChildren.has(child)) {
          resizeObserver.observe(child);
          observedChildren.add(child);
        }
      }
    };
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver((entries) => {
        if (!activeRef.current) {
          dirtyRef.current = true;
          return;
        }
        let elResized = false;
        let childSignificant = false;
        let childAnyChanged = false;
        for (const entry of entries) {
          if (entry.target === el) {
            elResized = true;
            break;
          }
          const nextH = entry.contentRect.height;
          const prevH = childHeights.get(entry.target);
          childHeights.set(entry.target, nextH);
          if (prevH === undefined) {
            childAnyChanged = true;
            if (!lastMetrics.scrollable) childSignificant = true;
            continue;
          }
          const delta = Math.abs(nextH - prevH);
          if (delta < 1) continue;
          childAnyChanged = true;
          if (!lastMetrics.scrollable || lastMaxScroll <= lastMinOverflow + 320 || delta >= 120) {
            childSignificant = true;
          }
        }
        if (elResized || childSignificant) {
          if (childDebounceTimer !== null) {
            window.clearTimeout(childDebounceTimer);
            childDebounceTimer = null;
          }
          dirtyRef.current = true;
          if (scrollRafId === null) scheduleMeasure();
        } else if (childAnyChanged && scrollRafId === null && childDebounceTimer === null) {
          childDebounceTimer = window.setTimeout(() => {
            childDebounceTimer = null;
            dirtyRef.current = true;
            if (scrollRafId === null) scheduleMeasure();
          }, 160);
        }
      });
      resizeObserver.observe(el);
      syncObservedChildren();
    }

    // Track direct scroll children only (no subtree:true wakeups from card shimmers or image decodes).
    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        syncObservedChildren();
        dirtyRef.current = true;
        scheduleMeasure();
      });
      mutationObserver.observe(el, { childList: true });
    }

    boundRef.current = {
      el,
      scheduleMeasure,
      cancelRafs,
      dispose: () => {
        el.removeEventListener("scroll", onScroll);
        cancelRafs();
        resizeObserver?.disconnect();
        observedChildren.clear();
        mutationObserver?.disconnect();
      },
    };
    scheduleMeasure();
  }, [effectiveActive, target, armHideTimer, clearHideTimer, disposeBound]);

  const showTop = metrics.scrollable && metrics.canTop;
  const showBottom = metrics.scrollable && metrics.canBottom;
  const visible = effectiveActive && revealed && (showTop || showBottom);

  useEffect(() => {
    let changed = false;
    if (focusedRef.current && !containerRef.current?.contains(document.activeElement)) {
      focusedRef.current = false;
      changed = true;
    }
    if (hoveredRef.current && !safeMatches(containerRef.current, ":hover")) {
      hoveredRef.current = false;
      changed = true;
    }
    if (changed) syncEngaged();
  }, [showTop, showBottom, syncEngaged]);

  useEffect(() => {
    if (!visible) {
      clearHideTimer();
      hoveredRef.current = false;
      focusedRef.current = false;
      engagedRef.current = false;
      setEngaged(false);
      return;
    }
    if (engaged) {
      clearHideTimer();
    } else {
      armHideTimer();
    }
  }, [visible, engaged, armHideTimer, clearHideTimer]);

  const scrollToEdge = (edge: "top" | "bottom") => {
    const el = target.current;
    if (!el) return;
    triggerHaptic("tap");
    const top = edge === "top" ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top, behavior });
    } else {
      el.scrollTop = top;
    }
    if (!engagedRef.current) {
      armHideTimer();
    }
  };

  const handlePointerEnter = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") return;
    hoveredRef.current = true;
    syncEngaged();
  };

  const handlePointerLeave = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") return;
    hoveredRef.current = false;
    syncEngaged();
  };

  const handleFocus = (event: FocusEvent<HTMLDivElement>) => {
    const el = event.target;
    if (el instanceof HTMLElement && safeMatches(el, ":focus-visible")) {
      focusedRef.current = true;
      syncEngaged();
    }
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && containerRef.current?.contains(next)) return;
    focusedRef.current = false;
    syncEngaged();
  };

  if (!showTop && !showBottom) return null;

  return (
    <div
      ref={containerRef}
      className="scroll-edge-controls"
      data-scroll-edge-controls=""
      data-inset={inset}
      data-visible={visible ? "true" : "false"}
      aria-hidden={!visible || undefined}
      inert={!visible || undefined}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      {showTop && (
        <Button
          className="scroll-edge-btn"
          data-scroll-edge="top"
          aria-label={tr("shared.scrollToTop")}
          title={tr("shared.scrollToTop")}
          onClick={() => scrollToEdge("top")}
        >
          <IToTop size={18} strokeWidth={2.1} />
        </Button>
      )}
      {showBottom && (
        <Button
          className="scroll-edge-btn"
          data-scroll-edge="bottom"
          aria-label={tr("shared.scrollToBottom")}
          title={tr("shared.scrollToBottom")}
          onClick={() => scrollToEdge("bottom")}
        >
          <IToBottom size={18} strokeWidth={2.1} />
        </Button>
      )}
    </div>
  );
}
