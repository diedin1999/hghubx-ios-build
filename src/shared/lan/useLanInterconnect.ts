import { useCallback, useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  api,
  APP_VERSION,
  type TvBidirectionalSyncResult,
  type TvSyncData,
} from "../api/api";
import { formatUserError } from "../api/errorFormat";
import { N_, tr, trDynamic } from "../i18n";
import { parseLanQrTarget, setKnownLocalLanIps } from "../lib/qrDecode";
import { readLanBgSync, writeLanBgSync } from "../storage/storage";
import { mergeAndSortLanPeers } from "./peers";
import { setActiveLanSessionSnapshot } from "./activeSession";
import {
  LAN_EVENTS,
  type LanActiveSession,
  type LanConnectResult,
  type LanCookiePushReport,
  type LanDeviceConfig,
  type LanDeviceKind,
  type LanDiscoveredPeer,
  type LanEdition,
  type LanHandoffEvent,
  type LanHandoffPayload,
  type LanHandoffResult,
  type LanIncomingRequest,
  type LanOutgoingSas,
  type LanPairedPeerSummary,
  type LanPeerCatalog,
  type LanSessionClosedEvent,
  type LanSessionConnectedEvent,
  type LanSessionInfo,
  type LanSourcesReceivedEvent,
  type LanSourceTransferReport,
  type LanSyncPayload,
  type LanSyncReceivedEvent,
  type LanSyncStateResult,
  type SourceCookiesUpdatedEvent,
} from "./types";

const HIDDEN_STOP_DELAY_MS = 10_000;

export type { LanActiveSession };

export type LanSyncSelection = {
  /** Include source-scoped watch history & favorites. Default `true`. */
  libraries?: boolean;
  /** Optional subset of source IDs to include in `libraries` and `sourceOrg`. */
  librarySourceIds?: string[];
  /** Include content tag preferences (`blockedTags` / `pinnedTags`). Default `true`. */
  contentPrefs?: boolean;
  /** Include source organization (`group` / `note` / `pinned`). Default `true`. */
  sourceOrg?: boolean;
  /** Include playback preferences (`preferHevc` / `autoLine` / `lineBySource`). Default `true`. */
  playbackPrefs?: boolean;
};

export type LanLegacySyncAdapter = {
  buildLegacySyncData?: () => TvSyncData | null | Promise<TvSyncData | null>;
  applyLegacySyncResult?: (res: TvBidirectionalSyncResult) => void | string | Promise<void | string>;
  hasActiveSource?: () => boolean;
};

export type UseLanInterconnectOptions = {
  /** Whether the LAN interconnect view is mounted and active. Default `true`. */
  enabled?: boolean;
  edition: LanEdition;
  deviceKind: LanDeviceKind;
  defaultDeviceName?: string;
  getLocalSnapshot: () => LanSyncPayload | Promise<LanSyncPayload>;
  applyIncomingSync: (
    payload: LanSyncPayload,
    meta?: { fromDeviceId?: string; fromName?: string },
  ) => void | string | Promise<void | string>;
  onSourcesChanged?: (event?: { importedCount: number; fromName?: string }) => void | Promise<void>;
  onCookiesReceived?: (event: SourceCookiesUpdatedEvent) => void;
  onHandoffReceived?: (event: LanHandoffEvent) => void;
  legacy?: LanLegacySyncAdapter;
};

