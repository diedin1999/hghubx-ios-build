import { useSyncExternalStore, type ReactNode } from "react";
import { fmtTime } from "../../shared/api/api";

export type ScrubPreview = number | null;

export type ScrubPreviewStore = {
  getSnapshot: () => ScrubPreview;
  subscribe: (listener: () => void) => () => void;
  set: (next: ScrubPreview) => void;
};

/** Keeps 60–120 Hz scrub preview fractions out of Feed's page-sized React state tree. */
export function createScrubPreviewStore(): ScrubPreviewStore {
  let value: ScrubPreview = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (next) => {
      const normalized = next !== null && Number.isFinite(next) ? Math.max(0, Math.min(1, next)) : null;
      if (normalized === value) return;
      value = normalized;
      listeners.forEach((listener) => listener());
    },
  };
}

const noopSubscribe = () => () => {};
const nullSnapshot = () => null;

export function ScrubTimePill({ previewStore, fallbackPct = null, duration }: {
  previewStore?: ScrubPreviewStore;
  fallbackPct?: number | null;
  duration: number;
}) {
  const livePct = useSyncExternalStore(
    previewStore ? previewStore.subscribe : noopSubscribe,
    previewStore ? previewStore.getSnapshot : nullSnapshot,
    nullSnapshot,
  );
  const pct = livePct ?? fallbackPct;
  if (pct === null) return null;
  return (
    <div
      className="absolute left-1/2 -translate-x-1/2 -top-9 px-3 py-1 rounded-full hg-chip-strong text-[13px] font-bold tabular-nums whitespace-nowrap pointer-events-none elev-2"
      style={{ background: "rgba(14,18,25,.92)", boxShadow: "0 4px 16px rgba(0,0,0,.45), inset 0 0 0 1px rgba(255,255,255,.14)" }}
    >
      <span className="text-white">{fmtTime(pct * (duration || 0))}</span>
      <span className="hg-ink-4 font-medium"> / {fmtTime(duration)}</span>
    </div>
  );
}

export function ScrubOrFallbackTime({ previewStore, duration, fallback }: {
  previewStore: ScrubPreviewStore;
  duration: number;
  fallback: ReactNode;
}) {
  const pct = useSyncExternalStore(previewStore.subscribe, previewStore.getSnapshot, previewStore.getSnapshot);
  return pct !== null ? <span>{fmtTime(pct * (duration || 0))}</span> : <>{fallback}</>;
}
