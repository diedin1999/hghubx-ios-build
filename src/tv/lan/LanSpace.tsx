import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { tr, trDynamic } from "../../shared/i18n";
import type { LanDeviceKind, LanDiscoveredPeer } from "../../shared/lan/types";

/** Peers that fit on the circular radar arc; more than this falls back to one scrolling row. */
const ARC_MAX = 4;

// Upper-semicircle angle presets (degrees, -90 = straight up) ordered strictly left-to-right
// so D-pad Left/Right sweeps in visual order and Down always reaches this device at the centre.
const ARC_ANGLES: Record<number, number[]> = {
  1: [-90],
  2: [-140, -40],
  3: [-156, -90, -24],
  4: [-172, -118, -62, -8],
};

export function deviceKindLabel(kind: LanDeviceKind): string {
  if (kind === "phone") return tr("lan.devicePhone");
  if (kind === "desktop") return tr("lan.deviceDesktop");
  return tr("lan.deviceTv");
}

export function peerStableKey(peer: LanDiscoveredPeer): string {
  return peer.deviceId || peer.pairId || `${peer.ip}:${peer.port}`;
}

/** Authored device glyphs, one stroke weight, drawn on a 24-unit grid. */
export function DeviceGlyph({ kind }: { kind: LanDeviceKind }) {
  return (
    <svg className="tv-lan-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {kind === "phone" ? (
        <>
          <rect x="7" y="2.75" width="10" height="18.5" rx="2.4" />
          <path d="M10.75 18.1h2.5" />
        </>
      ) : kind === "desktop" ? (
        <>
          <rect x="3" y="4" width="18" height="12" rx="1.8" />
          <path d="M12 16v4M8.5 20.25h7" />
        </>
      ) : (
        <>
          <rect x="2.5" y="5.5" width="19" height="12.5" rx="2" />
          <path d="M8 21h8M9 2.75l3 2.6 3-2.6" />
        </>
      )}
    </svg>
  );
}

type StageMetrics = { w: number; h: number; rem: number };

function computeTvCircleLayout(m: StageMetrics, peerCount: number, empty: boolean, dense: boolean) {
  const { w, h, rem } = m;
  const selfOrbR = 1.7 * rem;
  const nodeOrbR = 1.4 * rem;
  const nodeHalfW = 2.8 * rem;
  const cx = Math.round(w / 2);

  if (empty) {
    const cy = Math.round(h * 0.48);
    const maxRVert = Math.min(cy - Math.ceil(0.45 * rem), h - cy - Math.ceil(0.45 * rem));
    const maxRHoriz = Math.floor(w / 2 - 0.8 * rem);
    const outerR = Math.max(
      Math.round(selfOrbR * 1.75),
      Math.min(maxRVert, maxRHoriz, Math.round(5.8 * rem)),
    );
    const innerR = Math.round(outerR * 0.62);
    return { cx, cy, outerR, innerR, selfOrbR, nodeOrbR, points: [] as { x: number; y: number }[] };
  }

  const cy = Math.round(h * 0.53);
  const topClear = Math.ceil(nodeOrbR + 0.35 * rem);
  const maxRTop = cy - topClear;
  const maxRBottom = h - cy - Math.ceil(0.45 * rem);
  const maxRHoriz = Math.floor(w / 2 - nodeHalfW - 0.35 * rem);
  const outerR = Math.max(
    Math.round(selfOrbR * 2.0),
    Math.min(maxRTop, maxRBottom, maxRHoriz, Math.round(6.1 * rem)),
  );
  const innerR = Math.round(outerR * 0.62);

  if (dense || peerCount === 0) {
    return { cx, cy, outerR, innerR, selfOrbR, nodeOrbR, points: [] as { x: number; y: number }[] };
  }

  const angles = ARC_ANGLES[peerCount] ?? ARC_ANGLES[4];
  const minX = Math.ceil(nodeHalfW + 0.3 * rem);
  const maxX = Math.floor(w - nodeHalfW - 0.3 * rem);
  const points = angles.map((deg) => {
    const rad = (deg * Math.PI) / 180;
    const rawX = cx + outerR * Math.cos(rad);
    const rawY = cy + outerR * Math.sin(rad);
    return {
      x: Math.round(Math.min(maxX, Math.max(minX, rawX))),
      y: Math.round(Math.max(topClear, rawY)),
    };
  });

  return { cx, cy, outerR, innerR, selfOrbR, nodeOrbR, points };
}

