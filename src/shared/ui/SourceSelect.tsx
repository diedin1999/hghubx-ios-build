import {
  forwardRef, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type MutableRefObject,
} from "react";
import { createPortal } from "react-dom";
import { isMobile } from "../api/api";
import { tr } from "../i18n";
import { registerOverlayBack } from "../lib/back";
import { getFullscreenElement } from "../lib/fullscreen";
import { ICheck, IChevronDown, IClose } from "./icons";
import { Button } from "./ios/controls";
import { Sheet } from "./ios/overlays";
import "../../styles/source-select.css";

const MENU_GAP = 6;
const VIEWPORT_MARGIN = 12;

export type SourceChoice = { value: string; label: string; disabled?: boolean };
type ChoiceGroup = { label?: string; options: readonly SourceChoice[] };
type SourceSelectProps = {
  id?: string;
  labelledBy?: string;
  label: string;
  value: string;
  groups: readonly ChoiceGroup[];
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  /** `"auto"` uses bottom Sheet on mobile and anchored menu on desktop; `"menu"` keeps the anchored dropdown menu on all viewports. */
  mode?: "auto" | "menu";
  align?: "start" | "end";
  inline?: boolean;
};

type MenuPlacement = {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  side: "bottom" | "top";
  ready: boolean;
};

function MobileChoiceList({ label, value, groups, onPick }: Pick<SourceSelectProps, "label" | "value" | "groups"> & {
  onPick: (value: string) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [focusedValue, setFocusedValue] = useState(value);
  const enabled = groups.flatMap(group => group.options.filter(option => !option.disabled));
  const activeValue = enabled.find(option => option.value === focusedValue)?.value ?? enabled[0]?.value;

  useLayoutEffect(() => {
    const list = listRef.current;
    const initial = list?.querySelector<HTMLButtonElement>("[data-autofocus]");
    // The shared dialog focuses without scrolling. Reveal a selected row deep in the list.
    if (list && initial && initial.offsetTop + initial.offsetHeight > list.clientHeight) {
      list.scrollTop = initial.offsetTop + initial.offsetHeight - list.clientHeight;
    }
  }, []);

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)') ?? []);
    if (!items.length) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const last = items.length - 1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key === "ArrowDown" ? Math.min(last, current + 1) : current < 0 ? last : Math.max(0, current - 1);
    items[next]?.focus();
  };

  return <div ref={listRef} role="listbox" aria-label={label} className="source-select-list" onKeyDown={moveFocus}>
    {groups.map(group => <div key={group.label ?? ""} role={group.label ? "group" : "presentation"} aria-label={group.label}>
      {group.label && <div className="source-select-group" aria-hidden="true">{group.label}</div>}
      {group.options.map(option => <Button
        key={option.value} type="button" className="source-select-option"
        role="option" aria-selected={option.value === value} disabled={option.disabled}
        tabIndex={option.value === activeValue ? 0 : -1} data-autofocus={option.value === activeValue || undefined}
        onFocus={() => setFocusedValue(option.value)} onClick={() => onPick(option.value)}
      >
        <span>{option.label}</span>
        {option.value === value && <ICheck size={18} aria-hidden="true" />}
      </Button>)}
    </div>)}
  </div>;
}

