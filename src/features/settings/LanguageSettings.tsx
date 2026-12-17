import { useEffect, useMemo, useState } from "react";
import {
  BUILTIN_METAS,
  compareByEnglishName,
  downloadAndApplyLocale,
  filterDownloadablePacks,
  formatLocaleOptionSummary,
  getLocaleIndexLetter,
  getLocaleMeta,
  refreshLocaleRegistry,
  removeLocalePack,
  setLocale,
  tr,
  useLocaleCatalog,
  type DownloadTaskState,
} from "../../shared/i18n";
import { formatPackSize } from "../../shared/i18n/packs";
import { useToast } from "../../shared/model/store";
import { ICheck, IRefresh } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { ConfirmDialog } from "../../shared/ui/ui";
import "./language-settings.css";

function isDownloadingTask(task?: DownloadTaskState): boolean {
  return Boolean(task && task.phase !== "error" && task.phase !== "ready");
}

function formatDownloadPhase(task: DownloadTaskState): string {
  if (task.phase === "connecting") return tr("i18n.connecting");
  if (task.phase === "verifying") return tr("i18n.verifying");
  if (task.phase === "saving") return tr("common.saving");
  if (task.percent !== null) return `${task.percent}%`;
  return tr("i18n.downloading");
}

export default function LanguageSettings({ open = true }: { open?: boolean }) {
  const catalog = useLocaleCatalog();
  const toast = useToast();
  const [busyLocale, setBusyLocale] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<{ code: string; summary: string } | null>(null);
  const [removeError, setRemoveError] = useState("");

  // Lazy-fetch official community language pack catalog only when the Language section expands.
  useEffect(() => {
    if (open) void refreshLocaleRegistry();
  }, [open]);

  const communityInstalled = useMemo(
    () => catalog.installed.filter((item) => !item.builtin).sort(compareByEnglishName),
    [catalog.installed],
  );
  const registryByLocale = useMemo(
    () => new Map((catalog.registry?.packs ?? []).map((pack) => [pack.locale, pack])),
    [catalog.registry],
  );
  const downloadable = useMemo(
    () => filterDownloadablePacks(catalog.registry, catalog.installed),
    [catalog.registry, catalog.installed],
  );

  const handleSwitch = async (code: string) => {
    if (busyLocale !== null) return;
    if (code === catalog.locale && !catalog.missingSavedLocale) return;
    setBusyLocale(code);
    try {
      await setLocale(code);
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : tr("i18n.loadFailed"), "info");
    } finally {
      setBusyLocale(null);
    }
  };

  const handleDownload = async (code: string) => {
    const ok = await downloadAndApplyLocale(code);
    if (!ok) {
      toast(tr("i18n.downloadFailed"), "info");
    }
  };

  const handleRemove = async (code: string): Promise<boolean> => {
    if (busyLocale !== null) return false;
    setBusyLocale(code);
    setRemoveError("");
    try {
      await removeLocalePack(code);
      toast(tr("common.removed"), "ok");
      return true;
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : tr("i18n.failedToRemove");
      setRemoveError(message);
      toast(message, "info");
      return false;
    } finally {
      setBusyLocale(null);
    }
  };

  const missingMeta = catalog.missingSavedLocale
    ? getLocaleMeta(catalog.missingSavedLocale)
    : null;

  return (
    <div className="hg-lang-section" aria-label={tr("i18n.interfaceLanguage")}>
      {missingMeta && catalog.missingSavedLocale && (
        <div className="hg-lang-recovery" role="status">
          <span>
            {catalog.autoRecovering
              ? tr("i18n.restoringLanguage", formatLocaleOptionSummary(missingMeta))
              : tr("i18n.previouslyUsedLanguageIsNotInstalled", formatLocaleOptionSummary(missingMeta))}
          </span>
          {!catalog.autoRecovering && (
            <Button
              type="button"
              className="hg-lang-act"
              onClick={() => void handleDownload(catalog.missingSavedLocale!)}
            >
              {tr("i18n.restoreLanguage")}
            </Button>
          )}
        </div>
      )}

      <div className="hg-lang-block">
        <div className="hg-lang-group-label">{tr("i18n.builtInLanguages")}</div>
        <div className="hg-lang-list" role="list" aria-label={tr("i18n.builtInLanguages")}>
          {BUILTIN_METAS.map((item) => {
            const active = catalog.locale === item.code;
            const recommended = catalog.recommendedLocale === item.code && !active;
            const indexLetter = getLocaleIndexLetter(item.englishName, item.code);
            const subParts = [
              item.label && item.label.toLowerCase() !== item.englishName.toLowerCase() ? item.label : "",
              item.code,
            ].filter(Boolean);
            return (
              <div key={item.code} role="listitem" className={`hg-lang-item${active ? " is-active" : ""}`}>
                <div className="hg-lang-row">
                  <Button
                    type="button"
                    className="hg-lang-main"
                    data-locale={item.code}
                    data-locale-state="builtin"
                    aria-pressed={active}
                    disabled={busyLocale !== null}
                    onClick={() => void handleSwitch(item.code)}
                  >
                    <span className="hg-lang-index" aria-hidden="true">{indexLetter}</span>
                    <span className="hg-lang-info">
                      <span className="hg-lang-name-row">
                        <span className="hg-lang-native">{item.englishName}</span>
                        {recommended && <span className="hg-lang-badge is-rec">{tr("common.recommended")}</span>}
                      </span>
                      {subParts.length > 0 && <span className="hg-lang-sub">{subParts.join(" · ")}</span>}
                    </span>
                    <span className="hg-lang-status">
                      {active && (
                        <span className="hg-lang-active-mark">
                          <ICheck size={15} />
                          <span>{tr("common.active")}</span>
                        </span>
                      )}
                    </span>
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {communityInstalled.length > 0 && (
        <div className="hg-lang-block">
          <div className="hg-lang-group-label">{tr("i18n.downloadedCommunityPacks")}</div>
          <div className="hg-lang-list" role="list" aria-label={tr("i18n.downloadedCommunityPacks")}>
            {communityInstalled.map((item) => {
              const active = catalog.locale === item.code;
              const regPack = registryByLocale.get(item.code);
              const task = catalog.downloads[item.code];
              const downloading = isDownloadingTask(task);
              const hasUpdate = Boolean(
                regPack &&
                item.packVersion &&
                regPack.packVersion !== item.packVersion,
              );
              const englishName = item.englishName || item.label || item.code;
              const indexLetter = getLocaleIndexLetter(englishName, item.code);
              const subParts = [
                item.label && item.label.toLowerCase() !== englishName.toLowerCase() ? item.label : "",
                item.code,
                formatPackSize(item.sizeBytes),
              ].filter(Boolean);

              return (
                <div key={item.code} role="listitem" className={`hg-lang-item${active ? " is-active" : ""}`}>
                  <div className="hg-lang-row has-actions">
                    <Button
                      type="button"
                      className="hg-lang-main"
                      data-locale={item.code}
                      data-locale-state="installed"
                      aria-pressed={active}
                      disabled={busyLocale !== null || downloading}
                      onClick={() => void handleSwitch(item.code)}
                    >
                      <span className="hg-lang-index" aria-hidden="true">{indexLetter}</span>
                      <span className="hg-lang-info">
                        <span className="hg-lang-name-row">
                          <span className="hg-lang-native">{englishName}</span>
                          {typeof item.coverage === "number" && item.coverage < 100 && (
                            <span className="hg-lang-badge">{tr("i18n.percentTranslated", item.coverage)}</span>
                          )}
                        </span>
                        {subParts.length > 0 && <span className="hg-lang-sub">{subParts.join(" · ")}</span>}
                      </span>
                      <span className="hg-lang-status">
                        {active && (
                          <span className="hg-lang-active-mark">
                            <ICheck size={15} />
                            <span>{tr("common.active")}</span>
                          </span>
                        )}
                      </span>
                    </Button>
                    <div className="hg-lang-row-actions">
                      {hasUpdate && (
                        <Button
                          type="button"
                          className="hg-lang-act"
                          data-locale-update={item.code}
                          aria-label={tr("i18n.updateWithValue", formatLocaleOptionSummary(item))}
                          disabled={busyLocale !== null || downloading}
                          onClick={() => void handleDownload(item.code)}
                        >
                          {downloading && task ? formatDownloadPhase(task) : tr("i18n.update")}
                        </Button>
                      )}
                      <Button
                        type="button"
                        className="hg-lang-remove"
                        data-locale-remove={item.code}
                        aria-label={tr("i18n.remove", formatLocaleOptionSummary(item))}
                        disabled={busyLocale !== null || downloading}
                        onClick={() => {
                          setRemoveError("");
                          setConfirmRemove({ code: item.code, summary: formatLocaleOptionSummary(item) });
                        }}
                      >
                        {tr("common.remove")}
                      </Button>
                    </div>
                  </div>
                  {downloading && task && (
                    <div
                      className="hg-lang-bar"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={task.percent ?? undefined}
                    >
                      <div
                        className={`hg-lang-bar-fill${task.percent === null ? " is-indet" : ""}`}
                        style={task.percent !== null ? { width: `${Math.max(4, task.percent)}%` } : undefined}
                      />
                    </div>
                  )}
                  {task?.phase === "error" && (
                    <div className="hg-lang-item-err" role="alert">
                      {task.error || tr("i18n.downloadFailed")}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="hg-lang-block">
        <div className="hg-lang-group-head">
          <span className="hg-lang-group-label">{tr("i18n.moreOfficialPacks")}</span>
          <Button
            type="button"
            className="hg-lang-refresh"
            aria-label={tr("i18n.refreshLanguageList")}
            disabled={catalog.registryStatus === "loading"}
            onClick={() => void refreshLocaleRegistry(true)}
          >
            <IRefresh size={14} className={catalog.registryStatus === "loading" ? "hg-lang-spin" : ""} />
          </Button>
        </div>

        {catalog.registryStatus === "loading" && !catalog.registry && (
          <div className="hg-lang-state" role="status">
            <Loader label={tr("i18n.loadingLanguages")} className="size-4" />
            <span>{tr("i18n.loadingLanguages")}</span>
          </div>
        )}

        {catalog.registryStatus === "error" && (
          <div className="hg-lang-error-box" role="alert">
            <span>{catalog.registryError || tr("i18n.failedToLoadLanguages")}</span>
            <Button
              type="button"
              className="hg-lang-act"
              data-locale-retry=""
              onClick={() => void refreshLocaleRegistry(true)}
            >
              {tr("common.retry")}
            </Button>
          </div>
        )}

        {downloadable.length > 0 && (
          <div className="hg-lang-list" role="list" aria-label={tr("i18n.moreOfficialPacks")}>
            {downloadable.map((pack) => {
              const task = catalog.downloads[pack.locale];
              const downloading = isDownloadingTask(task);
              const recommended = catalog.recommendedLocale === pack.locale;
              const englishName = pack.name || pack.nativeName || pack.locale;
              const indexLetter = getLocaleIndexLetter(englishName, pack.locale);
              const subParts = [
                pack.nativeName && pack.nativeName.toLowerCase() !== englishName.toLowerCase() ? pack.nativeName : "",
                pack.locale,
                formatPackSize(pack.sizeBytes),
              ].filter(Boolean);

              return (
                <div key={pack.locale} role="listitem" className="hg-lang-item">
                  <div className="hg-lang-row">
                    <Button
                      type="button"
                      className="hg-lang-main"
                      data-locale={pack.locale}
                      data-locale-state="downloadable"
                      aria-label={tr("i18n.downloadWithValue", formatLocaleOptionSummary(pack))}
                      disabled={downloading}
                      onClick={() => void handleDownload(pack.locale)}
                    >
                      <span className="hg-lang-index" aria-hidden="true">{indexLetter}</span>
                      <span className="hg-lang-info">
                        <span className="hg-lang-name-row">
                          <span className="hg-lang-native">{englishName}</span>
                          {recommended && <span className="hg-lang-badge is-rec">{tr("common.recommended")}</span>}
                          {pack.coverage < 100 && (
                            <span className="hg-lang-badge">{tr("i18n.percentTranslated", pack.coverage)}</span>
                          )}
                        </span>
                        {subParts.length > 0 && <span className="hg-lang-sub">{subParts.join(" · ")}</span>}
                      </span>
                      <span className="hg-lang-status">
                        {downloading && task ? (
                          <span className="hg-lang-progress-text">{formatDownloadPhase(task)}</span>
                        ) : task?.phase === "error" ? (
                          <span className="hg-lang-pill is-retry">{tr("common.retry")}</span>
                        ) : (
                          <span className="hg-lang-pill">{tr("i18n.download")}</span>
                        )}
                      </span>
                    </Button>
                  </div>
                  {downloading && task && (
                    <div
                      className="hg-lang-bar"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={task.percent ?? undefined}
                    >
                      <div
                        className={`hg-lang-bar-fill${task.percent === null ? " is-indet" : ""}`}
                        style={task.percent !== null ? { width: `${Math.max(4, task.percent)}%` } : undefined}
                      />
                    </div>
                  )}
                  {task?.phase === "error" && (
                    <div className="hg-lang-item-err" role="alert">
                      {task.error || tr("i18n.downloadFailed")}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {catalog.registry && catalog.registryStatus !== "error" && downloadable.length === 0 && (
          <div className="hg-lang-quiet" role="status">
            {tr("i18n.noMorePacks")}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmRemove !== null}
        onClose={() => { if (busyLocale === null) { setConfirmRemove(null); setRemoveError(""); } }}
        title={tr("i18n.confirmRemoveTitle")}
        body={confirmRemove ? tr("i18n.confirmRemoveBody", confirmRemove.summary) : ""}
        confirmLabel={tr("common.remove")}
        danger
        busy={Boolean(confirmRemove && busyLocale === confirmRemove.code)}
        error={removeError || null}
        onConfirm={async () => {
          if (!confirmRemove) return;
          const ok = await handleRemove(confirmRemove.code);
          if (ok) setConfirmRemove(null);
        }}
      />
    </div>
  );
}
