import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { tr, trDynamic } from "../../../shared/i18n";
import type { LanDeviceKind, LanDiscoveredPeer } from "../../../shared/lan/types";
import { IMore, IRefresh, IScan } from "../../../shared/ui/icons";
import { Button, Input } from "../../../shared/ui/ios/controls";
import { deviceKindLabel, LanDeviceKindIcon } from "./lanIcons";
import { layoutSpace, type SpaceLayout } from "./spaceLayout";

export function lanPeerKey(peer: LanDiscoveredPeer): string {
  return peer.deviceId || peer.pairId || `${peer.ip}:${peer.port}`;
}

function peerAriaLabel(peer: LanDiscoveredPeer, connected: boolean): string {
  const status = connected
    ? tr("lan.statusConnected")
    : peer.paired
      ? tr("lan.statusPaired")
      : tr("lan.statusUnpaired");
  const fullStatus = peer.protocolVersion === 1 ? `${status} · ${tr("lan.legacyTv")}` : status;
  return tr("lan.peerAriaLabel", trDynamic(peer.name), deviceKindLabel(peer.kind), fullStatus);
}

/** Long-press (touch) and right-click / context-menu key open the peer menu; a plain tap activates. */
function usePressMenu() {
  const timerRef = useRef<number | null>(null);
  const firedRef = useRef(false);
  const clear = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  };
  useEffect(() => clear, []);
  return (onActivate: () => void, onMenu: (() => void) | null) => ({
    onClick: () => {
      if (firedRef.current) {
        firedRef.current = false;
        return;
      }
      onActivate();
    },
    onContextMenu: (event: React.MouseEvent) => {
      if (!onMenu) return;
      event.preventDefault();
      clear();
      firedRef.current = false;
      onMenu();
    },
    onPointerDown: (event: React.PointerEvent) => {
      firedRef.current = false;
      if (!onMenu || event.pointerType === "mouse") return;
      clear();
      timerRef.current = window.setTimeout(() => {
        firedRef.current = true;
        timerRef.current = null;
        onMenu();
      }, 520);
    },
    onPointerUp: clear,
    onPointerLeave: clear,
    onPointerCancel: clear,
  });
}

type SelfIdentityProps = {
  name: string;
  status: string;
  online: boolean;
  renameBusy: boolean;
  onRename: (name: string) => Promise<boolean>;
};

function SelfIdentity({ name, status, online, renameBusy, onRename }: SelfIdentityProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const committingRef = useRef(false);

  const commit = async () => {
    if (committingRef.current) return;
    const next = draft.trim();
    if (!next || next === name) {
      setEditing(false);
      return;
    }
    committingRef.current = true;
    const ok = await onRename(next).catch(() => false);
    committingRef.current = false;
    if (ok) setEditing(false);
  };

  return (
    <div className="lan-self-copy">
      {editing ? (
        <form
          className="lan-self-form"
          onSubmit={(e) => {
            e.preventDefault();
            void commit();
          }}
        >
          <Input
            aria-label={tr("lan.deviceName")}
            value={draft}
            maxLength={32}
            disabled={renameBusy}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => void commit()}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setEditing(false);
              }
            }}
            className="lan-self-input"
            autoFocus
          />
        </form>
      ) : (
        <button
          type="button"
          className="lan-self-name"
          title={tr("lan.editName")}
          aria-label={`${name} · ${tr("lan.editName")}`}
          onClick={() => {
            setDraft(name);
            setEditing(true);
          }}
        >
          {name}
        </button>
      )}
      <span className="lan-self-status">
        <span className={`lan-dot${online ? " is-online" : ""}`} aria-hidden="true" />
        <span className="truncate">{status}</span>
      </span>
    </div>
  );
}

export type LanSpaceProps = {
  selfName: string;
  selfKind: LanDeviceKind;
  selfStatus: string;
  selfOnline: boolean;
  renameBusy: boolean;
  onRename: (name: string) => Promise<boolean>;
  onlinePeers: LanDiscoveredPeer[];
  offlinePaired: LanDiscoveredPeer[];
  isConnected: (peer: LanDiscoveredPeer) => boolean;
  busy: boolean;
  onActivate: (peer: LanDiscoveredPeer) => void;
  onMenu: (peer: LanDiscoveredPeer) => void;
  onFindDevice: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  emptyHint?: ReactNode;
};