type Props = {
  peers: LanDiscoveredPeer[];
  offline: LanDiscoveredPeer[];
  selfName: string;
  selfIp: string;
  isConnected: (peer: LanDiscoveredPeer) => boolean;
  onPeer: (peer: LanDiscoveredPeer) => void;
  onSelf: () => void;
  busy: boolean;
};

export default function LanSpace({ peers, offline, selfName, selfIp, isConnected, onPeer, onSelf, busy }: Props) {
  const stageRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(false);
  const [metrics, setMetrics] = useState<StageMetrics>({ w: 600, h: 356, rem: 24 });
  const [docHidden, setDocHidden] = useState(() => typeof document !== "undefined" && document.hidden);

  const dense = peers.length > ARC_MAX;
  const empty = peers.length === 0;

  useEffect(() => {
    const syncVisibility = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  const measure = useCallback(() => {
    const el = stageRef.current;
    if (!el) return;
    const w = Math.floor(el.clientWidth);
    const h = Math.floor(el.clientHeight);
    const rem = parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 24;
    if (w > 0 && h > 0) {
      setMetrics((prev) => (prev.w === w && prev.h === h && Math.abs(prev.rem - rem) < 0.1 ? prev : { w, h, rem }));
    }
  }, []);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    measure();
    window.addEventListener("resize", measure);
    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      window.removeEventListener("resize", measure);
      ro.disconnect();
    };
  }, [measure]);

  useLayoutEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    measure();
  }, [empty, dense, measure]);

  const geom = computeTvCircleLayout(metrics, peers.length, empty, dense);
  const connectedIndex = dense ? -1 : peers.findIndex(isConnected);
  const connectedPoint = connectedIndex >= 0 ? geom.points[connectedIndex] ?? null : null;

  let linkCoords: { x1: number; y1: number; x2: number; y2: number } | null = null;
  if (connectedPoint) {
    const dx = connectedPoint.x - geom.cx;
    const dy = connectedPoint.y - geom.cy;
    const len = Math.hypot(dx, dy) || 1;
    const from = geom.selfOrbR + 6;
    const to = len - geom.nodeOrbR - 6;
    if (to > from) {
      linkCoords = {
        x1: Math.round(geom.cx + (dx / len) * from),
        y1: Math.round(geom.cy + (dy / len) * from),
        x2: Math.round(geom.cx + (dx / len) * to),
        y2: Math.round(geom.cy + (dy / len) * to),
      };
    }
  }

  const nodeStatus = (peer: LanDiscoveredPeer, connected: boolean) => {
    if (connected) return { text: tr("lan.statusConnected"), tone: "is-connected" };
    if (peer.protocolVersion === 1 && !peer.paired) return { text: tr("lan.legacyTv"), tone: "is-legacy" };
    if (peer.paired) return { text: tr("lan.statusPaired"), tone: "is-paired" };
    return { text: tr("lan.statusOnline"), tone: "is-nearby" };
  };

  return (
    <div className={`tv-lan-space${empty ? " is-empty" : ""}${dense ? " is-dense" : ""}${docHidden ? " is-paused" : ""}`}>
      <div ref={stageRef} className="tv-lan-stage">
        <svg
          className="tv-lan-orbits"
          width={metrics.w}
          height={metrics.h}
          viewBox={`0 0 ${metrics.w} ${metrics.h}`}
          aria-hidden="true"
          focusable="false"
        >
          <circle className="tv-lan-orbit is-outer" cx={geom.cx} cy={geom.cy} r={geom.outerR} />
          <circle className="tv-lan-orbit is-inner" cx={geom.cx} cy={geom.cy} r={geom.innerR} />
          {linkCoords && (
            <line
              className="tv-lan-link"
              x1={linkCoords.x1}
              y1={linkCoords.y1}
              x2={linkCoords.x2}
              y2={linkCoords.y2}
            />
          )}
        </svg>

        {!empty && (
          <div
            className="tv-lan-nodes"
            data-tv-region="lan-space"
            data-tv-columns={String(peers.length)}
            data-tv-scroll-id={dense ? "lan-space-row" : undefined}
          >
            {peers.map((peer, idx) => {
              const key = peerStableKey(peer);
              const connected = isConnected(peer);
              const status = nodeStatus(peer, connected);
              const point = dense ? null : geom.points[idx];
              const style: CSSProperties | undefined = point ? { left: `${point.x}px`, top: `${point.y}px` } : undefined;
              return (
                <button
                  key={key}
                  type="button"
                  className={`tv-lan-node ${status.tone}`}
                  style={style}
                  data-tv-focus={`lan-peer-${key}`}
                  aria-busy={busy || undefined}
                  aria-label={tr("lan.peerAriaLabel", trDynamic(peer.name), deviceKindLabel(peer.kind), status.text)}
                  onClick={() => onPeer(peer)}
                >
                  <span className="tv-lan-orb">
                    <DeviceGlyph kind={peer.kind} />
                    {peer.paired && <i className="tv-lan-orb-dot" aria-hidden="true" />}
                  </span>
                  <span className="tv-lan-node-name">{trDynamic(peer.name)}</span>
                  <span className="tv-lan-node-sub">
                    <span className="tv-lan-node-status">{status.text}</span>
                    {peer.ip && <span className="tv-lan-node-ip">{peer.ip}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="tv-lan-self-anchor" style={{ left: `${geom.cx}px`, top: `${geom.cy}px` }} data-tv-region="lan-self">
          <button
            type="button"
            className="tv-lan-self"
            data-tv-focus="lan-edit-name"
            aria-label={tr("lan.peerAriaLabel", selfName, tr("lan.thisDevice"), tr("lan.editName"))}
            onClick={onSelf}
          >
            <span className="tv-lan-orb is-self">
              <DeviceGlyph kind="tv" />
            </span>
            <span className="tv-lan-node-name">{selfName}</span>
            <span className="tv-lan-node-sub">
              <span className="tv-lan-self-meta">
                {selfIp ? `${tr("lan.thisDevice")} · ${selfIp}` : tr("lan.thisDevice")}
              </span>
              <span className="tv-lan-self-edit">{tr("lan.editName")}</span>
            </span>
          </button>
        </div>
      </div>

      {empty && <p className="tv-lan-space-empty" role="status">{tr("lan.emptyHint")}</p>}

      {offline.length > 0 && (
        <div className="tv-lan-offline">
          <span className="tv-lan-offline-label">{tr("lan.sectionPairedOffline")}</span>
          <div className="tv-lan-offline-list" data-tv-region="lan-offline" data-tv-columns={String(offline.length)}>
            {offline.map((peer) => {
              const key = peerStableKey(peer);
              return (
                <button
                  key={key}
                  type="button"
                  className="tv-lan-offline-chip"
                  data-tv-focus={`lan-peer-${key}`}
                  aria-label={tr("lan.peerAriaLabel", trDynamic(peer.name), deviceKindLabel(peer.kind), tr("lan.sectionPairedOffline"))}
                  onClick={() => onPeer(peer)}
                >
                  <DeviceGlyph kind={peer.kind} />
                  <span>{trDynamic(peer.name)}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
