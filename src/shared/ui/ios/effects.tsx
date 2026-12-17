import type { CSSProperties } from "react";
import { tr } from "../../i18n";
import { useAndroidMd3Enabled } from "../../lib/dynamicColor";

/** CSS materials keep the native WebView lightweight; no canvas or render loop. */
export function LiquidIndicator() {
  return <span className="ios-liquid-fill" />;
}

export function Loader({
  className = "",
  label = tr("shared.loading"),
  style,
}: {
  className?: string;
  label?: string;
  style?: CSSProperties;
}) {
  if (useAndroidMd3Enabled()) {
    return (
      <span
        role="progressbar"
        aria-label={label}
        className={`ios-loader md3-circular-progress ${className}`.trim()}
        style={style}
      >
        <span className="md3-circular-progress-spinner" aria-hidden="true">
          <span className="md3-circular-progress-layer">
            <span className="md3-circular-progress-clip md3-circular-progress-clip-left">
              <svg
                viewBox="0 0 48 48"
                className="md3-circular-progress-svg md3-circular-progress-arc-left"
                focusable="false"
              >
                <circle
                  cx="24"
                  cy="24"
                  r="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="4"
                  strokeLinecap="round"
                  strokeDasharray="47.12 113.1"
                />
              </svg>
            </span>
            <span className="md3-circular-progress-gap">
              <svg
                viewBox="0 0 48 48"
                className="md3-circular-progress-svg md3-circular-progress-gap-svg"
                focusable="false"
              >
                <circle
                  cx="24"
                  cy="24"
                  r="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="4"
                  strokeDasharray="10 113.1"
                />
              </svg>
            </span>
            <span className="md3-circular-progress-clip md3-circular-progress-clip-right">
              <svg
                viewBox="0 0 48 48"
                className="md3-circular-progress-svg md3-circular-progress-arc-right"
                focusable="false"
              >
                <circle
                  cx="24"
                  cy="24"
                  r="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="4"
                  strokeLinecap="round"
                  strokeDasharray="47.12 113.1"
                />
              </svg>
            </span>
          </span>
        </span>
      </span>
    );
  }
  return <span role="status" aria-label={label} className={`ios-loader ${className}`} style={style} />;
}
