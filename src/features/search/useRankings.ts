import { useCallback, useEffect, useSyncExternalStore } from "react";
import { api } from "../../shared/api/api";
import { isSiteAccessError } from "../../shared/api/errorFormat";
import type { RankItem } from "../../shared/api/types";
import { tr } from "../../shared/i18n";

export type RankKind = "hot" | "recommend" | "potential";

type RankState = { items: RankItem[]; loadedAt: number; loading: boolean; error: string };

const FRESH_MS = 60_000;
const EMPTY: RankState = { items: [], loadedAt: 0, loading: true, error: "" };
const listeners = new Set<() => void>();

// One active scope, one result and at most one tracked request per board.
// Leaving the route drops its subscription, not the current board snapshot.
function createScope(key: string) {
  return { key, boards: new Map<RankKind, RankState>(), pending: new Set<RankKind>() };
}
let cache = createScope("");

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function load(scope: string, kind: RankKind, force = false) {
  if (cache.key !== scope) cache = createScope(scope);
  const current = cache;
  if (current.pending.has(kind)) return;
  const previous = current.boards.get(kind) ?? EMPTY;
  if (!force && isSiteAccessError(previous.error)) return;
  if (!force && !previous.error && previous.loadedAt && Date.now() - previous.loadedAt < FRESH_MS) return;
  const update = (state: RankState) => {
    if (cache !== current) return;
    current.boards.set(kind, state);
    listeners.forEach(listener => listener());
  };

  current.pending.add(kind);
  update({ ...previous, loading: true, error: "" });
  void (async () => {
    try {
      const result = await api.rank(kind);
      if (!Array.isArray(result?.items)) throw new Error(tr("search.failedToLoadRankingsPleaseRetry"));
      current.pending.delete(kind);
      update({ items: result.items, loadedAt: Date.now(), loading: false, error: "" });
    } catch (error) {
      current.pending.delete(kind);
      update({ ...previous, loading: false,
        error: error instanceof Error ? error.message : tr("search.failedToLoadRankingsPleaseRetry") });
    }
  })();
}

export function useRankings(scope: string | null, kind: RankKind, active: boolean) {
  const getSnapshot = useCallback(() => (
    cache.key === scope ? cache.boards.get(kind) ?? EMPTY : EMPTY
  ), [scope, kind]);
  const state = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => { if (active && scope !== null) load(scope, kind); }, [active, scope, kind]);
  const refresh = useCallback(() => {
    if (scope !== null) load(scope, kind, true);
  }, [scope, kind]);
  return { state, refresh };
}
