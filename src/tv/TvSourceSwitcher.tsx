import { useEffect, useMemo, useState } from "react";
import { api, type SourceStateSnapshot } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import { N_, tr } from "../shared/i18n";
import { isDemoOfflineSource } from "../shared/lib/demoSource";
import { applySourceCatalogChange, extractSourceChangedSnapshot, mergeSourceCatalogSnapshot, notifySourceChanged, SOURCE_CATALOG_CHANGED_EVENT } from "../shared/lib/sourceEvents";
import {
  EMPTY_ORGANIZATION,
  organizationEntry,
  readSourceOrganization,
  sortSourcesWithPinned,
  sourceDisplayName,
  type SourceOrganization,
} from "../shared/model/sourceOrganization";
import { STORAGE_KEYS } from "../shared/storage/storage";
import { useTvSource } from "./TvProvider";
import { TvModal } from "./ui";

export default function TvSourceSwitcher({ onClose, onManage }: {
  onClose: () => void;
  onManage: () => void;
}) {
  const { sourceState } = useTvSource();
  const initialState = sourceState && sourceState !== "unsupported" ? sourceState : null;
  const [state, setState] = useState<SourceStateSnapshot | null>(initialState);
  const [organization, setOrganization] = useState<SourceOrganization>(() => {
    try { return readSourceOrganization(); } catch { return EMPTY_ORGANIZATION; }
  });
  const [loading, setLoading] = useState(true);
  const [retryTick, setRetryTick] = useState(0);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const load = async (showError: boolean) => {
      if (showError) {
        setLoading(true);
        setError("");
      }
      try {
        const next = await api.sourceState();
        if (!alive) return;
        setState(prev => mergeSourceCatalogSnapshot(prev, next));
        if (showError) setError("");
      } catch (e) {
        if (alive && showError) {
          setError(formatUserError(e, N_("common.loadFailed")));
        }
      } finally {
        if (alive && showError) setLoading(false);
      }
    };
    const onSourceChanged = (event: Event) => {
      const snapshot = extractSourceChangedSnapshot(event);
      if (snapshot) {
        setState(snapshot);
        setLoading(false);
        setError("");
        return;
      }
      void load(false);
    };
    const refreshOrg = () => {
      try { setOrganization(readSourceOrganization()); } catch { /* 保留当前内存排序 */ }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.sourceOrganization || event.key === null) refreshOrg();
    };
    refreshOrg();
    void load(true);
    const onCatalogChanged = (event: Event) => setState(prev => applySourceCatalogChange(prev, event));
    window.addEventListener("hg:source-changed", onSourceChanged);
    window.addEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
    window.addEventListener("hg:source-org-changed", refreshOrg);
    window.addEventListener("storage", onStorage);
    return () => {
      alive = false;
      window.removeEventListener("hg:source-changed", onSourceChanged);
      window.removeEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
      window.removeEventListener("hg:source-org-changed", refreshOrg);
      window.removeEventListener("storage", onStorage);
    };
  }, [retryTick]);

  const sources = state?.sources ?? [];
  const orderedSources = useMemo(
    () => sortSourcesWithPinned(sources, organization),
    [sources, organization],
  );
  const handleClose = () => { if (!busyId) onClose(); };

  const activate = async (id: string, active: boolean) => {
    if (busyId) return;
    if (active) {
      onClose();
      return;
    }
    setBusyId(id);
    setError("");
    try {
      const next = await api.sourceActivate(id);
      setState(next);
      notifySourceChanged(next);
      onClose();
    } catch (e) {
      setError(formatUserError(e, N_("network.switchFailed")));
    } finally {
      setBusyId("");
    }
  };

  return (
    <TvModal
      id="tv-source-switcher"
      title={tr("common.switchSource")}
      onClose={handleClose}
      footer={
        <div className="tv-options tv-source-switch-footer" data-tv-region="tv-source-switcher-actions">
          <button data-tv-focus="switch-src-manage" disabled={!!busyId} onClick={() => { onClose(); onManage(); }}>
            {tr("common.manageSources")}
          </button>
        </div>
      }
    >
      {loading && sources.length === 0 ? (
        <p className="tv-source-switch-empty" role="status">{tr("common.loadingPending")}</p>
      ) : error && sources.length === 0 ? (
        <>
          <p role="alert" className="tv-lan-error">{error}</p>
          <div className="tv-options" data-tv-region="tv-source-switcher-retry">
            <button data-tv-focus="switch-src-retry" data-tv-initial="" onClick={() => setRetryTick((n) => n + 1)}>
              {tr("common.retry")}
            </button>
          </div>
        </>
      ) : sources.length === 0 ? (
        <p className="tv-source-switch-empty">{tr("source.noInstalledVideoSources")}</p>
      ) : (
        <>
          {error && <p role="alert" className="tv-lan-error">{error}</p>}
          <div className="tv-source-list" role="radiogroup" aria-label={tr("common.switchSource")} data-tv-region="tv-source-switcher-list" data-tv-columns="1">
            {orderedSources.map((src) => {
              const switching = busyId === src.id;
              const entry = organizationEntry(organization, src.id);
              const pinned = entry.pinned;
              const displayName = sourceDisplayName(src, organization);
              return (
                <button
                  key={src.id}
                  className={`tv-source-switch-item${src.active ? " is-active" : ""}${pinned ? " is-pinned" : ""}`}
                  role="radio"
                  aria-checked={src.active}
                  data-tv-focus={`switch-src-${src.id}`}
                  data-tv-initial={src.active ? "" : undefined}
                  disabled={!!busyId}
                  onClick={() => void activate(src.id, src.active)}
                >
                  <span className="tv-source-head">
                    <span className="tv-source-name">{displayName}</span>
                    {entry.alias && entry.alias !== src.name && (
                      <span className="tv-source-ver">{src.name}</span>
                    )}
                    <span className="tv-source-ver">v{src.version}</span>
                    {pinned && <span className="tv-badge tv-badge-pin">{tr("source.pinned")}</span>}
                    {isDemoOfflineSource(src) && <span className="tv-badge">{tr("common.demo")}</span>}
                  </span>
                  <span className="tv-source-switch-status">
                    {switching ? tr("settings.switching") : src.active ? tr("common.active") : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </TvModal>
  );
}
