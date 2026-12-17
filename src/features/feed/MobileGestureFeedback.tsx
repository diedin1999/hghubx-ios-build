import { tr } from "../../shared/i18n";
import { IChevronUp, IChevR, ILockF } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import type { MobileGestureCue } from "./mobileHold";

export default function MobileGestureFeedback({ cue, lockedRate, onUnlock }: {
  cue: MobileGestureCue | null;
  lockedRate: number;
  onUnlock: () => void;
}) {
  const jumpLabel = cue?.kind === "jump" && (cue.seconds > 0
    ? (cue.zone === "left" ? tr("feed.backSeconds", cue.seconds) : tr("feed.forwardSeconds", cue.seconds))
    : (cue.zone === "left" ? tr("feed.atTheStart") : tr("feed.atTheEnd")));
  return <>
    {cue?.kind === "jump" && <div className="mobile-gesture-cue" data-side={cue.zone} role="status">
      <IChevR size={16} className={cue.zone === "left" ? "rotate-180" : ""} />
      <span>{jumpLabel}</span>
    </div>}
    {(cue?.kind === "fast" || lockedRate > 0) && <div className="mobile-speed-hud">
      {cue?.kind === "fast" ? (
        <div data-speed-lock-target data-armed={cue.armed} className="mobile-speed-pill" role="status"
          aria-label={`${tr("feed.temporaryXSpeed", cue.rate)} · ${cue.armed ? tr("feed.releaseToLock") : tr("feed.slideUpToLock")}`}>
          {!cue.armed && <IChevR size={14} className={`rotate-180 ${!cue.canDecrease ? "opacity-30" : ""}`} />}
          <span className="mobile-speed-pick">{cue.rate}×</span>
          {!cue.armed && <IChevR size={14} className={!cue.canIncrease ? "opacity-30" : ""} />}
          <span className="mobile-speed-lock-caption">
            {cue.armed ? <ILockF size={14} /> : <IChevronUp size={14} />}
            {cue.armed ? tr("feed.releaseToLock") : tr("feed.slideUpToLock")}
          </span>
        </div>
      ) : (
        <Button data-speed-lock-active className="mobile-speed-pill mobile-speed-lock-active mobile-idle-chrome"
          aria-label={tr("feed.unlockPlaybackSpeed")} onClick={onUnlock}>
          <ILockF size={15} /><span className="mobile-speed-pick">{lockedRate}×</span>
        </Button>
      )}
    </div>}
  </>;
}
