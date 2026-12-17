import { isMobile } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import {
  appUpdateKey,
  dismissAppUpdate,
  formatAssetSize,
  openAppUpdateDialog,
  useAppUpdate,
  useAppUpdateDialog,
  useAppUpdatePromptVisible,
} from "../../shared/model/appUpdater";
import { useNavigationStack, useToast } from "../../shared/model/store";
import { IClose, Logo } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import "./update-about.css";

function extractUpdateSummary(notes?: string): string {
  if (!notes) return "";
  for (const raw of notes.split(/\r\n?|\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/^>\s*/, "")
      .replace(/^(?:[-*+•]|\d{1,9}[.)])\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`+([^`]+)`+/g, "$1")
      .replace(/(\*\*|__)([^\n]+?)\1/g, "$2")
      .replace(/(\*|_)([^\n]+?)\1/g, "$2")
      .replace(/\\([\\`*_![\]])/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) return cleaned;
  }
  return "";
}

export default function AppUpdatePrompt({ suppressed = false }: { suppressed?: boolean }) {
  useLocale();
  const toast = useToast();
  const { stack } = useNavigationStack();
  const info = useAppUpdate();
  const visible = useAppUpdatePromptVisible();
  const dialogOpen = useAppUpdateDialog() !== null;

  if (suppressed || !visible || !info || dialogOpen) return null;

  const currentInfo = info;
  const onSubpage = stack.length > 0;
  const fallbackSummary = isMobile
    ? tr("update.newVersionAvailableTapToView")
    : currentInfo.desktop_update
      ? tr("update.inAppDownloadAndInstallSupported")
      : tr("update.downloadTheUpdateFromTheRelease");
  const summary = extractUpdateSummary(currentInfo.notes) || fallbackSummary;
  const sizeLabel = formatAssetSize(currentInfo.asset?.size);

  function handleDismiss() {
    dismissAppUpdate(appUpdateKey(currentInfo));
    toast(tr("update.remindersMutedForThisVersionYou"), "info");
  }

  function handleView() {
    openAppUpdateDialog(currentInfo);
  }

  if (isMobile) {
    return (
      <div className="hg-upd-prompt-mobile-wrap" data-subpage={onSubpage ? "true" : undefined}>
        <aside className="hg-upd-prompt hg-upd-prompt-mobile" role="region" aria-label={tr("update.appUpdateNotification")}>
          <div className="hg-upd-prompt-top">
            <div className="hg-upd-prompt-logo">
              <Logo size={26} />
            </div>
            <div className="hg-upd-prompt-copy">
              <div className="hg-upd-prompt-title-row">
                <div className="hg-upd-prompt-title hg-upd-tnum">{tr("common.newVersionV", currentInfo.latest)}</div>
                {sizeLabel && <span className="hg-upd-prompt-size hg-upd-tnum">{sizeLabel}</span>}
              </div>
              <p className="hg-upd-prompt-summary">{summary}</p>
            </div>
          </div>
          <div className="hg-upd-prompt-mob-foot">
            {currentInfo.published_at && (
              <span className="hg-upd-prompt-mob-meta hg-upd-tnum">{currentInfo.published_at.slice(0, 10)}</span>
            )}
            <Button variant="secondary" className="hg-upd-prompt-btn hg-upd-prompt-btn-mobile" onClick={handleDismiss}>
              {tr("update.dismiss")}
            </Button>
            <Button variant="primary" className="hg-upd-prompt-btn hg-upd-prompt-btn-mobile" onClick={handleView}>
              {tr("update.view")}
            </Button>
          </div>
        </aside>
      </div>
    );
  }

  return (
    <aside className="hg-upd-prompt hg-upd-prompt-desktop" role="region" aria-label={tr("update.appUpdateNotification")}>
      <div className="hg-upd-prompt-top">
        <div className="hg-upd-prompt-logo">
          <Logo size={28} />
        </div>
        <div className="hg-upd-prompt-copy">
          <div className="hg-upd-prompt-title-row">
            <div className="hg-upd-prompt-title hg-upd-tnum">HGhubX v{currentInfo.latest}</div>
            {sizeLabel && <span className="hg-upd-prompt-size hg-upd-tnum">{sizeLabel}</span>}
          </div>
          <p className="hg-upd-prompt-summary">{summary}</p>
        </div>
        <button
          type="button"
          className="hg-upd-prompt-close"
          aria-label={tr("update.dismissUpdateReminderForThisVersion")}
          onClick={handleDismiss}
        >
          <IClose size={14} />
        </button>
      </div>
      <div className="hg-upd-prompt-actions">
        <Button variant="primary" className="hg-upd-prompt-btn" onClick={handleView}>
          {tr("update.viewNow")}
        </Button>
        <Button variant="secondary" className="hg-upd-prompt-btn" onClick={handleDismiss}>
          {tr("update.skipVersion")}
        </Button>
      </div>
    </aside>
  );
}
