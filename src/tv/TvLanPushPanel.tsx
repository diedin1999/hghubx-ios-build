import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, type InstalledSourceSummary, type LanPushSession, type TvSyncEnvelope } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import { N_, tr, trDynamic } from "../shared/i18n";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import QrCode from "../shared/ui/QrCode";

/** Legacy v1 TV phone-sync i18n keys retained until deprecated pack entries are pruned. */
export const LEGACY_TV_SYNC_I18N_KEYS = [
  N_("tv.settings.group.phoneSync"),
  N_("tv.pairedDevices"),
  N_("tv.afterPairingOnceYourPhoneCan"),
  N_("tv.unpair"),
  N_("tv.confirmUnpairTitle"),
  N_("tv.confirmUnpairBody"),
  N_("tv.scanQrToImport"),
] as const;

type SyncDoneInfo = {
  peer?: string;
  hasSource: boolean;
  hasLib: boolean;
  hasPrefs: boolean;
  summary: string;
};

export default function TvLanPushPanel({
  onImported,
  onMessage,
  compact = false,
}: {
  onImported: (summary?: InstalledSourceSummary) => void;
  onMessage?: (msg: string) => void;
  compact?: boolean;
}) {
  const [session, setSession] = useState<LanPushSession | null>(null);
  const [synced, setSynced] = useState<SyncDoneInfo | null>(null);
  const [startError, setStartError] = useState("");
  const [retryTick, setRetryTick] = useState(0);
  const lastLegacyRef = useRef<string>("");
  const doneTimerRef = useRef<number>(0);
  const onImportedRef = useRef(onImported);
  const onMessageRef = useRef(onMessage);
  onImportedRef.current = onImported;
  onMessageRef.current = onMessage;

  useEffect(() => {
    let alive = true;
    let unlistenLegacy: (() => void) | null = null;
    setStartError("");

    void api.sourceLanPushStart()
      .then((s) => { if (alive) { setSession(s); setStartError(""); } })
      .catch((e) => { if (alive) setStartError(formatUserError(e, N_("tv.failedToStartLanService"))); });

    const onSyncApplied = (ev: Event) => {
      if (!alive) return;
      const detail = (ev as CustomEvent<{ env: TvSyncEnvelope; summary: string }>).detail;
      if (!detail) return;
      const { env, summary } = detail;
      if (env.source) {
        lastLegacyRef.current = `${env.source.id}@${env.source.version}:${env.source.installedAt}`;
      }
      const hasLib = Boolean(env.sync.favs?.length || env.sync.postFavs?.length || env.sync.history?.length);
      const hasPrefs = Boolean(
        env.sync.contentPreferences ||
        typeof env.sync.preferHevc === "boolean" ||
        typeof env.sync.autoLine === "boolean",
      );
      setSynced({
        peer: env.peerName ? trDynamic(env.peerName) : tr("tv.phone"),
        hasSource: Boolean(env.source),
        hasLib,
        hasPrefs,
        summary,
      });
      onMessageRef.current?.(summary);
      window.clearTimeout(doneTimerRef.current);
      doneTimerRef.current = window.setTimeout(() => {
        if (!alive) return;
        onImportedRef.current(env.source ?? undefined);
      }, 950);
    };

    window.addEventListener("hg:tv-sync-applied", onSyncApplied);

    void listen<InstalledSourceSummary>("hg:source-pushed", (e) => {
      if (!alive || !e.payload) return;
      const s = e.payload;
      const key = `${s.id}@${s.version}:${s.installedAt}`;
      if (lastLegacyRef.current === key) return;
      lastLegacyRef.current = key;
      notifySourceChanged();
      const msg = tr("common.importedV", s.name, s.version);
      setSynced({ peer: tr("tv.phone"), hasSource: true, hasLib: false, hasPrefs: false, summary: msg });
      onMessageRef.current?.(msg);
      window.clearTimeout(doneTimerRef.current);
      doneTimerRef.current = window.setTimeout(() => {
        if (!alive) return;
        onImportedRef.current(s);
      }, 800);
    }).then((fn) => {
      if (alive) unlistenLegacy = fn;
      else fn();
    }).catch(() => {});

    return () => {
      alive = false;
      window.clearTimeout(doneTimerRef.current);
      window.removeEventListener("hg:tv-sync-applied", onSyncApplied);
      unlistenLegacy?.();
      void api.sourceLanPushStop().catch(() => {});
    };
  }, [retryTick]);

  return (
    <div className={`tv-connect-card${compact ? " is-compact" : ""}`}>
        {session?.url && (
          <div className="tv-connect-qr">
            <QrCode value={session.url} size={240} quietZone={2} ariaLabel={tr("tv.qrCodeAriaLabel")} />
          </div>
        )}

        <div className="tv-connect-info">
          <div className="tv-connect-title">{tr("tv.scanQrOrConnectOnLan")}</div>

          {session?.code && (
            <div className="tv-pair-code-row">
              <span className="tv-pair-code-label">{tr("tv.pairingCode")}</span>
              <span className="tv-pair-code">{session.code.split("").join(" ")}</span>
            </div>
          )}

          {synced ? (
            <div className="tv-sync-steps" role="status">
              <span className="tv-sync-done-head">{tr("tv.connectedTo", synced.peer)}</span>
              <div className="tv-sync-pills">
                {synced.hasSource && <span className="tv-sync-pill">✓ {tr("nav.sources")}</span>}
                {synced.hasLib && <span className="tv-sync-pill">✓ {tr("tv.libraryAndProgress")}</span>}
                {synced.hasPrefs && <span className="tv-sync-pill">✓ {tr("tv.preferences")}</span>}
              </div>
            </div>
          ) : startError && !session?.url ? (
            <div role="alert" className="tv-lan-error">{startError}</div>
          ) : session && !session.url ? (
            <div role="status" className="tv-lan-error">{tr("lan.noLanIpHint")}</div>
          ) : (
            <div className="tv-connect-status" role="status">
              <span className="tv-connect-dot" aria-hidden="true" />
              <span>{tr("tv.waitingForPhone")}</span>
              {session?.ip && <span className="tv-connect-ip">{session.ip}</span>}
            </div>
          )}

          {!synced && ((startError && !session?.url) || (session && !session.url)) && (
            <div className="tv-options tv-connect-actions" data-tv-region="source-import" data-tv-columns="1">
              <button data-tv-focus="source-retry-lan" onClick={() => setRetryTick((n) => n + 1)}>
                {tr("common.retry")}
              </button>
            </div>
          )}
        </div>
      </div>
  );
}
