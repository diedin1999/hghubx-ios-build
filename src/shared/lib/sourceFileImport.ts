import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** An external JSON/hgsrc source file staged by the native shell and waiting for UI import. */
export interface PendingSourceFile {
  id: string;
  name: string;
  input: string;
  error: string;
  hasPayload: boolean;
}

declare global {
  interface Window {
    __HG_SOURCE_IMPORT__?: {
      peek: () => string | null;
      ack: (id: string) => void;
    };
  }
}

function normalizePending(value: unknown): PendingSourceFile | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || item.id.length === 0) return null;
  if (typeof item.name !== "string" || typeof item.input !== "string" || typeof item.error !== "string") return null;
  return {
    id: item.id,
    name: item.name,
    input: item.input,
    error: item.error,
    hasPayload: Boolean(item.hasPayload),
  };
}

function samePending(a: PendingSourceFile | null, b: PendingSourceFile | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.error === b.error &&
    a.hasPayload === b.hasPayload &&
    a.input === b.input
  );
}

function hasAndroidBridge(): boolean {
  return typeof window !== "undefined" && typeof window.__HG_SOURCE_IMPORT__?.peek === "function";
}

function hasTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return typeof internals?.invoke === "function";
}

function readAndroidPending(): PendingSourceFile | null {
  try {
    const raw = window.__HG_SOURCE_IMPORT__?.peek();
    if (!raw) return null;
    return normalizePending(JSON.parse(raw));
  } catch {
    return null;
  }
}

// Single shared subscriber store so multiple hook consumers (e.g. SourceGate and
// DeepLinkImportPrompt) never duplicate bridge/IPC polls or event listeners.
// Bounded cold-start one-shot fallback checks in case native launch file staging settles
// slightly after the initial WebView mount; steady-state relies on native `hg:source-file`,
// `focus`, and `visibilitychange` events without permanent foreground polling.
const COLD_START_FALLBACK_DELAYS_MS = [800, 2500] as const;

let currentPending: PendingSourceFile | null = null;
let epoch = 0;
let ackInFlight = 0;
let refreshQueued = false;
const ackedIds = new Set<string>();
const listeners = new Set<(next: PendingSourceFile | null) => void>();
let coldStartTimers: number[] = [];
let coldStartSettled = false;
let attached = false;

function clearColdStartTimers() {
  for (const timer of coldStartTimers) {
    window.clearTimeout(timer);
  }
  coldStartTimers = [];
}

function publish(next: PendingSourceFile | null) {
  if (next !== null) {
    clearColdStartTimers();
    coldStartSettled = true;
  }
  if (samePending(currentPending, next)) return;
  currentPending = next;
  for (const listener of listeners) {
    listener(currentPending);
  }
}

function refreshShared(force = false) {
  if (listeners.size === 0) return;
  if (!force && typeof document !== "undefined" && document.hidden) return;
  // Once a pending file is already in hand, skip redundant periodic polling until it is
  // acknowledged or a fresh native `hg:source-file` event arrives.
  if (!force && currentPending !== null) return;
  if (hasAndroidBridge()) {
    publish(readAndroidPending());
    return;
  }
  if (!hasTauriRuntime()) return;
  if (ackInFlight > 0) {
    refreshQueued = true;
    return;
  }
  const seq = ++epoch;
  try {
    void invoke<unknown>("source_peek_file_import")
      .then((raw) => {
        if (listeners.size === 0 || seq !== epoch) return;
        const next = normalizePending(raw);
        if (next && ackedIds.has(next.id)) return;
        publish(next);
      })
      .catch(() => { /* outside Tauri or during teardown */ });
  } catch { /* outside Tauri or during teardown */ }
}

