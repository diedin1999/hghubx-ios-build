import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../shared/api/api";
import { N_, tr } from "../shared/i18n";
import { useContentPreferences } from "../shared/model/contentPreferences";
import type { Detail } from "../shared/api/types";
import type { TvContent, TvProgress } from "./model";
import { useTvDisplay } from "./display";
import { useTvActions, useTvSource } from "./TvProvider";
import { focusElement, useRemoteScope } from "./remote";
import { TvCoverImg, TvModal, useTvLanCookieSync } from "./ui";
import { detailContent, postParts, videoParts, type TvPart } from "./player/content";
import { hasPlaybackCapability, isDemoOfflineSource } from "../shared/lib/demoSource";
import { formatTvDisplayError, useTvAutoRetryOnCookies, type TvDisplayError } from "./siteAccessError";
import TvHandoffModal from "./TvHandoffModal";
import "./player/player.css";

type Props = {
  content: TvContent;
  sourceKey: string;
  progress?: TvProgress;
  favorite: boolean;
  onFavorite: (content: TvContent) => void | Promise<void>;
  onPlay: (content: TvContent, part: string, resumeSeconds?: number) => void;
  onBack: () => void;
  onMetadata?: (content: TvContent) => void;
};

type Loaded = { request: string; content: TvContent; parts: TvPart[] };

