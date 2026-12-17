import { memo, useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { fmt, isMobile } from "../../shared/api/api";
import { Button } from "../../shared/ui/ios/controls";
import { IHeart, IHeartF, IUserF } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import type { AuthorItem } from "./authorDirectory";

const HOLD_MS = 600;
const MOVE_PX = 10;

/** Author pill: tap opens the profile; only chips that opt in also support deliberate hold-to-follow. */
export const AuthorChip = memo(function AuthorChip({ author, followed, busy = false, showFollowers = true, highlight = true, holdToFollow = true, onOpen, onToggleFollow }: {
  author: AuthorItem; followed: boolean; busy?: boolean; showFollowers?: boolean; highlight?: boolean; holdToFollow?: boolean;
  /** Passed by callers to invalidate memoization when active locale changes. */
  locale?: string;
  onOpen: (author: AuthorItem) => void; onToggleFollow?: (author: AuthorItem) => void;
}) {
  const [pressing, setPressing] = useState(false);
  const timer = useRef<number | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const longPressed = useRef(false);
  const suppressClick = useRef(false);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);
  const cancelHold = useCallback(() => {
    clearTimer();
    origin.current = null;
    setPressing(false);
  }, [clearTimer]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  const pointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!holdToFollow) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (busy) return;
    clearTimer();
    longPressed.current = false;
    suppressClick.current = false;
    origin.current = { x: event.clientX, y: event.clientY };
    setPressing(true);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      longPressed.current = true;
      suppressClick.current = true;
      origin.current = null;
      setPressing(false);
      triggerHaptic("medium");
      onToggleFollow?.(author);
    }, HOLD_MS);
  };
  const pointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (longPressed.current || !origin.current) return;
    if (Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > MOVE_PX) cancelHold();
  };
  const pointerUp = () => {
    clearTimer();
    origin.current = null;
    setPressing(false);
  };
  const pointerCancel = () => {
    cancelHold();
    longPressed.current = false;
    suppressClick.current = false;
  };
  const click = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onOpen(author);
  };

  const canToggleFollow = holdToFollow && Boolean(onToggleFollow);
  const useMobileHold = isMobile && holdToFollow;
  const chipButton = <Button type="button"
    aria-label={useMobileHold
      ? followed ? tr("authors.longPressToUnfollowAuthor", author.name) : tr("authors.longPressToFollowAuthor", author.name)
      : tr("authors.openAuthor", author.name)}
    title={!isMobile ? author.name : undefined}
    data-author-id={author.id} data-following={highlight && followed ? "true" : undefined} data-pressing={pressing ? "true" : undefined}
    onPointerDown={useMobileHold ? pointerDown : undefined} onPointerMove={useMobileHold ? pointerMove : undefined}
    onPointerUp={useMobileHold ? pointerUp : undefined} onPointerCancel={useMobileHold ? pointerCancel : undefined}
    onPointerLeave={useMobileHold ? cancelHold : undefined} onClick={click}
    onContextMenu={event => {
      event.preventDefault();
      if (!isMobile && canToggleFollow && !busy) onToggleFollow?.(author);
    }}
    className="ios-filter-pill tag-pin-pill max-w-full min-w-0 gap-1.5 text-left">
    <span className="min-w-0 whitespace-normal break-words text-on/95">{author.name}</span>
    {showFollowers && author.followers > 0 && <span aria-label={tr("authors.followers", fmt(author.followers))} className="shrink-0 inline-flex items-center gap-0.5 text-[11.5px] font-medium text-dim tabular-nums"><IUserF size={11} className="text-primary/85" />{fmt(author.followers)}</span>}
  </Button>;

  if (isMobile || !canToggleFollow) return chipButton;

  const followActionLabel = followed ? tr("account.following2") : tr("account.plusFollow");
  return (
    <span className="group/chip relative inline-flex max-w-full">
      {chipButton}
      <button
        type="button"
        disabled={busy}
        aria-pressed={followed}
        aria-label={`${followActionLabel} · ${author.name}`}
        title={followActionLabel}
        onClick={(event) => {
          event.stopPropagation();
          if (!busy) onToggleFollow?.(author);
        }}
        className={`ios-history-chip-remove z-[1] cursor-pointer opacity-0 pointer-events-none transition-opacity duration-150 group-hover/chip:opacity-100 group-hover/chip:pointer-events-auto group-focus-within/chip:opacity-100 group-focus-within/chip:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto focus-visible:outline-2 focus-visible:outline-[var(--p-primary)] focus-visible:outline-offset-2 disabled:opacity-45 ${followed ? "bg-primary text-on-primary border-transparent hover:opacity-90" : ""}`}
      >
        {followed ? <IHeartF size={11} /> : <IHeart size={11} />}
      </button>
    </span>
  );
});
