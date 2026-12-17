import type { CSSProperties } from "react";
import { Button } from "../../shared/ui/ios/controls";
import { GuideFrame } from "../../shared/ui/ios/overlays";
import { IChevR, IPauseF } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { SIDE_ZONE_FRACTION, TAP_JUMP_SECS } from "./mobileHold";
import "../../styles/mobile-hold-guide.css";

export default function MobileHoldGuide({ open, onClose, bottomInset }: {
  open: boolean; onClose: () => void; bottomInset: number;
}) {
  const title = tr("feed.playbackGestures");
  return <GuideFrame open={open} onClose={onClose} label={title}>
    <div className="mobile-hold-guide" data-mobile-hold-guide
      style={{
        "--gesture-guide-side": `${SIDE_ZONE_FRACTION * 100}%`,
        "--hold-guide-bottom": `${Math.max(0, bottomInset)}px`,
      } as CSSProperties}
      onContextMenu={event => event.preventDefault()}>
      <h2>{title}</h2>
      <div className="mobile-hold-guide-regions">
        <div className="mobile-hold-guide-zone">
          <IChevR size={24} className="rotate-180" aria-hidden="true" />
          <strong>{tr("feed.doubleTapToGoBackSeconds", TAP_JUMP_SECS)}</strong>
        </div>
        <div className="mobile-hold-guide-zone">
          <IPauseF size={23} aria-hidden="true" />
          <strong>{tr("feed.doubleTapToPauseOrPlay")}</strong>
        </div>
        <div className="mobile-hold-guide-zone">
          <IChevR size={24} aria-hidden="true" />
          <strong>{tr("feed.doubleTapToSkipSeconds", TAP_JUMP_SECS)}</strong>
        </div>
        <p className="mobile-hold-guide-speed">
          {tr("feed.holdToSpeedUpSlideSideways")}
        </p>
      </div>
      <div className="mobile-hold-guide-footer">
        <Button className="mobile-hold-guide-done" onClick={onClose} data-autofocus>{tr("feed.gotIt")}</Button>
      </div>
    </div>
  </GuideFrame>;
}
