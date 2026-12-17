import { Channel } from "@tauri-apps/api/core";
import { Fragment, useEffect, useRef, useState } from "react";
import { api, isMobile, platform, type DesktopUpdateCapability, type DesktopUpdateProgress, type UpdateInfo } from "../../shared/api/api";
import { tracePlayback } from "../../shared/diagnostics/playbackDiagnostics";
import { tr, useLocale } from "../../shared/i18n";
import { copyText } from "../../shared/lib/clipboard";
import { appUpdateKey, checkAppUpdate, closeAppUpdateDialog, formatAssetSize, useAppUpdateDialog } from "../../shared/model/appUpdater";
import { useToast } from "../../shared/model/store";
import { ICheck, IClose, IInfo, ILink, ILockF, IRefresh, Logo } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import ReleaseNotes from "./ReleaseNotes";
import "./update-about.css";

export { formatAssetSize };

function formatProgressBytes(downloadedBytes: number, totalBytes: number): string {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return "";
  const clamped = Math.max(0, Math.min(totalBytes, downloadedBytes));
  if (totalBytes >= 1024 * 1024 * 1024) {
    const unit = 1024 * 1024 * 1024;
    return `${(clamped / unit).toFixed(2)} / ${(totalBytes / unit).toFixed(2)} GB`;
  }
  if (totalBytes >= 1024 * 1024) {
    const unit = 1024 * 1024;
    return `${(clamped / unit).toFixed(1)} / ${(totalBytes / unit).toFixed(1)} MB`;
  }
  return `${Math.round(clamped / 1024)} / ${Math.max(1, Math.round(totalBytes / 1024))} KB`;
}

export function UpdateDownloadIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14" />
    </svg>
  );
}

function UpdateAlertIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4.5" />
      <circle cx="12" cy="16" r=".9" fill="currentColor" stroke="none" />
    </svg>
  );
}

type StepStatus = "pending" | "active" | "done";

function StepRail({ step1, step2, step3 }: { step1: StepStatus; step2: StepStatus; step3: StepStatus }) {
  const steps: { num: number; label: string; status: StepStatus }[] = [
    { num: 1, label: tr("update.download"), status: step1 },
    { num: 2, label: tr("update.verify"), status: step2 },
    { num: 3, label: tr("update.install"), status: step3 },
  ];
  return (
    <div className="hg-upd-step-rail" aria-label={tr("update.updateSteps")}>
      {steps.map((step, idx) => (
        <Fragment key={step.num}>
          <div className={`hg-upd-step-node is-${step.status}`}>
            <span className="hg-upd-step-dot" aria-hidden="true">
              {step.status === "done" ? <ICheck size={12} strokeWidth={2.6} /> : <span className="hg-upd-tnum">{step.num}</span>}
            </span>
            <span className="hg-upd-step-text">{`${step.num}. ${step.label}`}</span>
          </div>
          {idx < steps.length - 1 && (
            <div className={`hg-upd-step-line ${step.status === "done" ? "is-done" : ""}`} aria-hidden="true" />
          )}
        </Fragment>
      ))}
    </div>
  );
}

function updateErrorCode(error: unknown): string {
  const reasonCode = (error as { reasonCode?: string } | null)?.reasonCode;
  if (typeof reasonCode === "string" && reasonCode) return reasonCode;
  return error instanceof Error ? error.message : String(error);
}

function releaseChanged(code: string): boolean {
  return (
    code === "UPDATE_STALE_RELEASE" ||
    code === "error.updateStaleRelease" ||
    code === "desktop_update_stale_release" ||
    code === "最新版本已变化，请重新检查更新"
  );
}

function parseInstallDiag(raw: string | undefined): { reason?: string; sdk?: number } {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { reason?: unknown; sdk?: unknown };
    return {
      ...(typeof parsed.reason === "string" && parsed.reason ? { reason: parsed.reason.slice(0, 64) } : {}),
      ...(typeof parsed.sdk === "number" && Number.isFinite(parsed.sdk) ? { sdk: parsed.sdk } : {}),
    };
  } catch {
    return {};
  }
}

