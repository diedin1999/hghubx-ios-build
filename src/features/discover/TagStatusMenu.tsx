import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button } from "../../shared/ui/ios/controls";
import { ICheck, IChevronDown } from "../../shared/ui/icons";
import { N_, tr, type MessageKey } from "../../shared/i18n";
import { registerOverlayBack } from "../../shared/lib/back";

export type WorkStatus = "all" | "ongoing" | "finished";
export type WorkStatusCounts = { ongoing: number; finished: number } | null;

const OPTIONS: { value: WorkStatus; label: MessageKey }[] = [
  { value: "all", label: N_("common.all") },
  { value: "ongoing", label: N_("account.ongoing") },
  { value: "finished", label: N_("account.completed") },
];

const optionIndex = (status: WorkStatus) => OPTIONS.findIndex(option => option.value === status);

/** Tag video count button that opens a compact release-status menu. */
export function TagStatusMenu({ status, counts, total, onChange, className = "" }: {
  status: WorkStatus;
  counts: WorkStatusCounts;
  total: number;
  onChange: (status: WorkStatus) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const active = status !== "all";
  const activeLabel = tr(OPTIONS[optionIndex(status)].label);
  const activeCount = counts ? status === "finished" ? counts.finished : status === "ongoing" ? counts.ongoing : null : null;

  const close = useCallback((focusTrigger = false) => {
    setOpen(false);
    if (focusTrigger) buttonRef.current?.focus();
  }, []);

  const select = (next: WorkStatus) => {
    onChange(next);
    close(true);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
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
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
    items?.[Math.max(optionIndex(status), 0)]?.focus();
  }, [open, status]);

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
    }
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      close();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "Home" ? 0
        : event.key === "End" ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }
  };

  return <div ref={wrapRef} className={`ios-sort-control ${className}`.trim()}>
    <Button ref={buttonRef} data-tag-status-trigger
      aria-label={active ? tr("discover.filterReleaseStatusWithValue", activeLabel) : tr("discover.filterReleaseStatus")}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      onClick={() => setOpen(current => !current)} onKeyDown={onTriggerKeyDown}
      className="group inline-flex min-h-9 min-w-0 items-center gap-1.5 rounded-full px-1.5 text-left pressable">
      <span className="text-[15px] font-bold text-on">{tr("common.video")}</span>
      <span className="text-[12px] text-mut tabular-nums">{total}</span>
      {active && <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[11px] font-semibold text-primary">
        {activeLabel}{activeCount !== null ? ` ${activeCount}` : ""}
      </span>}
      <IChevronDown size={14} aria-hidden="true" className={`text-mut transition-transform ${open ? "rotate-180" : ""}`} />
    </Button>
    {open && <div ref={menuRef} id={menuId} role="menu" aria-label={tr("account.releaseStatus")}
      className="ios-sort-menu" style={{ left: 0, right: "auto", width: 196 }} onKeyDown={onMenuKeyDown}>
      <span className="ios-sort-menu-title">{tr("account.releaseStatus")}</span>
      {OPTIONS.map(option => {
        const count = option.value === "all" ? total : option.value === "finished" ? counts?.finished : counts?.ongoing;
        const checked = status === option.value;
        return <button key={option.value} type="button" role="menuitemradio" data-tag-status-option={option.value}
          aria-checked={checked} onClick={() => select(option.value)}>
          <span>{tr(option.label)}</span>
          <span className="ml-auto inline-flex items-center gap-1.5 tabular-nums">
            {checked && <ICheck size={13} strokeWidth={2.2} aria-hidden="true" />}
            {count !== undefined && <span className="text-[12px] font-normal opacity-80">{count}</span>}
          </span>
        </button>;
      })}
    </div>}
  </div>;
}
