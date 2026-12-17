import type { PlayQuality } from "../../shared/api/types";
import { tr } from "../../shared/i18n";

export const AUTO_QUALITY_ID = "auto";
export const LEGACY_HD_QUALITY_ID = "hevc";
export const LEGACY_SD_QUALITY_ID = "main";

const GENERIC_AUTO_LABEL_RE = /^(?:自动|自動|auto)$/i;

export type HlsQualityLevel = {
  index: number;
  width: number;
  height: number;
  bitrate: number;
  name?: string;
  videoCodec?: string;
  audioCodec?: string;
};

export type QualitySourceMode = "declared" | "hls" | "legacy" | "single";

export type ResolvedQualityOption = {
  id: string;
  label: string;
  badge?: string;
  kind: "stream" | "hls-level";
  url?: string;
  hlsLevelIndex?: number;
  isAuto?: boolean;
  width?: number;
  height?: number;
  bandwidth?: number;
};

export type ResolveQualityInput = {
  qualities?: readonly PlayQuality[] | null;
  mainUrl?: string;
  hevcUrl?: string;
  hlsLevels?: readonly HlsQualityLevel[] | null;
  preferHevc: boolean;
  selectedQualityId?: string | null;
  failedQualityIds?: ReadonlySet<string> | readonly string[] | null;
  legacyLabels?: { hd?: string; sd?: string };
};

export type ResolvedQualityPlan = {
  mode: QualitySourceMode;
  options: ResolvedQualityOption[];
  active: ResolvedQualityOption | null;
  url: string;
  hlsLevel: number | undefined;
  canSwitch: boolean;
  pillLabel: string;
};

export type QualityFallbackResult = {
  failed: ResolvedQualityOption;
  fallback: ResolvedQualityOption;
  disablePreferHevc: boolean;
  message: string;
};

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function toIdSet(ids?: ReadonlySet<string> | readonly string[] | null): Set<string> {
  if (!ids) return new Set();
  return ids instanceof Set ? new Set(ids) : new Set(ids);
}

/** Sanitize and deduplicate source-declared PlayInfo.qualities entries. */
export function sanitizePlayQualities(raw?: readonly PlayQuality[] | null): PlayQuality[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: PlayQuality[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    const url = typeof entry.url === "string" ? entry.url.trim() : "";
    if (!id || !url || seen.has(id)) continue;
    if (!label && !entry.isAuto) continue;
    seen.add(id);
    const width = positiveNumber(entry.width);
    const height = positiveNumber(entry.height);
    const bandwidth = positiveNumber(entry.bandwidth);
    const badge = typeof entry.badge === "string" ? entry.badge.trim() : "";
    out.push({
      id,
      label: label || AUTO_QUALITY_ID,
      url,
      ...(entry.isAuto ? { isAuto: true } : undefined),
      ...(entry.default ? { default: true } : undefined),
      ...(width !== undefined ? { width } : undefined),
      ...(height !== undefined ? { height } : undefined),
      ...(bandwidth !== undefined ? { bandwidth } : undefined),
      ...(badge ? { badge } : undefined),
    });
  }
  return out;
}

