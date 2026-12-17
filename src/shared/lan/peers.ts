import type {
  LanDeviceKind,
  LanDiscoveredPeer,
  LanEdition,
  LanPairedPeerSummary,
} from "./types";

function normalizeDeviceKind(value: unknown): LanDeviceKind {
  if (value === "phone" || value === "desktop" || value === "tv") return value;
  return "tv";
}

function normalizeEdition(value: unknown, protocolVersion?: number): LanEdition {
  if (value === "standard" || value === "tv") return value;
  return protocolVersion === 1 ? "tv" : "standard";
}

function peerSortRank(peer: LanDiscoveredPeer): number {
  if (peer.paired && peer.online) return 0;
  if (!peer.paired && peer.online) return 1;
  if (peer.paired && !peer.online) return 2;
  return 3;
}

/**
 * Merge live discovered peers with persisted paired peers and sort deterministically:
 * paired+online -> nearby online -> paired offline.
 */
export function mergeAndSortLanPeers(
  discovered: readonly LanDiscoveredPeer[],
  paired: readonly LanPairedPeerSummary[],
): LanDiscoveredPeer[] {
  const pairedByDeviceId = new Map<string, LanPairedPeerSummary>();
  const pairedByPairId = new Map<string, LanPairedPeerSummary>();
  for (const p of paired) {
    if (p.peerDeviceId) pairedByDeviceId.set(p.peerDeviceId, p);
    if (p.pairId) pairedByPairId.set(p.pairId, p);
  }

  const byKey = new Map<string, LanDiscoveredPeer>();
  const matchedPairIds = new Set<string>();

  for (const raw of discovered) {
    const pairedMatch =
      (raw.pairId ? pairedByPairId.get(raw.pairId) : undefined) ??
      (raw.deviceId ? pairedByDeviceId.get(raw.deviceId) : undefined);
    if (pairedMatch) matchedPairIds.add(pairedMatch.pairId);
    const key = raw.deviceId || raw.pairId || `${raw.ip}:${raw.port}`;
    const merged: LanDiscoveredPeer = {
      ...raw,
      paired: Boolean(raw.paired || pairedMatch),
      pairId: raw.pairId ?? pairedMatch?.pairId ?? null,
      lastSyncedAt: pairedMatch?.lastSyncedAt ?? raw.lastSyncedAt ?? null,
    };
    const prev = byKey.get(key);
    if (!prev || (merged.online && !prev.online) || merged.lastSeenAt >= prev.lastSeenAt) {
      byKey.set(key, merged);
    }
  }

  for (const p of paired) {
    if (matchedPairIds.has(p.pairId)) continue;
    const key = p.peerDeviceId || p.pairId;
    if (byKey.has(key)) continue;
    const protocolVersion = p.protocolVersion ?? 1;
    byKey.set(key, {
      deviceId: p.peerDeviceId,
      name: p.name,
      kind: normalizeDeviceKind(p.peerKind),
      edition: normalizeEdition(p.peerEdition, protocolVersion),
      appVersion: "",
      ip: p.lastIp,
      port: p.lastPort,
      protocolVersion,
      paired: true,
      pairId: p.pairId,
      lastSeenAt: p.lastSyncedAt || p.pairedAt || 0,
      online: false,
      caps: [],
      lastSyncedAt: p.lastSyncedAt || null,
    });
  }

  return [...byKey.values()].sort((a, b) => {
    const rankDiff = peerSortRank(a) - peerSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    const syncDiff = (b.lastSyncedAt ?? 0) - (a.lastSyncedAt ?? 0);
    if (a.paired && b.paired && syncDiff !== 0) return syncDiff;
    const seenDiff = b.lastSeenAt - a.lastSeenAt;
    if (seenDiff !== 0) return seenDiff;
    return a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId);
  });
}