export default function LanSpace(props: LanSpaceProps) {
  const {
    selfName, selfKind, selfStatus, selfOnline, renameBusy, onRename,
    onlinePeers, offlinePaired, isConnected, busy, onActivate, onMenu,
    onFindDevice, onRefresh, refreshing = false, emptyHint,
  } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [viewportH, setViewportH] = useState(() => (typeof window === "undefined" ? 0 : window.innerHeight));
  const glowId = `lan-space-glow-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const press = usePressMenu();

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return undefined;
    const measure = () => {
      setWidth(Math.floor(el.clientWidth));
      setViewportH(window.innerHeight);
    };
    measure();
    window.addEventListener("resize", measure);
    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  const inner = onlinePeers.filter((p) => p.paired);
  const outer = onlinePeers.filter((p) => !p.paired);
  const maxStageHeight = viewportH > 0 && viewportH <= 520 ? Math.max(0, viewportH - 168) : undefined;
  const layout: SpaceLayout | null = width > 0
    ? layoutSpace(width, inner.map(lanPeerKey), outer.map(lanPeerKey), maxStageHeight)
    : null;
  const byKey = new Map(onlinePeers.map((p) => [lanPeerKey(p), p]));
  const menuFor = (peer: LanDiscoveredPeer) =>
    isConnected(peer) || (peer.paired && peer.pairId) ? () => onMenu(peer) : null;
  const empty = onlinePeers.length === 0;

  const selfIdentity = (
    <SelfIdentity
      name={selfName}
      status={selfStatus}
      online={selfOnline}
      renameBusy={renameBusy}
      onRename={onRename}
    />
  );

  const stage = layout ? (
    <div
      className={`lan-space-stage${empty ? " is-idle" : ""}`}
      style={{
        width: layout.width,
        height: layout.height,
        "--lan-node-icon": `${layout.sizes.nodeIcon}px`,
        "--lan-node-width": `${layout.sizes.nodeWidth}px`,
        "--lan-self-icon": `${layout.sizes.selfIcon}px`,
        "--lan-self-width": `${layout.selfCopyWidth}px`,
      } as CSSProperties}
    >
      <svg
        className="lan-space-orbits"
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        style={{ transformOrigin: `${layout.cx}px ${layout.cy}px` }}
        aria-hidden="true"
      >
        <defs>
          <radialGradient id={glowId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" className="lan-glow-core" />
            <stop offset="100%" className="lan-glow-edge" />
          </radialGradient>
        </defs>
        <circle
          cx={layout.cx}
          cy={layout.cy}
          r={Math.round(layout.outerR * 0.88)}
          fill={`url(#${glowId})`}
          className="lan-glow"
        />
        <circle className="lan-orbit is-outer" cx={layout.cx} cy={layout.cy} r={layout.outerR} />
        <circle className="lan-orbit is-inner" cx={layout.cx} cy={layout.cy} r={layout.innerR} />
        {layout.nodes.map((node) => {
          const peer = byKey.get(node.key);
          if (!peer || !isConnected(peer)) return null;
          const dx = node.x - layout.cx;
          const dy = node.y - layout.cy;
          const len = Math.hypot(dx, dy) || 1;
          const from = layout.sizes.selfIcon / 2 + 6;
          const to = len - layout.sizes.nodeIcon / 2 - 6;
          if (to <= from) return null;
          return (
            <line
              key={`link-${node.key}`}
              className="lan-link"
              x1={layout.cx + (dx / len) * from}
              y1={layout.cy + (dy / len) * from}
              x2={layout.cx + (dx / len) * to}
              y2={layout.cy + (dy / len) * to}
            />
          );
        })}
      </svg>

      <div
        className="lan-self"
        style={{ left: layout.cx - layout.selfCopyWidth / 2, top: layout.cy - layout.sizes.selfIcon / 2 }}
      >
        <span className="lan-self-orb" aria-hidden="true">
          <LanDeviceKindIcon kind={selfKind} size={layout.sizes.selfIcon >= 58 ? 25 : 22} />
        </span>
        {selfIdentity}
      </div>

      {layout.nodes.map((node) => {
        const peer = byKey.get(node.key);
        if (!peer) return null;
        const connected = isConnected(peer);
        return (
          <button
            key={node.key}
            type="button"
            className={`lan-node${connected ? " is-connected" : ""}${peer.paired ? " is-paired" : ""}`}
            style={{ left: node.x - layout.sizes.nodeWidth / 2, top: node.y - layout.sizes.nodeIcon / 2 }}
            disabled={busy && !connected}
            aria-label={peerAriaLabel(peer, connected)}
            title={trDynamic(peer.name)}
            {...press(() => onActivate(peer), menuFor(peer))}
          >
            <span className="lan-node-orb">
              <LanDeviceKindIcon kind={peer.kind} size={layout.sizes.nodeIcon > 44 ? 20 : 18} />
              {peer.paired && <span className="lan-node-pair-dot" aria-hidden="true" />}
            </span>
            <span className="lan-node-name">{trDynamic(peer.name)}</span>
          </button>
        );
      })}
    </div>
  ) : null;

  const list = !layout && width > 0 ? (
    <div className="lan-space-list">
      <div className="lan-list-self">
        <span className="lan-list-orb is-self" aria-hidden="true">
          <LanDeviceKindIcon kind={selfKind} size={20} />
        </span>
        {selfIdentity}
      </div>
      {onlinePeers.map((peer) => {
        const connected = isConnected(peer);
        const openMenu = menuFor(peer);
        return (
          <div key={lanPeerKey(peer)} className={`lan-list-row${connected ? " is-connected" : ""}`}>
            <button
              type="button"
              className="lan-list-main"
              disabled={busy && !connected}
              aria-label={peerAriaLabel(peer, connected)}
              {...press(() => onActivate(peer), openMenu)}
            >
              <span className="lan-list-orb">
                <LanDeviceKindIcon kind={peer.kind} size={18} />
                {peer.paired && <span className="lan-node-pair-dot" aria-hidden="true" />}
              </span>
              <span className="lan-list-copy">
                <span className="lan-list-name">{trDynamic(peer.name)}</span>
                <span className="lan-list-sub">
                  {connected ? tr("lan.statusConnected") : peer.paired ? tr("lan.statusPaired") : deviceKindLabel(peer.kind)}
                  {peer.protocolVersion === 1 ? ` · ${tr("lan.legacyTv")}` : ""}
                </span>
              </span>
            </button>
            {openMenu && (
              <Button
                type="button"
                onClick={openMenu}
                aria-label={tr("lan.moreActions")}
                className="ios-icon-button lan-list-more"
              >
                <IMore size={16} />
              </Button>
            )}
          </div>
        );
      })}
    </div>
  ) : null;

  return (
    <section className="lan-space" aria-label={tr("lan.sectionNearby")}>
      {onRefresh && (
        <Button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label={tr("lan.refresh")}
          title={tr("lan.refresh")}
          className={`ios-icon-button lan-space-refresh${refreshing ? " is-spinning" : ""}`}
        >
          <IRefresh size={15} />
        </Button>
      )}
      <div ref={hostRef} className="lan-space-host">
        {stage}
        {list}
      </div>
      {empty && emptyHint && <p className="lan-space-hint">{emptyHint}</p>}
      <div className="lan-space-foot">
        {offlinePaired.length > 0 && (
          <div className="lan-offline" role="group" aria-label={tr("lan.sectionPairedOffline")}>
            <span className="lan-offline-label">{tr("lan.sectionPairedOffline")}</span>
            {offlinePaired.map((peer) => (
              <button
                key={lanPeerKey(peer)}
                type="button"
                className="lan-offline-chip"
                aria-label={peerAriaLabel(peer, false)}
                onClick={() => onMenu(peer)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onMenu(peer);
                }}
              >
                <LanDeviceKindIcon kind={peer.kind} size={13} />
                <span className="truncate">{trDynamic(peer.name)}</span>
              </button>
            ))}
          </div>
        )}
        <Button type="button" variant="secondary" onClick={onFindDevice} className="lan-btn-compact lan-find-btn">
          <IScan size={14} />
          <span>{tr("lan.cannotFindDevice")}</span>
        </Button>
      </div>
    </section>
  );
}