function compareHigherTier(
  a: Pick<ResolvedQualityOption, "height" | "width" | "bandwidth">,
  b: Pick<ResolvedQualityOption, "height" | "width" | "bandwidth">,
): number {
  const heightDiff = (b.height ?? 0) - (a.height ?? 0);
  if (heightDiff !== 0) return heightDiff;
  const bwDiff = (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
  if (bwDiff !== 0) return bwDiff;
  return (b.width ?? 0) - (a.width ?? 0);
}

function pickHighestOption(options: readonly ResolvedQualityOption[]): ResolvedQualityOption {
  let best = options[0];
  for (let i = 1; i < options.length; i += 1) {
    const candidate = options[i];
    if (compareHigherTier(candidate, best) < 0) best = candidate;
  }
  return best;
}

function pickLowestOption(options: readonly ResolvedQualityOption[]): ResolvedQualityOption {
  const withMeta = options.filter((o) => (o.height ?? 0) > 0 || (o.bandwidth ?? 0) > 0);
  if (!withMeta.length) return options[0];
  let lowest = withMeta[0];
  for (let i = 1; i < withMeta.length; i += 1) {
    const candidate = withMeta[i];
    if (compareHigherTier(candidate, lowest) > 0) lowest = candidate;
  }
  return lowest;
}

type HlsTierDescriptor = {
  id: string;
  label: string;
  rank: number;
};

function describeHlsTier(level: HlsQualityLevel): HlsTierDescriptor {
  const w = Number.isFinite(level.width) && level.width > 0 ? Math.round(level.width) : 0;
  const h = Number.isFinite(level.height) && level.height > 0 ? Math.round(level.height) : 0;
  const shortSide = w > 0 && h > 0 ? Math.min(w, h) : (h || w);
  const longSide = w > 0 && h > 0 ? Math.max(w, h) : (w || h);

  if (shortSide >= 4000 || longSide >= 7600) return { id: "4320p", label: "8K", rank: 4320 };
  if (shortSide >= 2000 || longSide >= 3800) return { id: "2160p", label: "4K", rank: 2160 };
  if (shortSide >= 1400 || longSide >= 2500) return { id: "1440p", label: "1440P", rank: 1440 };
  if (shortSide >= 1000 || longSide >= 1900) return { id: "1080p", label: "1080P", rank: 1080 };
  if (shortSide >= 700 || longSide >= 1240) return { id: "720p", label: "720P", rank: 720 };
  if (shortSide >= 520) return { id: "540p", label: "540P", rank: 540 };
  if (shortSide >= 450) return { id: "480p", label: "480P", rank: 480 };
  if (shortSide >= 330) return { id: "360p", label: "360P", rank: 360 };
  if (shortSide >= 200) return { id: "240p", label: "240P", rank: 240 };
  if (shortSide > 0) return { id: `${shortSide}p`, label: `${shortSide}P`, rank: shortSide };

  const trimmedName = level.name?.trim() || "";
  if (trimmedName) return { id: `hls-${level.index}`, label: trimmedName, rank: 0 };

  const br = Number.isFinite(level.bitrate) && level.bitrate > 0 ? level.bitrate : 0;
  if (br > 0) {
    const label = br >= 1_000_000
      ? `${(br / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
      : `${Math.max(1, Math.round(br / 1000))}K`;
    return { id: `bw-${Math.max(1, Math.round(br / 1000))}k`, label, rank: 0 };
  }

  return { id: `hls-${level.index}`, label: `L${level.index + 1}`, rank: 0 };
}

function buildHlsOptions(mainUrl: string, hlsLevels: readonly HlsQualityLevel[]): ResolvedQualityOption[] {
  const bestByTier = new Map<string, { level: HlsQualityLevel; tier: HlsTierDescriptor }>();
  for (const level of hlsLevels) {
    if (!Number.isInteger(level.index) || level.index < 0) continue;
    const tier = describeHlsTier(level);
    const existing = bestByTier.get(tier.id);
    if (!existing) {
      bestByTier.set(tier.id, { level, tier });
      continue;
    }
    const prevBr = Number.isFinite(existing.level.bitrate) ? existing.level.bitrate : 0;
    const nextBr = Number.isFinite(level.bitrate) ? level.bitrate : 0;
    const prevArea = (existing.level.width || 0) * (existing.level.height || 0);
    const nextArea = (level.width || 0) * (level.height || 0);
    if (nextBr > prevBr || (nextBr === prevBr && nextArea > prevArea)) {
      bestByTier.set(tier.id, { level, tier });
    }
  }

  const deduped = [...bestByTier.values()].sort((a, b) => {
    if (b.tier.rank !== a.tier.rank) return b.tier.rank - a.tier.rank;
    const bwDiff = (b.level.bitrate || 0) - (a.level.bitrate || 0);
    if (bwDiff !== 0) return bwDiff;
    return b.level.index - a.level.index;
  });

  const autoOption: ResolvedQualityOption = {
    id: AUTO_QUALITY_ID,
    label: tr("player.qualityAuto"),
    kind: "hls-level",
    url: mainUrl,
    hlsLevelIndex: -1,
    isAuto: true,
  };

  return [
    autoOption,
    ...deduped.map(({ level, tier }): ResolvedQualityOption => ({
      id: tier.id,
      label: tier.label,
      kind: "hls-level",
      url: mainUrl,
      hlsLevelIndex: level.index,
      ...(level.width > 0 ? { width: level.width } : undefined),
      ...(level.height > 0 ? { height: level.height } : undefined),
      ...(level.bitrate > 0 ? { bandwidth: level.bitrate } : undefined),
    })),
  ];
}

function matchSelected(
  viable: readonly ResolvedQualityOption[],
  selectedQualityId?: string | null,
): ResolvedQualityOption | undefined {
  const key = selectedQualityId?.trim();
  if (!key) return undefined;
  const exact = viable.find((option) => option.id === key);
  if (exact) return exact;
  if (key === AUTO_QUALITY_ID) return viable.find((option) => option.isAuto);
  return undefined;
}

/**
 * Resolve the unified dynamic quality options, active option, stream URL, and HLS level index.
 * Supports three backward-compatible modes:
 * (a) source-declared `PlayInfo.qualities` (>= 2 entries),
 * (b) multi-variant HLS master (`hlsLevels.length > 1` on a single main URL),
 * (c) legacy 2-stream (`main` + `hevc`).
 */
export function resolveQualityPlan(input: ResolveQualityInput): ResolvedQualityPlan {
  const failed = toIdSet(input.failedQualityIds);
  const declared = sanitizePlayQualities(input.qualities);
  const mainUrl = (input.mainUrl ?? "").trim() || (declared.length === 1 ? declared[0].url : "");
  const hevcUrl = (input.hevcUrl ?? "").trim();

  // Mode (a): Source-declared dynamic qualities (>= 2 items)
  if (declared.length >= 2) {
    const defaultIds = new Set<string>();
    const options: ResolvedQualityOption[] = declared.map((entry) => {
      if (entry.default) defaultIds.add(entry.id);
      const label = entry.isAuto && GENERIC_AUTO_LABEL_RE.test(entry.label)
        ? tr("player.qualityAuto")
        : entry.label;
      const badge = entry.badge && entry.badge.toLowerCase() !== label.toLowerCase()
        ? entry.badge
        : undefined;
      return {
        id: entry.id,
        label,
        ...(badge ? { badge } : undefined),
        kind: "stream",
        url: entry.url,
        ...(entry.isAuto ? { isAuto: true } : undefined),
        ...(entry.width !== undefined ? { width: entry.width } : undefined),
        ...(entry.height !== undefined ? { height: entry.height } : undefined),
        ...(entry.bandwidth !== undefined ? { bandwidth: entry.bandwidth } : undefined),
      };
    });

    const viable = options.filter((o) => !failed.has(o.id));
    const pool = viable.length > 0 ? viable : options;

    let active = matchSelected(pool, input.selectedQualityId);
    if (!active) {
      if (input.preferHevc) {
        const nonAuto = pool.filter((o) => !o.isAuto);
        active = nonAuto.length > 0 ? pickHighestOption(nonAuto) : pool[0];
      } else {
        active = pool.find((o) => o.isAuto)
          ?? pool.find((o) => defaultIds.has(o.id))
          ?? pickLowestOption(pool);
      }
    }

    return {
      mode: "declared",
      options,
      active,
      url: active.url || mainUrl,
      hlsLevel: active.isAuto ? -1 : undefined,
      canSwitch: options.length >= 2,
      pillLabel: active.label,
    };
  }

  // Mode (c): Legacy 2-stream source (`main` + distinct `hevc`)
  if (mainUrl && hevcUrl && hevcUrl !== mainUrl) {
    const hdOption: ResolvedQualityOption = {
      id: LEGACY_HD_QUALITY_ID,
      label: input.legacyLabels?.hd ?? tr("feed.hd"),
      kind: "stream",
      url: hevcUrl,
    };
    const sdOption: ResolvedQualityOption = {
      id: LEGACY_SD_QUALITY_ID,
      label: input.legacyLabels?.sd ?? tr("feed.sd"),
      kind: "stream",
      url: mainUrl,
    };
    const options = [hdOption, sdOption];
    let active: ResolvedQualityOption;
    if (input.selectedQualityId === LEGACY_HD_QUALITY_ID && !failed.has(LEGACY_HD_QUALITY_ID)) {
      active = hdOption;
    } else if (input.selectedQualityId === LEGACY_SD_QUALITY_ID && !failed.has(LEGACY_SD_QUALITY_ID)) {
      active = sdOption;
    } else {
      active = input.preferHevc && !failed.has(LEGACY_HD_QUALITY_ID) ? hdOption : sdOption;
    }
    return {
      mode: "legacy",
      options,
      active,
      url: active.url || mainUrl,
      hlsLevel: undefined,
      canSwitch: true,
      pillLabel: active.label,
    };
  }

  // Mode (b): Multi-variant HLS Master (single main URL, hls.levels.length > 1)
  if (mainUrl && Array.isArray(input.hlsLevels) && input.hlsLevels.length > 1) {
    const options = buildHlsOptions(mainUrl, input.hlsLevels);
    if (options.length >= 2) {
      const viable = options.filter((o) => !failed.has(o.id));
      const pool = viable.length > 0 ? viable : options;

      let active = matchSelected(pool, input.selectedQualityId);
      if (!active) {
        if (input.preferHevc) {
          active = pool.find((o) => !o.isAuto) ?? pool[0];
        } else {
          active = pool.find((o) => o.isAuto) ?? pool[0];
        }
      }

      return {
        mode: "hls",
        options,
        active,
        url: mainUrl,
        hlsLevel: active.hlsLevelIndex ?? -1,
        canSwitch: options.length >= 2,
        pillLabel: active.label,
      };
    }
  }

  // Single-stream fallback (or no stream available yet)
  const singleUrl = mainUrl || hevcUrl;
  if (!singleUrl) {
    return {
      mode: "single",
      options: [],
      active: null,
      url: "",
      hlsLevel: undefined,
      canSwitch: false,
      pillLabel: "",
    };
  }

  const singleDeclared = declared[0];
  const isHevcOnly = !mainUrl && Boolean(hevcUrl);
  const singleLabel = singleDeclared
    ? (singleDeclared.isAuto && GENERIC_AUTO_LABEL_RE.test(singleDeclared.label)
      ? tr("player.qualityAuto")
      : singleDeclared.label)
    : (isHevcOnly ? (input.legacyLabels?.hd ?? tr("feed.hd")) : (input.legacyLabels?.sd ?? tr("feed.sd")));
  const singleOption: ResolvedQualityOption = {
    id: singleDeclared?.id ?? (isHevcOnly ? LEGACY_HD_QUALITY_ID : LEGACY_SD_QUALITY_ID),
    label: singleLabel,
    ...(singleDeclared?.badge && singleDeclared.badge.toLowerCase() !== singleLabel.toLowerCase()
      ? { badge: singleDeclared.badge }
      : undefined),
    kind: "stream",
    url: singleUrl,
    ...(singleDeclared?.isAuto ? { isAuto: true } : undefined),
    ...(singleDeclared?.width !== undefined ? { width: singleDeclared.width } : undefined),
    ...(singleDeclared?.height !== undefined ? { height: singleDeclared.height } : undefined),
    ...(singleDeclared?.bandwidth !== undefined ? { bandwidth: singleDeclared.bandwidth } : undefined),
  };

  return {
    mode: "single",
    options: [singleOption],
    active: singleOption,
    url: singleUrl,
    hlsLevel: undefined,
    canSwitch: false,
    pillLabel: singleOption.label,
  };
}

/** Resolve the preferred playback URL for preheating next episode / next video without HLS level state. */
export function resolvePreferredStreamUrl(
  input: Pick<ResolveQualityInput, "qualities" | "mainUrl" | "hevcUrl" | "preferHevc" | "selectedQualityId">,
): string {
  return resolveQualityPlan({
    qualities: input.qualities,
    mainUrl: input.mainUrl,
    hevcUrl: input.hevcUrl,
    preferHevc: input.preferHevc,
    selectedQualityId: input.selectedQualityId,
  }).url;
}

/**
 * Pick an automatic fallback quality when the currently active quality fails to decode or play.
 * Returns null when no lower/safer alternative remains (avoiding fallback loops or jumping upward).
 */
export function pickFallbackQuality(
  plan: ResolvedQualityPlan,
  failedIds?: ReadonlySet<string> | readonly string[] | null,
  opts?: { useTvLegacyMessage?: boolean },
): QualityFallbackResult | null {
  const current = plan.active;
  if (!current || plan.options.length < 2) return null;

  const excluded = toIdSet(failedIds);
  excluded.add(current.id);

  if (plan.mode === "legacy") {
    if (current.id !== LEGACY_HD_QUALITY_ID) return null;
    const sd = plan.options.find(
      (o) => o.id === LEGACY_SD_QUALITY_ID && !excluded.has(o.id) && o.url && o.url !== current.url,
    );
    if (!sd) return null;
    return {
      failed: current,
      fallback: sd,
      disablePreferHevc: true,
      message: opts?.useTvLegacyMessage
        ? tr("tv.hevcHdUnavailableSwitchedBackTo")
        : tr("feed.hdPlaybackFailedSwitchedBackTo"),
    };
  }

  // Never bounce upward from Auto ABR on fatal errors.
  if (current.isAuto) return null;

  const remaining = plan.options.filter((option) => {
    if (excluded.has(option.id)) return false;
    if (option.kind === "stream" && current.kind === "stream") {
      return Boolean(option.url && option.url !== current.url);
    }
    if (option.kind === "hls-level" && current.kind === "hls-level") {
      return option.hlsLevelIndex !== current.hlsLevelIndex;
    }
    return true;
  });
  if (!remaining.length) return null;

  const autoCandidate = remaining.find((o) => o.isAuto);
  if (autoCandidate) {
    return {
      failed: current,
      fallback: autoCandidate,
      disablePreferHevc: false,
      message: tr("player.qualityFallback", current.label, autoCandidate.label),
    };
  }

  const currentIdx = plan.options.findIndex((o) => o.id === current.id);
  const currentHasMeta = (current.height ?? 0) > 0 || (current.bandwidth ?? 0) > 0;
  const strictlyLower = remaining.filter((candidate) => {
    if (currentHasMeta && ((candidate.height ?? 0) > 0 || (candidate.bandwidth ?? 0) > 0)) {
      return compareHigherTier(candidate, current) > 0;
    }
    const candidateIdx = plan.options.findIndex((o) => o.id === candidate.id);
    return currentIdx >= 0 && candidateIdx > currentIdx;
  });

  if (!strictlyLower.length) return null;
  const fallback = pickHighestOption(strictlyLower);
  return {
    failed: current,
    fallback,
    disablePreferHevc: false,
    message: tr("player.qualityFallback", current.label, fallback.label),
  };
}

/** Format user-facing toast text after manually switching playback quality. */
export function formatQualitySwitchedMessage(
  option: ResolvedQualityOption,
  mode: QualitySourceMode,
): string {
  if (mode === "legacy") {
    return option.id === LEGACY_HD_QUALITY_ID
      ? tr("feed.switchedToHdHevc")
      : tr("feed.switchedBackToStandardQuality");
  }
  return tr("player.qualitySwitched", option.label);
}
