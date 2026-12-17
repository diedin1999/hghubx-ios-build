import { bumpSourceChangeEpoch, type SourceStateSnapshot, type SourceUpdateOutcome } from "../api/api";

export const SOURCE_CATALOG_CHANGED_EVENT = "hg:source-catalog-changed";

export type SourceChangedDetail = {
  snapshot?: SourceStateSnapshot;
};

export function isSourceStateSnapshot(value: unknown): value is SourceStateSnapshot {
  return Boolean(value && typeof value === "object" && Array.isArray((value as SourceStateSnapshot).sources));
}

export function extractSourceChangedSnapshot(event: Event): SourceStateSnapshot | null {
  const detail = (event as CustomEvent<SourceChangedDetail | undefined>).detail;
  return detail && isSourceStateSnapshot(detail.snapshot) ? detail.snapshot : null;
}

/**
 * Notify listeners that the installed/active video source state changed.
 * Does NOT fire `hg:line-changed` (which is reserved for same-source line switches),
 * preventing premature Wave-1 requests against the previous source.
 */
export function notifySourceChanged(snapshot?: SourceStateSnapshot | null): void {
  bumpSourceChangeEpoch();
  const detail: SourceChangedDetail | undefined =
    snapshot && isSourceStateSnapshot(snapshot) ? { snapshot } : undefined;
  window.dispatchEvent(new CustomEvent("hg:source-changed", detail ? { detail } : undefined));
}

/** Inactive packages changed; refresh their list entries without invalidating media or account calls. */
export function notifySourceCatalogChanged(updates: readonly SourceUpdateOutcome[]): void {
  if (updates.length) window.dispatchEvent(new CustomEvent(SOURCE_CATALOG_CHANGED_EVENT, { detail: updates }));
}

type SourceCatalogState = SourceStateSnapshot | "unsupported" | null;
export function applySourceCatalogChange(state: SourceStateSnapshot | null, event: Event): SourceStateSnapshot | null;
export function applySourceCatalogChange(state: SourceCatalogState, event: Event): SourceCatalogState;
export function applySourceCatalogChange(state: SourceCatalogState, event: Event): SourceCatalogState {
  if (!state || state === "unsupported") return state;
  const updates = (event as CustomEvent<readonly SourceUpdateOutcome[]>).detail;
  if (!Array.isArray(updates)) return state;
  const byId = new Map<string, SourceUpdateOutcome>();
  for (const update of updates) {
    if (update?.updated && update.summary && !update.summary.active) byId.set(update.summary.id, update);
  }
  let changed = false;
  const sources = state.sources.map((source) => {
    const update = byId.get(source.id);
    // The installed package may have been activated, removed, updated, or rolled back meanwhile.
    if (!update || source.active || source.id === state.activeSourceId || source.version !== update.fromVersion
      || !(update.summary.installedAt > source.installedAt)) return source;
    changed = true;
    return update.summary;
  });
  return changed ? { ...state, sources } : state;
}

/** An earlier source_state read may arrive after a catalog-only update. Keep newer inactive entries only. */
export function mergeSourceCatalogSnapshot(current: SourceCatalogState, incoming: SourceStateSnapshot): SourceStateSnapshot {
  if (!current || current === "unsupported") return incoming;
  const known = new Map(current.sources.filter(s => !s.active && s.id !== current.activeSourceId).map(s => [s.id, s]));
  let changed = false;
  const sources = incoming.sources.map((source) => {
    const newer = known.get(source.id);
    if (source.active || source.id === incoming.activeSourceId || !newer || !(newer.installedAt > source.installedAt)
      || (newer.version !== source.version && newer.previousVersion !== source.version)) return source;
    changed = true;
    return newer;
  });
  return changed ? { ...incoming, sources } : incoming;
}
