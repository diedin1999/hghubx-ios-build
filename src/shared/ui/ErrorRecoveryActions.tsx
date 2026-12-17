import { useRef, type MouseEvent } from "react";
import { Button } from "./ios/controls";
import { hasBrowsableSourceOrigin } from "../api/api";
import { isSiteAccessError } from "../api/errorFormat";
import { isDemoOfflineSource } from "../lib/demoSource";
import { useAccountScope, useNavigation, useSourceState } from "../model/store";
import {
  openLinePicker,
  openProxySettings,
  openSiteAccess,
  openSourceSwitcher,
} from "../model/quickOverlays";
import { tr } from "../i18n";

export function ErrorRecoveryActions({
  variant = "surface",
  compact = false,
  disabled = false,
  error,
  needsSiteAccess,
  onRetry,
  onSiteAccessResolved,
  siteAccessOnly = false,
  recoveryKey,
  className = "",
}: {
  variant?: "overlay" | "surface";
  compact?: boolean;
  disabled?: boolean;
  error?: unknown;
  needsSiteAccess?: boolean;
  onRetry?: () => void;
  onSiteAccessResolved?: () => void;
  siteAccessOnly?: boolean;
  recoveryKey?: string | number;
  className?: string;
}) {
  const source = useSourceState() as ReturnType<typeof useSourceState> | null;
  const account = useAccountScope();
  const navigation = useNavigation();
  const onResolved = onSiteAccessResolved ?? onRetry;
  const onResolvedRef = useRef(onResolved);
  onResolvedRef.current = onResolved;

  const activeSource = source?.activeSource ?? null;
  const siteAccessSourceId =
    activeSource && !isDemoOfflineSource(activeSource) && hasBrowsableSourceOrigin(activeSource.origins)
      ? activeSource.id
      : null;
  const scope = JSON.stringify([
    siteAccessSourceId, activeSource?.version, activeSource?.installedAt, source?.lineEpoch,
    account?.accountScope, account?.accountGeneration(), navigation?.tab,
    navigation?.stack[navigation.stack.length - 1]?.key, recoveryKey,
  ]);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  if (!source) return null;

  const { capabilities, sourceState, sourceStateStatus } = source;
  const canSwitchLines = capabilities.lines;
  const canSwitchSources =
    sourceStateStatus === "ready"
    && sourceState !== null
    && sourceState !== "unsupported"
    && sourceState.sources.length > 1;
  const siteAccessRecommended = Boolean(
    siteAccessSourceId && (needsSiteAccess || (error !== undefined && error !== null && isSiteAccessError(error))),
  );

  if (siteAccessOnly && !siteAccessRecommended) return null;

  const btnClass = variant === "overlay"
    ? compact
      ? "hg-recovery-btn is-overlay is-compact pressable"
      : "hg-recovery-btn is-overlay pressable"
    : compact
      ? "hg-recovery-btn is-surface is-compact pressable"
      : "hg-recovery-btn is-surface pressable";

  const primarySiteAccessClass = compact
    ? "hg-recovery-btn is-compact bg-primary text-on-primary border border-transparent pressable"
    : "hg-recovery-btn bg-primary text-on-primary border border-transparent pressable";

  const handleOpenSiteAccess = (event: MouseEvent<HTMLButtonElement>) => {
    if (!siteAccessSourceId) return;
    const trigger = event.currentTarget;
    const generation = account?.accountGeneration();
    openSiteAccess(siteAccessSourceId, onResolved ? () => {
      if (scopeRef.current !== scope || account?.accountGeneration() !== generation) return;
      if (!trigger.isConnected || trigger.closest('[inert], [aria-hidden="true"]')) return;
      onResolvedRef.current?.();
    } : undefined);
  };

  const siteAccessButton = siteAccessSourceId ? (
    <Button
      type="button"
      variant={siteAccessRecommended ? "primary" : undefined}
      data-site-access-primary={siteAccessRecommended ? "true" : undefined}
      disabled={disabled}
      className={siteAccessRecommended ? primarySiteAccessClass : btnClass}
      onClick={handleOpenSiteAccess}
    >
      {siteAccessRecommended ? tr("source.completeSiteVerification") : tr("source.siteAccess")}
    </Button>
  ) : null;

  return (
    <div
      role="group"
      aria-label={tr("shared.quickRecoveryActions")}
      data-error-recovery-actions
      className={`hg-recovery-actions flex flex-wrap items-center justify-center gap-2 ${className}`.trim()}
    >
      {siteAccessRecommended && siteAccessButton}
      {!siteAccessOnly && canSwitchLines && (
        <Button type="button" disabled={disabled} className={btnClass} onClick={openLinePicker}>
          {tr("common.switchLine")}
        </Button>
      )}
      {!siteAccessOnly && canSwitchSources && (
        <Button type="button" disabled={disabled} className={btnClass} onClick={openSourceSwitcher}>
          {tr("common.switchSource")}
        </Button>
      )}
      {!siteAccessRecommended && siteAccessButton}
      {!siteAccessOnly && (
        <Button type="button" disabled={disabled} className={btnClass} onClick={openProxySettings}>
          {tr("app.proxySettings")}
        </Button>
      )}
    </div>
  );
}
