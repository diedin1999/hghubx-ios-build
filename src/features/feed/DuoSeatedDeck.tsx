import { Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject, type MutableRefObject } from "react";
import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { fmtTime } from "../../shared/api/api";
import { PlaybackProgress, PlaybackTime, type PlaybackClock, type VideoHandle } from "../playback";
import { nextQuickRate } from "../playback/playbackRates";
import { IBoltF, IMore, IPauseF, IPlayF, IVol, IVolMute } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { DuoSeatedDeckContext } from "./fsIdle";
import { ScrubOrFallbackTime, type ScrubPreviewStore } from "./scrubPreviewStore";

export { DuoSeatedDeckContext };
export type SeatedTab = "detail" | "episodes" | "comments" | "article";

type Props = {
  active?: boolean;
  topStageHeight: string;
  hingeGap: number;
  videoRef: RefObject<VideoHandle | null>;
  barRef: MutableRefObject<HTMLDivElement | null>;
  playbackClock: PlaybackClock;
  paused: boolean;
  duration: number;
  effRate: number;
  setRate: (r: number) => void;
  onUnlockSpeed: () => void;
  muted: boolean;
  setMuted: (v: boolean) => void;
  onOpenMore?: () => void;
  scrubPreview?: ScrubPreviewStore;
  activePct?: number | null;
  scrubbing: boolean;
  onBarDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarUp: (e: ReactPointerEvent<HTMLDivElement>, cancelled?: boolean) => void;
  canEpisodes: boolean;
  canComments: boolean;
  canArticle?: boolean;
  hasMedia?: boolean;
  requestedTab?: SeatedTab | null;
  onRequestConsumed?: () => void;
  onTabChange?: (tab: SeatedTab) => void;
  renderDetail: () => ReactNode;
  renderEpisodes: () => ReactNode;
  renderComments: () => ReactNode;
  renderArticle?: () => ReactNode;
};

function DeckFallback() {
  return <div className="flex-1 grid place-items-center py-6"><Loader className="w-6 h-6 spinner" /></div>;
}

/**
 * Lower-half cinema control & panel deck for iPhone Duo Seated / Laptop half-folded pose
 * (`vertical-viewport-segments: 2`). Video stays cleanly in the upper half above the fold.
 */
