import { useEffect, useRef, useState } from "react";
import { api, type InstalledSourceSummary } from "../../shared/api/api";
import { classifyApiError } from "../../shared/api/errorFormat";
import { STORAGE_KEYS } from "../../shared/storage/storage";

const MAX_IN_FLIGHT = 2;
type Result = "passed" | "unreachable" | "failed";
export type SourceCheckSnapshot = {
  version: string;
  installedAt: number;
  checkedAt: number;
  result: Result;
  ms: number;
  itemCount: number;
  reason?: string;
  reasonCode?: string;
};
type SourceCheck = SourceCheckSnapshot;
type SourceCheckBatch = {
  done: number;
  total: number;
  passed: number;
  phase: "running" | "stopping" | "finished" | "stopped";
};

function readChecks() {
  const checks = new Map<string, SourceCheck>();
  const raw = localStorage.getItem(STORAGE_KEYS.sourceChecks);
  if (!raw) return checks;
  const value = JSON.parse(raw);
  if (!value || value.version !== 1 || !value.results || typeof value.results !== "object" || Array.isArray(value.results)) {
    throw new Error("invalid source check snapshot");
  }
  for (const [id, entry] of Object.entries(value.results as Record<string, Partial<SourceCheck> | null>)) {
    if (entry && typeof entry.version === "string" && typeof entry.installedAt === "number"
      && typeof entry.checkedAt === "number" && entry.checkedAt > 0 && entry.checkedAt <= 8.64e15
      && (entry.result === "passed" || entry.result === "unreachable" || entry.result === "failed")
      && typeof entry.ms === "number" && typeof entry.itemCount === "number") {
      const reason = typeof entry.reason === "string" && entry.reason.trim().length > 0 && entry.reason.length <= 200
        ? entry.reason.trim()
        : undefined;
      const reasonCode = typeof entry.reasonCode === "string" && entry.reasonCode.trim().length > 0 && entry.reasonCode.length <= 96
        ? entry.reasonCode.trim()
        : undefined;
      checks.set(id, { version: entry.version, installedAt: entry.installedAt, checkedAt: entry.checkedAt,
        result: entry.result, ms: entry.ms, itemCount: entry.itemCount,
        ...(reason ? { reason } : {}), ...(reasonCode ? { reasonCode } : {}) });
    }
  }
  return checks;
}

export function readSourceChecks(): ReadonlyMap<string, SourceCheckSnapshot> {
  return readChecks();
}

export function sourceCheckFor(
  checks: ReadonlyMap<string, SourceCheckSnapshot>,
  source: InstalledSourceSummary,
): SourceCheckSnapshot | undefined {
  const entry = checks.get(source.id);
  return entry?.version === source.version && entry.installedAt === source.installedAt ? entry : undefined;
}

export function useSourceChecks(open: boolean) {
  const [checks, setChecks] = useState<ReadonlyMap<string, SourceCheck>>(() => new Map());
  const results = useRef(new Map<string, SourceCheck>());
  const loaded = useRef(false);
  const storageReadable = useRef(true);
  const [storageError, setStorageError] = useState(false);
  const run = useRef<{ stopped: boolean } | null>(null);
  const [checkingIds, setCheckingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [batch, setBatch] = useState<SourceCheckBatch | null>(null);

  const stop = () => {
    if (!run.current || run.current.stopped) return;
    run.current.stopped = true;
    setBatch(previous => previous ? { ...previous, phase: "stopping" } : null);
  };

  useEffect(() => {
    if (!open) { stop(); return; }
    if (loaded.current) return;
    loaded.current = true;
    try {
      results.current = readChecks();
      setChecks(results.current);
    } catch {
      storageReadable.current = false;
      setStorageError(true);
    }
  }, [open]);

  useEffect(() => {
    const events = ["hg:source-changed", "hg:line-changed", "hg:proxy-changed"];
    events.forEach(event => window.addEventListener(event, stop));
    return () => {
      if (run.current) run.current.stopped = true;
      events.forEach(event => window.removeEventListener(event, stop));
    };
  }, []);

  const start = async (
    selected: readonly InstalledSourceSummary[],
    installed: readonly InstalledSourceSummary[],
    showBatch: boolean,
  ) => {
    if (run.current || !selected.length) return;
    const task = { stopped: false };
    run.current = task;
    setBusy(true);
    const ids = new Set<string>();
    const progress: SourceCheckBatch = { done: 0, total: selected.length, passed: 0, phase: "running" };
    setBatch(showBatch ? { ...progress } : null);
    let nextIndex = 0;

    const worker = async () => {
      while (!task.stopped && nextIndex < selected.length) {
        const source = selected[nextIndex++];
        ids.add(source.id);
        setCheckingIds(new Set(ids));
        const startTime = Date.now();
        let verdict: Pick<SourceCheck, "result" | "ms" | "itemCount" | "reason" | "reasonCode">;
        try {
          const response = await api.sourceTest(source.id);
          const classified = !response.ok && response.error ? classifyApiError(response.error) : null;
          const result = response.ok ? "passed" : classified?.networkish ? "unreachable" : "failed";
          verdict = {
            result,
            ms: response.ms,
            itemCount: response.itemCount,
            ...(classified ? {
              reason: classified.message,
              ...(classified.reasonCode !== "APP_ERROR" ? { reasonCode: classified.reasonCode } : {}),
            } : {}),
          };
        } catch {
          // An IPC error is not evidence that the upstream host is unreachable.
          verdict = { result: "failed", ms: Date.now() - startTime, itemCount: 0 };
        }
        ids.delete(source.id);
        setCheckingIds(new Set(ids));
        if (task.stopped) return;
        const next = new Map(results.current);
        next.set(source.id, { ...verdict, version: source.version, installedAt: source.installedAt, checkedAt: Date.now() });
        results.current = next;
        setChecks(next);
        progress.done++;
        if (verdict.result === "passed") progress.passed++;
        if (showBatch) setBatch({ ...progress });
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, selected.length) }, worker));
    } finally {
      run.current = null;
      setBusy(false);
      if (showBatch) setBatch({ ...progress, phase: task.stopped ? "stopped" : "finished" });
      if (progress.done > 0 && storageReadable.current) {
        const entries = installed.flatMap(source => {
          const entry = results.current.get(source.id);
          return entry && entry.version === source.version && entry.installedAt === source.installedAt
            ? [[source.id, entry] as const] : [];
        });
        try {
          localStorage.setItem(STORAGE_KEYS.sourceChecks, JSON.stringify({ version: 1, results: Object.fromEntries(entries) }));
          setStorageError(false);
        } catch { setStorageError(true); }
      }
    }
  };

  const resultFor = (source: InstalledSourceSummary) => sourceCheckFor(checks, source);

  return { start, stop, busy, batch, checkingIds, resultFor, storageError };
}
