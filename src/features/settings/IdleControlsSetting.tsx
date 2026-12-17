import { useId, type CSSProperties } from "react";
import { isMobile } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { usePreferences } from "../../shared/model/store";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { ICompress } from "../../shared/ui/icons";

const DELAYS = [0, 3, 5, 10] as const;

export default function IdleControlsSetting() {
  const id = useId();
  const { fsIdleSecs, setFsIdleSecs, idleControlsTransparency, setIdleControlsTransparency } = usePreferences();
  return <div className="ios-settings-row flex-wrap">
    <span className="ios-setting-icon" aria-hidden="true"><ICompress size={16} /></span>
    <div className="flex-1 text-[14px] text-on">{tr("settings.autoHideIdlePlaybackControls")}</div>
    <SegmentedControl className={isMobile ? "w-full" : "is-compact"} aria-label={tr("settings.autoHideIdlePlaybackControls")}
      activeIndex={DELAYS.findIndex(secs => secs === fsIdleSecs)}>
      {DELAYS.map(secs => <Button key={secs} type="button" aria-pressed={fsIdleSecs === secs}
        onClick={() => setFsIdleSecs(secs)}>{secs === 0 ? tr("common.off") : tr("settings.s", secs)}</Button>)}
    </SegmentedControl>
    {fsIdleSecs > 0 && <div className="ios-settings-slider">
      <div className="ios-settings-slider-heading">
        <label htmlFor={id}>{tr("settings.fadeTransparency")}</label>
        <span aria-hidden="true">{idleControlsTransparency}%</span>
      </div>
      <Input id={id} type="range" min={10} max={90} step={1} value={idleControlsTransparency}
        aria-valuetext={`${idleControlsTransparency}%`}
        onChange={event => setIdleControlsTransparency(event.currentTarget.valueAsNumber)}
        className="ios-settings-range"
        style={{ "--settings-range-fill": `${(idleControlsTransparency - 10) * 100 / 80}%` } as CSSProperties} />
    </div>}
  </div>;
}
