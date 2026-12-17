import { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  api,
  hostOf,
  isMobile,
  type SourceCookieOriginSummary,
  type SourceCookieStatus,
  type SourceCookiesUpdatedEvent,
} from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr, useLocale } from "../../shared/i18n";
import { pasteText } from "../../shared/lib/clipboard";
import { pushSourceCookiesToActiveSession, useActiveLanSession } from "../../shared/lan/activeSession";
import { useToast } from "../../shared/model/store";
import { Button, Surface, TextArea } from "../../shared/ui/ios/controls";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";

const BUTTON = isMobile ? "min-h-11 text-[13px] font-medium" : "min-h-[38px] text-[13px] font-medium";
const MAX_VISIBLE_COOKIE_NAMES = 12;

function ITrashSmall({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 7h16" />
      <path d="M9.5 7V4.8A1.3 1.3 0 0 1 10.8 3.5h2.4a1.3 1.3 0 0 1 1.3 1.3V7" />
      <path d="M6.5 7 7.4 19a1.8 1.8 0 0 0 1.8 1.6h5.6a1.8 1.8 0 0 0 1.8-1.6L17.5 7" />
      <path d="M10 11.5v5M14 11.5v5" />
    </svg>
  );
}

function cookieSourceLabel(source: string): string {
  switch (source) {
    case "browser":
      return tr("source.siteAccessSourceBrowser");
    case "lan":
      return tr("source.siteAccessSourceLan");
    case "auto":
      return tr("source.siteAccessSourceAuto");
    case "manual":
    default:
      return tr("source.siteAccessSourceManual");
  }
}

function formatUpdatedAt(timestamp: number | null | undefined, formatter: Intl.DateTimeFormat): string {
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return "";
  const ms = timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
  try {
    return formatter.format(new Date(ms));
  } catch {
    return "";
  }
}

