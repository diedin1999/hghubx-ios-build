import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { tr, trDynamic, useLocale } from "../shared/i18n";
import { TvCoverImg, useTvLanCookieSync } from "./ui";
import { blockReason, useContentPreferences } from "../shared/model/contentPreferences";
import { contentKey, type TvContent } from "./model";
import { qualifyVisiblePosts } from "./postEligibility";
import { queryCatalog, retryCatalog, startCatalog, useCatalogStatus } from "./search/catalog";
import { formatTvDisplayError, isTvSiteAccessError, TvSiteAccessContext, useTvAutoRetryOnCookies } from "./siteAccessError";
import { useTvSource } from "./TvProvider";
import { useGridWindow } from "./useGridWindow";
import "./search/search.css";

const KEYS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");
const SEARCH_GRID_COLUMNS = 3;
const SEARCH_WINDOW_SIZE = 36;
const CATALOG_REFRESH_THROTTLE_MS = 4000;
const EMPTY_ITEMS: TvContent[] = [];
type Results = { identity: string; items: TvContent[]; offset: number; hasMore: boolean; total: number; retryable: number; loading: boolean; error: string; needsSiteAccess: boolean; retryAppend?: boolean };
type CookieRecovery = { operation: "catalog"; error: string } | { operation: "results"; failure: Results };
const initial = (identity: string): Results => ({ identity, items: EMPTY_ITEMS, offset: 0, hasMore: false, total: 0, retryable: 0, loading: false, error: "", needsSiteAccess: false });

const SearchKeyboard = memo(function SearchKeyboard({
  onAppend,
  onDelete,
  onClear,
}: {
  onAppend: (key: string) => void;
  onDelete: () => void;
  onClear: () => void;
}) {
  useLocale();
  return (
    <>
      <div className="tv-search-keyboard" data-tv-region="search-keyboard" data-tv-columns="6">
        {KEYS.map(key => (
          <button
            key={key}
            data-tv-focus={`search:key:${key}`}
            type="button"
            onClick={() => onAppend(key)}
          >
            {key}
          </button>
        ))}
      </div>
      <div className="tv-search-actions" data-tv-region="search-edit" data-tv-columns="2">
        <button data-tv-focus="search:delete" type="button" onClick={onDelete}>
          {tr("common.delete")}
        </button>
        <button data-tv-focus="search:clear" type="button" onClick={onClear}>
          {tr("common.clearShort")}
        </button>
      </div>
    </>
  );
});

const SearchResultCard = memo(function SearchResultCard({
  item,
  itemIndex,
  onOpen,
}: {
  item: TvContent;
  itemIndex: number;
  onOpen: (content: TvContent) => void;
}) {
  useLocale();
  const key = contentKey(item);
  return (
    <button
      type="button"
      className={`tv-card ${item.kind === "post" ? "tv-card-wide" : ""}`}
      data-tv-focus={`search:${key}`}
      data-tv-item-index={itemIndex}
      aria-label={item.title}
      onClick={() => onOpen(item)}
    >
      <div className="tv-card-art">
        <TvCoverImg
          src={item.cover}
          fallbacks={item.coverFallbacks}
          loading="lazy"
          adaptive={item.kind !== "post"}
          fallback={<span className="tv-neutral">{tr("tv.noCover")}</span>}
        />
        {!!item.score && <span className="tv-score">{item.score.toFixed(1)}</span>}
      </div>
      <strong>{item.title}</strong>
      <small>
        {item.kind === "post"
          ? tr("common.posts")
          : item.episodeCount
            ? tr("tv.eps", item.episodeCount)
            : tr("tv.viewDetails")}
      </small>
    </button>
  );
});

