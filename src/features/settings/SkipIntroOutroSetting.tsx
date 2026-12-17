import { useEffect, useState } from "react";
import { isMobile } from "../../shared/api/api";
import { IClock } from "../../shared/ui/icons";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { usePreferences } from "../../shared/model/store";
import { tr } from "../../shared/i18n";

const PRESETS = [0, 30, 60, 90, 120] as const;

function clamp(raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? Math.min(600, Math.round(raw)) : 0;
}

function SkipSecondsRow({
  title,
  subtitle,
  value,
  decreaseLabel,
  increaseLabel,
  onChange,
}: {
  title: string;
  subtitle: string;
  value: number;
  decreaseLabel: string;
  increaseLabel: string;
  onChange: (secs: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => { setDraft(String(value)); }, [value]);

  const commit = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      onChange(0);
      setDraft("0");
      return;
    }
    const parsed = clamp(Number(trimmed));
    onChange(parsed);
    setDraft(String(parsed));
  };

  return (
    <div className="ios-settings-row ios-skip-seconds-row">
      <span className="ios-setting-icon" aria-hidden="true"><IClock size={16} /></span>
      <div className="min-w-0">
        <div className="text-[14px] text-on">{title}</div>
        <div className="text-[12px] text-mut">{subtitle}</div>
      </div>
      <div className="ios-skip-seconds-editor">
        <Button
          variant="secondary"
          type="button"
          aria-label={decreaseLabel}
          disabled={value <= 0}
          onClick={() => onChange(clamp(value - 5))}
          className="ios-skip-seconds-step"
        >
          -5
        </Button>
        <div className="ios-skip-seconds-entry">
          <Input
            type="text"
            inputMode="numeric"
            aria-label={title}
            value={draft}
            onChange={(e) => {
              const digits = e.target.value.replace(/[^\d]/g, "").slice(0, 3);
              setDraft(digits);
              if (digits) onChange(clamp(Number(digits)));
            }}
            onBlur={() => commit(draft)}
            onKeyDown={(e) => { if (e.key === "Enter") commit(draft); }}
            className="skip-secs-input"
          />
          <span className="ios-skip-seconds-unit">{tr("settings.s2")}</span>
        </div>
        <Button
          variant="secondary"
          type="button"
          aria-label={increaseLabel}
          disabled={value >= 600}
          onClick={() => onChange(clamp(value + 5))}
          className="ios-skip-seconds-step"
        >
          +5
        </Button>
      </div>
      <SegmentedControl
        className={`ios-skip-seconds-presets${isMobile ? "" : " is-compact"}`}
        aria-label={tr("settings.presets", title)}
        activeIndex={PRESETS.indexOf(value as typeof PRESETS[number])}
      >
        {PRESETS.map((secs) => (
          <Button
            key={secs}
            type="button"
            aria-pressed={value === secs}
            onClick={() => onChange(secs)}
          >
            {secs === 0 ? tr("common.off") : tr("settings.s", secs)}
          </Button>
        ))}
      </SegmentedControl>
    </div>
  );
}

/** Settings-only custom intro/outro skip controls. */
export default function SkipIntroOutroSetting() {
  const { skipIntroSecs, setSkipIntroSecs, skipOutroSecs, setSkipOutroSecs } = usePreferences();
  return (
    <>
      <SkipSecondsRow
        title={tr("settings.skipIntro")}
        subtitle={skipIntroSecs > 0
          ? tr("settings.autoSkipTheFirstSNot", skipIntroSecs)
          : tr("settings.autoSkipIntroOnStart0s")}
        value={skipIntroSecs}
        decreaseLabel={tr("settings.decreaseIntroSkipBy5Seconds")}
        increaseLabel={tr("settings.increaseIntroSkipBy5Seconds")}
        onChange={setSkipIntroSecs}
      />
      <SkipSecondsRow
        title={tr("settings.skipOutro")}
        subtitle={skipOutroSecs > 0
          ? tr("settings.advanceToNextEpisodeSBefore", skipOutroSecs)
          : tr("settings.autoAdvanceNearEpisodeEnd0s")}
        value={skipOutroSecs}
        decreaseLabel={tr("settings.decreaseOutroSkipBy5Seconds")}
        increaseLabel={tr("settings.increaseOutroSkipBy5Seconds")}
        onChange={setSkipOutroSecs}
      />
    </>
  );
}
