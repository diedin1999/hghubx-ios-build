import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  downloadAndApplyLocale,
  filterDownloadablePacks,
  formatLocaleOptionSummary,
  getLocaleIndexLetter,
  getLocaleMeta,
  isBuiltinLocale,
  refreshLocaleRegistry,
  setLocale,
  tr,
  useLocaleCatalog,
  type DownloadTaskState,
  type LocaleMeta,
} from "../i18n";
import { formatPackSize } from "../i18n/packs";
import { registerOverlayBack } from "../lib/back";
import { getFullscreenElement, onFullscreenChange } from "../lib/fullscreen";
import {
  readLocaleBarDismissed,
  STORAGE_KEYS,
  writeLocaleBarDismissed,
} from "../storage/storage";
import { ICheck, IChevronUp, IClose, IGlobe, IRefresh } from "./icons";
import "../../styles/quick-language-bar.css";

export type QuickLanguageSurface = "agreement" | "launch" | "tv-agreement" | "tv-launch";

export interface QuickLanguageBarProps {
  surface: QuickLanguageSurface;
  tv?: boolean;
  /** Hide while watching fullscreen/locked/detail playback, inside Settings, or behind modals. */
  suppressed?: boolean;
  /** Lift above the floating bottom TabBar on Standard mobile shell. */
  aboveMobileTabBar?: boolean;
  /** Render in-flow as a bottom footer dock instead of an absolute overlay. */
  docked?: boolean;
}

/* ---- Dismiss state store (hghubx_locale_bar_dismissed_v1, immune to cache clear) ---- */
let dismissedMemory: boolean | null = null;
const dismissListeners = new Set<() => void>();
let dismissStorageBound = false;

function ensureDismissStorageListener() {
  if (dismissStorageBound || typeof window === "undefined") return;
  dismissStorageBound = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEYS.localeBarDismissed && event.key !== null) return;
    dismissedMemory = readLocaleBarDismissed();
    dismissListeners.forEach((fn) => fn());
  });
}

function getDismissedSnapshot(): boolean {
  if (dismissedMemory === null) dismissedMemory = readLocaleBarDismissed();
  return dismissedMemory;
}

function subscribeDismissed(listener: () => void): () => void {
  ensureDismissStorageListener();
  dismissListeners.add(listener);
  return () => {
    dismissListeners.delete(listener);
  };
}

function dismissLocaleBar(): void {
  dismissedMemory = true;
  writeLocaleBarDismissed(true);
  dismissListeners.forEach((fn) => fn());
}

function useLocaleBarDismissed(): boolean {
  return useSyncExternalStore(subscribeDismissed, getDismissedSnapshot, () => false);
}

/* ---- Local SVG icon matching src/shared/ui/icons.tsx stroke style ---- */
function IDownload({ size = 15, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 4v11" />
      <path d="m7.5 11.5 4.5 4.5 4.5-4.5" />
      <path d="M5 19.5h14" />
    </svg>
  );
}

function isDownloadActive(task?: DownloadTaskState): boolean {
  return Boolean(
    task &&
      (task.phase === "connecting" ||
        task.phase === "downloading" ||
        task.phase === "verifying" ||
        task.phase === "saving"),
  );
}

function DownloadProgressBadge({ task }: { task: DownloadTaskState }) {
  if (task.phase === "verifying" || task.phase === "saving") {
    return (
      <span className="qlb-dl-pill">
        <span className="qlb-spinner" aria-hidden="true" />
        <span>{tr("i18n.verifying")}</span>
      </span>
    );
  }
  const hasPercent = typeof task.percent === "number" && Number.isFinite(task.percent);
  const clamped = hasPercent ? Math.max(0, Math.min(100, Math.round(task.percent!))) : null;
  return (
    <span className="qlb-dl-pill">
      <span className="qlb-dl-bar" aria-hidden="true">
        <span
          className={clamped === null ? "qlb-dl-fill is-indeterminate" : "qlb-dl-fill"}
          style={clamped === null ? undefined : { width: `${clamped}%` }}
        />
      </span>
      <span>{clamped === null ? tr("i18n.downloading") : `${clamped}%`}</span>
    </span>
  );
}

