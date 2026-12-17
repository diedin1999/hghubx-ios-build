import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, hostOf, isMobile, type SourceCookieOverviewItem } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { formatI18nList, tr, useLocale } from "../../shared/i18n";
import { organizationEntry } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { useToast } from "../../shared/model/store";
import { IBack } from "../../shared/ui/icons";
import { Button, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { ConfirmDialog, DialogHeader, Empty, Modal, Sheet } from "../../shared/ui/ui";
import { SourceSiteAccessPanel } from "./SourceSiteAccessPanel";

const ACTION_BTN = isMobile ? "min-h-11 text-[13px] font-medium" : "min-h-[36px] text-[12.5px] font-medium";

function IShieldIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" />
      <path d="m9.5 12.2 1.8 1.8 3.5-3.8" />
    </svg>
  );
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

export default function SiteCookieManagerModal({
  open,
  onClose,
  onManageSource,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  onManageSource?: (sourceId: string, sourceName: string) => void;
  onChanged?: () => void;
}) {
  const locale = useLocale();
  const toast = useToast();
  const organization = useSourceOrganization();
  const [items, setItems] = useState<SourceCookieOverviewItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState("");
  const [selectedSource, setSelectedSource] = useState<{ id: string; name: string } | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearAllError, setClearAllError] = useState("");
  const openRef = useRef(open);
  openRef.current = open;
  const seqRef = useRef(0);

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

  const load = useCallback(async (showSpinner = true) => {
    const seq = ++seqRef.current;
    if (showSpinner) setLoading(true);
    try {
      const list = await api.sourceCookieListAll();
      if (!openRef.current || seqRef.current !== seq) return;
      setItems(list);
      setError("");
    } catch (err) {
      if (!openRef.current || seqRef.current !== seq) return;
      setError(formatUserError(err));
    } finally {
      if (openRef.current && seqRef.current === seq && showSpinner) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) {
      seqRef.current += 1;
      setSelectedSource(null);
      setConfirmClearAll(false);
      setClearAllError("");
      setBusyId("");
      setError("");
      return;
    }
    void load(true);
    const onUpdated = () => {
      void load(false);
    };
    window.addEventListener("hg:source-cookies-updated", onUpdated);
    return () => {
      seqRef.current += 1;
      window.removeEventListener("hg:source-cookies-updated", onUpdated);
    };
  }, [open, load]);

  const totalCookies = useMemo(
    () => items.reduce((sum, item) => sum + (item.status.cookieCount || 0), 0),
    [items],
  );

  const displayNameFor = (item: SourceCookieOverviewItem): string => {
    const alias = organizationEntry(organization, item.sourceId).alias?.trim();
    return alias || item.sourceName || item.sourceId;
  };

  const handleClearOne = async (item: SourceCookieOverviewItem) => {
    if (busyId) return;
    setBusyId(item.sourceId);
    setError("");
    try {
      await api.sourceClearCookies(item.sourceId);
      setItems((prev) => prev.filter((x) => x.sourceId !== item.sourceId));
      onChanged?.();
      toast(tr("source.siteAccessCleared"), "ok");
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusyId("");
    }
  };

  const handleClearAll = async () => {
    if (busyId) return;
    setBusyId("__all__");
    setClearAllError("");
    try {
      await api.sourceClearAllCookies();
      setItems([]);
      setConfirmClearAll(false);
      onChanged?.();
      toast(tr("source.cookieManagerAllCleared"), "ok");
    } catch (err) {
      setClearAllError(formatUserError(err));
    } finally {
      setBusyId("");
    }
  };

  const handleManage = (item: SourceCookieOverviewItem) => {
    const name = displayNameFor(item);
    if (onManageSource) {
      onManageSource(item.sourceId, name);
      return;
    }
    setSelectedSource({ id: item.sourceId, name });
  };

  const handleBackFromDetail = () => {
    setSelectedSource(null);
    void load(false);
    onChanged?.();
  };

  const handleClose = () => {
    if (busyId) return;
    onClose();
  };

  const title = selectedSource ? selectedSource.name : tr("source.cookieManagerTitle");

  const body = (
    <div data-sheet-body="" className={`flex flex-col min-h-0 ${isMobile ? "max-h-full" : "max-h-[82dvh]"}`}>
      <DialogHeader
        leading={
          selectedSource ? (
            <Button
              type="button"
              onClick={handleBackFromDetail}
              aria-label={tr("common.back")}
              className="ios-icon-button ios-dialog-header-close"
            >
              <IBack size={18} />
            </Button>
          ) : (
            <span className="ios-setting-icon" aria-hidden="true">
              <IShieldIcon size={16} />
            </span>
          )
        }
        title={title}
        onClose={handleClose}
        closeDisabled={!!busyId}
      />

      <div className="flex-1 min-h-0 scroll-y overflow-y-auto p-4 space-y-3">
        {selectedSource ? (
          <SourceSiteAccessPanel
            key={selectedSource.id}
            sourceId={selectedSource.id}
            onStatusChange={() => {
              onChanged?.();
            }}
          />
        ) : loading && items.length === 0 ? (
          <div className="flex justify-center py-10">
            <Loader label={tr("common.loading")} />
          </div>
        ) : error && items.length === 0 ? (
          <Surface className="rounded-(--r-md) bg-s2 p-4 text-center space-y-2.5">
            <p role="alert" className="text-[13px] text-danger break-words">{error}</p>
            <Button type="button" variant="secondary" onClick={() => void load(true)} className={ACTION_BTN}>
              {tr("common.retry")}
            </Button>
          </Surface>
        ) : items.length === 0 ? (
          <Empty
            icon={<IShieldIcon size={24} />}
            title={tr("source.cookieManagerEmpty")}
          />
        ) : (
          <>
            {error && (
              <p role="alert" className="text-[13px] text-danger break-words">
                {error}
              </p>
            )}
            <div className="space-y-2.5">
              {items.map((item) => {
                const name = displayNameFor(item);
                const origins = item.status.origins ?? [];
                const hosts = origins.map((o) => hostOf(o.origin)).filter(Boolean);
                const updatedLabel = formatUpdatedAt(item.status.updatedAt, timeFormatter);
                const clearingThis = busyId === item.sourceId;
                return (
                  <Surface
                    key={item.sourceId}
                    className="rounded-(--r-md) bg-s2 p-3.5 border border-[var(--ios-edge)] space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="text-[14px] font-semibold text-on truncate">{name}</span>
                          <span className="src-badge bg-primary/12 text-primary tabular-nums">
                            {tr("source.cookieCountCompact", item.status.cookieCount)}
                          </span>
                          {origins.length > 0 && (
                            <span className="src-badge bg-s3 text-mut tabular-nums">
                              {tr("source.cookieDomainCount", origins.length)}
                            </span>
                          )}
                          {item.status.hasClearance && (
                            <span className="src-badge bg-mint/15 text-mint">
                              {tr("source.siteAccessHasClearance")}
                            </span>
                          )}
                        </div>
                        {(hosts.length > 0 || updatedLabel) && (
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-mut">
                            {hosts.length > 0 && (
                              <span className="font-mono truncate max-w-full">
                                {formatI18nList(hosts.slice(0, 3))}
                                {hosts.length > 3 ? ` · ${tr("source.siteAccessMoreKeys", hosts.length - 3)}` : ""}
                              </span>
                            )}
                            {updatedLabel && (
                              <span className="text-dim tabular-nums shrink-0">{updatedLabel}</span>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={!!busyId}
                          onClick={() => handleManage(item)}
                          className={`${ACTION_BTN} px-3`}
                        >
                          {tr("account.manage")}
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={!!busyId}
                          aria-busy={clearingThis || undefined}
                          onClick={() => void handleClearOne(item)}
                          className={`${ACTION_BTN} px-3 text-danger`}
                        >
                          {tr("common.clear")}
                        </Button>
                      </div>
                    </div>
                  </Surface>
                );
              })}
            </div>
          </>
        )}
      </div>

      {!selectedSource && items.length > 0 && (
        <div className="shrink-0 px-4 pt-2 pb-4 border-t border-[var(--ios-edge)]">
          <Button
            type="button"
            variant="danger"
            disabled={!!busyId}
            onClick={() => {
              setClearAllError("");
              setConfirmClearAll(true);
            }}
            className={`w-full ${isMobile ? "min-h-11" : "min-h-10"} text-[13px] font-semibold`}
          >
            {tr("source.cookieManagerClearAll")}
          </Button>
        </div>
      )}
    </div>
  );

  return (
    <>
      {isMobile ? (
        <Sheet
          open={open && !confirmClearAll}
          onClose={handleClose}
          label={title}
          avoidNativeKeyboard
          dismissible={!busyId}
        >
          {body}
        </Sheet>
      ) : (
        <Modal
          open={open && !confirmClearAll}
          onClose={handleClose}
          label={title}
          width={600}
          dismissible={!busyId}
        >
          {body}
        </Modal>
      )}
      <ConfirmDialog
        open={open && confirmClearAll}
        onClose={() => {
          if (!busyId) {
            setConfirmClearAll(false);
            setClearAllError("");
          }
        }}
        title={tr("source.cookieManagerClearAll")}
        body={tr("source.cookieManagerClearAllConfirm", items.length, totalCookies)}
        confirmLabel={busyId === "__all__" ? tr("settings.clearing") : tr("settings.clearNow")}
        danger
        busy={busyId === "__all__"}
        error={clearAllError || null}
        onConfirm={handleClearAll}
      />
    </>
  );
}