export default function DetailPage({ content, sourceKey, progress, favorite, onFavorite, onPlay, onBack, onMetadata }: Props) {
  const { activeSource } = useTvSource();
  const { notifySyncNotice } = useTvActions();
  const openLanCookieSync = useTvLanCookieSync();
  const display = useTvDisplay();
  const preferences = useContentPreferences();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setErrorState] = useState<(TvDisplayError & { request: string; transport: number; favorite?: boolean }) | null>(null);
  const allowPosts = !activeSource || activeSource.capabilities.posts;
  const allowEpisodes = !activeSource || activeSource.capabilities.detail.episodes;
  const allowPlayback = !activeSource || hasPlaybackCapability(activeSource.capabilities);
  const [retry, setRetry] = useState(0);
  const [more, setMore] = useState(false);
  const [synopsis, setSynopsis] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [descOverflows, setDescOverflows] = useState(false);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [favoritePending, setFavoritePending] = useState(false);
  const [demoNotice, setDemoNotice] = useState("");
  const transportEpoch = useRef(0);
  const playBtnRef = useRef<HTMLButtonElement>(null);
  const descRef = useRef<HTMLParagraphElement>(null);
  const autoFocusedRef = useRef("");
  const key = `${content.kind}:${content.id}`;
  const sourceReady = !!sourceKey.split("@")[0];
  const request = `${sourceKey}:${key}:${preferences.revision}:${retry}`;
  const errorState = loadError?.request === request && loadError.transport === transportEpoch.current ? loadError : null;
  const error = errorState?.message ?? "";
  const latest = useRef({ request, onMetadata }); latest.current = { request, onMetadata };
  const displayed = sourceReady && loaded?.request === request ? loaded : null;
  const item = displayed?.content ?? { ...content, title: tr("tv.loadingFromCurrentSource"), cover: "", description: undefined, score: undefined };
  const blocked = preferences.blockReason(item.tags);

  useEffect(() => {
    const changed = () => { transportEpoch.current++; setLoaded(null); setMore(false); setSynopsis(false); };
    window.addEventListener("hg:line-changed", changed);
    window.addEventListener("hg:proxy-changed", changed);
    window.addEventListener("hg:source-changed", changed);
    return () => {
      window.removeEventListener("hg:line-changed", changed);
      window.removeEventListener("hg:proxy-changed", changed);
      window.removeEventListener("hg:source-changed", changed);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const transport = transportEpoch.current;
    setErrorState(null);
    const current = () => alive && latest.current.request === request && transport === transportEpoch.current;
    if (!sourceReady || preferences.blockReason(content.tags)) return;
    if (content.kind === "post" && !allowPosts) {
      setErrorState({ message: tr("tv.currentSourceDoesNotSupportPosts"), needsSiteAccess: false, request, transport });
      return;
    }
    void (async () => {
      const value = content.kind === "video" ? await api.video(content.id) : await api.post(content.id);
      if (!current()) return;
      if (value.id !== content.id) throw new Error(tr("tv.detailsChangedPleaseRetry"));
      const resolved = detailContent(content, value);
      latest.current.onMetadata?.(resolved);
      if (preferences.blockReason(resolved.tags)) {
        setLoaded({ request, content: resolved, parts: [] }); return;
      }
      if (content.kind === "video") {
        setLoaded({ request, content: resolved, parts: videoParts(value as Detail) });
      } else {
        // Resolve segment identities only. The URLs stay in this request and are never saved.
        const playback = await api.postPlayback(content.id);
        if (!current() || preferences.blockReason(resolved.tags)) return;
        const parts = postParts(playback.videos);
        if (!parts.length) throw new Error(tr("tv.noPlayableVideoSegmentsConfirmedPlease"));
        setLoaded({ request, content: resolved, parts });
      }
    })().catch(cause => { if (current()) setErrorState({ ...formatTvDisplayError(cause, N_("tv.failedToLoadDetailsPleaseRetry")), request, transport }); });
    return () => { alive = false; };
  }, [request, allowPosts]);

  useTvAutoRetryOnCookies({
    enabled: Boolean(errorState?.needsSiteAccess && !errorState.favorite) && !blocked && !synopsis && !handoffOpen,
    activeSourceId: activeSource?.id ?? null,
    isCurrent: () => errorState?.transport === transportEpoch.current,
    onRetry: () => setRetry(value => value + 1),
  });

  useEffect(() => {
    if (!errorState?.needsSiteAccess || !openLanCookieSync || blocked) return;
    const frame = window.requestAnimationFrame(() => {
      focusElement(document.querySelector<HTMLButtonElement>(`[data-tv-focus="detail:${key}:sync-cookies"]`));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [errorState?.needsSiteAccess, openLanCookieSync, blocked, key]);

  useLayoutEffect(() => {
    const el = descRef.current;
    if (!el || !item.description || blocked) { setDescOverflows(false); return; }
    const measure = () => {
      setDescOverflows(el.scrollHeight > el.clientHeight + 2);
    };
    measure();
    const frame = window.requestAnimationFrame(measure);
    window.addEventListener("resize", measure);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", measure);
    };
  }, [item.description, displayed, blocked, display.horizontal, display.top, display.bottom]);

  useEffect(() => { setMore(false); setSynopsis(false); setHandoffOpen(false); setSelectedTags([]); setDemoNotice(""); }, [key, sourceKey, preferences.revision]);
  useRemoteScope({
    id: `detail:${key}`,
    priority: 20,
    onKey: remote => {
      if (remote === "back") { onBack(); return true; }
      return false;
    },
  });

  const parts = displayed?.parts ?? [];
  const matchedIndex = progress?.key === key ? parts.findIndex(part => part.id === progress.part) : -1;
  const matchedPart = matchedIndex >= 0 ? parts[matchedIndex] : undefined;
  const resumable = !!matchedPart;
  const finishedCurrent = resumable && !!matchedPart?.duration && matchedPart.duration > 0
    && progress!.seconds >= Math.max(1, matchedPart.duration - 3);
  const nextPart = finishedCurrent ? parts[matchedIndex + 1] : undefined;
  const resumeSeconds = resumable && !finishedCurrent && progress!.seconds > 0 ? progress!.seconds : 0;
  const firstPart = nextPart ? nextPart.id : resumable ? progress!.part : parts[0]?.id;

  useEffect(() => {
    if (!displayed || !firstPart || !allowPlayback || blocked) return;
    if (autoFocusedRef.current === request) return;
    autoFocusedRef.current = request;
    const active = document.activeElement as HTMLElement | null;
    const activeId = active?.getAttribute("data-tv-focus");
    if (!active || active === document.body || activeId === `detail:${key}:back`) {
      focusElement(playBtnRef.current);
    }
  }, [displayed, firstPart, allowPlayback, blocked, request, key]);

  const toggleFavorite = async () => {
    if ((!displayed && !(blocked && favorite)) || favoritePending) return;
    const transport = transportEpoch.current;
    setFavoritePending(true);
    try { await onFavorite(displayed?.content ?? content); }
    catch (cause) {
      if (latest.current.request === request && transportEpoch.current === transport) {
        setErrorState({ ...formatTvDisplayError(cause, N_("tv.failedToSaveFavoritePleaseRetry")), request, transport, favorite: true });
      }
    }
    finally { setFavoritePending(false); }
  };

  const partsSummary = parts.length
    ? (content.kind === "post" ? tr("tv.segments", parts.length) : tr("tv.eps", parts.length))
    : displayed ? tr("tv.noPlayableEpisodes") : tr("tv.loadingDetails2");

  return (
    <section className="tv-detail" aria-label={tr("tv.details")}>
      <div data-tv-region="detail-back">
        <button className="tv-detail-back" data-tv-focus={`detail:${key}:back`} onClick={onBack}>
          <svg
            className="tv-detail-back-icon"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M15 18l-6-6 6-6" />
          </svg>
          <span>{tr("tv.backToList")}</span>
        </button>
      </div>
      {blocked ? (
        <div className="tv-detail-message">
          <h1>{tr("account.contentBlocked")}</h1>
          <p role="status">{blocked}</p>
          <p>{tr("tv.youCanAdjustTagPreferencesIn")}</p>
          {favorite && (
            <div className="tv-detail-actions" data-tv-region="detail-blocked-actions">
              <button
                data-tv-focus={`detail:${key}:blocked-unfavorite`}
                disabled={favoritePending}
                onClick={() => void toggleFavorite()}
              >
                {tr("account.unfavorite")}
              </button>
            </div>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
      ) : (
        <>
          <div className="tv-detail-hero">
            <div className={`tv-detail-cover ${content.kind === "post" ? "tv-detail-cover-wide" : ""}`}>
              {displayed && item.cover ? (
                <TvCoverImg
                  src={item.cover}
                  fallbacks={item.coverFallbacks}
                  alt={tr("tv.cover", item.title)}
                  adaptive={content.kind !== "post"}
                  fallback={<span>{tr("tv.noCover")}</span>}
                />
              ) : (
                <span>{tr("tv.noCover")}</span>
              )}
            </div>
            <div className="tv-detail-copy">
              <h1>{item.title}</h1>
              <p className="tv-detail-meta">
                {item.score ? tr("tv.pts", item.score.toFixed(1), partsSummary) : partsSummary}
              </p>
              {item.description && (
                <p ref={descRef} className="tv-detail-description">{item.description}</p>
              )}
              <div className="tv-detail-tags" aria-label={tr("common.tags")}>
                {displayed?.content.tags.map(tag => <span key={tag}>{tag}</span>)}
              </div>
              <div className="tv-detail-actions" data-tv-region="detail-actions">
                <button
                  ref={playBtnRef}
                  data-tv-initial=""
                  data-tv-focus={`detail:${key}:play`}
                  className="tv-primary"
                  disabled={!firstPart || !allowPlayback}
                  onClick={() => firstPart && allowPlayback && onPlay(item, firstPart, resumeSeconds)}
                >
                  {!allowPlayback
                    ? tr("feed.playbackUnavailable2")
                    : resumeSeconds > 0 || nextPart
                      ? tr("feed.continueWatching")
                      : resumable && progress!.seconds > 0
                        ? tr("tv.playAgain")
                        : tr("common.play")}
                </button>
                <button
                  data-tv-focus={`detail:${key}:favorite`}
                  aria-pressed={favorite}
                  disabled={!displayed || favoritePending}
                  onClick={() => void toggleFavorite()}
                >
                  {favorite ? tr("account.unfavorite") : tr("common.favorite")}
                </button>
                {displayed && item.description && descOverflows && (
                  <button data-tv-focus={`detail:${key}:synopsis`} onClick={() => setSynopsis(true)}>
                    {tr("tv.fullIntro")}
                  </button>
                )}
                <button
                  data-tv-focus={`detail:${key}:more`}
                  disabled={!displayed || !item.tags.length}
                  onClick={() => { setSelectedTags([]); setMore(true); }}
                >
                  {tr("common.blockedTags")}
                </button>
                {activeSource && !isDemoOfflineSource(activeSource) && (
                  <button
                    data-tv-focus={`detail:${key}:handoff`}
                    disabled={!displayed}
                    onClick={() => setHandoffOpen(true)}
                  >
                    {tr("lan.handoffTitle")}
                  </button>
                )}
              </div>
              {!allowPlayback && displayed && demoNotice && (
                <p className="tv-detail-demo-note" role="status">{demoNotice}</p>
              )}
            </div>
          </div>
          {error ? (
            <div className="tv-detail-message" role="alert">
              <p>{error}</p>
              <div className="tv-detail-actions" data-tv-region="detail-retry">
                {errorState?.needsSiteAccess && openLanCookieSync && (
                  <button
                    type="button"
                    className="tv-primary"
                    data-tv-focus={`detail:${key}:sync-cookies`}
                    onClick={openLanCookieSync}
                  >
                    {tr("tv.syncCookiesFromPhoneOrPc")}
                  </button>
                )}
                <button type="button" data-tv-focus={`detail:${key}:retry`} onClick={() => setRetry(value => value + 1)}>
                  {tr("common.retry")}
                </button>
              </div>
            </div>
          ) : !displayed ? (
            <p role="status">{tr("tv.loadingDetails")}</p>
          ) : null}
          {!!parts.length && (content.kind === "post" || allowEpisodes) && (
            <div className="tv-detail-episodes">
              <h2>{content.kind === "post" ? tr("posts.videoParts") : tr("tv.episodes")}</h2>
              <div className="tv-detail-episode-grid" data-tv-region="detail-episodes" data-tv-columns="5">
                {parts.map(part => {
                  const partResume = progress?.key === key && progress.part === part.id
                    && !(part.duration && part.duration > 0 && progress.seconds >= Math.max(1, part.duration - 3))
                    ? progress.seconds
                    : 0;
                  return (
                    <button
                      key={part.id}
                      data-tv-focus={`detail:${key}:part:${part.id}`}
                      title={part.label}
                      aria-disabled={!allowPlayback || undefined}
                      className={!allowPlayback ? "tv-episode-disabled" : undefined}
                      onClick={() => {
                        if (!allowPlayback) { setDemoNotice(tr("feed.playbackUnavailable2")); return; }
                        onPlay(item, part.id, partResume);
                      }}
                    >
                      <span>{part.label}</span>
                      {resumable && progress!.part === part.id ? <small>{tr("tv.lastWatched")}</small> : null}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
      {synopsis && !blocked && item.description && (
        <TvModal id={`detail-synopsis:${key}`} title={tr("tv.fullIntro")} onClose={() => setSynopsis(false)}>
          <div data-tv-focus="detail-synopsis-text" data-tv-scroll tabIndex={0} className="tv-agreement-review tv-detail-synopsis">
            {item.description}
          </div>
        </TvModal>
      )}
      {more && !blocked && (
        <TvModal id={`detail-tags:${key}`} title={tr("common.blockedTags")} onClose={() => setMore(false)}>
          <p>{tr("tv.selectTagsFromThisTitleTo")}</p>
          <div data-tv-region="detail-tag-options" data-tv-columns="3" className="tv-detail-tag-grid">
            {item.tags.map(tag => (
              <button
                key={tag}
                data-tv-focus={`block:${tag}`}
                aria-pressed={selectedTags.includes(tag)}
                onClick={() => setSelectedTags(previous => previous.includes(tag) ? previous.filter(value => value !== tag) : [...previous, tag])}
              >
                {selectedTags.includes(tag) ? tr("tv.selected", tag) : tag}
              </button>
            ))}
          </div>
          <div data-tv-region="detail-tag-confirm">
            <button
              data-tv-focus="block-confirm"
              disabled={!selectedTags.length}
              onClick={() => { preferences.blockTags(selectedTags); setMore(false); }}
            >
              {tr("shared.blockSelectedTags")}
            </button>
            <button data-tv-focus="block-cancel" onClick={() => setMore(false)}>
              {tr("common.cancel")}
            </button>
          </div>
        </TvModal>
      )}
      {handoffOpen && !blocked && activeSource && !isDemoOfflineSource(activeSource) && (
        <TvHandoffModal
          payload={{
            sourceId: activeSource.id,
            kind: content.kind,
            id: content.id,
            title: item.title,
            ep: content.kind === "video" ? Math.max(1, Number(firstPart) || 1) : null,
            positionSecs: resumeSeconds > 0 ? Math.floor(resumeSeconds) : null,
          }}
          onClose={() => setHandoffOpen(false)}
          onSent={(peerName, sourceInstalled) => {
            const msg = sourceInstalled
              ? tr("lan.handoffSent", peerName)
              : `${tr("lan.handoffSent", peerName)} · ${tr("lan.handoffSourceMissing")}`;
            notifySyncNotice(msg);
          }}
        />
      )}
    </section>
  );
}