export default function QuickLanguageBar({
  surface,
  tv = false,
  suppressed = false,
  aboveMobileTabBar = false,
  docked = false,
}: QuickLanguageBarProps) {
  const catalog = useLocaleCatalog();
  const dismissed = useLocaleBarDismissed();
  const [open, setOpen] = useState(false);
  const [switchError, setSwitchError] = useState("");
  const [docFullscreen, setDocFullscreen] = useState(() => Boolean(getFullscreenElement()));
  const popoverId = useId();
  const rootRef = useRef<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(false);
  const restoreFocusOnCloseRef = useRef(false);
  const registryStatusRef = useRef(catalog.registryStatus);
  registryStatusRef.current = catalog.registryStatus;

  const isAgreement = surface === "agreement" || surface === "tv-agreement";
  const isTvSurface = tv || surface === "tv-agreement" || surface === "tv-launch";
  const canDismiss = !isAgreement;
  const hidden = suppressed || (!isAgreement && (dismissed || docFullscreen));

  useEffect(() => {
    if (isAgreement || isTvSurface) return undefined;
    return onFullscreenChange(() => setDocFullscreen(Boolean(getFullscreenElement())));
  }, [isAgreement, isTvSurface]);

  const restoreTriggerFocus = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger?.isConnected) return;
    trigger.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if ((!active || active === document.body) && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    });
  }, []);

  const closePopover = useCallback((restoreFocus: boolean) => {
    restoreFocusOnCloseRef.current = restoreFocus;
    setOpen(false);
    setSwitchError("");
  }, []);

  // If the bar becomes hidden while open, close immediately so no stale overlay back handler lingers.
  useEffect(() => {
    if (hidden && open) {
      restoreFocusOnCloseRef.current = false;
      setOpen(false);
      setSwitchError("");
    }
  }, [hidden, open]);

  // Lazy-fetch official registry ONLY when user opens the popover (zero network on Agreement mount).
  useEffect(() => {
    if (!open) return;
    if (registryStatusRef.current === "idle" || registryStatusRef.current === "error") {
      void refreshLocaleRegistry(false);
    }
  }, [open]);

  // Register overlay back handler while open (handles Escape/Android/HarmonyOS/TV Back first).
  useEffect(() => {
    if (!open) return undefined;
    return registerOverlayBack(() => {
      closePopover(true);
      return true;
    });
  }, [open, closePopover]);

  // Outside pointer click closes popover on Standard desktop/mobile.
  useEffect(() => {
    if (!open || isTvSurface) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      closePopover(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, isTvSurface, closePopover]);

  // Focus first/active option on TV open, and restore focus to trigger cleanly after popover unmounts.
  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      if (isTvSurface && popoverRef.current) {
        const preferred =
          popoverRef.current.querySelector<HTMLElement>("[data-tv-initial], [aria-current='true']") ||
          popoverRef.current.querySelector<HTMLElement>("[data-tv-focus]:not(:disabled)");
        preferred?.focus({ preventScroll: true });
      }
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      if (restoreFocusOnCloseRef.current) {
        restoreFocusOnCloseRef.current = false;
        restoreTriggerFocus();
      }
    }
  }, [open, isTvSurface, restoreTriggerFocus]);

  const installedSet = useMemo(
    () => new Set(catalog.installed.map((item) => item.code)),
    [catalog.installed],
  );

  const downloadable = useMemo(
    () => filterDownloadablePacks(catalog.registry, catalog.installed),
    [catalog.registry, catalog.installed],
  );

  const activeCoverage = catalog.activeMeta.coverage;
  const showPillCoverage =
    typeof activeCoverage === "number" && Number.isFinite(activeCoverage) && activeCoverage < 100;
  const showRestoreCue = Boolean(
    catalog.missingSavedLocale &&
      !isBuiltinLocale(catalog.missingSavedLocale) &&
      !installedSet.has(catalog.missingSavedLocale),
  );

  const handleSelectInstalled = async (meta: LocaleMeta) => {
    setSwitchError("");
    if (meta.code === catalog.locale) {
      closePopover(true);
      return;
    }
    try {
      await setLocale(meta.code);
      closePopover(true);
    } catch (err) {
      setSwitchError(err instanceof Error && err.message ? err.message : tr("i18n.failedToSwitchLanguage"));
    }
  };

  const handleDownloadAndApply = async (localeCode: string) => {
    if (isDownloadActive(catalog.downloads[localeCode])) return;
    setSwitchError("");
    try {
      const ok = await downloadAndApplyLocale(localeCode);
      if (ok) closePopover(true);
    } catch (err) {
      setSwitchError(err instanceof Error && err.message ? err.message : tr("i18n.downloadFailedTapToRetry"));
    }
  };

  const handlePopoverKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isTvSurface) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePopover(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    const items = Array.from(
      popoverRef.current?.querySelectorAll<HTMLButtonElement>("button.qlb-item:not(:disabled)") ?? [],
    );
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") {
      items[0].focus();
    } else if (event.key === "End") {
      items[items.length - 1].focus();
    } else if (event.key === "ArrowDown") {
      items[index < 0 ? 0 : (index + 1) % items.length].focus();
    } else {
      items[index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length].focus();
    }
  };

  if (hidden) return null;

  const missingCode = showRestoreCue ? catalog.missingSavedLocale! : null;
  const missingTask = missingCode ? catalog.downloads[missingCode] : undefined;
  const missingBusy = Boolean(catalog.autoRecovering || isDownloadActive(missingTask));
  const missingLabel = missingCode ? formatLocaleOptionSummary(getLocaleMeta(missingCode)) : "";
  const activeEnglish = catalog.activeMeta.englishName || catalog.activeMeta.label;
  const activeNative = catalog.activeMeta.label || activeEnglish;
  const activeNativeDistinct =
    catalog.activeMeta.label &&
    catalog.activeMeta.label.toLowerCase() !== activeEnglish.toLowerCase()
      ? catalog.activeMeta.label
      : "";

  const rootClass = [
    "qlb-root",
    isAgreement ? "is-agreement" : "is-launch",
    isTvSurface ? "is-tv" : "",
    !isAgreement && !isTvSurface && docked ? "is-docked" : "",
    !isAgreement && !isTvSurface && !docked && aboveMobileTabBar ? "is-above-tabbar" : "",
    open ? "is-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const languageAriaLabel = catalog.locale === "en"
    ? tr("i18n.interfaceLanguage")
    : `Language / ${tr("i18n.interfaceLanguage")}`;

  const innerContent = (
    <div className="qlb-dock">
      {open && isTvSurface && (
        <div
          className="qlb-tv-scrim"
          aria-hidden="true"
          onClick={() => closePopover(true)}
        />
      )}

      <div
        className={canDismiss ? "qlb-pill-group has-dismiss" : "qlb-pill-group"}
        data-tv-region={isTvSurface ? "qlb-dock" : undefined}
        data-tv-columns={isTvSurface ? (canDismiss ? "2" : "1") : undefined}
      >
        <button
          ref={triggerRef}
          type="button"
          className="qlb-trigger"
          aria-label={languageAriaLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          data-lang-trigger=""
          data-tv-focus={isTvSurface ? "qlb-trigger" : undefined}
          onClick={() => {
            setSwitchError("");
            setOpen((prev) => !prev);
          }}
        >
          <IGlobe size={16} className="qlb-globe" />
          <span className="qlb-label">{isTvSurface ? activeNative : activeEnglish}</span>
          {!isTvSurface && activeNativeDistinct && <span className="qlb-native-tag">{activeNativeDistinct}</span>}
          {showPillCoverage && <span className="qlb-badge qlb-badge-cov">{activeCoverage}%</span>}
          {showRestoreCue && <span className="qlb-restore-dot" aria-hidden="true" />}
          <IChevronUp size={15} className={open ? "qlb-chevron is-open" : "qlb-chevron"} />
        </button>

        {canDismiss && (
          <>
            <span className="qlb-pill-sep" aria-hidden="true" />
            <button
              type="button"
              className="qlb-dismiss"
              aria-label={tr("i18n.hideQuickLanguageSwitcher")}
              title={tr("i18n.hideQuickLanguageSwitcher")}
              data-lang-dismiss=""
              data-tv-focus={isTvSurface ? "qlb-dismiss" : undefined}
              onClick={() => {
                setOpen(false);
                dismissLocaleBar();
              }}
            >
              <IClose size={14} />
            </button>
          </>
        )}
      </div>

      {open && (
        <div
          ref={popoverRef}
          id={popoverId}
          className="qlb-popover"
          role="dialog"
          aria-modal={isTvSurface || undefined}
          aria-label={languageAriaLabel}
          data-lang-popover=""
          data-tv-modal={isTvSurface ? "locale-picker" : undefined}
          onKeyDown={handlePopoverKeyDown}
        >
          <div
            className="qlb-scroll"
            data-tv-region={isTvSurface ? "locale-picker-list" : undefined}
            data-tv-columns={isTvSurface ? "1" : undefined}
          >
            {switchError && (
              <div className="qlb-inline-error" role="alert">
                {switchError}
              </div>
            )}

            {missingCode && (
              <div className="qlb-restore-row">
                <div className="qlb-restore-copy">
                  <span className="qlb-restore-title">{tr("i18n.restorePreviousLanguage")}</span>
                  <span className="qlb-restore-sub">{missingLabel}</span>
                </div>
                {missingTask && isDownloadActive(missingTask) ? (
                  <DownloadProgressBadge task={missingTask} />
                ) : (
                  <button
                    type="button"
                    className="qlb-action-btn"
                    data-tv-focus={isTvSurface ? "qlb-restore" : undefined}
                    disabled={missingBusy}
                    aria-label={tr("i18n.restoreWithValue", missingLabel)}
                    onClick={() => void handleDownloadAndApply(missingCode)}
                  >
                    {missingBusy ? tr("i18n.downloading") : tr("i18n.restore")}
                  </button>
                )}
              </div>
            )}

            <div className="qlb-group-head">
              <span>{tr("i18n.installed")}</span>
              <span className="qlb-count">{catalog.installed.length}</span>
            </div>

            {catalog.installed.map((meta) => {
              const isCurrent = meta.code === catalog.locale;
              const isRecommended = catalog.recommendedLocale === meta.code && !isCurrent;
              const cov = meta.coverage;
              const hasPartial = typeof cov === "number" && Number.isFinite(cov) && cov < 100;
              const englishName = meta.englishName || meta.label || meta.code;
              const indexLetter = getLocaleIndexLetter(englishName, meta.code);
              const subParts = [
                meta.label && meta.label.toLowerCase() !== englishName.toLowerCase() ? meta.label : "",
                meta.code,
              ].filter(Boolean);
              return (
                <button
                  key={meta.code}
                  type="button"
                  className={isCurrent ? "qlb-item is-selected" : "qlb-item"}
                  aria-current={isCurrent ? "true" : undefined}
                  data-qlb-locale={meta.code}
                  data-tv-focus={isTvSurface ? `qlb-pack-${meta.code}` : undefined}
                  data-tv-initial={isTvSurface && isCurrent ? "" : undefined}
                  onClick={() => void handleSelectInstalled(meta)}
                >
                  <span className="qlb-index" aria-hidden="true">{indexLetter}</span>
                  <span className="qlb-item-left">
                    <span className="qlb-item-name">
                      <span>{englishName}</span>
                      {isRecommended && <span className="qlb-badge qlb-badge-rec">{tr("common.recommended")}</span>}
                    </span>
                    {subParts.length > 0 && (
                      <span className="qlb-item-sub">{subParts.join(" · ")}</span>
                    )}
                  </span>
                  <span className="qlb-item-right">
                    {hasPartial && <span className="qlb-badge qlb-badge-cov">{cov}%</span>}
                    {isCurrent && (
                      <span className="qlb-badge qlb-badge-active">
                        <ICheck size={12} />
                        <span>{tr("i18n.active")}</span>
                      </span>
                    )}
                  </span>
                </button>
              );
            })}

            <div className="qlb-group-head is-second">
              <span>{tr("i18n.moreOfficialPacks")}</span>
              <span className="qlb-group-tools">
                {catalog.registry && <span className="qlb-count">{downloadable.length}</span>}
                <button
                  type="button"
                  className="qlb-icon-btn"
                  aria-label={tr("i18n.refreshLanguageList")}
                  title={tr("common.refresh")}
                  disabled={catalog.registryStatus === "loading"}
                  data-tv-focus={isTvSurface ? "qlb-refresh" : undefined}
                  onClick={() => void refreshLocaleRegistry(true)}
                >
                  <IRefresh size={13} />
                </button>
              </span>
            </div>

            {catalog.registryStatus === "loading" && !catalog.registry && (
              <div className="qlb-state-row" role="status">
                <span className="qlb-spinner" aria-hidden="true" />
                <span>{tr("common.loadingPending")}</span>
              </div>
            )}

            {catalog.registryStatus === "error" && (
              <div className="qlb-error-box" role="alert">
                <span className="qlb-error-text">
                  {catalog.registryError || tr("i18n.failedToLoadLanguageList")}
                </span>
                <button
                  type="button"
                  className="qlb-action-btn"
                  data-tv-focus={isTvSurface ? "qlb-retry" : undefined}
                  onClick={() => void refreshLocaleRegistry(true)}
                >
                  {tr("common.retry")}
                </button>
              </div>
            )}

            {catalog.registry && catalog.registryStatus !== "error" && downloadable.length === 0 && (
              <div className="qlb-state-row" role="status">
                <span>{tr("i18n.noMorePacks")}</span>
              </div>
            )}

            {downloadable.map((pack) => {
              const task = catalog.downloads[pack.locale];
              const active = isDownloadActive(task);
              const failed = task?.phase === "error";
              const isRecommended = catalog.recommendedLocale === pack.locale;
              const sizeText = formatPackSize(pack.sizeBytes);
              const hasPartial = Number.isFinite(pack.coverage) && pack.coverage < 100;
              const englishName = pack.name || pack.nativeName || pack.locale;
              const indexLetter = getLocaleIndexLetter(englishName, pack.locale);
              const subParts = [
                pack.nativeName && pack.nativeName.toLowerCase() !== englishName.toLowerCase() ? pack.nativeName : "",
                pack.locale,
                sizeText,
              ].filter(Boolean);

              return (
                <button
                  key={pack.locale}
                  type="button"
                  className="qlb-item"
                  disabled={active}
                  aria-busy={active || undefined}
                  aria-label={tr("i18n.downloadWithValue", formatLocaleOptionSummary(pack))}
                  data-qlb-locale={pack.locale}
                  data-tv-focus={isTvSurface ? `qlb-pack-${pack.locale}` : undefined}
                  onClick={() => void handleDownloadAndApply(pack.locale)}
                >
                  <span className="qlb-index" aria-hidden="true">{indexLetter}</span>
                  <span className="qlb-item-left">
                    <span className="qlb-item-name">
                      <span>{englishName}</span>
                      {isRecommended && <span className="qlb-badge qlb-badge-rec">{tr("common.recommended")}</span>}
                      {hasPartial && <span className="qlb-badge qlb-badge-cov">{pack.coverage}%</span>}
                    </span>
                    {failed ? (
                      <span className="qlb-item-err" role="alert">
                        {task.error || tr("i18n.downloadFailedTapToRetry")}
                      </span>
                    ) : subParts.length > 0 ? (
                      <span className="qlb-item-sub">{subParts.join(" · ")}</span>
                    ) : null}
                  </span>
                  <span className="qlb-item-right">
                    {active && task ? (
                      <DownloadProgressBadge task={task} />
                    ) : (
                      <span className="qlb-dl-icon" aria-hidden="true">
                        <IDownload size={15} />
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );

  // On TV launch, wrap in <nav> so src/tv/remote.ts restoreFocus() keeps initial
  // page focus on primary shelves/content instead of jumping to the floating dock.
  if (surface === "tv-launch") {
    return (
      <nav
        ref={(el) => {
          rootRef.current = el;
        }}
        className={rootClass}
        aria-label={languageAriaLabel}
      >
        {innerContent}
      </nav>
    );
  }

  return (
    <div
      ref={(el) => {
        rootRef.current = el;
      }}
      className={rootClass}
    >
      {innerContent}
    </div>
  );
}