const SearchResultsGrid = memo(function SearchResultsGrid({
  items,
  loading,
  resetKey,
  active,
  revealTick,
  onOpen,
}: {
  items: TvContent[];
  loading: boolean;
  resetKey: string;
  active: boolean;
  revealTick: number;
  onOpen: (content: TvContent) => void;
}) {
  const { gridRef, start, end, gridStyle, onFocusCapture, revealEnd } = useGridWindow({
    total: items.length,
    columns: SEARCH_GRID_COLUMNS,
    windowSize: SEARCH_WINDOW_SIZE,
    resetKey,
    active,
  });
  const revealEndRef = useRef(revealEnd);
  revealEndRef.current = revealEnd;
  const totalRef = useRef(items.length);
  totalRef.current = items.length;
  const prevRevealTickRef = useRef(revealTick);
  useEffect(() => {
    if (revealTick > prevRevealTickRef.current) {
      prevRevealTickRef.current = revealTick;
      revealEndRef.current(totalRef.current);
    } else {
      prevRevealTickRef.current = revealTick;
    }
  }, [revealTick]);
  const windowedItems = items.length > SEARCH_WINDOW_SIZE ? items.slice(start, end) : items;
  return (
    <div
      ref={gridRef}
      className="tv-search-grid"
      data-tv-region="search-results"
      data-tv-columns={SEARCH_GRID_COLUMNS}
      aria-busy={loading}
      style={gridStyle}
      onFocusCapture={onFocusCapture}
    >
      {windowedItems.map((item, offset) => (
        <SearchResultCard
          key={contentKey(item)}
          item={item}
          itemIndex={start + offset}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
});

export default memo(function SearchPage({ source, paused, allowVideos = true, allowPosts = true, onOpen }: {
  source: string; paused: boolean; allowVideos?: boolean; allowPosts?: boolean; onOpen: (content: TvContent) => void;
}) {
  useLocale();
  const { activeSource, sourceState } = useTvSource();
  const openLanCookieSync = useTvLanCookieSync();
  const { syncing } = useContext(TvSiteAccessContext);
  const [selectedRecovery, setSelectedRecovery] = useState<CookieRecovery | null>(null);
  const canSearch = sourceState === "unsupported" || Boolean(activeSource?.capabilities.search);
  const searchOnly = !allowVideos && !allowPosts && canSearch;
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const preferences = useContentPreferences();
  const status = useCatalogStatus(source);
  const identity = `${source}|${term}|${preferences.revision}`;
  const [results, setResults] = useState<Results>(() => initial(identity));
  const state = useRef(results); state.current = results;
  const context = useRef({ identity, source, paused, searchOnly, preferences: preferences.preferences });
  context.current = { identity, source, paused, searchOnly, preferences: preferences.preferences };
  const sequence = useRef(0);
  const busy = useRef(false);
  const loadedCount = useRef(-1);
  const lastCatalogRefreshAt = useRef(0);
  const pendingRevealEndRef = useRef(false);
  const [revealTick, setRevealTick] = useState(0);

  const handleAppendKey = useCallback((key: string) => {
    setQuery(value => `${value}${key}`.slice(0, 48));
  }, []);
  const handleDeleteKey = useCallback(() => {
    setQuery(value => value.slice(0, -1));
  }, []);
  const handleClearKey = useCallback(() => {
    setQuery("");
  }, []);

  useEffect(() => {
    if (source) startCatalog(source, { videos: allowVideos, posts: allowPosts, search: canSearch });
  }, [source, allowVideos, allowPosts, canSearch]);

  useEffect(() => {
    const timer = setTimeout(() => setTerm(query), 220);
    return () => clearTimeout(timer);
  }, [query]);

  const load = useCallback(async (append = false, retry = false) => {
    if (busy.current || !source || paused) return;
    if (context.current.searchOnly && !term.trim()) {
      setResults(initial(identity));
      return;
    }
    const token = ++sequence.current;
    const key = identity;
    const current = () => token === sequence.current && context.current.identity === key && !context.current.paused;
    const allowed = (content: TvContent) => !blockReason(content.tags, context.current.preferences);
    busy.current = true;
    const previous = append && state.current.identity === key ? state.current : initial(key);
    const retained = state.current.identity === key ? state.current : initial(key);
    setResults({ ...retained, loading: true, error: "", needsSiteAccess: false });
    let offset = previous.offset, found = [...previous.items], retryable = previous.retryable, hasMore = false, total = previous.total;
    try {
      // One current page plus at most two extra pages. The next step is explicit.
      for (let extra = 0; extra <= 2; extra++) {
        const page = await queryCatalog(source, term, offset, context.current.preferences);
        if (!current()) return;
        const eligible = await qualifyVisiblePosts(page.items, { source, isCurrent: current, allowed }, retry);
        if (!current()) return;
        const playable = new Set(eligible.items.map(contentKey));
        const seen = new Set(found.map(contentKey));
        found = [
          ...found,
          ...page.items.filter(item => allowed(item) && (item.kind === "video" || playable.has(contentKey(item))) && !seen.has(contentKey(item))),
        ];
        retryable += eligible.retryable;
        offset = page.nextOffset; hasMore = page.hasMore; total = page.total;
        if (found.length >= previous.items.length + 20 || !hasMore) break;
        if (context.current.searchOnly && found.length > previous.items.length) break;
      }
      if (current()) {
        if (append && found.length > previous.items.length && pendingRevealEndRef.current) {
          pendingRevealEndRef.current = false;
          setRevealTick(t => t + 1);
        } else if (append) {
          pendingRevealEndRef.current = false;
        }
        setResults({ identity: key, items: found, offset, hasMore, total, retryable, loading: false, error: "", needsSiteAccess: false });
      }
    } catch (error) {
      if (current()) {
        pendingRevealEndRef.current = false;
        const formatted = formatTvDisplayError(error);
        setResults({ ...retained, loading: false, error: formatted.message, needsSiteAccess: formatted.needsSiteAccess, retryAppend: append });
      }
    } finally { if (token === sequence.current) busy.current = false; }
  }, [source, paused, identity, term]);

  useEffect(() => {
    sequence.current++; busy.current = false;
    pendingRevealEndRef.current = false;
    if (paused) {
      setResults(previous => previous.loading ? { ...previous, loading: false } : previous);
      return;
    }
    if (state.current.identity !== identity) {
      setRevealTick(0);
      setResults(initial(identity));
    }
    loadedCount.current = status.count;
    lastCatalogRefreshAt.current = Date.now();
    void load();
    return () => { sequence.current++; busy.current = false; };
  }, [load]);

  useEffect(() => {
    if (searchOnly || paused || !status.initialized || busy.current || loadedCount.current === status.count) return;
    const sameIdentity = state.current.identity === identity;
    const hasItems = sameIdentity && state.current.items.length > 0;
    // Once a full unfiltered first page is already rendered, wait for catalog completion
    // instead of re-scanning the entire IndexedDB store on every 1.2s crawl page.
    if (!status.complete && hasItems && !term.trim() && state.current.items.length >= 20) {
      return;
    }
    const refreshNow = () => {
      if (busy.current || context.current.paused || context.current.identity !== identity) return;
      loadedCount.current = status.count;
      lastCatalogRefreshAt.current = Date.now();
      // Metadata updates only replace results; they never move the keyboard focus.
      void load();
    };
    const elapsed = Date.now() - lastCatalogRefreshAt.current;
    if (status.complete || !hasItems || elapsed >= CATALOG_REFRESH_THROTTLE_MS) {
      refreshNow();
      return;
    }
    const timer = setTimeout(refreshNow, CATALOG_REFRESH_THROTTLE_MS - elapsed);
    return () => clearTimeout(timer);
  }, [searchOnly, paused, status.count, status.complete, status.initialized, term, identity, results.loading, load]);

  const visible = results.identity === identity ? results : initial(identity);
  const rawItems = results.identity === identity ? results.items : EMPTY_ITEMS;
  const visibleItems = useMemo(
    () => rawItems.filter(item => !blockReason(item.tags, preferences.preferences)),
    [rawItems, preferences.preferences],
  );
  const catalogNeedsSiteAccess = Boolean(!searchOnly && !status.syncing && status.error && isTvSiteAccessError(status.error));
  const resultsNeedSiteAccess = !visible.loading && Boolean(visible.error) && visible.needsSiteAccess && query === term;
  const recovery = syncing && selectedRecovery
    ? selectedRecovery.operation === "catalog"
      ? (catalogNeedsSiteAccess && selectedRecovery.error === status.error ? "catalog" : null)
      : (resultsNeedSiteAccess && selectedRecovery.failure === visible ? "results" : null)
    : resultsNeedSiteAccess ? "results" : catalogNeedsSiteAccess ? "catalog" : null;
  const retryIndex = () => void retryCatalog(source, false, { videos: allowVideos, posts: allowPosts, search: canSearch });
  const showCookieSync = (target: CookieRecovery) => {
    setSelectedRecovery(target);
    openLanCookieSync?.();
  };
  const showLoadActions = visible.hasMore || visible.retryable > 0 || Boolean(visible.error);

  useTvAutoRetryOnCookies({
    enabled: !paused && recovery !== null,
    activeSourceId: activeSource?.id ?? null,
    onRetry: () => {
      if (recovery === "catalog") retryIndex();
      else if (recovery === "results") void load(visible.retryAppend, true);
    },
  });

  return (
    <section className="tv-search" aria-label={tr("tv.initialsSearch")}>
      <header className="tv-search-head">
        <h1>{tr("common.search")}</h1>
        {!searchOnly && status.error ? (
          <div className="tv-search-sync-error" role="alert" data-tv-region="search-catalog-actions">
            <span className="tv-search-sync-badge is-error">{tr("tv.syncStopped", trDynamic(status.error))}</span>
            {catalogNeedsSiteAccess && openLanCookieSync && (
              <button
                className="tv-primary"
                data-tv-focus="search:sync-cookies-catalog"
                type="button"
                onClick={() => showCookieSync({ operation: "catalog", error: status.error })}
              >
                {tr("tv.syncCookiesFromPhoneOrPc")}
              </button>
            )}
            <button
              data-tv-focus="search:retry-catalog"
              type="button"
              onClick={retryIndex}
            >
              {tr("tv.retrySync")}
            </button>
          </div>
        ) : !searchOnly && !status.complete ? (
          <span className="tv-search-sync-badge" role="status">
            {tr("tv.catalogIndexingSimple", status.count)}
          </span>
        ) : null}
      </header>
      <div className="tv-search-layout">
        <div className="tv-search-input">
          <output className="tv-search-query" aria-live="polite" aria-label={tr("tv.currentSearch")}>
            {query || tr("tv.pickLettersToSearch")}
          </output>
          <p className="tv-search-hint">{tr("tv.pinyinHint")}</p>
          <SearchKeyboard
            onAppend={handleAppendKey}
            onDelete={handleDeleteKey}
            onClear={handleClearKey}
          />
        </div>
        <div className="tv-search-results">
          {visible.error && <p role="alert">{visible.error}</p>}
          {visibleItems.length > 0 && (
            <SearchResultsGrid
              items={visibleItems}
              loading={visible.loading}
              resetKey={identity}
              active={!paused}
              revealTick={revealTick}
              onOpen={onOpen}
            />
          )}
          {visible.loading && <p className="tv-status" role="status">{tr("tv.searchingAndVerifyingVideos")}</p>}
          {!visible.loading && !visibleItems.length && !visible.error && (
            <p className="tv-status">
              {searchOnly
                ? (term.trim() ? tr("tv.noMatchingTitlesInTheIndexed") : tr("tv.pickLettersToSearch"))
                : status.error
                  ? tr("tv.catalogSyncFailed")
                  : status.complete
                    ? tr("tv.noMatchingTitlesInTheIndexed")
                    : tr("tv.noMatchesYetCatalogSyncIs")}
            </p>
          )}
          {visible.retryable > 0 && <p className="tv-status">{tr("tv.itemsCouldNotBeVerifiedRetry", visible.retryable)}</p>}
          {showLoadActions && (
            <div className="tv-search-actions" data-tv-region="search-load" data-tv-columns="2">
              {visible.error && visible.needsSiteAccess && openLanCookieSync && (
                <button
                  className="tv-primary"
                  data-tv-focus="search:sync-cookies"
                  disabled={visible.loading}
                  type="button"
                  onClick={() => showCookieSync({ operation: "results", failure: visible })}
                >
                  {tr("tv.syncCookiesFromPhoneOrPc")}
                </button>
              )}
              {visible.hasMore && (
                <button
                  data-tv-focus="search:load-more"
                  disabled={visible.loading}
                  type="button"
                  onClick={() => {
                    pendingRevealEndRef.current = true;
                    void load(true);
                  }}
                >
                  {tr("feed.loadMore")}
                </button>
              )}
              {(visible.retryable > 0 || visible.error) && (
                <button
                  data-tv-focus="search:retry-results"
                  disabled={visible.loading}
                  type="button"
                  onClick={() => void load(false, true)}
                >
                  {tr("tv.retryResults")}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
});