export type LanInterconnectHandle = {
  sessionInfo: LanSessionInfo | null;
  config: LanDeviceConfig | null;
  peers: LanDiscoveredPeer[];
  pairedPeers: LanPairedPeerSummary[];
  activeSession: LanActiveSession | null;
  catalog: LanPeerCatalog | null;
  incomingRequest: LanIncomingRequest | null;
  outgoingSas: LanOutgoingSas | null;
  lastHandoff: LanHandoffEvent | null;
  busy: boolean;
  error: string;
  notice: string;
  clearError: () => void;
  clearNotice: () => void;
  clearLastHandoff: () => void;
  refresh: () => Promise<LanDiscoveredPeer[]>;
  updateConfig: (patch: { deviceName?: string; allowBackground?: boolean }) => Promise<LanDeviceConfig>;
  connectPeer: (
    peer: LanDiscoveredPeer,
    opts?: { code?: string; token?: string; wantRemember?: boolean },
  ) => Promise<LanConnectResult>;
  connectManualOrQr: (
    rawInput: string,
    opts?: { code?: string; wantRemember?: boolean },
  ) => Promise<LanConnectResult>;
  cancelConnect: () => Promise<void>;
  respondIncoming: (accept: boolean, remember?: boolean) => Promise<void>;
  disconnect: () => Promise<void>;
  loadCatalog: () => Promise<LanPeerCatalog | null>;
  pushSources: (
    sourceIds: string[],
    opts?: { overwriteConflicts?: boolean; activateFirstIfNone?: boolean; includeCookies?: boolean },
  ) => Promise<LanSourceTransferReport>;
  pushSourceCookies: (sourceId: string) => Promise<LanCookiePushReport>;
  pullSources: (
    sourceIds: string[],
    opts?: { overwriteConflicts?: boolean },
  ) => Promise<LanSourceTransferReport>;
  syncSelected: (selection?: LanSyncSelection) => Promise<LanSyncStateResult>;
  unpairPeer: (pairId: string) => Promise<void>;
  sendHandoff: (
    payload: LanHandoffPayload,
    target?: { sessionId?: string | null; pairId?: string | null; ip?: string | null; port?: number | null },
  ) => Promise<LanHandoffResult>;
};

export { mergeAndSortLanPeers };

function filterSyncPayload(snapshot: LanSyncPayload, selection?: LanSyncSelection): LanSyncPayload {
  if (!selection) return snapshot;
  const out: LanSyncPayload = {};
  const includeLibraries = selection.libraries !== false;
  const includeContentPrefs = selection.contentPrefs !== false;
  const includeSourceOrg = selection.sourceOrg !== false;
  const includePlaybackPrefs = selection.playbackPrefs !== false;
  const subset = selection.librarySourceIds ? new Set(selection.librarySourceIds) : null;

  if (includeLibraries && snapshot.libraries) {
    if (subset) {
      const filtered: NonNullable<LanSyncPayload["libraries"]> = {};
      for (const [sid, bucket] of Object.entries(snapshot.libraries)) {
        if (subset.has(sid)) filtered[sid] = bucket;
      }
      if (Object.keys(filtered).length) out.libraries = filtered;
    } else {
      out.libraries = snapshot.libraries;
    }
  }
  if (includeContentPrefs && snapshot.contentPrefs) {
    out.contentPrefs = snapshot.contentPrefs;
  }
  if (includeSourceOrg && snapshot.sourceOrg) {
    if (subset) {
      const filtered: NonNullable<LanSyncPayload["sourceOrg"]> = {};
      for (const [sid, entry] of Object.entries(snapshot.sourceOrg)) {
        if (subset.has(sid)) filtered[sid] = entry;
      }
      if (Object.keys(filtered).length) out.sourceOrg = filtered;
    } else {
      out.sourceOrg = snapshot.sourceOrg;
    }
  }
  if (includePlaybackPrefs && snapshot.playbackPrefs) {
    out.playbackPrefs = snapshot.playbackPrefs;
  }
  return out;
}

function errorMessage(err: unknown): string {
  return formatUserError(err, N_("common.failed"));
}

/**
 * Cross-edition React hook for symmetric LAN Interconnect (Mobile, Desktop, and Android TV).
 * Purely adapter-driven so `src/shared/` never imports from `src/features/` or `src/tv/`.
 */
