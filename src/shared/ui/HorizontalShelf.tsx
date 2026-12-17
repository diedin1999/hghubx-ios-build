import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./ios/controls";
import { IChevL, IChevR } from "./icons";
import { tr } from "../i18n";

/* Track mounted shelves so a single non-passive wheel listener is bound ONLY while Shift is held,
   leaving the browser compositor's passive wheel fast-path untouched during normal scrolling. */
const mountedShelves = new Set<HTMLElement>();
let shiftListenersBound = false;
let shiftWheelActive = false;

function handleShiftWheel(event: WheelEvent) {
  if (!event.shiftKey) return;
  const target = event.target instanceof Element ? event.target : null;
  const rail = target?.closest<HTMLElement>(".ios-shelf-rail");
  if (!rail || !mountedShelves.has(rail)) return;
  if (rail.scrollWidth <= rail.clientWidth + 1) return;
  const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
  if (!delta) return;
  event.preventDefault();
  rail.scrollLeft += delta;
}

function setShiftWheelActive(active: boolean) {
  if (shiftWheelActive === active || typeof window === "undefined") return;
  shiftWheelActive = active;
  if (active) {
    window.addEventListener("wheel", handleShiftWheel, { passive: false });
  } else {
    window.removeEventListener("wheel", handleShiftWheel);
  }
}

function onShiftKeyDown(event: KeyboardEvent) {
  if (event.key === "Shift") setShiftWheelActive(true);
}

function onShiftKeyUp(event: KeyboardEvent) {
  if (event.key === "Shift" && !event.shiftKey) setShiftWheelActive(false);
}

function onShiftBlur() {
  setShiftWheelActive(false);
}

function onShiftVisibilityChange() {
  if (typeof document !== "undefined" && document.hidden) setShiftWheelActive(false);
}

function registerShiftShelf(el: HTMLElement): () => void {
  mountedShelves.add(el);
  if (!shiftListenersBound && typeof window !== "undefined") {
    shiftListenersBound = true;
    window.addEventListener("keydown", onShiftKeyDown, { passive: true });
    window.addEventListener("keyup", onShiftKeyUp, { passive: true });
    window.addEventListener("blur", onShiftBlur, { passive: true });
    document.addEventListener("visibilitychange", onShiftVisibilityChange);
  }
  return () => {
    mountedShelves.delete(el);
    if (mountedShelves.size === 0 && shiftListenersBound && typeof window !== "undefined") {
      shiftListenersBound = false;
      setShiftWheelActive(false);
      window.removeEventListener("keydown", onShiftKeyDown);
      window.removeEventListener("keyup", onShiftKeyUp);
      window.removeEventListener("blur", onShiftBlur);
      document.removeEventListener("visibilitychange", onShiftVisibilityChange);
    }
  };
}

export type HorizontalShelfProps = {
  /** Accessible group label for the horizontal scrolling shelf. */
  label: string;
  /** Re-measure overflow when the host tab/page becomes active. */
  active?: boolean;
  /** Change token (e.g. item count) that triggers overflow re-measurement. */
  itemCount?: number | string;
  /** Page-level mobile edge-to-edge bleed (set false inside Surface or VideoDetailsPanel). */
  bleed?: boolean;
  /** Extra classes on the outer `.ios-shelf-wrap` element. */
  className?: string;
  /** Extra classes on the inner `.ios-shelf-rail` scrolling container. */
  railClassName?: string;
  children: ReactNode;
};

/**
 * Shared horizontal scroll shelf with desktop hover/focus prev/next arrows,
 * dynamic edge fade masks, and Shift+Wheel horizontal scrolling without permanent non-passive listeners.
 */
export function HorizontalShelf({
  label,
  active = true,
  itemCount,
  bleed = true,
  className = "",
  railClassName = "",
  children,
}: HorizontalShelfProps) {
  const railRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const dirtyRef = useRef(true);
  const [fade, setFade] = useState({ left: false, right: false });

  const sync = useCallback(() => {
    const el = railRef.current;
    if (!el || !activeRef.current) return;
    if (el.clientWidth <= 0) {
      dirtyRef.current = true;
      return;
    }
    dirtyRef.current = false;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  const scheduleSync = useCallback(() => {
    if (!activeRef.current) {
      dirtyRef.current = true;
      return;
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      sync();
    });
  }, [sync]);

  useEffect(() => () => {
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);

  // Attach observers once per mounted shelf so tab switching does not churn ResizeObserver/MutationObserver.
  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    const onLayoutChange = () => {
      dirtyRef.current = true;
      scheduleSync();
    };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onLayoutChange) : null;
    ro?.observe(el);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(onLayoutChange) : null;
    mo?.observe(el, { childList: true });
    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [scheduleSync]);

  useEffect(() => {
    dirtyRef.current = true;
    if (activeRef.current) scheduleSync();
  }, [itemCount, scheduleSync]);

  useEffect(() => {
    if (active) {
      if (dirtyRef.current) scheduleSync();
    } else if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, [active, scheduleSync]);

  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    return registerShiftShelf(el);
  }, []);

  const step = (dir: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({
      left: dir * Math.max(240, Math.round(el.clientWidth * 0.78)),
      behavior: reduced ? "auto" : "smooth",
    });
  };

  return (
    <div className={`ios-shelf-wrap ${bleed ? "" : "is-contained"} ${className}`.trim()}>
      <div
        ref={railRef}
        className={`scroll-x ios-shelf-rail snap-x ${railClassName}`.trim()}
        role="group"
        aria-label={label}
        data-fade-left={fade.left ? "true" : undefined}
        data-fade-right={fade.right ? "true" : undefined}
        onScroll={scheduleSync}
      >
        {children}
      </div>
      <Button
        type="button"
        aria-label={tr("category.scrollLeft")}
        aria-hidden={!fade.left || undefined}
        onClick={() => step(-1)}
        tabIndex={fade.left ? 0 : -1}
        className={`ios-icon-button ios-shelf-arrow is-prev ${fade.left ? "is-visible" : ""}`}
      >
        <IChevL size={16} />
      </Button>
      <Button
        type="button"
        aria-label={tr("category.scrollRight")}
        aria-hidden={!fade.right || undefined}
        onClick={() => step(1)}
        tabIndex={fade.right ? 0 : -1}
        className={`ios-icon-button ios-shelf-arrow is-next ${fade.right ? "is-visible" : ""}`}
      >
        <IChevR size={16} />
      </Button>
    </div>
  );
}
