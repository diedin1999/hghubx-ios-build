import { isPictureEnhanceSupported } from "../../shared/api/api";
import { Toggle } from "../../shared/ui/ui";
import { SegmentedControl, Button } from "../../shared/ui/ios/controls";
import { ISpark } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { ENHANCE_STRENGTHS, usePreferences, type EnhanceStrength } from "../../shared/model/store";

export function PictureEnhanceSetting({ className = "" }: { className?: string }) {
  const { enhanceMode, setEnhanceMode, enhanceStrength, setEnhanceStrength } = usePreferences();
  if (!isPictureEnhanceSupported()) return null;
  const on = enhanceMode === "detail";
  const labels: Record<EnhanceStrength, string> = {
    standard: tr("player.standard"),
    strong: tr("player.strong"),
    extreme: tr("player.extreme"),
  };

  return <div className={`ios-settings-row flex-wrap ${className}`}>
    <span className="ios-setting-icon"><ISpark size={16} /></span>
    <div className="flex-1 min-w-0 text-[14px] text-on">{tr("common.pictureEnhancement")}</div>
    <Toggle desktop on={on} onChange={(next) => setEnhanceMode(next ? "detail" : "off")} label={tr("common.pictureEnhancement")} />
    {on && <div className="basis-full w-full">
      <div className="mb-1.5 text-[12px] text-mut">{tr("player.enhancementStrength")}</div>
      <SegmentedControl className="w-full" aria-label={tr("player.enhancementStrength")} activeIndex={ENHANCE_STRENGTHS.indexOf(enhanceStrength)}>
        {ENHANCE_STRENGTHS.map((strength) => (
          <Button key={strength} type="button" aria-pressed={enhanceStrength === strength}
            onClick={() => setEnhanceStrength(strength)}>
            {labels[strength]}
          </Button>
        ))}
      </SegmentedControl>
    </div>}
  </div>;
}