export function useLanInterconnect(options: UseLanInterconnectOptions): LanInterconnectHandle {
  const { enabled = true, edition, deviceKind, defaultDeviceName } = options;

  const [sessionInfo, setSessionInfo] = useState<LanSessionInfo | null>(null);
  const [config, setConfig] = useState<LanDeviceConfig | null>(null);
  const [peers, setPeers] = useState<LanDiscoveredPeer[]>([]);
  const [pairedPeers, setPairedPeers] = useState<LanPairedPeerSummary[]>([]);
  const [activeSession, setActiveSession] = useState<LanActiveSession | null>(null);
  const [catalog, setCatalog] = useState<LanPeerCatalog | null>(null);
  const [incomingRequest, setIncomingRequest] = useState<LanIncomingRequest | null>(null);
  const [outgoingSas, setOutgoingSas] = useState<LanOutgoingSas | null>(null);
  const [lastHandoff, setLastHandoff] = useState<LanHandoffEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const mountedRef = useRef(true);
  const lifecycleGenRef = useRef(0);
  const hiddenTimerRef = useRef<number | undefined>(undefined);
  const stoppedForHiddenRef = useRef(false);

  const discoveredRef = useRef<LanDiscoveredPeer[]>([]);
  const pairedRef = useRef<LanPairedPeerSummary[]>([]);
  const sessionInfoRef = useRef<LanSessionInfo | null>(null);
  const configRef = useRef<LanDeviceConfig | null>(null);
  const activeSessionRef = useRef<LanActiveSession | null>(null);
  const incomingRequestRef = useRef<LanIncomingRequest | null>(null);
  const outgoingSasRef = useRef<LanOutgoingSas | null>(null);

  sessionInfoRef.current = sessionInfo;
  configRef.current = config;
  activeSessionRef.current = activeSession;
  incomingRequestRef.current = incomingRequest;
  outgoingSasRef.current = outgoingSas;

  useEffect(() => {
    const ips = sessionInfo?.ips?.length
      ? sessionInfo.ips
      : sessionInfo?.ip
        ? [sessionInfo.ip]
        : [];
    setKnownLocalLanIps(ips);
  }, [sessionInfo]);

  const rebuildPeers = useCallback((
    nextDiscovered?: LanDiscoveredPeer[],
    nextPaired?: LanPairedPeerSummary[],
  ): LanDiscoveredPeer[] => {
    if (nextDiscovered) discoveredRef.current = nextDiscovered;
    if (nextPaired) {
      pairedRef.current = nextPaired;
      if (mountedRef.current) setPairedPeers(nextPaired);
    }
    const merged = mergeAndSortLanPeers(discoveredRef.current, pairedRef.current);
    if (mountedRef.current) setPeers(merged);
    return merged;
  }, []);

  const pushLocalSnapshot = useCallback(async (): Promise<LanSyncPayload | null> => {
    try {
      const snap = await optionsRef.current.getLocalSnapshot();
      await api.lanUpdateLocalSnapshot(snap).catch(() => {});
      return snap;
    } catch {
      return null;
    }
  }, []);

  const loadCatalogFor = useCallback(async (sessionId: string): Promise<LanPeerCatalog | null> => {
    const cat = await api.lanFetchPeerCatalog(sessionId);
    if (mountedRef.current && activeSessionRef.current?.sessionId === sessionId) {
      setCatalog(cat);
    }
    return cat;
  }, []);

  const refreshPeers = useCallback(async (): Promise<LanDiscoveredPeer[]> => {
    const [pairedList, discoveredList] = await Promise.all([
      api.lanListPeers().catch(() => pairedRef.current),
      api.lanDiscoverRefresh().catch(() => discoveredRef.current),
    ]);
    const merged = rebuildPeers(discoveredList, pairedList);
    if (activeSessionRef.current?.sessionId) {
      void loadCatalogFor(activeSessionRef.current.sessionId).catch(() => {});
    }
    return merged;
  }, [rebuildPeers, loadCatalogFor]);

  const refresh = useCallback(async (): Promise<LanDiscoveredPeer[]> => {
    const gen = lifecycleGenRef.current;
    if (!sessionInfoRef.current?.ip) {
      const allowBg = configRef.current?.allowBackground ?? readLanBgSync();
      const nextInfo = await api.lanSessionStart({
        deviceName: null,
        deviceKind,
        edition,
        appVersion: APP_VERSION,
        discoverable: true,
        allowBackground: allowBg,
      }).catch(() => null);
      if (!mountedRef.current || lifecycleGenRef.current !== gen) {
        return discoveredRef.current;
      }
      if (nextInfo) {
        sessionInfoRef.current = nextInfo;
        setSessionInfo(nextInfo);
        writeLanBgSync(nextInfo.allowBackground);
        setConfig((prev) => ({
          deviceId: nextInfo.deviceId,
          deviceName: nextInfo.deviceName,
          allowBackground: nextInfo.allowBackground ?? prev?.allowBackground ?? allowBg,
        }));
        if (nextInfo.localNetworkError) {
          setError(trDynamic(nextInfo.localNetworkError));
        }
      }
    }
    return refreshPeers();
  }, [deviceKind, edition, refreshPeers]);

  const startSession = useCallback(async (gen: number) => {
    try {
      const savedConfig = await api.lanGetConfig().catch(() => null);
      if (!mountedRef.current || lifecycleGenRef.current !== gen) return;
      const allowBg = savedConfig ? savedConfig.allowBackground : readLanBgSync();
      if (savedConfig) {
        writeLanBgSync(savedConfig.allowBackground);
      }

      const info = await api.lanSessionStart({
        deviceName: null,
        deviceKind,
        edition,
        appVersion: APP_VERSION,
        discoverable: true,
        allowBackground: allowBg,
      });
      if (!mountedRef.current || lifecycleGenRef.current !== gen) return;
      sessionInfoRef.current = info;
      setSessionInfo(info);
      writeLanBgSync(info.allowBackground);
      setConfig((prev) => ({
        deviceId: info.deviceId,
        deviceName: info.deviceName,
        allowBackground: info.allowBackground ?? prev?.allowBackground ?? allowBg,
      }));
      if (info.localNetworkError) {
        setError(trDynamic(info.localNetworkError));
      }
      await pushLocalSnapshot();
      if (!mountedRef.current || lifecycleGenRef.current !== gen) return;
      await refreshPeers();
    } catch (err) {
      if (mountedRef.current && lifecycleGenRef.current === gen) {
        setError(errorMessage(err));
      }
    }
  }, [defaultDeviceName, deviceKind, edition, pushLocalSnapshot, refreshPeers]);

  useEffect(() => {
    mountedRef.current = true;
    if (!enabled) {
      activeSessionRef.current = null;
      if (!(configRef.current?.allowBackground ?? readLanBgSync())) {
        setActiveLanSessionSnapshot(null);
      }
      setSessionInfo(null);
      setActiveSession(null);
      setCatalog(null);
      setIncomingRequest(null);
      setOutgoingSas(null);
      return () => {
        mountedRef.current = false;
      };
    }

    const gen = ++lifecycleGenRef.current;
    stoppedForHiddenRef.current = false;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const register = <T,>(eventName: string, handler: (payload: T) => void) => {
      void listen<T>(eventName, (event) => {
        if (disposed || lifecycleGenRef.current !== gen) return;
        if (event.payload !== undefined) handler(event.payload);
      })
        .then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        })
        .catch(() => {});
    };

    register<LanDiscoveredPeer[]>(LAN_EVENTS.peersChanged, (list) => {
      if (Array.isArray(list)) rebuildPeers(list);
    });

    register<LanIncomingRequest>(LAN_EVENTS.incomingRequest, (req) => {
      setIncomingRequest(req);
    });

    register<LanOutgoingSas>(LAN_EVENTS.outgoingSas, (sas) => {
      setOutgoingSas(sas);
    });

    register<LanSessionConnectedEvent>(LAN_EVENTS.sessionConnected, (ev) => {
      const next: LanActiveSession = {
        sessionId: ev.sessionId,
        peer: ev.peer,
        pairId: ev.pairId ?? null,
        sas: ev.sas ?? null,
      };
      activeSessionRef.current = next;
      setActiveLanSessionSnapshot(next);
      setActiveSession(next);
      setIncomingRequest(null);
      setOutgoingSas(null);
      setError("");
      void pushLocalSnapshot();
      void loadCatalogFor(ev.sessionId).catch(() => {});
      if (ev.pairId) {
        void api.lanListPeers().then((list) => {
          if (!disposed && lifecycleGenRef.current === gen) rebuildPeers(undefined, list);
        }).catch(() => {});
      }
    });

    register<LanSessionClosedEvent>(LAN_EVENTS.sessionClosed, (ev) => {
      if (activeSessionRef.current?.sessionId && ev.sessionId && activeSessionRef.current.sessionId !== ev.sessionId) {
        return;
      }
      activeSessionRef.current = null;
      setActiveLanSessionSnapshot(null);
      setActiveSession(null);
      setCatalog(null);
      setOutgoingSas(null);
      if (ev.reason === "peer_closed") {
        setNotice(tr("lan.peerDisconnected"));
      } else {
        setNotice("");
      }
    });

    register<LanSourcesReceivedEvent>(LAN_EVENTS.sourcesReceived, (ev) => {
      const importedCount = Array.isArray(ev.imported) ? ev.imported.length : 0;
      if (importedCount > 0) {
        void optionsRef.current.onSourcesChanged?.({ importedCount, fromName: ev.fromName });
      }
      if (activeSessionRef.current?.sessionId) {
        void loadCatalogFor(activeSessionRef.current.sessionId).catch(() => {});
      }
    });

    register<LanSyncReceivedEvent>(LAN_EVENTS.syncReceived, (ev) => {
      void Promise.resolve(
        optionsRef.current.applyIncomingSync(ev.payload, {
          fromDeviceId: ev.fromDeviceId,
          fromName: ev.fromName,
        }),
      )
        .then((summary) => {
          if (!disposed && typeof summary === "string" && summary) {
            setNotice(summary);
          }
        })
        .catch((err) => {
          if (!disposed) setError(errorMessage(err));
        });
    });

    register<LanHandoffEvent>(LAN_EVENTS.handoff, (ev) => {
      setLastHandoff(ev);
      optionsRef.current.onHandoffReceived?.(ev);
    });

    register<SourceCookiesUpdatedEvent>(LAN_EVENTS.sourceCookiesUpdated, (ev) => {
      if (!ev.fromLan) return;
      const label = ev.sourceName?.trim() || ev.sourceId?.trim() || "";
      if (label) {
        setNotice(tr("lan.cookiesReceivedToast", label, ev.cookieCount));
      }
      optionsRef.current.onCookiesReceived?.(ev);
    });

    void startSession(gen);

    const clearHiddenTimer = () => {
      if (hiddenTimerRef.current !== undefined) {
        window.clearTimeout(hiddenTimerRef.current);
        hiddenTimerRef.current = undefined;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearHiddenTimer();
        hiddenTimerRef.current = window.setTimeout(() => {
          hiddenTimerRef.current = undefined;
          if (disposed || document.visibilityState !== "hidden") return;
          stoppedForHiddenRef.current = true;
          void api.lanSessionStop({ keepBackground: true }).catch(() => {});
        }, HIDDEN_STOP_DELAY_MS);
        return;
      }
      clearHiddenTimer();
      if ((stoppedForHiddenRef.current || !sessionInfoRef.current?.ip) && !disposed) {
        stoppedForHiddenRef.current = false;
        void startSession(gen);
      }
    };

    const onOnline = () => {
      if (!disposed && !sessionInfoRef.current?.ip) {
        void startSession(gen);
      }
    };

    const onPageHide = () => {
      clearHiddenTimer();
      stoppedForHiddenRef.current = true;
      void api.lanSessionStop({ keepBackground: true }).catch(() => {});
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    window.addEventListener("pagehide", onPageHide);

    return () => {
      disposed = true;
      mountedRef.current = false;
      lifecycleGenRef.current++;
      clearHiddenTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pagehide", onPageHide);
      for (const unlisten of unlisteners) {
        try { unlisten(); } catch { /* ignore */ }
      }
      if (!(configRef.current?.allowBackground ?? readLanBgSync())) {
        setActiveLanSessionSnapshot(null);
      }
      void api.lanSessionStop({ keepBackground: true }).catch(() => {});
    };
  }, [enabled, startSession, rebuildPeers, pushLocalSnapshot, loadCatalogFor]);

  const updateConfig = useCallback(async (patch: { deviceName?: string; allowBackground?: boolean }) => {
    setError("");
    const next = await api.lanSessionUpdateConfig({
      deviceName: patch.deviceName ?? null,
      allowBackground: patch.allowBackground ?? null,
    });
    writeLanBgSync(next.allowBackground);
    if (mountedRef.current) {
      setConfig(next);
      setSessionInfo((prev) =>
        prev
          ? { ...prev, deviceName: next.deviceName, allowBackground: next.allowBackground }
          : prev,
      );
    }
    return next;
  }, []);

  const connectLegacyV1Peer = useCallback(async (
    peer: LanDiscoveredPeer,
    opts?: { code?: string; token?: string; url?: string },
  ): Promise<LanConnectResult> => {
    const legacy = optionsRef.current.legacy;
    const syncData = (await legacy?.buildLegacySyncData?.()) ?? null;
    const includeSource = legacy?.hasActiveSource?.() ?? true;
    const localName = configRef.current?.deviceName || defaultDeviceName || "HGhubX";

    let res: TvBidirectionalSyncResult;
    if (peer.paired && peer.pairId) {
      res = await api.tvPeerSync(peer.pairId, peer.ip || null, peer.port || null, includeSource, syncData);
    } else if (opts?.url || opts?.token) {
      const targetUrl = opts.url || `http://${peer.ip}:${peer.port}/?t=${encodeURIComponent(opts.token!)}`;
      res = await api.tvPeerPairQr(targetUrl, localName, includeSource, syncData);
    } else if (opts?.code) {
      res = await api.tvPeerPairCode(peer.ip, peer.port, opts.code, localName, includeSource, syncData);
    } else {
      throw new Error(tr("lan.legacyCodePrompt"));
    }

    const summary = await legacy?.applyLegacySyncResult?.(res);
    if (res.importedSourceFromTv) {
      await optionsRef.current.onSourcesChanged?.({ importedCount: 1, fromName: res.tvName });
    }
    if (mountedRef.current && typeof summary === "string" && summary) {
      setNotice(summary);
    }
    await refresh();
    return {
      status: "connected",
      pairId: res.pairId ?? peer.pairId ?? null,
      peer: {
        ...peer,
        name: res.tvName || peer.name,
        ip: res.tvIp || peer.ip,
        paired: Boolean(res.pairId || peer.paired),
        pairId: res.pairId ?? peer.pairId ?? null,
        protocolVersion: 1,
      },
    };
  }, [defaultDeviceName, refresh]);

  const connectPeer = useCallback(async (
    peer: LanDiscoveredPeer,
    opts?: { code?: string; token?: string; wantRemember?: boolean },
  ): Promise<LanConnectResult> => {
    setBusy(true);
    setError("");
    setOutgoingSas(null);
    try {
      if (peer.protocolVersion === 1) {
        return await connectLegacyV1Peer(peer, opts);
      }
      await pushLocalSnapshot();
      const res = await api.lanConnect({
        ip: peer.ip,
        port: peer.port,
        deviceId: peer.deviceId || null,
        pairId: peer.pairId ?? null,
        code: opts?.code ?? null,
        token: opts?.token ?? null,
        wantRemember: opts?.wantRemember ?? true,
      });
      if (mountedRef.current) setOutgoingSas(null);
      if (res.status === "connected" && res.sessionId) {
        const next: LanActiveSession = {
          sessionId: res.sessionId,
          peer: res.peer ?? peer,
          pairId: res.pairId ?? peer.pairId ?? null,
          sas: res.sas ?? null,
        };
        activeSessionRef.current = next;
        setActiveLanSessionSnapshot(next);
        if (mountedRef.current) setActiveSession(next);
        await loadCatalogFor(res.sessionId).catch(() => null);
        if (res.pairId) {
          void api.lanListPeers().then((list) => rebuildPeers(undefined, list)).catch(() => {});
        }
      }
      return res;
    } catch (err) {
      const msg = errorMessage(err);
      if (mountedRef.current) {
        setOutgoingSas(null);
        setError(msg);
      }
      throw err;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [connectLegacyV1Peer, pushLocalSnapshot, loadCatalogFor, rebuildPeers]);

  const connectManualOrQr = useCallback(async (
    rawInput: string,
    opts?: { code?: string; wantRemember?: boolean },
  ): Promise<LanConnectResult> => {
    const target = parseLanQrTarget(rawInput, sessionInfoRef.current?.ips);
    if (!target) {
      const err = new Error(tr("error.lanInvalidAddressOrQr"));
      if (mountedRef.current) setError(err.message);
      throw err;
    }
    const effectiveCode = opts?.code?.trim() || target.code;
    if (target.protocolVersion === 1) {
      setBusy(true);
      setError("");
      try {
        const syntheticPeer: LanDiscoveredPeer = {
          deviceId: "",
          name: target.ip,
          kind: "tv",
          edition: "tv",
          appVersion: "",
          ip: target.ip,
          port: target.port,
          protocolVersion: 1,
          paired: false,
          pairId: null,
          lastSeenAt: Date.now(),
          online: true,
          caps: [],
        };
        return await connectLegacyV1Peer(syntheticPeer, {
          url: target.url,
          token: target.token,
          code: effectiveCode,
        });
      } catch (err) {
        if (mountedRef.current) setError(errorMessage(err));
        throw err;
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    }

    setBusy(true);
    setError("");
    setOutgoingSas(null);
    try {
      await pushLocalSnapshot();
      const res = await api.lanConnect({
        ip: target.ip,
        port: target.port,
        token: target.token ?? null,
        code: effectiveCode ?? null,
        wantRemember: opts?.wantRemember ?? true,
      });
      if (mountedRef.current) setOutgoingSas(null);
      if (res.status === "connected" && res.sessionId) {
        const fallbackPeer: LanDiscoveredPeer = {
          deviceId: "",
          name: target.ip,
          kind: "desktop",
          edition: "standard",
          appVersion: "",
          ip: target.ip,
          port: target.port,
          protocolVersion: 2,
          paired: Boolean(res.pairId),
          pairId: res.pairId ?? null,
          lastSeenAt: Date.now(),
          online: true,
          caps: [],
        };
        const next: LanActiveSession = {
          sessionId: res.sessionId,
          peer: res.peer ?? fallbackPeer,
          pairId: res.pairId ?? null,
          sas: res.sas ?? null,
        };
        activeSessionRef.current = next;
        setActiveLanSessionSnapshot(next);
        if (mountedRef.current) setActiveSession(next);
        await loadCatalogFor(res.sessionId).catch(() => null);
        if (res.pairId) {
          void api.lanListPeers().then((list) => rebuildPeers(undefined, list)).catch(() => {});
        }
      }
      return res;
    } catch (err) {
      if (mountedRef.current) {
        setOutgoingSas(null);
        setError(errorMessage(err));
      }
      throw err;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [connectLegacyV1Peer, pushLocalSnapshot, loadCatalogFor, rebuildPeers]);

  const cancelConnect = useCallback(async () => {
    const reqId = outgoingSasRef.current?.reqId;
    if (mountedRef.current) setOutgoingSas(null);
    if (!reqId) return;
    await api.lanConnectCancel(reqId).catch(() => {});
  }, []);

  const respondIncoming = useCallback(async (accept: boolean, remember = true) => {
    const req = incomingRequestRef.current;
    if (!req) return;
    setError("");
    if (accept) {
      await pushLocalSnapshot();
    }
    try {
      await api.lanRespondRequest(req.reqId, accept, remember);
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      throw err;
    } finally {
      if (mountedRef.current && incomingRequestRef.current?.reqId === req.reqId) {
        setIncomingRequest(null);
      }
    }
  }, [pushLocalSnapshot]);

  const disconnect = useCallback(async () => {
    const sid = activeSessionRef.current?.sessionId;
    activeSessionRef.current = null;
    setActiveLanSessionSnapshot(null);
    if (mountedRef.current) {
      setActiveSession(null);
      setCatalog(null);
      setOutgoingSas(null);
    }
    if (!sid) return;
    await api.lanDisconnect(sid).catch(() => {});
  }, []);

  const loadCatalog = useCallback(async (): Promise<LanPeerCatalog | null> => {
    const sid = activeSessionRef.current?.sessionId;
    if (!sid) return null;
    setError("");
    try {
      return await loadCatalogFor(sid);
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      throw err;
    }
  }, [loadCatalogFor]);

  const pushSources = useCallback(async (
    sourceIds: string[],
    opts?: { overwriteConflicts?: boolean; activateFirstIfNone?: boolean; includeCookies?: boolean },
  ): Promise<LanSourceTransferReport> => {
    const sid = activeSessionRef.current?.sessionId;
    if (!sid) throw new Error(tr("error.lanNotConnected"));
    setBusy(true);
    setError("");
    try {
      const report = await api.lanPushSources(sid, sourceIds, opts);
      await loadCatalogFor(sid).catch(() => null);
      return report;
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      throw err;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [loadCatalogFor]);

  const pushSourceCookies = useCallback(async (sourceId: string): Promise<LanCookiePushReport> => {
    const sid = activeSessionRef.current?.sessionId;
    if (!sid) throw new Error(tr("error.lanNotConnected"));
    setBusy(true);
    setError("");
    try {
      return await api.lanPushSourceCookies(sid, sourceId);
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      throw err;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  const pullSources = useCallback(async (
    sourceIds: string[],
    opts?: { overwriteConflicts?: boolean },
  ): Promise<LanSourceTransferReport> => {
    const sid = activeSessionRef.current?.sessionId;
    if (!sid) throw new Error(tr("error.lanNotConnected"));
    setBusy(true);
    setError("");
    try {
      const report = await api.lanPullSources(sid, sourceIds, opts);
      if (report.imported.length > 0) {
        await optionsRef.current.onSourcesChanged?.({
          importedCount: report.imported.length,
          fromName: activeSessionRef.current?.peer.name,
        });
      }
      await loadCatalogFor(sid).catch(() => null);
      return report;
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      throw err;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [loadCatalogFor]);

  const syncSelected = useCallback(async (selection?: LanSyncSelection): Promise<LanSyncStateResult> => {
    const session = activeSessionRef.current;
    if (!session) throw new Error(tr("error.lanNotConnected"));
    setBusy(true);
    setError("");
    try {
      const fullSnapshot = await optionsRef.current.getLocalSnapshot();
      await api.lanUpdateLocalSnapshot(fullSnapshot).catch(() => {});
      const payload = filterSyncPayload(fullSnapshot, selection);
      const res = await api.lanSyncState(session.sessionId, payload);
      if (res.remotePayload) {
        const filteredRemote = filterSyncPayload(res.remotePayload, selection);
        const summary = await optionsRef.current.applyIncomingSync(filteredRemote, {
          fromDeviceId: session.peer.deviceId,
          fromName: session.peer.name,
        });
        if (mountedRef.current && typeof summary === "string" && summary) {
          setNotice(summary);
        }
      }
      void api.lanListPeers().then((list) => rebuildPeers(undefined, list)).catch(() => {});
      return res;
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      throw err;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [rebuildPeers]);

  const unpairPeer = useCallback(async (pairId: string) => {
    setError("");
    await api.lanUnpairPeer(pairId);
    if (activeSessionRef.current?.pairId === pairId && mountedRef.current) {
      const updated = { ...activeSessionRef.current, pairId: null };
      activeSessionRef.current = updated;
      setActiveSession(updated);
    }
    await refresh();
  }, [refresh]);

  const sendHandoff = useCallback(async (
    payload: LanHandoffPayload,
    target?: { sessionId?: string | null; pairId?: string | null; ip?: string | null; port?: number | null },
  ): Promise<LanHandoffResult> => {
    setError("");
    const resolved = target ?? { sessionId: activeSessionRef.current?.sessionId ?? null };
    try {
      return await api.lanSendHandoff({
        sessionId: resolved.sessionId ?? null,
        pairId: resolved.pairId ?? null,
        ip: resolved.ip ?? null,
        port: resolved.port ?? null,
        payload,
      });
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      throw err;
    }
  }, []);

  const clearError = useCallback(() => setError(""), []);
  const clearNotice = useCallback(() => setNotice(""), []);
  const clearLastHandoff = useCallback(() => setLastHandoff(null), []);

  return {
    sessionInfo,
    config,
    peers,
    pairedPeers,
    activeSession,
    catalog,
    incomingRequest,
    outgoingSas,
    lastHandoff,
    busy,
    error,
    notice,
    clearError,
    clearNotice,
    clearLastHandoff,
    refresh,
    updateConfig,
    connectPeer,
    connectManualOrQr,
    cancelConnect,
    respondIncoming,
    disconnect,
    loadCatalog,
    pushSources,
    pushSourceCookies,
    pullSources,
    syncSelected,
    unpairPeer,
    sendHandoff,
  };
}
