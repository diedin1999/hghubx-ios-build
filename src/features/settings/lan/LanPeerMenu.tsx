import { isMobile } from "../../../shared/api/api";
import { tr, trDynamic } from "../../../shared/i18n";
import type { LanDiscoveredPeer } from "../../../shared/lan/types";
import { Button } from "../../../shared/ui/ios/controls";
import { DialogHeader, Modal, Sheet } from "../../../shared/ui/ui";
import { deviceKindLabel, LanDeviceKindIcon } from "./lanIcons";

export type LanPeerMenuProps = {
  peer: LanDiscoveredPeer | null;
  connected: boolean;
  busy: boolean;
  onClose: () => void;
  onConnect?: () => void;
  onDisconnect: () => void;
  onUnpair: () => void;
};

/** Secondary actions for one device (offline paired chip, long-press, right-click or the dock's ⋯): connect, disconnect and unpair. */
export default function LanPeerMenu({
  peer,
  connected,
  busy,
  onClose,
  onConnect,
  onDisconnect,
  onUnpair,
}: LanPeerMenuProps) {
  const open = peer !== null;
  const canConnect = Boolean(
    peer && !connected && peer.paired && peer.ip && peer.port >= 1024 && onConnect,
  );
  const content = peer ? (
    <div className="lan-peer-menu" data-sheet-body="">
      <DialogHeader
        title={trDynamic(peer.name)}
        onClose={onClose}
        leading={(
          <span className="lan-list-orb" aria-hidden="true">
            <LanDeviceKindIcon kind={peer.kind} size={18} />
          </span>
        )}
      />
      <div className="lan-peer-menu-body">
        <p className="lan-peer-menu-meta">
          {[
            deviceKindLabel(peer.kind),
            connected ? tr("lan.statusConnected") : peer.paired ? tr("lan.statusPaired") : tr("lan.statusUnpaired"),
            !connected && peer.ip ? peer.ip : "",
            peer.protocolVersion === 1 ? tr("lan.legacyTv") : "",
          ].filter(Boolean).join(" · ")}
        </p>
        {canConnect && (
          <Button type="button" variant="primary" disabled={busy} onClick={onConnect} className="lan-action-btn w-full">
            {tr("lan.connect")}
          </Button>
        )}
        {connected && (
          <Button type="button" variant="secondary" disabled={busy} onClick={onDisconnect} className="lan-action-btn w-full">
            {tr("lan.disconnect")}
          </Button>
        )}
        {peer.paired && peer.pairId && (
          <Button type="button" disabled={busy} onClick={onUnpair} className="lan-btn-danger-ghost lan-action-btn w-full">
            {tr("lan.unpair")}
          </Button>
        )}
      </div>
    </div>
  ) : null;

  const label = peer?.name ? trDynamic(peer.name) : tr("lan.moreActions");
  if (isMobile) {
    return <Sheet open={open} onClose={onClose} label={label}>{content}</Sheet>;
  }
  return <Modal open={open} onClose={onClose} label={label} width={360}>{content}</Modal>;
}
