import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { useDeferredValue, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { WatchProgress } from "../../shared/model/store";
import { formatWatchProgress } from "../../shared/model/favoriteProgress";
import { buildAggregatedLibrary, OPEN_LIBRARY_ITEM_EVENT, type LibraryRow, type LibrarySourceSummary, type OpenLibraryItemDetail } from "../../shared/model/sourceLibrary";
import { libraryIndexRevision, subscribeLibraryIndex } from "../../shared/model/libraryIndex";
import { useSourceState, useToast } from "../../shared/model/store";
import { isMobile } from "../../shared/api/api";
import { Empty, Img } from "../../shared/ui/ui";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { IChevR, IClock, IPlayF, IStar } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";

/* 「全部站点」片库：把各站点的收藏与观看历史汇总成一份只读列表。
 * 点开非当前站点的条目会先激活该站点再跳转（由 App 的 hg:open-library-item 处理）。 */

const PAGE_SIZE = 60;

type Props = {
  favs: readonly number[];
  postFavs: readonly number[];
  history: readonly WatchProgress[];
  hasPosts: boolean;
};

function sourceChipClass(active: boolean): string {
  return `shrink-0 min-h-8 px-2.5 rounded-full text-[12px] font-semibold pressable ${
    active ? "bg-pc text-on-pc" : "bg-s3 text-mut"
  }`;
}

export default function AllSourcesLibrary({ favs, postFavs, history, hasPosts }: Props) {
  const { activeSource, sourceState } = useSourceState();
  const toast = useToast();
  const indexRev = useSyncExternalStore(subscribeLibraryIndex, libraryIndexRevision, libraryIndexRevision);
  const [tab, setTab] = useState<"fav" | "history">("fav");
  const [favKind, setFavKind] = useState<"video" | "post">("video");
  const [sourceFilter, setSourceFilter] = useState("");
  const [query, setQuery] = useState("");
  const [visible, setVisible] = useState(PAGE_SIZE);
  const deferredQuery = useDeferredValue(query);

  const sourceNames = useMemo(() => {
    const map = new Map<string, string>();
    if (sourceState && sourceState !== "unsupported") {
      for (const source of sourceState.sources) map.set(source.id, source.name);
    }
    if (activeSource) map.set(activeSource.id, activeSource.name);
    return map;
  }, [sourceState, activeSource]);

  const library = useMemo(
    () => buildAggregatedLibrary({
      activeSourceId: activeSource?.id ?? null,
      activeSourceName: activeSource?.name ?? null,
      activeFavs: favs,
      activePostFavs: postFavs,
      activeHistory: history,
      sourceNames,
    }),
    // indexRev 让新写入的标题/封面快照能触发重算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [favs, postFavs, history, activeSource?.id, activeSource?.name, sourceNames, indexRev],
  );

  const normalizedQuery = deferredQuery.trim().toLowerCase();
  const filterRows = (rows: LibraryRow[]): LibraryRow[] => rows.filter((row) => {
    if (sourceFilter && row.sourceId !== sourceFilter) return false;
    if (!normalizedQuery) return true;
    return row.title.toLowerCase().includes(normalizedQuery)
      || row.sourceName.toLowerCase().includes(normalizedQuery)
      || String(row.id).includes(normalizedQuery);
  });

  const rows = tab === "fav"
    ? filterRows(favKind === "post" ? library.favoritePosts : library.favoriteVideos)
    : filterRows(library.history);
  const rowsToRender = rows.slice(0, visible);

  useEffect(() => { setVisible(PAGE_SIZE); }, [tab, favKind, sourceFilter, normalizedQuery]);

  const totalFavorites = library.favoriteVideos.length + library.favoritePosts.length;
  const totalHistory = library.history.length;

  const installedIds = sourceState && sourceState !== "unsupported"
    ? new Set(sourceState.sources.map((source) => source.id))
    : null;

  const openRow = (row: LibraryRow) => {
    if (row.sourceId !== (activeSource?.id ?? "")) {
      if (installedIds && !installedIds.has(row.sourceId)) {
        toast(tr("account.sourceNotInstalled", row.sourceName), "info");
        return;
      }
      toast(tr("account.switchingSource", row.sourceName), "ok", "library-source-switch");
    }
    const detail: OpenLibraryItemDetail = {
      sourceId: row.sourceId,
      kind: row.kind,
      id: row.id,
      ...(row.title ? { title: row.title } : {}),
      ...(row.progress ? { ep: row.progress.ep, positionSecs: row.progress.t } : {}),
    };
    window.dispatchEvent(new CustomEvent<OpenLibraryItemDetail>(OPEN_LIBRARY_ITEM_EVENT, { detail }));
  };

  const sourceChips = (
    <div className="mt-2.5 flex items-center gap-1.5 overflow-x-auto scrollbar-none" role="group" aria-label={tr("account.libraryScope")}>
      <Button aria-pressed={!sourceFilter} onClick={() => setSourceFilter("")} className={sourceChipClass(!sourceFilter)}>
        {tr("account.scopeAllSourcesShort", library.sources.length)}
      </Button>
      {library.sources.map((source: LibrarySourceSummary) => (
        <Button
          key={source.id}
          aria-pressed={sourceFilter === source.id}
          onClick={() => setSourceFilter(sourceFilter === source.id ? "" : source.id)}
          className={sourceChipClass(sourceFilter === source.id)}
        >
          {source.name}
        </Button>
      ))}
    </div>
  );

  return (
    <div data-all-sources-library="" className="mt-3 flex-1 flex flex-col">
      <SegmentedControl
        className={`${!isMobile ? "is-compact" : ""} mt-3 shrink-0`.trim()}
        aria-label={tr("account.libraryScope")}
        activeIndex={tab === "fav" ? 0 : 1}
      >
        <Button aria-pressed={tab === "fav"} onClick={() => setTab("fav")}>
          {tr("account.favorites")}
        </Button>
        <Button aria-pressed={tab === "history"} onClick={() => setTab("history")}>
          {tr("account.watchHistory")}
        </Button>
      </SegmentedControl>

      <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-2">
        {tab === "fav" && hasPosts && (
          <div className="flex items-center gap-2" role="group" aria-label={tr("account.favoriteContentType")}>
            <Button aria-pressed={favKind === "video"} onClick={() => setFavKind("video")} className="ios-filter-pill gap-1.5">
              <span>{tr("common.video")}</span>
              <span className="text-[12px] opacity-80 tabular-nums">{library.favoriteVideos.length}</span>
            </Button>
            <Button aria-pressed={favKind === "post"} onClick={() => setFavKind("post")} className="ios-filter-pill gap-1.5">
              <span>{tr("common.posts")}</span>
              <span className="text-[12px] opacity-80 tabular-nums">{library.favoritePosts.length}</span>
            </Button>
          </div>
        )}
      </div>

      {sourceChips}

      <div className="mt-2.5">
        <LocalSearchInput
          value={query}
          onChange={setQuery}
          placeholder={tr("account.filterLoadedItems")}
          ariaLabel={tr("account.filterLoadedItems")}
          clearLabel={tr("common.clearFilter")}
        />
      </div>

      <p className="mt-2 text-[12px] text-dim leading-relaxed">{tr("account.allSourcesHint")}</p>

      {rows.length ? (
        <div className="mt-3 flex flex-col gap-2">
          {rowsToRender.map((row) => {
            const progressText = row.progress
              ? formatWatchProgress(row.progress, row.epCount ?? 0, false)
              : undefined;
            return (
              <Button
                key={row.key}
                data-library-row=""
                onClick={() => openRow(row)}
                className="w-full flex items-center gap-3 rounded-(--r-md) bg-s1 border border-[var(--ios-edge)] px-2.5 py-2 text-left pressable"
              >
                <span className="relative w-12 h-16 rounded-(--r-xs) overflow-hidden bg-s3 shrink-0 flex items-center justify-center">
                  {row.cover ? (
                    <Img src={row.cover} fallbacks={row.coverFallbacks} alt="" adaptive />
                  ) : (
                    <span aria-hidden="true" className="text-mut"><IPlayF size={16} /></span>
                  )}
                </span>
                <span className="flex-1 min-w-0 flex flex-col gap-1">
                  <span className="text-[14.5px] font-semibold text-on leading-snug line-clamp-2">
                    {row.title || `#${row.id}`}
                  </span>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-mut">
                    <span className="inline-flex items-center max-w-[9.5rem] truncate rounded-full bg-s3 px-1.5 py-0.5 text-[11px] font-semibold">
                      {row.sourceName}
                    </span>
                    {progressText && <span className="tabular-nums truncate">{progressText}</span>}
                    {row.kind === "post" && <span>{tr("common.posts")}</span>}
                  </span>
                </span>
                <IChevR aria-hidden="true" size={16} className="text-mut shrink-0" />
              </Button>
            );
          })}
          {rows.length > visible && (
            <Button onClick={() => setVisible((count) => count + PAGE_SIZE)} className="mt-1 w-full min-h-11 rounded-(--r-ctl) bg-s3 text-[13px] font-semibold text-on pressable">
              {tr("account.loadMoreContent")}
            </Button>
          )}
        </div>
      ) : normalizedQuery ? (
        <Empty
          icon={<IClock size={24} />}
          title={tr("account.noMatchingItemsFound")}
          sub={tr("account.tryAnotherKeywordOrClearThe")}
          action={tr("common.clearFilter")}
          onAction={() => { setQuery(""); setSourceFilter(""); }}
        />
      ) : (
        <Empty
          icon={tab === "fav" ? <IStar size={24} /> : <IClock size={24} />}
          title={tab === "fav" ? tr("account.noFavoritesYet") : tr("account.noWatchHistoryYet")}
          sub={tr("account.allSourcesEmptyHint")}
        />
      )}
    </div>
  );
}