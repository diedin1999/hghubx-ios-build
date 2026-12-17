import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type SourceImportPreview } from "../shared/api/api";
import { formatSourceImportError } from "../shared/api/errorFormat";
import { formatI18nList, tr, useLocale } from "../shared/i18n";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import {
  collectPreviewCapabilities,
  extractPreviewInputHost,
  formatOriginDisplay,
  formatPackageBytes,
  previewInstallStatusMeta,
  previewSignatureMeta,
  previewSingleActionLabel,
  sourcePreviewMonogram,
  summarizeBundlePreview,
} from "../shared/lib/sourceImportPreview";
import { LiveSourceTransferProgress } from "../shared/ui/SourceTransferProgressCard";
import { TvModal } from "./ui";

const MAX_TV_DOMAINS = 4;

function isPreviewExpiredError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  return raw.includes("error.sourceImportPreviewExpired");
}

export default function TvDeepLinkImportModal({
  input,
  onClose,
}: {
  input: string;
  onClose: () => void;
}) {
  useLocale();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [previewErr, setPreviewErr] = useState("");
  const [commitErr, setCommitErr] = useState("");
  const [preview, setPreview] = useState<SourceImportPreview | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const mountedRef = useRef(true);
  const reqRef = useRef(0);
  const previewIdRef = useRef<string | null>(null);

  const bundleItems = useMemo(
    () => (preview?.kind === "bundle" ? preview.items : []),
    [preview],
  );
  const bundleSummary = useMemo(() => summarizeBundlePreview(bundleItems), [bundleItems]);

  const discardStaged = useCallback((id?: string | null) => {
    const target = id ?? previewIdRef.current;
    if (!target) return;
    if (previewIdRef.current === target) previewIdRef.current = null;
    void api.sourceDiscardPreview(target).catch(() => {});
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqRef.current += 1;
      discardStaged();
    };
  }, [discardStaged]);

  const loadPreview = useCallback(async () => {
    const reqId = ++reqRef.current;
    discardStaged();
    setLoading(true);
    setPreviewErr("");
    setCommitErr("");
    setPreview(null);
    try {
      const res = await api.sourcePreviewImport(input);
      if (!mountedRef.current || reqRef.current !== reqId) {
        if (res.kind !== "subscription") {
          void api.sourceDiscardPreview(res.previewId).catch(() => {});
        }
        return;
      }
      if (res.kind === "subscription") {
        setPreviewErr(tr("error.sourceSubscriptionNotSupportedDirect"));
        return;
      }
      previewIdRef.current = res.previewId;
      setPreview(res);
      if (res.kind === "bundle") {
        setSelectedIds(new Set(res.items.map((item) => item.id)));
      }
    } catch (e) {
      if (!mountedRef.current || reqRef.current !== reqId) return;
      setPreviewErr(formatSourceImportError(e).message);
    } finally {
      if (mountedRef.current && reqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [input, discardStaged]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const closeModal = useCallback(() => {
    if (busy) return;
    discardStaged();
    onClose();
  }, [busy, discardStaged, onClose]);

  const confirmImport = useCallback(async () => {
    if (busy || !preview || preview.kind === "subscription") return;
    const ids = preview.kind === "bundle" ? Array.from(selectedIds) : null;
    if (preview.kind === "bundle" && (!ids || ids.length === 0)) return;
    setBusy(true);
    setCommitErr("");
    try {
      const res = await api.sourceCommitPreview(preview.previewId, ids, true);
      if (res.kind === "subscription") {
        throw new Error(tr("error.sourceSubscriptionNotSupportedDirect"));
      }
      if (res.kind === "bundleImported" && !res.imported.length) {
        throw new Error(
          res.failed[0]
            ? formatSourceImportError(res.failed[0].error).message
            : tr("common.failed"),
        );
      }
      previewIdRef.current = null;
      notifySourceChanged();
      onClose();
    } catch (e) {
      if (isPreviewExpiredError(e)) {
        previewIdRef.current = null;
        setPreview(null);
        setPreviewErr(formatSourceImportError(e).message);
      } else {
        setCommitErr(formatSourceImportError(e).message);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, preview, selectedIds, onClose]);

  const displayHost = (preview && preview.sourceHost) || extractPreviewInputHost(input);
  const hostBadgeLabel = displayHost
    ? tr("source.previewFromHost", displayHost)
    : tr("source.previewFromShareCode");
  const selectedCount = preview?.kind === "bundle" ? selectedIds.size : 0;

  const footer = (
    <div className="tv-options">
      <button data-tv-focus="dl-cancel" disabled={busy} onClick={closeModal}>
        {previewErr ? tr("common.close") : tr("common.cancel")}
      </button>
      {previewErr ? (
        <button data-tv-focus="dl-retry" disabled={loading} onClick={() => void loadPreview()}>
          {tr("common.retry")}
        </button>
      ) : preview?.kind === "single" ? (
        <button data-tv-focus="dl-go" disabled={busy} onClick={() => void confirmImport()}>
          {busy ? tr("common.importing") : previewSingleActionLabel(preview.item.installStatus)}
        </button>
      ) : preview?.kind === "bundle" ? (
        <button data-tv-focus="dl-go" disabled={busy || selectedCount === 0} onClick={() => void confirmImport()}>
          {busy ? tr("common.importing") : tr("source.importSelected", selectedCount)}
        </button>
      ) : null}
    </div>
  );

  return (
    <TvModal id="tv-deep-link" title={tr("common.importSource")} onClose={closeModal} footer={footer}>
      {loading ? (
        <div className="tv-imp-stack">
          <div className="tv-imp-hero">
            <div className="tv-imp-emblem" aria-hidden="true">…</div>
            <div className="tv-imp-hero-copy">
              <div className="tv-imp-name">{tr("source.previewLoadingTitle")}</div>
              <div className="tv-imp-meta">{hostBadgeLabel}</div>
            </div>
          </div>
          <LiveSourceTransferProgress kind="import" active />
        </div>
      ) : previewErr ? (
        <div className="tv-imp-stack">
          <div className="tv-imp-error" role="alert">{previewErr}</div>
          <code className="tv-imp-raw">{input}</code>
        </div>
      ) : preview?.kind === "single" ? (() => {
        const item = preview.item;
        const statusMeta = previewInstallStatusMeta(item.installStatus);
        const sig = previewSignatureMeta(item.signature);
        const caps = collectPreviewCapabilities(item);
        const domains = item.origins.map(formatOriginDisplay).filter(Boolean);
        const sizeLabel = formatPackageBytes(item.codeBytes);
        const author = item.author.trim();
        const description = item.description.trim();
        return (
          <div className="tv-imp-stack">
            <div className="tv-imp-hero">
              <div className="tv-imp-emblem" aria-hidden="true">
                {sourcePreviewMonogram(item.name, item.id)}
              </div>
              <div className="tv-imp-hero-copy">
                <div className="tv-imp-title-row">
                  <span className="tv-imp-name">{item.name}</span>
                  <span className="tv-imp-ver">v{item.version}</span>
                  <span className={`tv-imp-pill is-${statusMeta.tone}`}>{statusMeta.label}</span>
                </div>
                <div className="tv-imp-meta">
                  {item.installedVersion && <span>{tr("update.currentV", item.installedVersion)}</span>}
                  {author && <span>{author}</span>}
                  <span>{hostBadgeLabel}</span>
                  {sizeLabel && <span>{sizeLabel}</span>}
                </div>
              </div>
            </div>

            {busy && <LiveSourceTransferProgress kind="import" active />}
            {commitErr && <div className="tv-imp-error" role="alert">{commitErr}</div>}
            {description && <p className="tv-imp-desc">{description}</p>}

            <div className="tv-imp-chips">
              <span className={`tv-imp-chip ${sig.verified ? "is-ok" : ""}`}>{sig.label}</span>
              {item.networkMode === "browser" && (
                <span className="tv-imp-chip is-accent">{tr("source.previewBrowserMode")}</span>
              )}
              {caps.map((cap) => (
                <span key={cap} className="tv-imp-chip">{cap}</span>
              ))}
            </div>

            {domains.length > 0 && (
              <div className="tv-imp-domains">
                {domains.slice(0, MAX_TV_DOMAINS).map((host) => (
                  <span key={host} className="tv-imp-domain">{host}</span>
                ))}
                {domains.length > MAX_TV_DOMAINS && (
                  <span className="tv-imp-domain">+{domains.length - MAX_TV_DOMAINS}</span>
                )}
              </div>
            )}
          </div>
        );
      })() : preview?.kind === "bundle" ? (
        <div className="tv-imp-stack">
          <div className="tv-imp-hero">
            <div className="tv-imp-emblem" aria-hidden="true">{bundleSummary.total}</div>
            <div className="tv-imp-hero-copy">
              <div className="tv-imp-title-row">
                <span className="tv-imp-name">{tr("source.previewBundleTitle", bundleSummary.total)}</span>
              </div>
              <div className="tv-imp-meta">
                {bundleSummary.newCount > 0 && <span>{tr("source.previewCountNew", bundleSummary.newCount)}</span>}
                {bundleSummary.upgradeCount > 0 && <span>{tr("source.previewCountUpgrade", bundleSummary.upgradeCount)}</span>}
                <span>{hostBadgeLabel}</span>
              </div>
            </div>
          </div>

          {busy && <LiveSourceTransferProgress kind="import" active />}
          {commitErr && <div className="tv-imp-error" role="alert">{commitErr}</div>}

          <div className="tv-imp-bundle-list">
            {bundleItems.map((item, idx) => {
              const checked = selectedIds.has(item.id);
              const statusMeta = previewInstallStatusMeta(item.installStatus);
              const host = item.origins.length > 0 ? formatOriginDisplay(item.origins[0]) : "";
              return (
                <button
                  key={item.id}
                  type="button"
                  data-tv-focus={`dl-item-${idx}`}
                  disabled={busy}
                  aria-pressed={checked}
                  className={`tv-imp-bundle-row ${checked ? "is-selected" : ""}`}
                  onClick={() => {
                    setSelectedIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(item.id)) next.delete(item.id);
                      else next.add(item.id);
                      return next;
                    });
                  }}
                >
                  <span className="tv-imp-check" aria-hidden="true">{checked ? "✓" : ""}</span>
                  <span className="tv-imp-bundle-name">{item.name}</span>
                  <span className="tv-imp-ver">
                    {item.installStatus === "upgrade" && item.installedVersion
                      ? `v${item.installedVersion} → v${item.version}`
                      : `v${item.version}`}
                  </span>
                  <span className={`tv-imp-pill is-${statusMeta.tone}`}>{statusMeta.shortLabel}</span>
                  {host && <span className="tv-imp-bundle-host">{host}</span>}
                </button>
              );
            })}
          </div>

          {preview.invalid.length > 0 && (
            <div className="tv-imp-meta">
              {tr(
                "source.previewInvalidSkipped",
                preview.invalid.length,
                formatI18nList(preview.invalid.map((inv) => inv.name)),
              )}
            </div>
          )}
        </div>
      ) : null}
    </TvModal>
  );
}
