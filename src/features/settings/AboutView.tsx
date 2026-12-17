import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, APP_VERSION, isMobile, platform } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import { registerOverlayBack } from "../../shared/lib/back";
import { copyText } from "../../shared/lib/clipboard";
import { checkAppUpdate, openAppUpdateDialog, useAppUpdate } from "../../shared/model/appUpdater";
import { useToast } from "../../shared/model/store";
import { useEdgeSwipeBack } from "../../shared/ui/hooks/useEdgeSwipeBack";
import { IBack, IChevR, IInfo, ILink, ILockF, IRefresh, ISendF, Logo } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { useDialogFocusTrap } from "../../shared/ui/ios/dialogFocus";
import { Loader } from "../../shared/ui/ios/effects";
import { DialogHeader, Modal } from "../../shared/ui/ui";
import "./about-view.css";

const REPO_URL = "https://github.com/zxsos/HGhubX";
const ISSUES_URL = "https://github.com/zxsos/HGhubX/issues";
const TG_URL = "https://t.me/HGhubX";

function platformName(): string {
  if (platform === "android") return "Android";
  if (platform === "ios") return "iOS";
  if (platform === "harmony") return "HarmonyOS";
  if (platform === "macos") return "macOS";
  if (platform === "linux") return "Linux";
  return "Windows";
}

function CopyGlyph() {
  return (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function GitHubGlyph() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2C6.48 2 2 6.58 2 12.24c0 4.53 2.87 8.37 6.84 9.73.5.09.68-.22.68-.49v-1.72c-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.49-1.11-1.49-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.9 1.57 2.35 1.12 2.92.85.09-.66.35-1.12.64-1.38-2.22-.26-4.56-1.14-4.56-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.28 2.75 1.05A9.38 9.38 0 0 1 12 6.84c.85 0 1.71.12 2.51.35 1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9v2.81c0 .27.18.59.69.49A10.26 10.26 0 0 0 22 12.24C22 6.58 17.52 2 12 2Z" />
    </svg>
  );
}

function ExternalGlyph() {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 5h5v5" />
      <path d="M10 14 19 5" />
      <path d="M19 14v4a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 18V7.5A1.5 1.5 0 0 1 6.5 6h4" />
    </svg>
  );
}

function KeyboardGlyph() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="5.5" width="19" height="13" rx="2.5" />
      <path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17.5 10h.01M8 14h8" />
    </svg>
  );
}

