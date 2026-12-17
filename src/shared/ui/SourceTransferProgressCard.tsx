import { memo, type ReactNode } from "react";
import { tr } from "../i18n";
import {
  useSourceTransferProgress,
  type SourceTransferKind,
  type SourceTransferProgress,
} from "../lib/sourceTransferProgress";
import "./source-transfer-progress.css";

export function SourceTransferSpinner({
  size = "sm",
  tone = "primary",
  className = "",
}: {
  size?: "sm" | "md";
  tone?: "primary" | "on-primary" | "light";
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`hg-stp-spinner is-${size} is-${tone}${className ? ` ${className}` : ""}`}
    />
  );
}

export function formatSourceTransferLabel(
  kind: SourceTransferKind,
  progress: SourceTransferProgress | null,
): string {
  if (!progress) {
    return kind === "export" ? tr("source.sharingLink") : tr("common.importing");
  }
  const { phase, current, total } = progress;
  if (kind === "export") {
    if (phase === "packing") {
      return total > 1 ? tr("source.transferPackingCount", current, total) : tr("source.transferPacking");
    }
    if (phase === "uploadingIndex") {
      return tr("source.transferUploadingIndex");
    }
    if (phase === "uploading") {
      return total > 1 ? tr("source.transferUploadingPart", current, total) : tr("source.transferUploading");
    }
    return tr("source.sharingLink");
  }
  if (phase === "fetching") {
    return tr("source.transferFetching");
  }
  if (phase === "parsing") {
    return total > 1 ? tr("source.transferParsingCount", current, total) : tr("source.transferParsing");
  }
  if (phase === "fetchingParts") {
    return total > 0 ? tr("source.transferFetchingPart", current, total) : tr("source.transferFetching");
  }
  if (phase === "installing") {
    return total > 1 ? tr("source.transferInstallingCount", current, total) : tr("source.transferInstalling");
  }
  return tr("common.importing");
}

export function SourceTransferProgressCard({
  kind,
  progress,
  surface = "card",
  className = "",
}: {
  kind: SourceTransferKind;
  progress: SourceTransferProgress | null;
  surface?: "card" | "overlay";
  className?: string;
}) {
  const label = formatSourceTransferLabel(kind, progress);
  const pct = progress?.percent ?? null;
  const determinate = pct !== null;
  return (
    <div
      role="status"
      aria-live="polite"
      className={`hg-stp-card is-${surface}${className ? ` ${className}` : ""}`}
    >
      <div className="hg-stp-row">
        <div className="hg-stp-left">
          <SourceTransferSpinner size="md" tone={surface === "overlay" ? "light" : "primary"} />
          <span className="hg-stp-label">{label}</span>
        </div>
        {determinate && <span className="hg-stp-pct">{pct}%</span>}
      </div>
      <div className="hg-stp-track">
        {determinate ? (
          <progress
            className="hg-stp-progress"
            max={100}
            value={pct}
            aria-label={label}
          />
        ) : (
          <div
            className="hg-stp-indet-wrap"
            role="progressbar"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="hg-stp-indet-bar" />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Self-contained live progress card that subscribes internally so frequent Rust
 * progress ticks never re-render parent lists (e.g. 1000-source SourceManager).
 */
export const LiveSourceTransferProgress = memo(function LiveSourceTransferProgress({
  kind,
  active,
  surface = "card",
  className = "",
  fallback,
}: {
  kind: SourceTransferKind;
  active: boolean;
  surface?: "card" | "overlay";
  className?: string;
  fallback?: ReactNode;
}) {
  const progress = useSourceTransferProgress(kind, active);
  if (!active) return null;
  if (!progress && fallback !== undefined) return <>{fallback}</>;
  return (
    <SourceTransferProgressCard
      kind={kind}
      progress={progress}
      surface={surface}
      className={className}
    />
  );
});
