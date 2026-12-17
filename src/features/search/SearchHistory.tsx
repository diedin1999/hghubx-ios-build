import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { isMobile } from "../../shared/api/api";
import { Button } from "../../shared/ui/ios/controls";
import { IClose, IHistory } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";

const HOLD_MS = 480;
const MOVE_SLOP = 8;

type SearchHistoryProps = {
  items: string[];
  onPick: (term: string) => void;
  onRemove: (term: string) => void;
  onClear: () => void;
  className?: string;
};

export function SearchHistory({ items, onPick, onRemove, onClear, className = "" }: SearchHistoryProps) {
  const [editing, setEditing] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const holdTimer = useRef<number | null>(null);
  const holdOrigin = useRef<{ x: number; y: number } | null>(null);
  const holdFired = useRef(false);

  const cancelHold = useCallback(() => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    holdTimer.current = null;
    holdOrigin.current = null;
  }, []);

  useEffect(() => () => cancelHold(), [cancelHold]);
  useEffect(() => {
    if (items.length === 0) setEditing(false);
  }, [items.length]);

  useEffect(() => {
    if (!editing) return;
    const dismiss = (event: PointerEvent) => {
      if (!sectionRef.current?.contains(event.target as Node)) setEditing(false);
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [editing]);

  const clearAll = () => {
    onClear();
    setEditing(false);
  };

  const removeTerm = (term: string) => {
    onRemove(term);
  };

  const startHold = (event: ReactPointerEvent<HTMLButtonElement>) => {
    cancelHold();
    holdOrigin.current = { x: event.clientX, y: event.clientY };
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = null;
      holdFired.current = true;
      setEditing(true);
    }, HOLD_MS);
  };

  const moveHold = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const origin = holdOrigin.current;
    if (!origin) return;
    if (Math.abs(event.clientX - origin.x) > MOVE_SLOP || Math.abs(event.clientY - origin.y) > MOVE_SLOP) {
      cancelHold();
    }
  };

  const finishHold = () => {
    cancelHold();
  };

  const clearHold = () => {
    holdFired.current = false;
    cancelHold();
  };

  const clickTerm = (term: string) => {
    if (holdFired.current) {
      holdFired.current = false;
      return;
    }
    if (editing) removeTerm(term);
    else onPick(term);
  };

  return (
    <section ref={sectionRef} role="region" aria-label={tr("search.searchHistory")} className={className}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-on/90"><IHistory size={15} className="text-primary" />{tr("search.searchHistory")}</h2>
        <div className="ios-history-actions">
          <Button onClick={clearAll} className="ios-history-action">{tr("common.clear")}</Button>
          <span aria-hidden="true" className="ios-history-separator">|</span>
          {editing ? (
            <Button onClick={() => setEditing(false)} aria-pressed={true} data-history-manage="" className="ios-history-action ios-history-done">{tr("common.done")}</Button>
          ) : (
            <Button onClick={() => setEditing(true)} aria-pressed={false} data-history-manage="" className="ios-history-action">{tr("account.manage")}</Button>
          )}
        </div>
      </div>
      {!isMobile && (
        <p className="mt-1 text-[12px] leading-relaxed text-mut">{tr("search.desktopHistoryHint")}</p>
      )}
      <div className="flex flex-wrap gap-2 mt-2.5">
        {items.map((term) => {
          const chipButton = (
            <Button
              key={term}
              aria-label={editing ? tr("search.deleteSearchHistory", term) : undefined}
              onClick={() => clickTerm(term)}
              onPointerDown={isMobile ? (editing ? clearHold : startHold) : undefined}
              onPointerMove={isMobile && !editing ? moveHold : undefined}
              onPointerUp={isMobile ? finishHold : undefined}
              onPointerCancel={isMobile ? finishHold : undefined}
              onPointerLeave={isMobile ? cancelHold : undefined}
              onContextMenu={(event) => { event.preventDefault(); setEditing(true); }}
              aria-description={isMobile && !editing ? tr("search.holdToDelete") : undefined}
              title={editing ? tr("search.tapToDelete") : isMobile ? tr("search.holdToDelete") : term}
              className="ios-filter-pill relative text-on/90"
            >
              {term}
              {editing && <span aria-hidden="true" className="ios-history-chip-remove"><IClose size={11} /></span>}
            </Button>
          );
          if (isMobile) return chipButton;
          return (
            <span key={term} className="group/chip relative inline-flex max-w-full">
              {chipButton}
              {!editing && (
                <button
                  type="button"
                  aria-label={tr("search.deleteSearchHistory", term)}
                  title={tr("search.deleteSearchHistory", term)}
                  onClick={(event) => {
                    event.stopPropagation();
                    removeTerm(term);
                  }}
                  className="ios-history-chip-remove z-[1] cursor-pointer opacity-0 pointer-events-none transition-opacity duration-150 group-hover/chip:opacity-100 group-hover/chip:pointer-events-auto group-focus-within/chip:opacity-100 group-focus-within/chip:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto focus-visible:outline-2 focus-visible:outline-[var(--p-primary)] focus-visible:outline-offset-2"
                >
                  <IClose size={11} />
                </button>
              )}
            </span>
          );
        })}
      </div>
    </section>
  );
}