export function SourceSiteAccessPanel({
  sourceId,
  onCookiesSaved,
  onStatusChange,
}: {
  sourceId: string;
  onCookiesSaved?: (status: SourceCookieStatus) => void;
  onStatusChange?: (status: SourceCookieStatus) => void;
}) {
  const inputId = useId();
  const locale = useLocale();
  const toast = useToast();
  const activeLanSession = useActiveLanSession();
  const [status, setStatus] = useState<SourceCookieStatus | null>(null);
  const [draft, setDraft] = useState("");
  const [busyAction, setBusyAction] = useState<"" | "verify" | "import" | "clear" | "push" | `origin:${string}`>("");
  const [error, setError] = useState("");

  const timeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }),
    [locale],
  );

  const loadStatus = useCallback(async (showError: boolean) => {
    try {
      const next = await api.sourceCookieStatus(sourceId);
      setStatus(next);
      onStatusChange?.(next);
      if (showError) setError("");
    } catch (err) {
      if (showError) setError(formatUserError(err));
    }
  }, [sourceId, onStatusChange]);

  useEffect(() => {
    let cancelled = false;
    setError("");
    setStatus(null);
    void api
      .sourceCookieStatus(sourceId)
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch((err) => {
        if (!cancelled) setError(formatUserError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [sourceId]);

  useEffect(() => {
    const onUpdated = (event: Event) => {
      const detail = (event as CustomEvent<SourceCookiesUpdatedEvent>).detail;
      if (detail?.sourceId && detail.sourceId !== sourceId) return;
      void loadStatus(false);
    };
    window.addEventListener("hg:source-cookies-updated", onUpdated);
    return () => window.removeEventListener("hg:source-cookies-updated", onUpdated);
  }, [sourceId, loadStatus]);

  const busy = busyAction !== "";

  const handleVerify = async () => {
    if (busy) return;
    setBusyAction("verify");
    setError("");
    try {
      const res = await api.sourceVerifySite(sourceId);
      setStatus(res.status);
      onStatusChange?.(res.status);
      toast(tr("source.siteAccessVerificationInfoSaved"), "info");
      if (res.status.cookieCount > 0) {
        onCookiesSaved?.(res.status);
      }
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusyAction("");
    }
  };

  const handlePaste = async () => {
    try {
      const text = await pasteText();
      if (text) {
        setDraft(text);
        setError("");
      }
    } catch (err) {
      toast(formatUserError(err), "info");
    }
  };

  const handleImport = async () => {
    if (busy || !draft.trim()) return;
    setBusyAction("import");
    setError("");
    try {
      const next = await api.sourceImportCookies(sourceId, draft);
      setStatus(next);
      onStatusChange?.(next);
      setDraft("");
      toast(tr("source.siteAccessImported", next.manualCount || next.cookieCount), "ok");
      if (next.cookieCount > 0) {
        onCookiesSaved?.(next);
      }
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusyAction("");
    }
  };

  const handleClearAll = async () => {
    if (busy) return;
    setBusyAction("clear");
    setError("");
    try {
      const next = await api.sourceClearCookies(sourceId);
      setStatus(next);
      onStatusChange?.(next);
      toast(tr("source.siteAccessCleared"), "ok");
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusyAction("");
    }
  };

  const handleClearOrigin = async (originItem: SourceCookieOriginSummary) => {
    if (busy) return;
    setBusyAction(`origin:${originItem.origin}`);
    setError("");
    try {
      const next = await api.sourceClearCookies(sourceId, originItem.origin);
      setStatus(next);
      onStatusChange?.(next);
      toast(tr("source.siteAccessOriginCleared", hostOf(originItem.origin)), "ok");
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusyAction("");
    }
  };

  const handlePushLan = async () => {
    if (busy || !activeLanSession) return;
    setBusyAction("push");
    setError("");
    try {
      const report = await pushSourceCookiesToActiveSession(sourceId);
      const peerName = activeLanSession.peer?.name || tr("lan.unknownDevice");
      toast(tr("lan.cookiesPushed", peerName, report.cookieCount), "ok");
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusyAction("");
    }
  };

  const cookieCount = status?.cookieCount ?? 0;
  const origins = status?.origins ?? [];

  return (
    <div className="space-y-4">
      <Surface className="rounded-(--r-md) bg-s2 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="text-[13px] font-medium text-on">
              {cookieCount > 0
                ? tr("source.siteAccessStatusCount", cookieCount)
                : tr("source.siteAccessStatusEmpty")}
            </span>
            {status?.hasClearance && (
              <span className="src-badge bg-mint/15 text-mint">
                {tr("source.siteAccessHasClearance")}
              </span>
            )}
          </div>
          {status?.updatedAt ? (
            <span className="text-[11.5px] text-dim tabular-nums">
              {formatUpdatedAt(status.updatedAt, timeFormatter)}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="primary"
            disabled={busy}
            onClick={() => void handleVerify()}
            className={`${BUTTON} px-4`}
          >
            {busyAction === "verify"
              ? tr("source.siteAccessVerifying")
              : tr("source.siteAccessStartVerify")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy || cookieCount === 0}
            onClick={() => void handleClearAll()}
            className={BUTTON}
          >
            {tr("source.siteAccessClearAll")}
          </Button>
          {activeLanSession && cookieCount > 0 && (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => void handlePushLan()}
              className={BUTTON}
            >
              {busyAction === "push"
                ? tr("lan.pushingCookies")
                : activeLanSession.peer?.name
                  ? tr("source.siteAccessPushToPeer", activeLanSession.peer.name)
                  : tr("source.siteAccessPushLan")}
            </Button>
          )}
        </div>
      </Surface>

      {origins.length > 0 && (
        <div className="space-y-2">
          {origins.map((originItem) => {
            const host = hostOf(originItem.origin);
            const names = originItem.cookieNames ?? [];
            const visibleNames = names.slice(0, MAX_VISIBLE_COOKIE_NAMES);
            const extraCount = Math.max(0, names.length - visibleNames.length);
            const updatedLabel = formatUpdatedAt(originItem.updatedAt, timeFormatter);
            const deleting = busyAction === `origin:${originItem.origin}`;
            return (
              <Surface
                key={originItem.origin}
                className="rounded-(--r-md) bg-s2 p-3 space-y-2 border border-[var(--ios-edge)]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className="text-[13px] font-semibold text-on font-mono truncate" title={originItem.origin}>
                        {host}
                      </span>
                      <span className="src-badge bg-s3 text-mut tabular-nums">
                        {tr("source.siteAccessOriginCount", originItem.count)}
                      </span>
                      <span className="src-badge bg-primary/12 text-primary">
                        {cookieSourceLabel(originItem.source)}
                      </span>
                      {originItem.hasClearance && (
                        <span className="src-badge bg-mint/15 text-mint">
                          {tr("source.siteAccessHasClearance")}
                        </span>
                      )}
                    </div>
                    {updatedLabel && (
                      <div className="text-[11.5px] text-dim tabular-nums">{updatedLabel}</div>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={busy}
                    aria-busy={deleting || undefined}
                    aria-label={tr("source.siteAccessClearOrigin", host)}
                    title={tr("source.siteAccessClearOrigin", host)}
                    onClick={() => void handleClearOrigin(originItem)}
                    className="shrink-0 ios-icon-button text-mut hover:text-danger"
                  >
                    <ITrashSmall size={15} />
                  </Button>
                </div>
                {visibleNames.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {visibleNames.map((name) => {
                      const isCf = name.toLowerCase() === "cf_clearance";
                      return (
                        <span
                          key={name}
                          className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-mono break-all ${
                            isCf ? "bg-mint/15 text-mint" : "bg-s3 text-mut"
                          }`}
                        >
                          {name}
                        </span>
                      );
                    })}
                    {extraCount > 0 && (
                      <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-s3 text-[11px] text-dim tabular-nums">
                        {tr("source.siteAccessMoreKeys", extraCount)}
                      </span>
                    )}
                  </div>
                )}
              </Surface>
            );
          })}
        </div>
      )}

      <Surface className="rounded-(--r-md) bg-s2 p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={inputId} className="text-[13px] font-semibold text-on">
            {tr("source.siteAccessImportLabel")}
          </label>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => void handlePaste()}
            className={BUTTON}
          >
            {tr("source.paste")}
          </Button>
        </div>
        <TextArea
          id={inputId}
          aria-label={tr("source.siteAccessImportLabel")}
          placeholder={tr("source.siteAccessImportPlaceholder")}
          value={draft}
          rows={4}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError("");
          }}
          className={`w-full p-2.5 rounded-(--r-sm) bg-s3 ${isMobile ? "text-[16px]" : "text-[12px]"} text-on font-mono resize-y`}
        />
        <div className="flex justify-end">
          <Button
            type="button"
            variant="primary"
            disabled={busy || !draft.trim()}
            onClick={() => void handleImport()}
            className={`${BUTTON} px-5`}
          >
            {busyAction === "import"
              ? tr("source.siteAccessImporting")
              : tr("source.siteAccessImportAction")}
          </Button>
        </div>
      </Surface>

      {error && (
        <p role="alert" className="text-[13px] text-danger break-words">
          {error}
        </p>
      )}
    </div>
  );
}

/** Global in-place Site Access quick overlay mounted by App.tsx over current page or player. */
export function SiteAccessQuickOverlay({
  open,
  sourceId,
  sourceName,
  onClose,
  onCookiesSaved,
}: {
  open: boolean;
  sourceId: string;
  sourceName?: string;
  onClose: () => void;
  onCookiesSaved?: (status: SourceCookieStatus) => void;
}) {
  const title = sourceName ? `${sourceName} · ${tr("source.siteAccess")}` : tr("source.siteAccess");
  const content = (
    <div data-sheet-body="" className={`flex flex-col min-h-0 ${isMobile ? "max-h-full" : "max-h-[82dvh]"}`}>
      <DialogHeader title={title} onClose={onClose} />
      <div className="flex-1 min-h-0 scroll-y overflow-y-auto p-4">
        {open && (
          <SourceSiteAccessPanel
            key={sourceId}
            sourceId={sourceId}
            onCookiesSaved={onCookiesSaved}
          />
        )}
      </div>
    </div>
  );

  return isMobile ? (
    <Sheet open={open} onClose={onClose} label={title} avoidNativeKeyboard>{content}</Sheet>
  ) : (
    <Modal open={open} onClose={onClose} label={title} width={560}>{content}</Modal>
  );
}