export function DuoSeatedDeck({
  active = true,
  topStageHeight, hingeGap,
  videoRef, barRef, playbackClock, paused, duration, effRate, setRate, onUnlockSpeed,
  muted, setMuted, onOpenMore, scrubPreview, activePct = null, scrubbing, onBarDown, onBarMove, onBarUp,
  canEpisodes, canComments, canArticle = false, hasMedia = true,
  requestedTab = null, onRequestConsumed, onTabChange,
  renderDetail, renderEpisodes, renderComments, renderArticle,
}: Props) {
  const setSeatedMounted = useContext(DuoSeatedDeckContext);
  useLayoutEffect(() => {
    setSeatedMounted?.(true);
    return () => setSeatedMounted?.(false);
  }, [setSeatedMounted]);

  const availableTabs: readonly (readonly [SeatedTab, string])[] = [
    ...(canArticle ? ([["article", tr("feed.articleDetails")]] as const) : []),
    ["detail", tr("feed.details")],
    ...(canEpisodes ? ([["episodes", tr("common.episodes")]] as const) : []),
    ...(canComments ? ([["comments", tr("common.comments")]] as const) : []),
  ];
  const defaultTab: SeatedTab = canArticle ? "article" : canEpisodes ? "episodes" : "detail";
  const [tab, setTab] = useState<SeatedTab>(defaultTab);
  const activeTab: SeatedTab = availableTabs.some(([k]) => k === tab) ? tab : defaultTab;
  const onRequestConsumedRef = useRef(onRequestConsumed);
  onRequestConsumedRef.current = onRequestConsumed;
  const hasRequestedTab = !!requestedTab && (
    requestedTab === "detail"
    || (requestedTab === "article" && canArticle)
    || (requestedTab === "episodes" && canEpisodes)
    || (requestedTab === "comments" && canComments)
  );
  useEffect(() => {
    if (!requestedTab) return;
    if (hasRequestedTab) setTab(requestedTab);
    onRequestConsumedRef.current?.();
  }, [requestedTab, hasRequestedTab]);
  useEffect(() => {
    onTabChange?.(activeTab);
  }, [activeTab, onTabChange]);

  const seekBy = (delta: number) => {
    const el = videoRef.current?.el();
    if (!el || !Number.isFinite(el.currentTime)) return;
    const max = duration > 0 ? duration : el.duration || 0;
    const next = Math.max(0, max > 0 ? Math.min(max, el.currentTime + delta) : el.currentTime + delta);
    videoRef.current?.seek(next, "seated_jump");
    playbackClock.publish(next);
  };

  return (
    <div className="duo-seated-deck" data-duo-seated-deck="true"
      style={{ height: `calc(100% - ${topStageHeight} - ${hingeGap}px)` }}>
      {(hasMedia || availableTabs.length > 1 || !!onOpenMore) && (
        <div className="shrink-0 space-y-1.5">
          {hasMedia && (
            <div className="flex items-center gap-2.5 text-[12px] text-white/75 tabular-nums">
              {scrubPreview
                ? <ScrubOrFallbackTime previewStore={scrubPreview} duration={duration} fallback={<PlaybackTime clock={playbackClock} duration={duration} active={active} />} />
                : (activePct !== null ? <span>{fmtTime(activePct * (duration || 0))}</span> : <PlaybackTime clock={playbackClock} duration={duration} active={active} />)}
              <div ref={barRef} data-seek-bar data-scrubbing={scrubbing || undefined}
                className="relative flex-1 h-8 cursor-pointer"
                style={{ touchAction: "none" }}
                onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={(e) => onBarUp(e, false)} onPointerCancel={(e) => onBarUp(e, true)} onLostPointerCapture={(e) => onBarUp(e, true)}>
                <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-1.5 rounded-full bg-white/20 overflow-hidden">
                  <PlaybackProgress clock={playbackClock} duration={duration} preview={activePct} previewStore={scrubPreview} active={active} className="h-full rounded-full" style={{ background: "var(--dyn-video-accent, #fff)" }} />
                </div>
                <PlaybackProgress clock={playbackClock} duration={duration} preview={activePct} previewStore={scrubPreview} active={active} position
                  className="absolute top-1/2 w-3.5 h-3.5 rounded-full shadow pointer-events-none"
                  style={{ background: "var(--dyn-video-accent, #fff)", transform: "translate(-50%, -50%)" }} />
              </div>
              <span>{fmtTime(duration)}</span>
            </div>
          )}

          <div className="duo-seated-transport">
            {hasMedia && (
              <div className="duo-seated-actions scroll-x flex items-center gap-1.5 flex-nowrap min-w-0">
                <Button type="button" aria-label={paused ? tr("settings.group.playback") : tr("common.pause")} onClick={() => videoRef.current?.toggle()}
                  className="duo-seated-btn pressable">
                  {paused ? <IPlayF size={15} /> : <IPauseF size={15} />}
                </Button>
                <Button type="button" aria-label={tr("feed.rewind10Seconds")} onClick={() => seekBy(-10)} className="duo-seated-btn pressable">-10s</Button>
                <Button type="button" aria-label={tr("feed.forward10Seconds")} onClick={() => seekBy(10)} className="duo-seated-btn pressable">+10s</Button>
                <Button type="button" aria-label={tr("feed.switchSpeedCurrentX", effRate)}
                  onClick={() => {
                    onUnlockSpeed();
                    const next = nextQuickRate(effRate);
                    setRate(next);
                    videoRef.current?.rate(next);
                  }}
                  className={`duo-seated-btn pressable ${effRate !== 1 ? "is-active" : ""}`}>
                  <IBoltF size={12} />{effRate}x
                </Button>
                <Button type="button" aria-label={muted ? tr("feed.unmute") : tr("common.mute")} aria-pressed={muted}
                  onClick={() => setMuted(!muted)} className="duo-seated-btn pressable">
                  {muted ? <IVolMute size={15} /> : <IVol size={15} />}
                </Button>
                {onOpenMore && (
                  <Button type="button" aria-label={tr("feed.morePlaybackSettings")}
                    onClick={onOpenMore} className="duo-seated-btn pressable">
                    <IMore size={16} />
                  </Button>
                )}
              </div>
            )}
            {availableTabs.length > 1 && (
              <SegmentedControl className={hasMedia ? "min-w-[164px]" : onOpenMore ? "flex-1 min-w-0" : "w-full"} aria-label={tr("feed.episodesPanel")}
                activeIndex={Math.max(0, availableTabs.findIndex(([k]) => k === activeTab))}>
                {availableTabs.map(([k, label]) => (
                  <Button key={k} type="button" aria-pressed={activeTab === k} onClick={() => setTab(k)}>{label}</Button>
                ))}
              </SegmentedControl>
            )}
            {!hasMedia && onOpenMore && (
              <Button type="button" aria-label={tr("feed.morePlaybackSettings")}
                onClick={onOpenMore} className={`duo-seated-btn pressable shrink-0${availableTabs.length <= 1 ? " ml-auto" : ""}`}>
                <IMore size={16} />
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-hidden rounded-[16px] bg-white/[.04] border border-white/10">
        <Suspense fallback={<DeckFallback />}>
          {activeTab === "article" && canArticle && renderArticle ? renderArticle()
            : activeTab === "episodes" && canEpisodes ? renderEpisodes()
            : activeTab === "comments" && canComments ? renderComments()
            : renderDetail()}
        </Suspense>
      </div>
    </div>
  );
}
