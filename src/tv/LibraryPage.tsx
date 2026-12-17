import { memo, useMemo, useRef, useState } from "react";
import { tr, trDynamic, useLocale } from "../shared/i18n";
import { tvGridColumnsForAspect, useCoverAspect } from "../shared/ui/coverFit";
import type { TvContent } from "./model";
import { useTvActions, useTvLibrary, useTvSource } from "./TvProvider";
import { TvModal } from "./ui";
import { computeProgressRatio, formatLibraryProgress, LibraryCard } from "./LibraryCard";
import { useGridWindow } from "./useGridWindow";

const LIBRARY_WINDOW_SIZE = 40;

function formatError(cause: unknown, fallback: string): string {
  const raw = (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "").trim();
  const cleaned = raw.replace(/^Error:\s*/i, "").trim();
  return cleaned ? trDynamic(cleaned) : fallback;
}

export default memo(function LibraryPage({
  onOpen,
  onGoHome,
  active = true,
}: {
  onOpen: (content: TvContent) => void;
  onGoHome?: () => void;
  active?: boolean;
}) {
  useLocale();
  const { activeSource, sourceKey } = useTvSource();
  const { clearHistory } = useTvActions();
  const library = useTvLibrary(active);
  const [tab, setTab] = useState("favorites");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const clearBusyRef = useRef(false);

  const items = useMemo(
    () => library
      .filter((item) => (tab === "favorites" ? item.favorite : !!item.progress))
      .sort((a, b) => (b.progress?.updatedAt || 0) - (a.progress?.updatedAt || 0)),
    [library, tab],
  );
  const coverAspect = useCoverAspect();
  const gridColumns = tvGridColumnsForAspect(coverAspect);
  const { gridRef, start, end, gridStyle, onFocusCapture } = useGridWindow({
    total: items.length,
    columns: gridColumns,
    windowSize: LIBRARY_WINDOW_SIZE,
    resetKey: `${sourceKey}:${tab}`,
    active,
  });
  const windowedItems = items.length > LIBRARY_WINDOW_SIZE ? items.slice(start, end) : items;

  const canGoHome = !activeSource || activeSource.capabilities.home;

  const goHome = () => {
    if (onGoHome) {
      onGoHome();
      return;
    }
    const homeBtn = document.querySelector<HTMLButtonElement>('[data-tv-focus="nav-home"]:not(:disabled)');
    if (homeBtn) {
      homeBtn.click();
      return;
    }
    const fallbackNav = document.querySelector<HTMLButtonElement>('.tv-sidebar button[data-tv-focus]:not(:disabled)');
    fallbackNav?.click();
  };

  const closeConfirm = () => {
    if (clearBusyRef.current || busy) return;
    setError("");
    setConfirm(false);
  };

  const handleClearHistory = async () => {
    if (clearBusyRef.current) return;
    clearBusyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await clearHistory();
      setError("");
      setConfirm(false);
    } catch (e) {
      setError(formatError(e, tr("account.failedToClearPleaseTryAgain")));
    } finally {
      clearBusyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <>
      <header className="tv-page-heading">
        <h1>{tr("tv.myLibrary")}</h1>
      </header>
      <div className="tv-library-head" data-tv-region="library-tabs">
        <div className="tv-tabs">
          <button data-tv-focus="favorites" aria-pressed={tab === "favorites"} onClick={() => setTab("favorites")}>
            {tr("tv.favorites2")}
          </button>
          <button data-tv-focus="history" aria-pressed={tab === "history"} onClick={() => setTab("history")}>
            {tr("tv.watchHistory")}
          </button>
        </div>
        {tab === "history" && items.length > 0 && (
          <button
            className="tv-danger-btn"
            data-tv-focus="clear-history"
            onClick={() => { setError(""); setConfirm(true); }}
          >
            {tr("tv.clearHistory")}
          </button>
        )}
      </div>
      {items.length > 0 && (
        <div
          ref={gridRef}
          className="tv-grid"
          data-tv-region="library-grid"
          data-tv-columns={gridColumns}
          style={gridStyle}
          onFocusCapture={onFocusCapture}
        >
          {windowedItems.map((item, offset) => (
            <LibraryCard
              key={item.key}
              content={item.content}
              onOpen={onOpen}
              active={active}
              itemIndex={start + offset}
              progress={computeProgressRatio(item.progress)}
              resumeText={item.progress ? formatLibraryProgress(item.content, item.progress, tab === "favorites") : undefined}
            />
          ))}
        </div>
      )}
      {!items.length && (
        <div className="tv-empty-state" data-tv-region="library-empty">
          <p className="tv-status">
            {tab === "favorites"
              ? tr("tv.noFavoritesForTheCurrentSource")
              : tr("tv.watchProgressForTheCurrentSource")}
          </p>
          {canGoHome && (
            <button className="tv-empty-cta" data-tv-focus="library-go-home" onClick={goHome}>
              {tr("tv.goHomeBrowse")}
            </button>
          )}
        </div>
      )}
      {confirm && (
        <TvModal id="clear-history" title={tr("tv.clearWatchHistoryForCurrentSource")} onClose={closeConfirm}>
          <p>{tr("tv.onlyWatchHistoryForTheCurrent")}</p>
          {error && <p role="alert">{error}</p>}
          <div className="tv-options" data-tv-region="clear-history-actions">
            <button data-tv-initial="" data-tv-focus="cancel-clear-history" disabled={busy} onClick={closeConfirm}>
              {tr("common.cancel")}
            </button>
            <button
              className="tv-danger-btn"
              data-tv-focus="confirm-clear-history"
              disabled={busy}
              onClick={() => void handleClearHistory()}
            >
              {busy ? tr("account.clearing") : tr("common.clearAll")}
            </button>
          </div>
        </TvModal>
      )}
    </>
  );
});