export default function AboutView({
  open,
  onClose,
  onOpenAgreement,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  onOpenAgreement: () => void;
  wide: boolean;
}) {
  useLocale();
  const toast = useToast();
  const appUpdate = useAppUpdate();
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);
  const subpageRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const handleClose = useCallback(() => {
    onCloseRef.current();
  }, []);

  const mobileSubpage = open && isMobile && !wide;
  const platformLabel = platformName();

  useEffect(() => {
    if (!mobileSubpage) return undefined;
    return registerOverlayBack(() => {
      const root = subpageRef.current;
      if (!root || root.closest("[inert]")) return false;
      onCloseRef.current();
      return true;
    }, () => false);
  }, [mobileSubpage]);

  useDialogFocusTrap(mobileSubpage, subpageRef, handleClose);
  useEdgeSwipeBack(subpageRef, mobileSubpage, handleClose);

  const copyVersion = async () => {
    try {
      await copyText(`HGhubX v${APP_VERSION} (${platformLabel})`);
      toast(tr("update.versionInfoCopied"), "ok");
    } catch {
      toast(tr("common.copyFailed"), "info");
    }
  };

  const openExternal = async (url: string, copiedMessage: string) => {
    try {
      await api.openUrl(url);
    } catch {
      try {
        await copyText(url);
        toast(copiedMessage, "ok");
      } catch {
        toast(tr("common.copyFailed"), "info");
      }
    }
  };

  const handleCheckUpdate = async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    try {
      const info = await checkAppUpdate();
      if (info.has_update) {
        openAppUpdateDialog(info);
      } else {
        toast(tr("update.alreadyOnLatestVersionV", info.current), "ok");
      }
    } catch {
      toast(tr("update.updateCheckFailed"), "info");
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  };

  const brandCardContent = (
    <div className="hg-about-stack">
      <div className="hg-about-hero">
        <div className="hg-about-hero-center">
          <div className="hg-about-logo-wrap">
            <Logo size={64} />
          </div>
          <div className="hg-about-brand-name">HGhubX</div>
          <Button
            className="hg-about-version-btn"
            aria-label={tr("update.copyVersionInfo")}
            title={tr("update.copyVersionInfo")}
            onClick={() => void copyVersion()}
          >
            <span className="hg-about-version-pill">
              <span>{`v${APP_VERSION} · ${platformLabel}`}</span>
              <CopyGlyph />
            </span>
          </Button>
        </div>

        {appUpdate?.has_update ? (
          <Button
            className="hg-about-update-bar is-available"
            onClick={() => openAppUpdateDialog(appUpdate)}
          >
            <span className="hg-about-update-left">
              <span className="hg-about-update-dot" aria-hidden="true" />
              <span className="hg-about-update-text">{tr("common.newVersionV", appUpdate.latest)}</span>
            </span>
            <span className="hg-about-update-right">
              <span>{tr("update.update")}</span>
              <IChevR size={14} />
            </span>
          </Button>
        ) : (
          <Button
            className="hg-about-update-bar"
            disabled={checking}
            onClick={() => void handleCheckUpdate()}
          >
            <span className="hg-about-update-left">
              {checking ? <Loader label={tr("update.checking")} className="size-4" /> : <IRefresh size={15} className="text-mut" />}
              <span className="hg-about-update-text">{checking ? tr("update.checking") : tr("common.checkForUpdates")}</span>
            </span>
            <span className="hg-about-update-right text-dim">
              <IChevR size={14} />
            </span>
          </Button>
        )}
      </div>

      <div className="hg-about-quick-grid">
        <Button
          className="hg-about-quick-tile"
          aria-label={tr("update.openProjectRepository")}
          onClick={() => void openExternal(REPO_URL, tr("update.repositoryUrlCopied"))}
        >
          <span className="hg-about-tile-top">
            <span className="hg-about-tile-icon"><GitHubGlyph /></span>
            <span className="hg-about-tile-ext"><ExternalGlyph /></span>
          </span>
          <span className="hg-about-tile-copy">
            <span className="hg-about-tile-label">{tr("update.repository")}</span>
            <span className="hg-about-tile-sub">zxsos/HGhubX</span>
          </span>
        </Button>

        <Button
          className="hg-about-quick-tile"
          aria-label={tr("shared.joinTheTelegramFeedbackGroup")}
          onClick={() => void openExternal(TG_URL, tr("common.linkCopied"))}
        >
          <span className="hg-about-tile-top">
            <span className="hg-about-tile-icon"><ISendF size={16} /></span>
            <span className="hg-about-tile-ext"><ExternalGlyph /></span>
          </span>
          <span className="hg-about-tile-copy">
            <span className="hg-about-tile-label">{tr("update.telegramGroup")}</span>
            <span className="hg-about-tile-sub">t.me/HGhubX</span>
          </span>
        </Button>
      </div>

      <div className="hg-about-meta-card">
        {!isMobile && (
          <Button
            type="button"
            className="hg-about-meta-row"
            onClick={() => {
              onClose();
              window.dispatchEvent(new Event("hg:open-shortcuts"));
            }}
          >
            <span className="hg-about-meta-left">
              <span className="hg-about-meta-icon"><KeyboardGlyph /></span>
              <span>{tr("common.keyboardShortcuts")}</span>
            </span>
            <span className="hg-about-meta-right">
              <kbd className="px-1.5 py-0.5 rounded bg-s3 border border-[var(--ios-edge)] text-[11px] font-mono text-mut">?</kbd>
              <IChevR size={14} className="text-dim" />
            </span>
          </Button>
        )}

        <Button
          className="hg-about-meta-row"
          onClick={() => void openExternal(ISSUES_URL, tr("common.linkCopied"))}
        >
          <span className="hg-about-meta-left">
            <span className="hg-about-meta-icon"><ILink size={15} /></span>
            <span>{tr("update.reportAnIssue")}</span>
          </span>
          <span className="hg-about-meta-right">
            <span className="hg-about-meta-val">GitHub Issues</span>
            <IChevR size={14} className="text-dim" />
          </span>
        </Button>

        <div className="hg-about-meta-row">
          <span className="hg-about-meta-left">
            <span className="hg-about-meta-icon"><IInfo size={15} /></span>
            <span>{tr("update.openSourceLicense")}</span>
          </span>
          <div className="hg-about-license-right">
            <span className="hg-about-license-name">PolyForm Noncommercial 1.0.0</span>
            <span className="hg-about-license-note">{tr("update.nonCommercialOnly")}</span>
          </div>
        </div>

        <Button
          className="hg-about-meta-row"
          onClick={onOpenAgreement}
        >
          <span className="hg-about-meta-left">
            <span className="hg-about-meta-icon"><ILockF size={15} /></span>
            <span>{tr("common.termsOfUseAndDisclaimer")}</span>
          </span>
          <span className="hg-about-meta-right">
            <span className="hg-about-meta-val">{tr("update.view")}</span>
            <IChevR size={14} className="text-dim" />
          </span>
        </Button>
      </div>

      <details className="hg-about-legal">
        <summary className="hg-about-legal-summary">
          <span className="hg-about-legal-summary-left">
            <IInfo size={14} className="text-mut shrink-0" />
            <span>{tr("update.nonCommercialAndRegionalNotice")}</span>
          </span>
          <span className="hg-about-legal-chev" aria-hidden="true">
            <IChevR size={14} />
          </span>
        </summary>
        <p className="hg-about-legal-body">
          {tr("update.forEligibleAdultsUnderTheTerms")}
        </p>
      </details>
    </div>
  );

  if (isMobile && !wide) {
    if (!open) return null;
    const host = document.getElementById("root") ?? document.body;
    return createPortal(
      <div
        ref={subpageRef}
        role="dialog"
        aria-modal="true"
        aria-label={tr("settings.aboutHghubx")}
        tabIndex={-1}
        onKeyDown={(event) => event.stopPropagation()}
        className={`hg-about-subpage plat-${platform}`}
      >
        <header className="ios-subpage-header hg-about-subpage-header shrink-0">
          <div className="ios-subpage-bar hg-about-subpage-bar">
            <Button onClick={onClose} aria-label={tr("common.back")} className="ios-nav-btn hg-about-back-btn">
              <IBack size={20} />
            </Button>
            <h1 className="hg-about-subpage-title">{tr("settings.aboutHghubx")}</h1>
            <span className="hg-about-subpage-spacer" aria-hidden="true" />
          </div>
        </header>
        <div className="hg-about-subpage-scroll scroll-y">
          <div className="hg-about-subpage-inner">
            {brandCardContent}
          </div>
        </div>
      </div>,
      host,
    );
  }

  return (
    <Modal label={tr("settings.aboutHghubx")} open={open} onClose={onClose} width={456}>
      <div className="hg-about-modal">
        <DialogHeader title={tr("settings.aboutHghubx")} onClose={onClose} />
        <div className="hg-about-modal-body scroll-y">
          {brandCardContent}
        </div>
      </div>
    </Modal>
  );
}
