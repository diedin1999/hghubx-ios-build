import { useRef, useState } from "react";
import { APP_VERSION, type UpdateInfo } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { checkAppUpdate, openAppUpdateDialog } from "../../shared/model/appUpdater";
import { useToast } from "../../shared/model/store";
import { IChevR, IRefresh } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { formatAssetSize, UpdateDownloadIcon } from "./UpdateDialog";
import "./update-about.css";

export default function AppUpdateSettings({ available }: { available: UpdateInfo | null }) {
  const toast = useToast();
  const checking = useRef(false);
  const [busy, setBusy] = useState(false);

  async function check() {
    if (checking.current) return;
    checking.current = true;
    setBusy(true);
    try {
      const info = await checkAppUpdate();
      if (info.has_update) openAppUpdateDialog(info);
      else toast(tr("update.alreadyOnLatestVersionV", info.current), "ok");
    } catch {
      toast(tr("update.updateCheckFailed"), "info");
    } finally {
      checking.current = false;
      setBusy(false);
    }
  }

  if (available?.has_update) {
    const publishedDate = available.published_at ? available.published_at.slice(0, 10) : "";
    const sizeLabel = formatAssetSize(available.asset?.size);
    const meta = [publishedDate, sizeLabel].filter(Boolean).join(" · ") || tr("update.currentVersionV", APP_VERSION);
    return (
      <div className="hg-upd-settings-slot">
        <Button
          onClick={() => openAppUpdateDialog(available)}
          className="hg-upd-settings-banner pressable"
        >
          <span className="hg-upd-banner-icon" aria-hidden="true">
            <UpdateDownloadIcon size={18} />
          </span>
          <span className="hg-upd-banner-copy">
            <span className="hg-upd-banner-title hg-upd-tnum">{tr("common.newVersionV", available.latest)}</span>
            <span className="hg-upd-banner-sub hg-upd-tnum">{meta}</span>
          </span>
          <span className="hg-upd-banner-cta">{tr("update.update")}</span>
        </Button>
      </div>
    );
  }

  return (
    <Button
      onClick={() => void check()}
      disabled={busy}
      className="ios-settings-row text-left pressable disabled:opacity-60"
    >
      <span className="ios-setting-icon">
        {busy ? <Loader label={tr("update.checkingForUpdates")} className="size-4" /> : <IRefresh size={16} />}
      </span>
      <div className="flex-1 min-w-0">
        <div className="text-[14px] text-on">{tr("common.checkForUpdates")}</div>
        <div className="text-[12px] text-mut hg-upd-tnum">
          {busy ? tr("update.checking") : tr("update.currentVersionV", APP_VERSION)}
        </div>
      </div>
      <IChevR size={15} className="text-mut" />
    </Button>
  );
}
