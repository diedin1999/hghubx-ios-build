import { Button, Form, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { fmt, isMobile } from "../../shared/api/api";
import type { Post, VideoCard } from "../../shared/api/types";
import { useSearchHistory } from "../../shared/model/store";
import { MediaCard, Masonry, VirtualMediaGrid } from "../../shared/ui/cards";
import { FilteredContent } from "../../shared/ui/FilteredContent";
import { Empty } from "../../shared/ui/ui";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { IBack, IClose, ISearch } from "../../shared/ui/icons";
import { useSearchResults } from "./useSearchResults";
import { SearchHistory } from "./SearchHistory";
import { useDialogFocusTrap } from "../../shared/ui/ios/dialogFocus";
import { useAutoLoadMore } from "../../shared/lib/useAutoLoadMore";
import { registerOverlayBack } from "../../shared/lib/back";
import { tr } from "../../shared/i18n";

const SEARCH_COUNT_SENTINEL = "\x1e__HG_COUNT__\x1e";
function renderSearchLoadedSummary(keyword: string, count: number, total: number | null, kindLabel: string) {
  const countText = `${count}${total !== null ? ` / ${total}` : ""}`;
  const template = tr("search.loadedSummary", keyword, SEARCH_COUNT_SENTINEL, kindLabel);
  const parts = template.split(SEARCH_COUNT_SENTINEL);
  if (parts.length !== 2) return tr("search.loadedSummary", keyword, countText, kindLabel);
  return <>{parts[0]}<span className="text-primary font-bold tabular-nums">{countText}</span>{parts[1]}</>;
}

function isEditableNode(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable) return true;
  return Boolean(el.closest('[contenteditable=""], [contenteditable="true"]'));
}

function hasActiveOverlay(exceptRoot?: HTMLElement | null): boolean {
  for (const el of document.querySelectorAll<HTMLElement>('[role="dialog"], [role="menu"]')) {
    if (exceptRoot && (el === exceptRoot || exceptRoot.contains(el))) continue;
    if (el.closest('[inert], [hidden], [aria-hidden="true"]')) continue;
    if (el.getAttribute("aria-hidden") === "true") continue;
    return true;
  }
  return false;
}

/**
 * Intercept `/` in capture phase on stack pages so pressing `/` opens in-place
 * search instead of bubbling to App.tsx and resetting the navigation stack.
 */