function scheduleColdStartFallbacks() {
  if (!attached || coldStartSettled || coldStartTimers.length > 0 || typeof window === "undefined") return;
  if (typeof document !== "undefined" && document.hidden) return;
  if (currentPending !== null) {
    coldStartSettled = true;
    return;
  }
  let remaining = COLD_START_FALLBACK_DELAYS_MS.length;
  coldStartTimers = COLD_START_FALLBACK_DELAYS_MS.map((delay) =>
    window.setTimeout(() => {
      remaining -= 1;
      if (remaining <= 0) {
        coldStartTimers = [];
        coldStartSettled = true;
      }
      if (!attached || currentPending !== null) {
        clearColdStartTimers();
        coldStartSettled = true;
        return;
      }
      if (typeof document !== "undefined" && document.hidden) return;
      refreshShared(false);
    }, delay),
  );
}

function onSourceFileEvent() {
  refreshShared(true);
}

function onFocus() {
  if (typeof document !== "undefined" && document.hidden) return;
  refreshShared(false);
}

function onVisibilityChange() {
  if (typeof document !== "undefined" && document.hidden) {
    clearColdStartTimers();
    return;
  }
  refreshShared(false);
}

function attachSharedListeners() {
  if (attached || typeof window === "undefined") return;
  attached = true;
  scheduleColdStartFallbacks();
  window.addEventListener("hg:source-file", onSourceFileEvent);
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisibilityChange);
}

function detachSharedListeners() {
  if (!attached || typeof window === "undefined") return;
  attached = false;
  clearColdStartTimers();
  window.removeEventListener("hg:source-file", onSourceFileEvent);
  window.removeEventListener("focus", onFocus);
  document.removeEventListener("visibilitychange", onVisibilityChange);
}

function acknowledgeShared(id: string) {
  if (hasAndroidBridge()) {
    try { window.__HG_SOURCE_IMPORT__?.ack(id); } catch { /* bridge may disappear during teardown */ }
    publish(readAndroidPending());
    return;
  }
  if (ackedIds.size >= 64) {
    const oldest = ackedIds.values().next().value;
    if (oldest !== undefined) ackedIds.delete(oldest);
  }
  ackedIds.add(id);
  const ackEpoch = ++epoch;
  // Clear synchronously so callers (e.g. DeepLinkImportPrompt) never re-open the same file
  // before the async IPC ack settles.
  if (currentPending?.id === id) {
    publish(null);
  }

  if (!hasTauriRuntime()) return;
  ackInFlight += 1;
  const finishAck = () => {
    ackInFlight = Math.max(0, ackInFlight - 1);
    if (ackInFlight === 0 && refreshQueued && listeners.size > 0) {
      refreshQueued = false;
      refreshShared(true);
    }
  };
  try {
    void invoke<unknown>("source_ack_file_import", { id })
      .then((raw) => {
        finishAck();
        if (listeners.size === 0 || ackEpoch !== epoch) return;
        const next = normalizePending(raw);
        if (next && ackedIds.has(next.id)) return;
        publish(next);
      })
      .catch(() => {
        finishAck();
      });
  } catch {
    finishAck();
  }
}

/**
 * Reads lightweight metadata from the native FIFO without consuming it. The native queue only
 * removes an item after `ack`, so a startup gate, reload, or Activity recreation cannot lose an
 * incoming file. Uses the `window.__HG_SOURCE_IMPORT__` bridge on Android and falls back to Tauri
 * IPC (`source_peek_file_import` / `source_ack_file_import`) on desktop and iOS.
 */
export function usePendingSourceFile(): [PendingSourceFile | null, (id: string) => void] {
  const [pending, setPending] = useState<PendingSourceFile | null>(() => currentPending);

  useEffect(() => {
    const listener = (next: PendingSourceFile | null) => {
      setPending((cur) => (samePending(cur, next) ? cur : next));
    };
    const wasEmpty = listeners.size === 0;
    listeners.add(listener);
    listener(currentPending);
    if (wasEmpty) {
      attachSharedListeners();
      refreshShared(true);
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        detachSharedListeners();
      }
    };
  }, []);

  const acknowledge = useCallback((id: string) => {
    acknowledgeShared(id);
  }, []);

  return [pending, acknowledge];
}
