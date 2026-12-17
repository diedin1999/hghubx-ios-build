import { tr } from "../../../shared/i18n";
import type { LanDeviceKind } from "../../../shared/lan/types";

/** Compact screen-cast / play-handoff icon reused by Feed, Posts, and the handoff banner. */
export function LanHandoffIcon({ size = 16, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <path d="M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6" />
      <path d="M2 12a9 9 0 0 1 8 8" />
      <path d="M2 16a5 5 0 0 1 4 4" />
      <circle cx="2.5" cy="19.5" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function LanDeviceKindIcon({ kind, size = 18 }: { kind: LanDeviceKind; size?: number }) {
  if (kind === "phone") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="6.5" y="2.5" width="11" height="19" rx="2.4" />
        <path d="M10.5 18.2h3" />
      </svg>
    );
  }
  if (kind === "tv") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="2.5" y="4.5" width="19" height="13" rx="2.2" />
        <path d="M8 20.5h8" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="12.5" rx="2.2" />
      <path d="M8 20h8" />
      <path d="M12 16.5V20" />
    </svg>
  );
}

export function LanInterconnectIcon({ size = 16, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <rect x="2.5" y="4" width="11.5" height="9" rx="1.8" />
      <path d="M6.5 16h4.5" />
      <rect x="14.5" y="10.5" width="7" height="10.5" rx="1.6" />
      <path d="M17.2 18.5h1.6" />
    </svg>
  );
}

export function deviceKindLabel(kind: LanDeviceKind): string {
  if (kind === "phone") return tr("lan.devicePhone");
  if (kind === "tv") return tr("lan.deviceTv");
  return tr("lan.deviceDesktop");
}