export function useInplaceSearchShortcut(
  enabled: boolean,
  onOpen: () => void,
  scopeRef: RefObject<HTMLElement | null>,
) {
  const openRef = useRef(onOpen);
  openRef.current = onOpen;

  useEffect(() => {
    if (!enabled) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing || e.repeat) return;
      const scope = scopeRef.current;
      if (!scope || scope.closest('[inert], [hidden], [aria-hidden="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (isEditableNode(target) || target?.closest?.('[role="dialog"], [role="menu"]') || hasActiveOverlay()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      openRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, scopeRef]);
}

const getInplacePostKey = (post: Post) => post.id;

/** 栏目内搜索保持自身范围；与全局搜索共用请求、缓存和失败恢复逻辑。 */
export function InplaceSearch({ kind, postLabel = tr("common.posts"), onOpenVideo, onOpenPost, onClose, wide }: {
  kind: "video" | "post";
  postLabel?: string;
  onOpenVideo?: (v: VideoCard, list: VideoCard[], keyword: string) => void;
  onOpenPost?: (p: Post) => void;
  onClose: () => void;
  wide?: boolean;
}) {
  const { searchHist, addSearch, removeSearch, clearSearchHist } = useSearchHistory();
  const onOpenPostRef = useRef(onOpenPost);
  onOpenPostRef.current = onOpenPost;
  const renderPostCard = useCallback((post: Post) => (
    <MediaCard title={post.title} cover={post.cover} coverFallbacks={post.cover_fallbacks} coverRole="post" subtitle={tr("common.views", fmt(post.hot))} onOpen={() => onOpenPostRef.current?.(post)} />
  ), []);
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const results = useSearchResults();
  const { result, request, loading, error } = results;
  useAutoLoadMore({
    scrollRef,
    sentinelRef,
    enabled: Boolean(submitted && result && result.keyword === submitted && result.page < result.pages && !loading && !error && !results.autoLoadPaused),
    watchKey: `${result?.page ?? 0}:${result?.pages ?? 0}:${result?.items.length ?? 0}`,
    onLoadMore: () => results.loadMore(),
    rootMargin: "300px",
  });
  const items = result?.kind === "video" ? result.items as VideoCard[] : [];
  const posts = result?.kind === "post" ? result.items as Post[] : [];
  const count = result?.items.length ?? 0;
  const label = kind === "post" ? postLabel : tr("common.video");
  useDialogFocusTrap(true, rootRef, onClose);
  const submit = (keyword: string) => {
    const trimmed = keyword.trim();
    if (!trimmed) return;
    setQ(trimmed); setSubmitted(trimmed);
    addSearch(trimmed);
    results.search(trimmed, kind);
  };

  useEffect(() => registerOverlayBack(() => {
    const root = rootRef.current;
    // Stack pages stay mounted under the next page. A hidden search must not consume
    // the hardware back event that belongs to the page currently on top.
    if (!root || root.closest("[inert]")) return false;
    closeRef.current();
    return true;
  }, () => {
    const root = rootRef.current;
    return !!root && !root.closest("[inert]");
  }), []);

  useEffect(() => {
    const onSlash = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing) return;
      const root = rootRef.current;
      if (!root || root.closest('[inert], [hidden], [aria-hidden="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (isEditableNode(target) || hasActiveOverlay(root)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      inputRef.current?.focus();
    };
    window.addEventListener("keydown", onSlash, true);
    return () => window.removeEventListener("keydown", onSlash, true);
  }, []);

  return (
    <div ref={rootRef} role="dialog" aria-modal="true" aria-label={tr("search.search", label)} tabIndex={-1}
      onKeyDown={event => event.stopPropagation()}
      className="ios-page ios-inplace-search absolute inset-0 z-50 bg-bg flex flex-col outline-none">
      <div className="ios-subpage-header shrink-0" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="ios-subpage-bar">
          <Button onClick={onClose} className="ios-nav-btn" aria-label={tr("search.exitSearch")}><IBack size={20} /></Button>
          <Form className="ios-search-form flex-1 min-w-0 flex items-center gap-2"
            onSubmit={(e) => { e.preventDefault(); submit(q); }}>
            <ISearch size={17} className="text-mut shrink-0" />
            <Input ref={inputRef} data-autofocus aria-label={tr("search.searchKeywords", label)} value={q}
              onChange={(e) => {
                const next = e.target.value;
                setQ(next);
                if (!next && submitted) { setSubmitted(""); results.clear(); }
              }}
              placeholder={tr("search.searchWithValue", label)}
              className={`flex-1 min-w-0 bg-transparent ${isMobile ? "text-[16px]" : "text-[16px] sm:text-[14px]"} text-on placeholder-dim outline-none`} />
            {(q || submitted) && <Button aria-label={tr("common.clearSearch")} type="button" onClick={() => { results.clear(); setQ(""); setSubmitted(""); inputRef.current?.focus(); }} className="ios-icon-button ios-search-clear"><IClose size={16} /></Button>}
          </Form>
        </div>
      </div>

      <div ref={scrollRef} className="flex-1 scroll-y pt-3.5 pb-8">
        {!submitted ? (
          searchHist.length > 0 ? (
            <div className="mt-1 a-rise">
              <SearchHistory items={searchHist} onPick={submit} onRemove={removeSearch} onClear={clearSearchHist} />
            </div>
          ) : null
        ) : <>
          <div role="status" aria-live="polite" className="text-[12px] text-mut mb-2.5">
            {loading && <span className="block">{request?.page === 1 ? tr("search.searchingWithValue", submitted) : tr("search.loadingMore")}</span>}
            {result && renderSearchLoadedSummary(result.keyword, count, result.total, label)}
          </div>
          {error && <div role="alert" className="flex flex-wrap items-center gap-2 mb-3 text-[13px] text-danger">
            <span>{tr("search.failedSummary", submitted, request?.page && request.page > 1 ? tr("account.failedToLoadMore") : tr("search.searchFailed"), error)}</span>
            <Button onClick={results.retry} disabled={loading} className="px-3 text-primary">{tr("common.retry")}</Button>
          </div>}
          <section aria-label={tr("search.sectionSearchResults")} aria-busy={loading}>
            {result && count > 0 ? <>
              {kind === "post" ? (
                <FilteredContent items={posts} scopeKey={JSON.stringify([submitted, kind, result.keyword, result.kind])}>{visible => (
                  <VirtualMediaGrid
                    items={visible}
                    wide={wide}
                    scopeKey={JSON.stringify([submitted, kind, result.keyword, result.kind])}
                    getKey={getInplacePostKey}
                    renderItem={renderPostCard}
                  />
                )}</FilteredContent>
              ) : <Masonry videos={items} scopeKey={JSON.stringify([submitted, kind, result.keyword, result.kind])} wide={wide} onOpen={(v, visible) => onOpenVideo?.(v, visible, result.keyword)} />}
            </> : loading ? <div className="flex justify-center py-12"><Loader label={tr("search.searching")} className="w-8 h-8 spinner" /></div>
              : !error && <Empty icon={<ISearch size={26} />}
                title={result && result.page < result.pages ? tr("search.noMatchingItemsInLoadedPages") : tr("search.noMatchingContentFound")}
                sub={result && result.page < result.pages ? tr("search.loadMoreToCheckLaterSearch") : tr("search.tryAnotherKeyword")}
                action={result && result.page < result.pages ? tr("common.loadMore") : tr("common.clearSearch")}
                onAction={() => {
                  if (result && result.page < result.pages) results.loadMore(true);
                  else { results.clear(); setQ(""); setSubmitted(""); inputRef.current?.focus(); }
                }} />}
            <div ref={sentinelRef} className="h-6" aria-hidden="true" />
            {result && <div className="flex justify-center py-4">
              {loading && count > 0 ? <Loader label={tr("search.updatingSearchResults")} className="w-6 h-6 spinner" />
                : !loading && !error && result.keyword === submitted && (result.page < result.pages
                  ? (results.autoLoadPaused && <Button variant="secondary" onClick={() => results.loadMore(true)} className="text-[13px]">{tr("common.loadMore")}</Button>)
                  : count > 0 && <span className="text-[12px] text-dim">{tr("category.youveReachedTheEnd")}</span>)}
            </div>}
          </section>
        </>}
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="page" active={Boolean(submitted) && count > 0} />
    </div>
  );
}
