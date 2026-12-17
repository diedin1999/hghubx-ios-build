import { useSyncExternalStore, type HTMLAttributes } from "react";
import { fmtTime } from "../../shared/api/api";
import type { PlaybackClock } from "./playbackClock";

type PreviewStore = {
  getSnapshot: () => number | null;
  subscribe: (listener: () => void) => () => void;
};

const noopSubscribe = () => () => {};
const nullSnapshot = () => null;
const subscribeDocVisible = (listener: () => void) => {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const getDocVisible = () => (typeof document === "undefined" ? true : !document.hidden);

function stripTransformTransition(transition?: string): string | undefined {
  if (!transition || transition === "none") return transition;
  const kept = transition
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !/^(transform|all)\b/i.test(part));
  return kept.length ? kept.join(", ") : undefined;
}

/** Only these small subscribers repaint on timeupdate or scrub, not the entire Feed. */
export function PlaybackProgress({ clock, duration, preview = null, previewStore, position = false, active = true, ...props }: HTMLAttributes<HTMLDivElement> & {
  clock: PlaybackClock;
  duration: number;
  preview?: number | null;
  previewStore?: PreviewStore;
  position?: boolean;
  active?: boolean;
}) {
  const docVisible = useSyncExternalStore(subscribeDocVisible, getDocVisible, getDocVisible);
  const live = active && docVisible;
  const time = useSyncExternalStore(live ? clock.subscribe : noopSubscribe, clock.getSnapshot, clock.getSnapshot);
  const livePreview = useSyncExternalStore(
    previewStore ? previewStore.subscribe : noopSubscribe,
    previewStore ? previewStore.getSnapshot : nullSnapshot,
    nullSnapshot,
  );
  const activePreview = livePreview ?? preview;
  const value = Math.max(0, Math.min(1, activePreview ?? (duration > 0 ? time / duration : 0)));
  if (position) {
    // Translate a 100%-width track wrapper so % is relative to the track, not the knob width.
    return (
      <div
        className="absolute inset-0 pointer-events-none"
        style={{ transform: `translate3d(${value * 100}%, 0, 0)` }}
      >
        <div {...props} style={{ ...props.style, left: 0 }} />
      </div>
    );
  }
  const cleanTransition = stripTransformTransition(props.style?.transition);
  return (
    <div
      {...props}
      style={{
        ...props.style,
        transition: cleanTransition,
        width: "100%",
        transformOrigin: "left center",
        transform: `scaleX(${value})`,
      }}
    />
  );
}

export function PlaybackTime({ clock, duration, padMinutes = false, active = true, ...props }: HTMLAttributes<HTMLSpanElement> & {
  clock: PlaybackClock;
  /** When provided, renders "current / total" in one label. */
  duration?: number;
  padMinutes?: boolean;
  active?: boolean;
}) {
  const docVisible = useSyncExternalStore(subscribeDocVisible, getDocVisible, getDocVisible);
  const live = active && docVisible;
  const getSecondSnapshot = () => {
    const value = clock.getSnapshot();
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  };
  const time = useSyncExternalStore(live ? clock.subscribe : noopSubscribe, getSecondSnapshot, getSecondSnapshot);
  const format = (value: number) => {
    if (!padMinutes) return fmtTime(value);
    const safe = Number.isFinite(value) && value > 0 ? value : 0;
    const minutes = Math.floor(safe / 60).toString().padStart(2, "0");
    const seconds = Math.floor(safe % 60).toString().padStart(2, "0");
    return `${minutes}:${seconds}`;
  };
  return <span {...props}>{format(time)}{duration !== undefined && <> / {format(duration)}</>}</span>;
}
