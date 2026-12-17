import { memo, useEffect, useMemo, useRef, useState } from "react";
import { api, catalogSortDefaultKey } from "../shared/api/api";
import type { TagGroup, TopicCard } from "../shared/api/types";
import { N_, tr, useLocale, type MessageKey } from "../shared/i18n";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { tvGridColumnsForAspect, useCoverAspect } from "../shared/ui/coverFit";
import { type TvContent, contentKey } from "./model";
import { videoCard, rankCard, postCard } from "./catalogCards";
import { qualifyVisiblePosts } from "./postEligibility";
import { indexMetadata } from "./search/catalog";
import { formatTvDisplayError, useTvAutoRetryOnCookies, type TvDisplayError } from "./siteAccessError";
import { useTvSource } from "./TvProvider";
import { TvCard, TvStatus } from "./ui";
import { useRemoteScope } from "./remote";
import { useGridWindow } from "./useGridWindow";

const HOT_TAGS_GROUP = N_("discover.hotTags");
const UNSUPPORTED_RE = /\bSRC_UNSUPPORTED\b|未实现|不支持|unimplemented|not implemented/i;
const BROWSE_WINDOW_SIZE = 60;

type BrowseChannel = (
  | { builtin: true; label: MessageKey }
  | { builtin?: false; label: string }
) & {
  id: string;
  mode: "category" | "feed" | "rank" | "topics" | "tags" | "posts";
  sort?: string;
};

