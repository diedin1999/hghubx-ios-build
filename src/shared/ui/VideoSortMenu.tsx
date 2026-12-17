import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { platform } from "../api/api";
import { Button } from "./ios/controls";
import { ICheck, IFilter, ISortAsc, ISortDesc } from "./icons";
import { tr } from "../i18n";
import { registerOverlayBack } from "../lib/back";
import { getFullscreenElement } from "../lib/fullscreen";
import { videoSortLabel, VIDEO_SORT_METRICS, type VideoSortDirection, type VideoSortMetric } from "../model/videoSort";

const DEFAULT_SORT: VideoSortMetric = "default";
const MENU_GAP = 8;
const VIEWPORT_MARGIN = 12;

type MenuPlacement = {
  top: number;
  left: number;
  maxHeight: number;
  side: "bottom" | "top";
  ready: boolean;
};

export type ServerSortOption = { key: string; name: string };

/** Compact sort entry that expands from an icon into a labeled capsule with viewport-flip portal menu. */
export function VideoSortMenu({ value, direction, onChange, className = "", serverOptions, serverValue, onServerChange }: {
  value: VideoSortMetric;
  direction: VideoSortDirection;
  onChange: (value: VideoSortMetric, direction: VideoSortDirection) => void;
  className?: string;
  /** Source-declared list sort options: when non-empty the menu shows them instead of the local metric sorts. */
  serverOptions?: readonly ServerSortOption[];
  serverValue?: string;
  onServerChange?: (key: string) => void;
}) {
  const serverMode = (serverOptions?.length ?? 0) > 0;
  const serverCurrent = serverMode ? serverOptions!.find((option) => option.key === serverValue) ?? serverOptions![0] : undefined;
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<MenuPlacement>({ top: 0, left: 0, maxHeight: 320, side: "bottom", ready: false });
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const active = serverMode || value !== DEFAULT_SORT;
  const label = serverMode ? serverCurrent!.name : videoSortLabel(value, tr);
  const DirectionIcon = direction === "asc" ? ISortAsc : ISortDesc;

  const close = useCallback((focusTrigger = false) => {
    setOpen(false);
    if (focusTrigger) buttonRef.current?.focus();
  }, []);

  const selectServerOption = (key: string) => {
    if (key === serverValue) {
      close(true);
      return;
    }
    onServerChange?.(key);
    close(true);
  };

  const apply = useCallback((next: VideoSortMetric) => {
    onChange(next, "desc");
    close(true);
  }, [close, onChange]);

  const selectMetric = (metric: VideoSortMetric) => {
    if (metric === value) {
      onChange(metric, direction === "desc" ? "asc" : "desc");
      return;
    }
    onChange(metric, "desc");
    close(true);
  };

  const syncPosition = useCallback(() => {
    const trigger = buttonRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const triggerRect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (triggerRect.bottom < 0 || triggerRect.top > vh || triggerRect.right < 0 || triggerRect.left > vw) {
      setOpen(false);
      return;
    }
    const menuWidth = menu.offsetWidth || 168;
    const menuHeight = menu.scrollHeight || 220;
    const nav = wrapRef.current?.closest(".ios-tab-active")
      ? document.querySelector<HTMLElement>(".ios-mobile-nav:not([inert])")
      : null;
    const navRect = nav && nav.getClientRects().length ? nav.getBoundingClientRect() : null;
    const bottomNavTop = navRect && navRect.top > vh / 2 ? navRect.top : vh;
    const bottomLimit = Math.min(vh, bottomNavTop) - VIEWPORT_MARGIN;
    const preferLeftAlign = triggerRect.right - menuWidth < VIEWPORT_MARGIN
      && triggerRect.left + menuWidth <= vw - VIEWPORT_MARGIN;
    const rawLeft = preferLeftAlign ? triggerRect.left : triggerRect.right - menuWidth;
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, vw - menuWidth - VIEWPORT_MARGIN));
    const spaceBelow = bottomLimit - triggerRect.bottom - MENU_GAP;
    const spaceAbove = triggerRect.top - MENU_GAP - VIEWPORT_MARGIN;
    const openBelow = spaceBelow >= menuHeight || spaceBelow >= spaceAbove;
    const side: "bottom" | "top" = openBelow ? "bottom" : "top";
    const maxHeight = Math.max(120, Math.floor(openBelow ? spaceBelow : spaceAbove));
    const actualHeight = Math.min(menuHeight, maxHeight);
    const top = openBelow
      ? Math.max(VIEWPORT_MARGIN, triggerRect.bottom + MENU_GAP)
      : Math.max(VIEWPORT_MARGIN, triggerRect.top - MENU_GAP - actualHeight);
    setPlacement((prev) =>
      prev.ready && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.left - left) < 0.5 && prev.maxHeight === maxHeight && prev.side === side
        ? prev
        : { top, left, maxHeight, side, ready: true },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    syncPosition();
    let rafId = 0;
    const onScrollOrResize = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncPosition();
      });
    };
    window.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [open, syncPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!wrapRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
    };
    const isCovered = () => !wrapRef.current || Boolean(wrapRef.current.closest("[inert]"));
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || isCovered()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close(true);
    };
    const removeBack = registerOverlayBack(() => {
      if (isCovered()) return false;
      close(true);
      return true;
    });
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      removeBack();
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [open, close]);

  useEffect(() => {
    if (!open) return;
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]');
    if (!items?.length) return;
    const index = serverMode
      ? Math.max(0, serverOptions!.findIndex((option) => option.key === serverValue))
      : value === DEFAULT_SORT ? 0 : VIDEO_SORT_METRICS.findIndex(metric => metric === value) + 1;
    items[Math.min(Math.max(index, 0), items.length - 1)]?.focus({ preventScroll: true });
  }, [open, value, serverMode, serverOptions, serverValue]);

  const onTriggerClick = () => {
    setOpen(current => !current);
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
    }
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]') ?? []);
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const last = items.length - 1;
      const nextIndex = event.key === "Home" ? 0
        : event.key === "End" ? last
          : event.key === "ArrowDown" ? Math.min(last, currentIndex + 1)
            : Math.max(0, currentIndex - 1);
      items[nextIndex]?.focus();
    }
  };

  const portalHost = open
    ? (buttonRef.current?.closest<HTMLElement>(".ios-overlay") ?? getFullscreenElement() ?? document.body)
    : null;
  const menuStyle: CSSProperties = {
    top: placement.top,
    left: placement.left,
    maxHeight: placement.maxHeight,
    visibility: placement.ready ? "visible" : "hidden",
  };

  return (
    <div ref={wrapRef} className={`ios-sort-control ${className}`.trim()}>
      <Button ref={buttonRef}
        aria-label={active ? tr("shared.sortWithValue", label) : tr("shared.sort")}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
        data-video-sort-trigger
        data-sort-icon={serverMode ? "server" : active ? "direction" : "filter"}
        data-sort-direction={!serverMode && active ? direction : undefined}
        onClick={onTriggerClick} onKeyDown={onTriggerKeyDown}
        className={`ios-filter-pill ios-sort-pill ${active ? "is-labeled is-active" : "is-icon"}`}>
        {active && <span className="ios-filter-active-label">{label}</span>}
        {serverMode ? null : active
          ? <DirectionIcon size={15} strokeWidth={1.9} />
          : <IFilter size={19} strokeWidth={1.8} />}
      </Button>
      {open && portalHost && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={tr("shared.sortBy")}
          data-placement={placement.side}
          style={menuStyle}
          className={`ios-sort-menu is-portaled plat-${platform}`}
          onKeyDown={onMenuKeyDown}
        >
          <span className="ios-sort-menu-title">{tr("shared.sortBy")}</span>
          {serverMode ? serverOptions!.map((option) => (
            <button key={option.key} type="button" role="menuitemradio" aria-checked={option.key === serverValue}
              onClick={() => selectServerOption(option.key)}>
              <span>{option.name}</span>
              {option.key === serverValue && <span className="ios-sort-dir" aria-hidden="true"><ICheck size={14} strokeWidth={2.2} /></span>}
            </button>
          )) : (<>
          <button type="button" role="menuitemradio" aria-checked={value === DEFAULT_SORT}
            onClick={() => apply(DEFAULT_SORT)}>
            <span>{tr("shared.default")}</span>
            {value === DEFAULT_SORT && <span className="ios-sort-dir" aria-hidden="true"><ICheck size={14} strokeWidth={2.2} /></span>}
          </button>
          {VIDEO_SORT_METRICS.map(metric => {
            const itemDirection = value === metric ? direction : "desc";
            return (
              <button key={metric} type="button" role="menuitemradio" aria-checked={value === metric}
                data-sort-direction={itemDirection}
                onClick={() => selectMetric(metric)}>
                <span>{videoSortLabel(metric, tr)}</span>
                <span className="ios-sort-dir" aria-hidden="true">
                  {itemDirection === "asc" ? <ISortAsc size={14} strokeWidth={1.9} /> : <ISortDesc size={14} strokeWidth={1.9} />}
                </span>
              </button>
            );
          })}
          </>)}
        </div>,
        portalHost,
      )}
    </div>
  );
}