export const SourceSelect = forwardRef<HTMLButtonElement, SourceSelectProps>(function SourceSelect({
  id, labelledBy, label, value, groups, onChange, disabled = false, className = "", mode = "auto", align = "start", inline = false,
}, ref) {
  const useSheet = isMobile && mode !== "menu";
  const [picker, setPicker] = useState({ open: false, revision: 0 });
  const { revision } = picker;
  const open = picker.open && !disabled;
  const [placement, setPlacement] = useState<MenuPlacement>({ top: 0, left: 0, width: 220, maxHeight: 320, side: "bottom", ready: false });
  const [focusedValue, setFocusedValue] = useState(value);
  const [keyboardNav, setKeyboardNav] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const focusedRevisionRef = useRef(-1);
  const labelId = useId();
  const valueId = useId();
  const listboxId = useId();

  const setTriggerNode = useCallback((node: HTMLButtonElement | null) => {
    triggerRef.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) (ref as MutableRefObject<HTMLButtonElement | null>).current = node;
  }, [ref]);

  const allOptions = useMemo(() => groups.flatMap(group => group.options), [groups]);
  const enabledOptions = useMemo(() => allOptions.filter(option => !option.disabled), [allOptions]);
  const current = allOptions.find(option => option.value === value);
  const activeValue = enabledOptions.find(option => option.value === focusedValue)?.value ?? enabledOptions[0]?.value;
  const optionIdMap = useMemo(() => {
    const map = new Map<string, string>();
    allOptions.forEach((option, index) => map.set(option.value, `${listboxId}-opt-${index}`));
    return map;
  }, [allOptions, listboxId]);
  const activeOptionId = activeValue !== undefined ? optionIdMap.get(activeValue) : undefined;

  const openPicker = useCallback((fromKeyboard = false) => {
    if (disabled) return;
    setFocusedValue(value);
    setKeyboardNav(fromKeyboard);
    setPicker(previous => previous.open ? previous : { open: true, revision: previous.revision + 1 });
  }, [disabled, value]);

  const close = useCallback((focusTrigger = false) => {
    setPicker(previous => previous.open ? { ...previous, open: false } : previous);
    if (focusTrigger) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    if (disabled) close();
  }, [disabled, close]);

  const pick = useCallback((next: string, focusTrigger: boolean) => {
    if (disabled) return;
    if (next !== value) onChange(next);
    close(focusTrigger);
  }, [close, disabled, onChange, value]);

  const syncPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const triggerRect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (triggerRect.bottom < 0 || triggerRect.top > vh || triggerRect.right < 0 || triggerRect.left > vw) {
      close(false);
      return;
    }
    const rootStyle = getComputedStyle(document.documentElement);
    const safeTop = Math.max(VIEWPORT_MARGIN, (parseFloat(rootStyle.getPropertyValue("--sat")) || 0) + 8);
    const safeBottom = Math.max(VIEWPORT_MARGIN, (parseFloat(rootStyle.getPropertyValue("--sab")) || 0) + 8);
    const minWidth = inline ? 184 : 200;
    const width = Math.min(Math.max(Math.round(triggerRect.width), minWidth), Math.max(172, vw - VIEWPORT_MARGIN * 2));
    const preferredLeft = align === "end" ? triggerRect.right - width : triggerRect.left;
    const left = Math.max(VIEWPORT_MARGIN, Math.min(preferredLeft, vw - width - VIEWPORT_MARGIN));
    const maxCap = mode === "menu" ? 440 : 360;
    const listHeight = (listRef.current?.scrollHeight ?? menu.scrollHeight) || 240;
    const menuHeight = Math.min(listHeight + 2, maxCap);
    const spaceBelow = vh - triggerRect.bottom - MENU_GAP - safeBottom;
    const spaceAbove = triggerRect.top - MENU_GAP - safeTop;
    const openBelow = spaceBelow >= menuHeight || spaceBelow >= spaceAbove;
    const side: "bottom" | "top" = openBelow ? "bottom" : "top";
    const maxHeight = Math.max(120, Math.min(maxCap, Math.floor(openBelow ? spaceBelow : spaceAbove)));
    const actualHeight = Math.min(menuHeight, maxHeight);
    const top = openBelow
      ? Math.max(safeTop, triggerRect.bottom + MENU_GAP)
      : Math.max(safeTop, triggerRect.top - MENU_GAP - actualHeight);
    setPlacement(previous =>
      previous.ready
      && Math.abs(previous.top - top) < 0.5
      && Math.abs(previous.left - left) < 0.5
      && Math.abs(previous.width - width) < 0.5
      && previous.maxHeight === maxHeight
      && previous.side === side
        ? previous
        : { top, left, width, maxHeight, side, ready: true },
    );
  }, [align, close, inline, mode]);

  const revealOptionInList = useCallback((optionEl: HTMLElement | null) => {
    const list = listRef.current;
    if (!list || !optionEl) return;
    const listRect = list.getBoundingClientRect();
    const optRect = optionEl.getBoundingClientRect();
    if (optRect.bottom > listRect.bottom) list.scrollTop += optRect.bottom - listRect.bottom;
    else if (optRect.top < listRect.top) list.scrollTop -= listRect.top - optRect.top;
  }, []);

  useLayoutEffect(() => {
    if (useSheet) return;
    if (!open) {
      focusedRevisionRef.current = -1;
      setPlacement(previous => (previous.ready ? { ...previous, ready: false } : previous));
      return;
    }
    syncPosition();
    let rafId = 0;
    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncPosition();
      });
    };
    const onScrollOrResize = (event?: Event) => {
      if (event?.target instanceof Node && menuRef.current?.contains(event.target)) return;
      scheduleSync();
    };
    window.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    return () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [open, revision, syncPosition, useSheet]);

  useLayoutEffect(() => {
    if (useSheet || !open || !placement.ready) return;
    if (focusedRevisionRef.current === revision) return;
    focusedRevisionRef.current = revision;
    const list = listRef.current;
    const target = (activeOptionId ? document.getElementById(activeOptionId) : null)
      ?? list?.querySelector<HTMLButtonElement>('[role="option"]:not(:disabled)')
      ?? null;
    revealOptionInList(target);
    (target ?? list)?.focus({ preventScroll: true });
  }, [open, placement.ready, revision, activeOptionId, revealOptionInList, useSheet]);

  useEffect(() => {
    if (useSheet || !open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close(false);
    };
    const isCovered = () => !wrapRef.current || Boolean(wrapRef.current.closest("[inert]"));
    const onEscape = (event: globalThis.KeyboardEvent) => {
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
    window.addEventListener("keydown", onEscape, true);
    return () => {
      removeBack();
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onEscape, true);
    };
  }, [open, close, useSheet]);

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        openPicker(true);
      }
      return;
    }
    if (!useSheet && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  };

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      close(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)') ?? []);
    if (!items.length) return;
    event.preventDefault();
    setKeyboardNav(true);
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    const last = items.length - 1;
    const nextIndex = event.key === "Home" ? 0
      : event.key === "End" ? last
      : event.key === "ArrowDown" ? Math.min(last, currentIndex + 1)
      : currentIndex < 0 ? last : Math.max(0, currentIndex - 1);
    const nextItem = items[nextIndex];
    if (nextItem) {
      revealOptionInList(nextItem);
      nextItem.focus({ preventScroll: true });
    }
  };

  const mobileBody = (
    <div className="source-select-panel">
      <div className="source-select-header">
        <h2>{label}</h2>
        <Button type="button" className="ios-icon-button" onClick={() => close()} aria-label={tr("common.close")}><IClose size={18} /></Button>
      </div>
      <MobileChoiceList key={revision} label={label} groups={groups} value={value} onPick={next => pick(next, false)} />
    </div>
  );

  const portalHost = !useSheet && open
    ? (triggerRef.current?.closest<HTMLElement>(".ios-overlay") ?? getFullscreenElement() ?? document.body)
    : null;
  const menuStyle: CSSProperties = {
    top: placement.top,
    left: placement.left,
    width: placement.width,
    visibility: placement.ready ? "visible" : "hidden",
  };

  const ariaLabelledBy = [labelledBy, labelId, current ? valueId : null].filter(Boolean).join(" ");

  return (
    <div ref={wrapRef} className={`min-w-0 ${inline ? "source-select-inline" : ""} ${className}`}>
      <Button
        ref={setTriggerNode}
        id={id}
        type="button"
        disabled={disabled}
        className="ios-input source-select-trigger"
        aria-labelledby={ariaLabelledBy}
        aria-haspopup={useSheet ? "dialog" : "listbox"}
        aria-expanded={open}
        aria-controls={!useSheet && open ? listboxId : undefined}
        onClick={event => {
          if (!useSheet && open) {
            close(true);
            return;
          }
          event.currentTarget.focus({ preventScroll: true });
          openPicker(false);
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span id={labelId} className="sr-only">{label}</span>
        <span id={valueId} className="truncate">{current?.label ?? label}</span>
        <IChevronDown size={16} aria-hidden="true" className={`text-mut transition-transform duration-150 ${!useSheet && open ? "rotate-180" : ""}`} />
      </Button>
      {useSheet ? (
        <Sheet open={open} onClose={() => close()} label={label} avoidNativeKeyboard>{mobileBody}</Sheet>
      ) : (
        open && portalHost && createPortal(
          <div
            ref={menuRef}
            data-overlay-popup=""
            data-side={placement.side}
            className="source-select-menu fixed z-[290] rounded-(--r-md) border border-[var(--ios-edge)] bg-s2 elev-3 overflow-hidden"
            style={menuStyle}
          >
            <div
              ref={listRef}
              id={listboxId}
              role="listbox"
              tabIndex={-1}
              aria-label={label}
              className="source-select-list !p-1.5"
              style={{ maxHeight: placement.maxHeight }}
              onKeyDown={onListKeyDown}
            >
              {groups.map(group => (
                <div key={group.label ?? ""} role={group.label ? "group" : "presentation"} aria-label={group.label}>
                  {group.label && <div className="source-select-group" aria-hidden="true">{group.label}</div>}
                  {group.options.map(option => {
                    const isSelected = option.value === value;
                    const isFocused = keyboardNav && option.value === activeValue;
                    const optionSize = isMobile
                      ? "!min-h-[44px] !py-2 !px-3 !text-[14px]"
                      : "!min-h-[36px] !py-1.5 !px-2.5 !text-[13.5px]";
                    return (
                      <Button
                        key={option.value}
                        id={optionIdMap.get(option.value)}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        disabled={option.disabled}
                        tabIndex={option.value === activeValue ? 0 : -1}
                        className={`source-select-option ${optionSize} ${isFocused && !isSelected ? "bg-s3 ring-2 ring-inset ring-primary/60" : isFocused ? "ring-2 ring-inset ring-primary/60" : ""}`}
                        onFocus={() => setFocusedValue(option.value)}
                        onClick={() => pick(option.value, true)}
                      >
                        <span>{option.label}</span>
                        {isSelected && <ICheck size={16} aria-hidden="true" />}
                      </Button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>,
          portalHost,
        )
      )}
    </div>
  );
});