const SUCCESS_RESULTS = new Set(["restart_required", "installer_opened", "launched", "permission_requested"]);
const ERROR_RESULTS = new Set(["download_failed", "desktop_failed", "release_changed", "failed", "missing", "invalid_package"]);

export function UpdateDialog({ info, checking, onRecheck, onClose }: {
  info: UpdateInfo; checking: boolean; onRecheck: () => void; onClose: () => void;
}) {
  const toast = useToast();
  const [action, setAction] = useState<"android" | "desktop" | "browser" | null>(null);
  const [progress, setProgress] = useState<{ phase: string; percent: number | null } | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [cached, setCached] = useState(false);
  const [desktop, setDesktop] = useState<DesktopUpdateCapability | null | undefined>();
  const [result, setResult] = useState("");
  const active = useRef(false);
  const canceled = useRef(false);
  const downloading = useRef<"android" | "desktop" | null>(null);
  const desktopAttempt = useRef<number | null>(null);
  const tag = info.tag;
  const androidSupported = platform === "android" && typeof window.__HG_ANDROID__?.installCachedUpdate === "function"
    && Boolean(tag && !tag.includes("+") && info.asset?.size && info.asset.sha256);

  const desktopEligible = Boolean(info.desktop_update && tag && !tag.includes("+")) &&
    (platform === "windows" || platform === "macos" || platform === "linux");
  const desktopPending = desktopEligible && desktop === undefined;
  const desktopSupported = desktopEligible && !!desktop && "kind" in desktop;

  useEffect(() => {
    if (!desktopEligible) return;
    let mounted = true;
    void api.desktopUpdateCapability().then(
      capability => {
        if (!mounted) return;
        setDesktop(capability);
        if (capability && "pendingRestart" in capability) setResult("restart_required");
      },
      () => { if (mounted) setDesktop(null); },
    );
    return () => { mounted = false; };
  }, [desktopEligible]);

  useEffect(() => () => {
    const kind = downloading.current;
    if (!kind) return;
    canceled.current = true;
    if (kind === "android") {
      void api.cancelAndroidUpdate().catch(() => {});
    } else if (desktopAttempt.current !== null) {
      void api.cancelDesktopUpdate(desktopAttempt.current).catch(() => {});
    }
  }, []);

  function install(fromCache: boolean) {
    let outcome = "failed";
    let bridgeError: string | undefined;
    const android = window.__HG_ANDROID__;
    try {
      outcome = typeof android?.installCachedUpdate === "function" ? android.installCachedUpdate() : "failed";
    } catch (err) {
      bridgeError = err instanceof Error ? err.name : "Error";
    }
    let diagRaw = "";
    if (typeof android?.lastUpdateInstallDiag === "function") {
      try {
        diagRaw = android.lastUpdateInstallDiag() || "";
      } catch { /* ignore diag bridge error */ }
    }
    tracePlayback("update.install", {
      outcome,
      from_cache: fromCache,
      ...(bridgeError ? { bridge_error: bridgeError } : {}),
      ...parseInstallDiag(diagRaw),
    });
    setResult(outcome);
    if (outcome === "missing" || outcome === "invalid_package") setCached(false);
  }

  async function startDownload() {
    if (active.current || !tag) return;
    if (cached) {
      install(true);
      return;
    }
    active.current = true;
    canceled.current = false;
    downloading.current = "android";
    setResult("");
    setProgress(null);
    setAction("android");
    const onProgress = new Channel<{ phase: string; percent: number | null }>(setProgress);
    try {
      const downloaded = await api.downloadAndroidUpdate(tag, onProgress);
      if (!downloaded.ok) throw new Error("update not ready");
      if (!canceled.current) {
        setCached(true);
        install(false);
      }
    } catch (error) {
      if (!canceled.current) setResult(releaseChanged(updateErrorCode(error)) ? "release_changed" : "download_failed");
    } finally {
      if (canceled.current) setResult("canceled");
      active.current = false;
      downloading.current = null;
      setCanceling(false);
      setAction(null);
    }
  }

  async function startDesktopUpdate() {
    if (active.current || !desktopSupported || !tag) return;
    active.current = true;
    canceled.current = false;
    downloading.current = "desktop";
    setAction("desktop");
    setProgress(null);
    setResult("");
    try {
      const { attemptId } = await api.reserveDesktopUpdate();
      desktopAttempt.current = attemptId;
      if (canceled.current) {
        // Cancel clicked (or the dialog closed) before the reservation arrived.
        // The install command must never be dispatched for this attempt.
        await api.cancelDesktopUpdate(attemptId).catch(() => {});
        setResult("canceled");
        return;
      }
      const onProgress = new Channel<DesktopUpdateProgress>(event => {
        if (desktopAttempt.current === attemptId) setProgress(event);
      });
      const outcome = await api.installDesktopUpdate(tag, attemptId, onProgress);
      setResult(outcome.ok ? (outcome.restartRequired ? "restart_required" : "installer_opened") : "desktop_failed");
    } catch (error) {
      const code = updateErrorCode(error);
      setResult(code === "desktop_update_pending_restart" ? "restart_required"
        : code === "desktop_update_canceled" || code === "DOWNLOAD_CANCELED" || code === "tv.downloadCanceled" || (desktopAttempt.current === null && canceled.current) ? "canceled"
        : releaseChanged(code) ? "release_changed" : "desktop_failed");
    } finally {
      desktopAttempt.current = null;
      downloading.current = null;
      active.current = false;
      setCanceling(false);
      setAction(null);
    }
  }

  function cancelDownload() {
    if (canceled.current) return;
    canceled.current = true;
    setCanceling(true);
    if (downloading.current === "desktop") {
      const attemptId = desktopAttempt.current;
      if (attemptId === null) return; // startDesktopUpdate handles early cancellation.
      const resetCancel = () => {
        if (desktopAttempt.current !== attemptId) return;
        canceled.current = false;
        setCanceling(false);
      };
      void api.cancelDesktopUpdate(attemptId).then(accepted => { if (!accepted) resetCancel(); }, resetCancel);
    } else {
      void api.cancelAndroidUpdate().catch(() => {});
    }
  }

  async function openRelease() {
    if (active.current) return;
    active.current = true;
    setAction("browser");
    try {
      await api.openUrl(info.url);
    } catch {
      await copyText(info.url)
        .then(() => toast(tr("update.downloadUrlCopiedPasteInBrowser"), "ok"))
        .catch(() => toast(tr("update.failedToOpen"), "info"));
    } finally {
      active.current = false;
      setAction(null);
    }
  }

  async function copyReleaseUrl() {
    if (!info.url) return;
    await copyText(info.url)
      .then(() => toast(tr("update.downloadUrlCopiedPasteInBrowser"), "ok"))
      .catch(() => toast(tr("common.copyFailed"), "info"));
  }

  function startPrimaryAction() {
    void (desktopSupported ? startDesktopUpdate() : androidSupported ? startDownload() : openRelease());
  }

  const publishedDate = info.published_at ? info.published_at.slice(0, 10) : "";
  const totalBytes = info.asset?.size && Number.isFinite(info.asset.size) && info.asset.size > 0 ? info.asset.size : null;
  const sizeLabel = formatAssetSize(totalBytes);
  const selfSignPlatform = Boolean(info.asset) && (platform === "ios" || platform === "harmony");

  const desktopDone = result === "restart_required" || result === "installer_opened";
  const isSuccessResult = SUCCESS_RESULTS.has(result);
  const isErrorResult = Boolean(result) && result !== "canceled" && !isSuccessResult && (ERROR_RESULTS.has(result) || result.length > 0);
  const fetching = action === "android" || action === "desktop";

  const rawPhase = progress?.phase ?? "connecting";
  const installing = action === "desktop" && (rawPhase === "installing" || rawPhase === "ready");
  const verifying = fetching && !installing && (rawPhase === "verifying" || (action === "android" && rawPhase === "ready"));
  const downloadingPhase = fetching && !installing && !verifying && rawPhase === "downloading";
  const connectingPhase = fetching && !installing && !verifying && !downloadingPhase;

  const determinatePct = downloadingPhase && progress?.percent != null && Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, Math.round(progress.percent)))
    : null;
  const indeterminate = fetching && (canceling || connectingPhase || verifying || installing || determinatePct === null);

  const dashLabel = canceling ? tr("update.canceling")
    : installing ? tr("update.installingTheUpdate")
    : verifying ? tr("update.verifyingTheUpdate")
    : downloadingPhase ? tr("update.downloadingTheUpdate")
    : tr("update.connectingToUpdateSource");

  const dashSub = canceling ? tr("update.stoppingCurrentDownload")
    : installing ? tr("update.followSystemPromptsToCompleteThe")
    : verifying ? tr("update.checkingPackageIntegrityAndSignature")
    : downloadingPhase ? (info.asset?.name || tr("update.willVerifyAutomaticallyAfterDownload"))
    : (info.asset?.name || tr("update.fetchingPackageDetails"));

  const dashBytes = canceling ? ""
    : installing ? tr("update.verified2")
    : verifying ? (totalBytes ? formatProgressBytes(totalBytes, totalBytes) : "")
    : downloadingPhase
      ? (totalBytes && determinatePct !== null ? formatProgressBytes((totalBytes * determinatePct) / 100, totalBytes) : sizeLabel)
      : (totalBytes ? formatProgressBytes(0, totalBytes) : "");

  const indetBadge = canceling ? tr("update.canceling")
    : installing ? tr("update.installing")
    : verifying ? tr("update.verifying")
    : downloadingPhase ? tr("update.downloading")
    : tr("update.connecting2");

  const activeSteps: [StepStatus, StepStatus, StepStatus] = installing
    ? ["done", "done", "active"]
    : verifying
      ? ["done", "active", "pending"]
      : ["active", "pending", "pending"];

  const doneTitle = result === "restart_required" ? tr("update.theUpdateIsInstalledRestartThe")
    : result === "installer_opened" ? tr("update.theUpdateInstallerIsOpen")
    : result === "launched" ? tr("update.confirmTheUpdateInTheSystem")
    : tr("update.allowInstallationFromThisAppThen");

  const doneSub = result === "restart_required" ? tr("update.closeAndReopenHghubxToUse")
    : result === "installer_opened" ? tr("update.followTheInstallerToFinishUpdating")
    : result === "launched" ? tr("update.packageIntegrityVerified")
    : tr("update.afterGrantingPermissionTapBelowTo");

  const doneSteps: [StepStatus, StepStatus, StepStatus] = result === "permission_requested"
    ? ["done", "done", "active"]
    : ["done", "done", "done"];

  const errorTitle = result === "release_changed" ? tr("update.latestVersionChanged")
    : result === "desktop_failed" ? tr("update.updateNotInstalled")
    : result === "download_failed" ? tr("update.downloadOrVerificationFailed")
    : tr("update.couldNotOpenSystemInstaller");

  const errorReason = result === "release_changed" ? tr("update.theLatestVersionChangedCheckAgain")
    : result === "desktop_failed" ? tr("update.theUpdateWasntInstalledTryAgain")
    : result === "download_failed" ? tr("update.theUpdateCouldNotBeDownloaded")
    : tr("update.couldNotOpenTheSystemInstaller");

  const busyButtonText = canceling ? tr("update.canceling")
    : installing ? tr("update.installingPending")
    : verifying ? tr("update.verifyingPending")
    : determinatePct !== null ? tr("update.downloadingPercent", determinatePct)
    : tr("update.connecting");

  const primaryButtonText = action === "browser" ? tr("update.opening")
    : desktopPending ? tr("update.checking")
    : desktopSupported ? tr("update.downloadAndInstall")
    : androidSupported ? (cached ? tr("tv.installDownloadedUpdate") : tr("update.downloadAndInstall"))
    : tr("update.download2");

  const busy = Boolean(action || checking);
  const handleClose = () => { if (!busy) onClose(); };
  const statusCard = fetching ? (
    <section className="hg-upd-dash" role="status" aria-live="polite">
      <div className="hg-upd-dash-head">
        <div className="hg-upd-dash-status">
          <span className="hg-upd-dash-icon" aria-hidden="true">
            {indeterminate ? <span className="hg-upd-spinner" /> : <UpdateDownloadIcon size={17} />}
          </span>
          <div className="hg-upd-dash-titles">
            <div className="hg-upd-dash-label">{dashLabel}</div>
            {dashSub && <div className="hg-upd-dash-sub hg-upd-tnum">{dashSub}</div>}
          </div>
        </div>
        <div className="hg-upd-dash-readout">
          {indeterminate
            ? <span className="hg-upd-dash-pct is-indet">{indetBadge}</span>
            : <span className="hg-upd-dash-pct hg-upd-tnum">{determinatePct}%</span>}
          {dashBytes && <span className="hg-upd-dash-bytes hg-upd-tnum">{dashBytes}</span>}
        </div>
      </div>
      <div
        className="hg-upd-track"
        role="progressbar"
        aria-label={tr("update.updateDownloadProgress")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={indeterminate ? undefined : (determinatePct ?? undefined)}
      >
        {indeterminate
          ? <div className="hg-upd-track-indet" />
          : <div className="hg-upd-track-fill is-active" style={{ width: `${determinatePct ?? 0}%` }} />}
      </div>
      <StepRail step1={activeSteps[0]} step2={activeSteps[1]} step3={activeSteps[2]} />
      <p className="hg-upd-lock-note">{tr("update.downloadingCloseDisabled")}</p>
    </section>
  ) : isSuccessResult ? (
    <section className="hg-upd-dash is-done" role="status" aria-live="polite">
      <div className="hg-upd-dash-head">
        <div className="hg-upd-dash-status">
          <span className="hg-upd-dash-icon" aria-hidden="true">
            <ICheck size={17} strokeWidth={2.5} />
          </span>
          <div className="hg-upd-dash-titles">
            <div className="hg-upd-dash-label">{doneTitle}</div>
            <div className="hg-upd-dash-sub">{doneSub}</div>
          </div>
        </div>
        <div className="hg-upd-dash-readout">
          <span className="hg-upd-dash-pct hg-upd-tnum">100%</span>
          <span className="hg-upd-dash-bytes hg-upd-tnum">
            {sizeLabel ? `${sizeLabel} · ${tr("update.verified")}` : tr("update.verified")}
          </span>
        </div>
      </div>
      <div
        className="hg-upd-track"
        role="progressbar"
        aria-label={tr("update.updateDownloadProgress")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={100}
      >
        <div className="hg-upd-track-fill is-done" style={{ width: "100%" }} />
      </div>
      <StepRail step1={doneSteps[0]} step2={doneSteps[1]} step3={doneSteps[2]} />
    </section>
  ) : isErrorResult ? (
    <div className="hg-upd-error-card" role="alert">
      <div className="hg-upd-error-top">
        <span className="hg-upd-error-icon" aria-hidden="true">
          <UpdateAlertIcon size={16} />
        </span>
        <div className="hg-upd-error-copy">
          <div className="hg-upd-error-title">{errorTitle}</div>
          <p className="hg-upd-error-reason">{errorReason}</p>
        </div>
      </div>
      <div className="hg-upd-error-actions">
        {result === "release_changed" ? (
          <Button
            variant="primary"
            className="hg-upd-error-btn"
            aria-busy={checking}
            disabled={!!action || checking}
            onClick={() => { setResult(""); onRecheck(); }}
          >
            {checking ? tr("update.checking") : tr("tv.checkAgain")}
          </Button>
        ) : (
          <Button
            variant="primary"
            className="hg-upd-error-btn"
            disabled={!!action || checking || desktopPending}
            onClick={startPrimaryAction}
          >
            {androidSupported && cached ? tr("tv.installDownloadedUpdate") : tr("update.retryDownload")}
          </Button>
        )}
        <Button
          variant="secondary"
          className="hg-upd-error-btn"
          disabled={!!action || checking}
          onClick={() => void openRelease()}
        >
          {action === "browser" ? tr("update.opening") : tr("update.openInBrowser")}
        </Button>
      </div>
    </div>
  ) : result === "canceled" ? (
    <div className="hg-upd-strip" role="status">
      <span className="hg-upd-strip-icon" aria-hidden="true"><IInfo size={16} /></span>
      <div className="hg-upd-strip-copy">
        <div className="hg-upd-strip-title">{tr("update.downloadCanceled")}</div>
      </div>
    </div>
  ) : !info.asset && !desktopSupported && !desktopPending ? (
    <div className="hg-upd-strip">
      <span className="hg-upd-strip-icon" aria-hidden="true"><IInfo size={16} /></span>
      <div className="hg-upd-strip-copy">
        <div className="hg-upd-strip-title">{tr("update.noInstallerForThisDeviceIs")}</div>
      </div>
    </div>
  ) : selfSignPlatform ? (
    <div className="hg-upd-strip">
      <span className="hg-upd-strip-icon" aria-hidden="true"><ILockF size={16} /></span>
      <div className="hg-upd-strip-copy">
        <div className="hg-upd-strip-title">{tr("update.signThePackageBeforeInstallingIt")}</div>
        <div className="hg-upd-strip-sub">{tr("update.getThePackageFromTheRelease")}</div>
      </div>
    </div>
  ) : (desktopSupported || androidSupported) ? (
    <div className="hg-upd-strip">
      <span className="hg-upd-strip-icon" aria-hidden="true"><UpdateDownloadIcon size={16} /></span>
      <div className="hg-upd-strip-copy">
        <div className="hg-upd-strip-title">{cached ? tr("update.updatePackageReadyToInstall") : tr("update.inAppDownloadAndInstallSupported")}</div>
        <div className="hg-upd-strip-sub hg-upd-tnum">
          {info.asset?.name ? `${info.asset.name} · ${tr("update.integrityVerifiedAutomaticallyAfter")}` : tr("update.integrityVerifiedAutomaticallyAfter")}
        </div>
      </div>
    </div>
  ) : (
    <div className="hg-upd-strip">
      <span className="hg-upd-strip-icon" aria-hidden="true"><UpdateDownloadIcon size={16} /></span>
      <div className="hg-upd-strip-copy">
        <div className="hg-upd-strip-title">{tr("update.downloadTheUpdateFromTheRelease")}</div>
        {info.asset?.name && <div className="hg-upd-strip-sub hg-upd-tnum">{info.asset.name}</div>}
      </div>
    </div>
  );
  const statusFirst = fetching || isSuccessResult || isErrorResult || result === "canceled";

  const dialogBody = (
    <div data-sheet-body="" className={`hg-upd-dialog ${isMobile ? "is-mobile" : ""}`}>
      {!isMobile && (
        <DialogHeader
          title={tr("update.newVersionAvailable")}
          onClose={handleClose}
          closeDisabled={busy}
          closeTitle={busy ? tr("update.downloadingCloseDisabled") : undefined}
        />
      )}
      <header className="hg-upd-hero">
        <div className="hg-upd-hero-main">
          <div className="hg-upd-hero-left">
            <div className="hg-upd-hero-logo">
              <Logo size={40} />
            </div>
            <div className="hg-upd-hero-ver-block">
              <div className="hg-upd-hero-ver-line">
                <span className="hg-upd-ver-badge hg-upd-tnum">v{info.latest}</span>
                <span className="hg-upd-ver-current hg-upd-tnum">{tr("update.currentV", info.current)}</span>
              </div>
              <div className="hg-upd-hero-title">HGhubX</div>
            </div>
          </div>
          {(publishedDate || sizeLabel) && (
            <div className="hg-upd-hero-right hg-upd-tnum">
              {publishedDate && <span className="hg-upd-hero-date">{publishedDate}</span>}
              {sizeLabel && <span className="hg-upd-hero-pkg">{sizeLabel}</span>}
            </div>
          )}
        </div>
        {isMobile && (
          <Button
            className="hg-upd-hero-close ios-icon-button"
            aria-label={tr("common.close")}
            title={busy ? tr("update.downloadingCloseDisabled") : undefined}
            disabled={busy}
            onClick={handleClose}
          >
            <IClose size={18} />
          </Button>
        )}
      </header>

      <div className="hg-upd-body scroll-y" tabIndex={0}>
        {statusFirst && statusCard}
        {!!info.notes && (
          <div className="hg-upd-notes-section">
            <div className="hg-upd-eyebrow">{tr("update.releaseNotes")}</div>
            <div className="hg-upd-notes-wrap">
              <ReleaseNotes notes={info.notes} scrollable={false} />
            </div>
          </div>
        )}
        {!statusFirst && statusCard}
      </div>

      <footer className="hg-upd-footer">
        <div className="hg-upd-actions">
          {desktopDone ? (
            <Button variant="primary" onClick={onClose} disabled={checking} className="hg-upd-action-btn">
              {tr("common.done")}
            </Button>
          ) : fetching ? (
            <>
              <Button
                variant="secondary"
                onClick={cancelDownload}
                disabled={installing || canceling}
                className="hg-upd-action-btn"
              >
                {canceling ? tr("update.canceling") : tr("tv.cancelDownload")}
              </Button>
              <Button variant="primary" disabled className="hg-upd-action-btn hg-upd-tnum">
                {busyButtonText}
              </Button>
            </>
          ) : isErrorResult ? (
            <>
              <Button
                variant="secondary"
                onClick={onClose}
                disabled={action === "browser" || checking}
                className="hg-upd-action-btn"
              >
                {tr("update.later")}
              </Button>
              {result !== "release_changed" && (
                <Button
                  variant="secondary"
                  aria-busy={checking}
                  disabled={!!action || checking}
                  onClick={() => { setResult(""); onRecheck(); }}
                  className="hg-upd-action-btn"
                >
                  {checking ? tr("update.checking") : tr("tv.checkAgain")}
                </Button>
              )}
            </>
          ) : (
            <>
              <Button
                variant="secondary"
                onClick={onClose}
                disabled={action === "browser" || checking}
                className="hg-upd-action-btn"
              >
                {result === "launched" ? tr("common.done") : tr("update.later")}
              </Button>
              <Button
                variant="primary"
                onClick={startPrimaryAction}
                disabled={!!action || checking || desktopPending}
                className="hg-upd-action-btn"
              >
                {primaryButtonText}
              </Button>
            </>
          )}
        </div>

        <div className="hg-upd-utility-row">
          {!isErrorResult && (
            <>
              <button
                type="button"
                className="hg-upd-utility-btn"
                aria-busy={checking}
                disabled={!!action || checking || desktopDone}
                onClick={() => { setResult(""); onRecheck(); }}
              >
                <IRefresh size={13} />
                <span>{checking ? tr("update.checking") : tr("tv.checkAgain")}</span>
              </button>
              <span className="hg-upd-utility-sep" aria-hidden="true">·</span>
            </>
          )}
          <button
            type="button"
            className="hg-upd-utility-btn"
            disabled={!info.url}
            onClick={() => void copyReleaseUrl()}
          >
            <ILink size={13} />
            <span>{tr("update.copyReleaseUrl")}</span>
          </button>
        </div>
      </footer>
    </div>
  );

  return isMobile
    ? <Sheet label={tr("update.newVersionAvailable")} open onClose={handleClose} dismissible={!busy}>{dialogBody}</Sheet>
    : <Modal label={tr("update.newVersionAvailable")} open onClose={handleClose} width={520} dismissible={!busy}>{dialogBody}</Modal>;
}

export default function UpdateDialogHost() {
  useLocale();
  const dialogInfo = useAppUpdateDialog();
  const toast = useToast();
  const checkingRef = useRef(false);
  const [checking, setChecking] = useState(false);

  async function recheck() {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    try {
      const next = await checkAppUpdate();
      if (!next.has_update) {
        closeAppUpdateDialog();
        toast(tr("update.alreadyOnLatestVersionV", next.current), "ok");
      }
    } catch {
      toast(tr("update.updateCheckFailed"), "info");
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }

  if (!dialogInfo) return null;
  return (
    <UpdateDialog
      key={appUpdateKey(dialogInfo) || dialogInfo.latest}
      info={dialogInfo}
      checking={checking}
      onRecheck={() => void recheck()}
      onClose={closeAppUpdateDialog}
    />
  );
}
