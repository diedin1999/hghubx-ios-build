import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";

export type SourceTransferKind = "export" | "import";

export type SourceTransferPhase =
  | "packing"
  | "uploading"
  | "uploadingIndex"
  | "fetching"
  | "parsing"
  | "fetchingParts"
  | "installing";

export interface SourceTransferProgress {
  kind: SourceTransferKind;
  phase: SourceTransferPhase;
  current: number;
  total: number;
  percent: number | null;
}

const EVENT_NAME = "hg:source-transfer-progress";

type Listener = (ev: SourceTransferProgress) => void;
const listeners = new Set<Listener>();
let bridgeStarted = false;

function isValidProgress(raw: unknown): raw is SourceTransferProgress {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    (obj.kind === "export" || obj.kind === "import")
    && typeof obj.phase === "string"
    && typeof obj.current === "number"
    && typeof obj.total === "number"
    && (obj.percent === null || typeof obj.percent === "number")
  );
}

function dispatchProgress(raw: unknown) {
  if (!isValidProgress(raw)) return;
  const pct = raw.percent === null || !Number.isFinite(raw.percent)
    ? null
    : Math.max(0, Math.min(100, Math.round(raw.percent)));
  const normalized: SourceTransferProgress = {
    kind: raw.kind,
    phase: raw.phase,
    current: Math.max(0, Math.floor(raw.current)),
    total: Math.max(0, Math.floor(raw.total)),
    percent: pct,
  };
  listeners.forEach((fn) => fn(normalized));
}

function ensureBridge() {
  if (bridgeStarted || typeof window === "undefined") return;
  bridgeStarted = true;
  window.addEventListener(EVENT_NAME, (event: Event) => {
    dispatchProgress((event as CustomEvent<unknown>).detail);
  });
  if ("__TAURI_INTERNALS__" in window) {
    try {
      void listen<SourceTransferProgress>(EVENT_NAME, (ev) => dispatchProgress(ev.payload)).catch(() => {});
    } catch {
      /* non-tauri or preview runtime */
    }
  }
}

/**
 * Subscribe to live Rust source export/import progress while an operation is active.
 * Starts the shared Tauri listener on mount so early events are never missed.
 */
export function useSourceTransferProgress(
  kind: SourceTransferKind,
  active: boolean,
): SourceTransferProgress | null {
  const [progress, setProgress] = useState<SourceTransferProgress | null>(null);

  useEffect(() => {
    ensureBridge();
  }, []);

  useEffect(() => {
    if (!active) {
      setProgress(null);
      return undefined;
    }
    const onProgress: Listener = (ev) => {
      if (ev.kind === kind) setProgress(ev);
    };
    listeners.add(onProgress);
    return () => {
      listeners.delete(onProgress);
    };
  }, [kind, active]);

  return active ? progress : null;
}
