import { useCallback, useEffect, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api, fmtTime } from "../shared/api/api";
import { tr, trDynamic } from "../shared/i18n";
import {
  LAN_EVENTS,
  type LanDiscoveredPeer,
  type LanHandoffPayload,
  type LanPairedPeerSummary,
} from "../shared/lan/types";
import { mergeAndSortLanPeers } from "../shared/lan/peers";
import { TvModal } from "./ui";
import { DeviceGlyph, deviceKindLabel } from "./lan/LanSpace";

export type TvHandoffModalProps = {
  payload: LanHandoffPayload;
  onClose: () => void;
  onSent?: (peerName: string, sourceInstalled: boolean) => void;
};

function cleanError(err: unknown): string {
  const raw = (err instanceof Error ? err.message : typeof err === "string" ? err : "").replace(/^Error:\s*/i, "").trim();
  return raw ? trDynamic(raw) : tr("common.failed");
}

export default function TvHandoffModal({ payload, onClose, onSent }: TvHandoffModalProps) {
  const [peers, setPeers] = useState<LanDiscoveredPeer[]>([]);
  const [loading, setLoading] = useState(true);
  const [sendingId, setSendingId] = useState("");
  const [error, setError] = useState("");

  const loadPeers = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [paired, discovered] = await Promise.all([
        api.lanListPeers().catch((): LanPairedPeerSummary[] => []),
        api.lanDiscoverRefresh().catch((): LanDiscoveredPeer[] => []),
      ]);
      const merged = mergeAndSortLanPeers(discovered, paired).filter(
        (p) => p.paired && Boolean(p.pairId) && p.protocolVersion !== 1,
      );
      setPeers(merged);
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    void loadPeers();

    void listen<LanDiscoveredPeer[]>(LAN_EVENTS.peersChanged, (ev) => {
      if (disposed || !Array.isArray(ev.payload)) return;
      void api.lanListPeers()
        .catch((): LanPairedPeerSummary[] => [])
        .then((paired) => {
          if (disposed) return;
          const merged = mergeAndSortLanPeers(ev.payload, paired).filter(
            (p) => p.paired && Boolean(p.pairId) && p.protocolVersion !== 1,
          );
          setPeers(merged);
        });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [loadPeers]);

  const sendToPeer = async (peer: LanDiscoveredPeer) => {
    if (sendingId) return;
    const key = peer.deviceId || peer.pairId || `${peer.ip}:${peer.port}`;
    setSendingId(key);
    setError("");
    try {
      const res = await api.lanSendHandoff({
        pairId: peer.pairId ?? null,
        ip: peer.ip || null,
        port: peer.port || null,
        payload,
      });
      if (!res.ok) {
        setError(tr("common.failed"));
        return;
      }
      onSent?.(trDynamic(peer.name), res.sourceInstalled);
      onClose();
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setSendingId("");
    }
  };

  const metaParts: string[] = [];
  if (payload.title) metaParts.push(payload.title);
  if (payload.kind === "video" && payload.ep && payload.ep > 0) metaParts.push(`E${payload.ep}`);
  if (payload.positionSecs && payload.positionSecs > 0) metaParts.push(fmtTime(payload.positionSecs));

  return (
    <TvModal
      id="tv-lan-handoff"
      title={tr("lan.handoffTitle")}
      compact
      onClose={() => { if (!sendingId) onClose(); }}
      footer={
        <div className="tv-options" data-tv-region="handoff-footer">
          <button
            data-tv-focus="handoff-refresh"
            data-tv-initial={peers.length === 0 ? "" : undefined}
            disabled={loading || Boolean(sendingId)}
            onClick={() => void loadPeers()}
          >
            {tr("lan.refresh")}
          </button>
          <button
            data-tv-focus="handoff-cancel"
            disabled={Boolean(sendingId)}
            onClick={onClose}
          >
            {tr("lan.cancel")}
          </button>
        </div>
      }
    >
      {metaParts.length > 0 && (
        <p className="tv-lan-handoff-target">{metaParts.join(" · ")}</p>
      )}
      {error && <p role="alert" className="tv-lan-alert">{error}</p>}
      {loading && peers.length === 0 ? (
        <p role="status" className="tv-lan-muted">{tr("common.loadingPending")}</p>
      ) : peers.length === 0 ? (
        <div className="tv-lan-empty">
          <p>{tr("lan.handoffNoDevices")}</p>
          <p className="tv-lan-empty-sub">{tr("lan.emptyHint")}</p>
        </div>
      ) : (
        <>
          <p className="tv-lan-section-label">{tr("lan.handoffSelectDevice")}</p>
          <div className="tv-lan-peer-list" data-tv-region="handoff-peers" data-tv-columns="1">
            {peers.map((peer, idx) => {
              const key = peer.deviceId || peer.pairId || `${peer.ip}:${peer.port}`;
              const isSending = sendingId === key;
              return (
                <button
                  key={key}
                  className="tv-lan-peer-btn"
                  data-tv-focus={`handoff-peer-${key}`}
                  data-tv-initial={idx === 0 ? "" : undefined}
                  disabled={Boolean(sendingId)}
                  onClick={() => void sendToPeer(peer)}
                >
                  <span className="tv-lan-peer-main">
                    <span className="tv-lan-orb is-sm">
                      <DeviceGlyph kind={peer.kind} />
                    </span>
                    <span className="tv-lan-peer-copy">
                      <strong>{trDynamic(peer.name)}</strong>
                      <small>{[deviceKindLabel(peer.kind), peer.ip].filter(Boolean).join(" · ")}</small>
                    </span>
                  </span>
                  <span className="tv-lan-peer-state">
                    {isSending
                      ? tr("common.loadingPending")
                      : peer.online
                        ? tr("lan.statusOnline")
                        : tr("lan.statusPaired")}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </TvModal>
  );
}