export default memo(function BrowsePage({ onOpen, active = true }: { onOpen: (content: TvContent) => void; active?: boolean }) {
  useLocale();
  const { source, sourceKey, activeSource, sourceState } = useTvSource(), preferences = useContentPreferences();
  const canSearch = sourceState === "unsupported" || Boolean(activeSource?.capabilities.search);
  const channels = useMemo<BrowseChannel[]>(() => {
    const permissive = sourceState === "unsupported";
    const caps = activeSource?.capabilities;
    const list: BrowseChannel[] = [];
    const activeDeclared = activeSource?.catalog?.channels?.filter((ch) =>
      ch.kind === "post" ? (permissive || caps?.posts) : (permissive || caps?.catalog.categories),
    );
    if (activeDeclared?.length) {
      for (const ch of activeDeclared) {
        if (ch.kind === "post") {
          list.push({ id: ch.id, label: ch.label, mode: "posts", sort: catalogSortDefaultKey(ch.sorts) || undefined });
        } else {
          list.push({ id: ch.id, label: ch.label, mode: "category", sort: catalogSortDefaultKey(ch.sorts) || undefined });
        }
      }
    } else if (permissive || caps?.home) {
      list.push({ id: "__feed__", label: N_("tv.recommended"), builtin: true, mode: "feed" });
    }
    if (permissive || caps?.catalog.rankings) list.push({ id: "rank", label: N_("tv.rankings"), builtin: true, mode: "rank" });
    if (permissive || (caps?.catalog.topics ?? caps?.catalog.categories)) list.push({ id: "topics", label: N_("common.collections"), builtin: true, mode: "topics" });
    if (permissive || caps?.catalog.tags) list.push({ id: "tags", label: N_("common.tags"), builtin: true, mode: "tags" });
    if ((permissive || caps?.posts) && !list.some((c) => c.mode === "posts")) {
      list.push({ id: "posts", label: N_("common.posts"), builtin: true, mode: "posts" });
    }
    return list;
  }, [activeSource, sourceState]);

  const [channel, setChannel] = useState(() => channels[0]?.id ?? "");
  const [selection, setSelection] = useState("");
  const [items, setItems] = useState<TvContent[]>([]);
  const [topics, setTopics] = useState<TopicCard[]>([]);
  const [tags, setTags] = useState<TagGroup[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadError, setErrorState] = useState<(TvDisplayError & { request: object }) | null>(null);
  const [retryable, setRetryable] = useState(0);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (!channels.some((c) => c.id === channel)) {
      setChannel(channels[0]?.id ?? "");
      setSelection("");
    }
  }, [channels, channel]);

  const activeChannel = channels.find((c) => c.id === channel) ?? null;
  const route = `${sourceKey}:${channel}:${selection}:${preferences.revision}`;
  const [request, setRequest] = useState({ route: "", page: 1, retry: 0 });
  const errorState = request.route === route && loadError?.request === request ? loadError : null;
  const error = errorState?.message ?? "";
  const routeRef = useRef(route); routeRef.current = route;
  const activeRef = useRef(active); activeRef.current = active;
  const canSearchRef = useRef(canSearch); canSearchRef.current = canSearch;
  const fulfilled = useRef<typeof request | null>(null);
  const seq = useRef(0), prefsRef = useRef(preferences); prefsRef.current = preferences;
  const seenPages = useRef(new Map<number, string>()), candidates = useRef<TvContent[]>([]), nextPage = useRef(2);

  useEffect(() => {
    pendingRevealEndRef.current = false;
    setItems([]); setTopics([]); setTags([]); setErrorState(null); setDone(false); setRetryable(0);
    seenPages.current.clear(); candidates.current = []; nextPage.current = 2;
    setRequest({ route, page: 1, retry: 0 });
  }, [route]);

  useEffect(() => {
    // A route change renders once with the previous request. Only its reset
    // request may start I/O, so changing channel on page 4 never fetches page 4.
    if (request.route !== route || !source || !active || !activeChannel) { if (!activeChannel) setBusy(false); return; }
    if (fulfilled.current === request) { setBusy(false); return; }
    const token = ++seq.current; let disposed = false;
    const current = () => !disposed && token === seq.current && routeRef.current === route && activeRef.current;
    setBusy(true); setErrorState(null); setRetryable(0);
    void (async () => {
      try {
        const mode = activeChannel.mode;
        if (mode === "topics" && !selection) {
          const result = await api.topics();
          if (current()) { setTopics(result.items); setDone(true); fulfilled.current = request; }
          return;
        }
        if (mode === "tags" && !selection) {
          let categories: TagGroup[] = [];
          try {
            categories = (await api.tags()).categories;
          } catch (tagErr) {
            const msg = tagErr instanceof Error ? tagErr.message : String(tagErr ?? "");
            if (UNSUPPORTED_RE.test(msg)) {
              const hot = await api.hotTags();
              categories = hot.items.length
                ? [{ name: HOT_TAGS_GROUP, tags: hot.items.map((item, idx) => ({ id: idx + 1, name: item.name, slug: item.slug })) }]
                : [];
            } else throw tagErr;
          }
          if (current()) { setTags(categories); setDone(true); fulfilled.current = request; }
          return;
        }
        if (mode === "rank") {
          const result = await api.rank("hot");
          if (current()) {
            const next = result.items.map(rankCard);
            setItems(next); setDone(true); fulfilled.current = request;
            void indexMetadata(source, next).catch(() => {});
          }
          return;
        }
        let page = request.page, added: TvContent[] = [], pending: TvContent[] = [], retryCount = 0, finished = false;
        const pages = new Map(seenPages.current);
        for (let extra = 0; extra < 3; extra++) {
          let response;
          if (mode === "posts") {
            response = activeChannel.id !== "posts"
              ? await api.postCategory(activeChannel.id, page, 20, activeChannel.sort)
              : await api.posts(page, 20, activeChannel.sort);
          } else if (mode === "feed") {
            response = await api.feed(page, 20);
          } else if (mode === "topics") {
            response = (await api.topic(selection, page, 20)).videos;
          } else if (mode === "tags") {
            try {
              response = await api.tagVideos(selection, page, 20);
            } catch (tagErr) {
              const msg = tagErr instanceof Error ? tagErr.message : String(tagErr ?? "");
              if (UNSUPPORTED_RE.test(msg) && canSearchRef.current) {
                response = await api.search(selection, page, 20, "video");
              } else {
                throw tagErr;
              }
            }
          } else {
            response = await api.category(activeChannel.id, page, 20, activeChannel.sort);
          }
          if (!current()) return;
          const paging = response.pagination;
          if (!paging || !Number.isSafeInteger(paging.page) || paging.page !== page || !Number.isSafeInteger(paging.pages) || paging.pages < 0) {
            throw new Error(tr("tv.catalogPaginationDidNotAdvancePlease"));
          }
          const meta = mode === "posts"
            ? (response.items as Parameters<typeof postCard>[0][]).map(postCard)
            : (response.items as Parameters<typeof videoCard>[0][]).map(videoCard);
          const signature = meta.map(contentKey).sort().join(",");
          if (meta.length && [...pages].some(([previous, value]) => previous !== page && value === signature)) {
            throw new Error(tr("tv.catalogReturnedADuplicatePagePlease"));
          }
          if (!meta.length && page < paging.pages) throw new Error(tr("tv.catalogReturnedAnEmptyPagePlease"));
          if (paging.pages < page && !(page === 1 && !meta.length && paging.pages === 0)) {
            throw new Error(tr("tv.catalogPaginationChangedPleaseRetry"));
          }
          pages.set(page, signature); void indexMetadata(source, meta).catch(() => {});
          let allowed = meta.filter((content) => !prefsRef.current.blockReason(content.tags));
          if (mode === "posts") {
            pending.push(...allowed);
            const result = await qualifyVisiblePosts(
              allowed,
              { source, isCurrent: current, allowed: (content) => !prefsRef.current.blockReason(content.tags) },
              request.retry > 0,
            );
            if (!current()) return;
            allowed = result.items;
            retryCount += result.retryable;
          }
          added.push(...allowed);
          finished = page >= paging.pages;
          if (mode !== "posts" || added.length || finished || extra === 2) break;
          page++;
        }
        if (current()) {
          if (request.page > 1 && added.length > 0 && pendingRevealEndRef.current) {
            pendingRevealEndRef.current = false;
            setRevealTick((t) => t + 1);
          } else if (request.page > 1 && added.length === 0) {
            pendingRevealEndRef.current = false;
          }
          setItems((previous) => {
            const map = new Map((request.page === 1 ? [] : previous).map((item) => [contentKey(item), item]));
            for (const item of added) map.set(contentKey(item), item);
            return [...map.values()];
          });
          setDone(finished);
          if (mode === "posts") {
            const addedKeys = new Set(added.map(contentKey));
            const mergedCandidates = [
              ...new Map(
                [...(request.page === 1 ? [] : candidates.current), ...pending]
                  .filter((c) => !addedKeys.has(contentKey(c)))
                  .map((c) => [contentKey(c), c]),
              ).values(),
            ];
            candidates.current = mergedCandidates;
            setRetryable((prev) => (request.page === 1 ? retryCount : prev + retryCount));
          } else {
            candidates.current = [];
            setRetryable(0);
          }
          seenPages.current = pages; nextPage.current = page + 1; fulfilled.current = request;
        }
      } catch (e) {
        if (current()) {
          pendingRevealEndRef.current = false;
          setErrorState({ ...formatTvDisplayError(e), request });
        }
      } finally {
        if (current()) setBusy(false);
      }
    })();
    return () => { disposed = true; seq.current++; };
  }, [request, route, source, activeChannel, selection, active]);

  useRemoteScope({
    id: "browse-subpage",
    priority: 10,
    onKey: (key) => { if (active && selection && key === "back") { setSelection(""); return true; } },
  });

  const retry = async () => {
    if (busy) return;
    if (activeChannel?.mode === "posts" && retryable && candidates.current.length) {
      const token = ++seq.current, key = route;
      setBusy(true); setErrorState(null);
      const current = () => token === seq.current && routeRef.current === key && activeRef.current;
      try {
        const result = await qualifyVisiblePosts(
          candidates.current,
          { source, isCurrent: current, allowed: (c) => !prefsRef.current.blockReason(c.tags) },
          true,
        );
        if (current()) {
          const resolvedKeys = new Set(result.items.map(contentKey));
          candidates.current = candidates.current.filter((c) => !resolvedKeys.has(contentKey(c)));
          setItems((prev) => [...new Map([...prev, ...result.items].map((c) => [contentKey(c), c])).values()]);
          setRetryable(result.retryable);
        }
      } catch (e) {
        if (current()) {
          pendingRevealEndRef.current = false;
          setErrorState({ ...formatTvDisplayError(e), request });
        }
      } finally {
        if (current()) setBusy(false);
      }
      return;
    }
    setRequest((r) => ({ ...r, retry: r.retry + 1 }));
  };

  useTvAutoRetryOnCookies({
    enabled: active && Boolean(activeChannel) && !busy && Boolean(errorState?.needsSiteAccess),
    activeSourceId: activeSource?.id ?? null,
    onRetry: () => {
      fulfilled.current = null;
      void retry();
    },
  });

  const isPostChannel = activeChannel?.mode === "posts";
  const coverAspect = useCoverAspect();
  const gridColumns = tvGridColumnsForAspect(coverAspect, isPostChannel);
  const visibleTagGroups = useMemo(
    () => tags
      .map((group) => ({ ...group, tags: group.tags.filter((tag) => !prefsRef.current.isTagBlocked(tag.name)) }))
      .filter((group) => group.tags.length > 0),
    [tags, preferences.revision],
  );
  const visibleItems = useMemo(
    () => items.filter((c) => !prefsRef.current.blockReason(c.tags)),
    [items, preferences.revision],
  );
  const { gridRef, start, end, gridStyle, onFocusCapture, revealEnd } = useGridWindow({
    total: visibleItems.length,
    columns: gridColumns,
    windowSize: BROWSE_WINDOW_SIZE,
    resetKey: route,
    active,
  });
  const revealEndRef = useRef(revealEnd);
  revealEndRef.current = revealEnd;
  const visibleLenRef = useRef(visibleItems.length);
  visibleLenRef.current = visibleItems.length;
  const pendingRevealEndRef = useRef(false);
  const [revealTick, setRevealTick] = useState(0);
  useEffect(() => {
    if (revealTick > 0) revealEndRef.current(visibleLenRef.current);
  }, [revealTick]);
  const windowedItems = visibleItems.length > BROWSE_WINDOW_SIZE ? visibleItems.slice(start, end) : visibleItems;

  return (
    <>
      <header className="tv-page-heading">
        <h1>{tr("tv.browse")}</h1>
      </header>
      <div className="tv-tabs-rail-wrap">
        <div className="tv-tabs-rail" data-tv-region="browse-channels">
          {channels.map((c) => (
            <button
              key={c.id}
              data-tv-focus={`channel-${c.id}`}
              aria-pressed={channel === c.id}
              onClick={() => { setChannel(c.id); setSelection(""); }}
            >
              {c.builtin ? tr(c.label) : c.label}
            </button>
          ))}
        </div>
      </div>
      {selection && (
        <button data-tv-focus="browse-up" onClick={() => setSelection("")}>
          {activeChannel?.mode === "tags" ? tr("tv.backToTags") : tr("tv.backToTopics")}
        </button>
      )}
      {(busy || error) && (
        <TvStatus
          busy={busy}
          error={error}
          needsSiteAccess={Boolean(errorState?.needsSiteAccess)}
          onRetry={() => void retry()}
        />
      )}
      {topics.length > 0 && (
        <div className="tv-grid" data-tv-region="topics" data-tv-columns="5">
          {topics.map((topic) => (
            <button
              className="tv-collection"
              data-tv-focus={`topic-${topic.slug}`}
              key={topic.slug}
              onClick={() => setSelection(topic.slug)}
            >
              <strong>{topic.title}</strong>
              {topic.video_count != null && <small>{tr("discover.titles", topic.video_count)}</small>}
            </button>
          ))}
        </div>
      )}
      {visibleTagGroups.map((group) => (
        <section key={group.name}>
          <h2>{group.name === HOT_TAGS_GROUP ? tr(HOT_TAGS_GROUP) : group.name}</h2>
          <div className="tv-tags" data-tv-region={`tags-${group.name}`} data-tv-columns="5">
            {group.tags.map((tag) => (
              <button data-tv-focus={`tag-${tag.id}`} key={tag.id} onClick={() => setSelection(tag.name)}>
                {tag.name}
              </button>
            ))}
          </div>
        </section>
      ))}
      {visibleItems.length > 0 && (
        <div
          ref={gridRef}
          className={`tv-grid ${isPostChannel ? "tv-grid-wide" : ""}`}
          data-tv-region="browse-grid"
          data-tv-columns={gridColumns}
          style={gridStyle}
          onFocusCapture={onFocusCapture}
        >
          {windowedItems.map((content, offset) => (
            <TvCard key={contentKey(content)} content={content} onOpen={onOpen} itemIndex={start + offset} preFiltered />
          ))}
        </div>
      )}
      {!busy && retryable > 0 && (
        <p role="status">
          {tr("tv.candidatesCouldNotBeVerifiedFor", retryable)}
          <button data-tv-focus="post-retry" onClick={() => void retry()}>
            {tr("tv.retryCheck")}
          </button>
        </p>
      )}
      {!busy && !done && !error && source && activeChannel && (
        <button
          data-tv-focus="browse-more"
          onClick={() => {
            pendingRevealEndRef.current = true;
            setRequest((r) => ({ route, page: nextPage.current, retry: r.retry }));
          }}
        >
          {tr("feed.loadMore")}
        </button>
      )}
      {!busy && !error && !visibleItems.length && !topics.length && !visibleTagGroups.length && (
        <p className="tv-status">
          {channels.length
            ? (done ? tr("tv.noContentToDisplayOnThis") : tr("tv.noContentOnThisPageYou"))
            : tr("tv.noBrowsableChannelsInTheCurrent")}
        </p>
      )}
    </>
  );
});
