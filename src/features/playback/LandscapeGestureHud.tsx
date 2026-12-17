import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { api, hostOf, type LineItem, type LineProbe, type LineState } from "../../shared/api/api";
import { tracePlayback } from "../../shared/diagnostics/playbackDiagnostics";
import { tr, trDynamic } from "../../shared/i18n";
import { registerOverlayBack } from "../../shared/lib/back";
import { triggerHaptic } from "../../shared/lib/haptics";
import { autoLineEnabled, setAutoLine } from "../../shared/network/autoLine";
import type { Toast } from "../../shared/model/store";
import { Button } from "../../shared/ui/ios/controls";
import { ICheck, IGlobe, IRefresh, ISettings } from "../../shared/ui/icons";
import {
  formatQualitySwitchedMessage,
  LEGACY_HD_QUALITY_ID,
  pickFallbackQuality,
  resolveQualityPlan,
  type HlsQualityLevel,
  type ResolvedQualityOption,
} from "./qualityPolicy";
import type { PlayQuality } from "../../shared/api/types";
import type { VideoHandle } from "./VideoSurface";
import {
  BRIGHTNESS_MAX_DIM_OPACITY,
  type LandscapeGestureHudState,
} from "./useLandscapeGestures";

type ProbeMap = Record<string, LineProbe>;

const mirrorCacheBySource = new Map<string, LineItem[]>();
const probeCacheBySource = new Map<string, { at: number; map: ProbeMap }>();
const PROBE_CACHE_TTL_MS = 30_000;

function ISunIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2.2M12 19.3v2.2M4.93 4.93l1.56 1.56M17.51 17.51l1.56 1.56M2.5 12h2.2M19.3 12h2.2M4.93 19.07l1.56-1.56M17.51 6.49l1.56-1.56" />
    </svg>
  );
}

function IVolumeHudIcon({ level, muted, size = 18 }: { level: number; muted: boolean; size?: number }) {
  if (muted || level <= 0.001) {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M11 5.5 6.8 9H4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h2.8L11 18.5V5.5Z" />
        <path d="m16 9.5 5 5M21 9.5l-5 5" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 5.5 6.8 9H4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h2.8L11 18.5V5.5Z" />
      <path d="M15.4 9.2a4.3 4.3 0 0 1 0 5.6" />
      {level >= 0.5 && <path d="M18.4 6.5a8 8 0 0 1 0 11" />}
    </svg>
  );
}

/**
 * Pure opacity dimming scrim placed over the video surface (below controls & HUD)
 * so adjusting brightness never triggers software CSS filter readbacks on hardware video.
 */
export function LandscapeBrightnessOverlay({ brightness }: { brightness: number }) {
  if (brightness >= 0.999) return null;
  const opacity = Math.max(0, Math.min(BRIGHTNESS_MAX_DIM_OPACITY, (1 - brightness) * BRIGHTNESS_MAX_DIM_OPACITY));
  return <div className="landscape-brightness-dim" aria-hidden="true" style={{ opacity }} />;
}

/**
 * Upper-center translucent pill HUD for landscape brightness / volume swipe gestures.
 * Keeps last values briefly during CSS fade-out for smooth exit with zero layout shift.
 */
export function LandscapeGestureHud({ hud }: { hud: LandscapeGestureHudState | null }) {
  const [rendered, setRendered] = useState<LandscapeGestureHudState | null>(hud);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    if (hud) {
      setRendered(hud);
      setLeaving(false);
      return undefined;
    }
    if (!rendered) return undefined;
    setLeaving(true);
    const timer = window.setTimeout(() => {
      setRendered(null);
      setLeaving(false);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [hud, rendered]);

  if (!rendered) return null;

  const isBrightness = rendered.kind === "brightness";
  const ratio = Math.max(0, Math.min(1, rendered.value));
  const ariaLabel = isBrightness
    ? tr("player.brightnessPercent", rendered.percent)
    : (rendered.muted || rendered.percent === 0 ? tr("feed.muted") : tr("feed.volumePercent", rendered.percent));

  return (
    <div className="landscape-gesture-hud" aria-hidden="false">
      <div
        className={`landscape-gesture-pill ${isBrightness ? "is-brightness" : "is-volume"}${rendered.muted ? " is-muted" : ""}${leaving ? " is-leaving" : ""}`}
        role="status"
        aria-live="polite"
        aria-label={ariaLabel}
        data-gesture-hud={rendered.kind}
      >
        <span className="landscape-gesture-icon" aria-hidden="true">
          {isBrightness ? <ISunIcon size={18} /> : <IVolumeHudIcon level={ratio} muted={rendered.muted} size={18} />}
        </span>
        <div className="landscape-gesture-track" aria-hidden="true">
          <span
            className="landscape-gesture-fill"
            style={{ transform: `scaleX(${ratio})` }}
          />
        </div>
        <span className="landscape-gesture-pct">{rendered.percent}%</span>
      </div>
    </div>
  );
}

export function usePlaybackQuality({
  kind,
  scopeKey,
  qualities,
  mainUrl,
  hevcUrl,
  preferHevc,
  setPreferHevc,
  selectedQualityId,
  setSelectedQualityId,
  videoRef,
  toast,
}: {
  kind: "video" | "post";
  scopeKey: string;
  qualities?: readonly PlayQuality[];
  mainUrl: string;
  hevcUrl: string;
  preferHevc: boolean;
  setPreferHevc: (v: boolean) => void;
  selectedQualityId: string | null;
  setSelectedQualityId: (id: string | null) => void;
  videoRef: RefObject<VideoHandle | null>;
  toast: (msg: string, icon?: Toast["icon"], tag?: string) => void;
}) {
  const [hlsLevels, setHlsLevels] = useState<HlsQualityLevel[]>([]);
  const [failed, setFailed] = useState<{ key: string; ids: string[] }>({ key: "", ids: [] });

  useEffect(() => { setHlsLevels([]); }, [scopeKey]);

  const failedIds = failed.key === scopeKey ? failed.ids : undefined;
  const plan = useMemo(() => resolveQualityPlan({
    qualities: kind === "video" ? qualities : undefined,
    mainUrl,
    hevcUrl,
    hlsLevels,
    preferHevc,
    selectedQualityId,
    failedQualityIds: failedIds,
  }), [kind, qualities, mainUrl, hevcUrl, hlsLevels, preferHevc, selectedQualityId, failedIds]);

  const onPreferHevcChange = useCallback((next: boolean) => {
    setFailed({ key: "", ids: [] });
    setSelectedQualityId(null);
    setPreferHevc(next);
  }, [setPreferHevc, setSelectedQualityId]);

  const onSelectQuality = useCallback((option: ResolvedQualityOption) => {
    setFailed((prev) => (prev.key === scopeKey && prev.ids.includes(option.id)
      ? { key: scopeKey, ids: prev.ids.filter((id) => id !== option.id) }
      : prev));
    if (plan.mode === "legacy") {
      setSelectedQualityId(null);
      setPreferHevc(option.id === LEGACY_HD_QUALITY_ID);
    } else if (option.id !== plan.active?.id) {
      if (option.kind === "stream" && plan.url) {
        videoRef.current?.stash("quality_switch", undefined, true);
      }
      setSelectedQualityId(option.id);
    }
    toast(formatQualitySwitchedMessage(option, plan.mode), "ok", "playback-hint");
  }, [scopeKey, plan.mode, plan.active?.id, plan.url, setPreferHevc, setSelectedQualityId, videoRef, toast]);

  const tryFallback = useCallback((): boolean => {
    const fallback = pickFallbackQuality(plan, failedIds);
    if (!fallback) return false;
    setFailed((prev) => ({
      key: scopeKey,
      ids: prev.key === scopeKey ? [...prev.ids, fallback.failed.id] : [fallback.failed.id],
    }));
    if (fallback.disablePreferHevc) setPreferHevc(false);
    if (fallback.fallback.kind === "stream" && plan.url) {
      videoRef.current?.stash("quality_fallback", undefined, true);
    }
    setSelectedQualityId(plan.mode === "legacy" ? null : fallback.fallback.id);
    if (fallback.fallback.kind === "hls-level") {
      queueMicrotask(() => videoRef.current?.retry());
    }
    toast(fallback.message, "info", "playback-hint");
    return true;
  }, [plan, failedIds, scopeKey, setPreferHevc, setSelectedQualityId, videoRef, toast]);

  return {
    selectedQualityId,
    plan,
    setHlsLevels,
    onPreferHevcChange,
    onSelectQuality,
    tryFallback,
  };
}

export type QuickLinesController = {
  canShow: boolean;
  items: LineItem[];
  activeUrl: string;
  custom: boolean;
  probes: ProbeMap;
  loading: boolean;
  probing: boolean;
  switching: string;
  autoLineOn: boolean;
  loadOnOpen: () => void;
  refresh: () => void;
  selectLine: (url: string) => Promise<boolean>;
  toggleAutoLine: () => Promise<void>;
};

function mergeUniqueLines(state: LineState | null, mirrors: LineItem[] | null): LineItem[] {
  const out: LineItem[] = [];
  const seen = new Set<string>();
  const add = (item: LineItem) => {
    const url = item.url?.trim();
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push({ ...item, url });
  };
  for (const item of state?.fixed || []) add(item);
  for (const item of mirrors || []) add(item);
  if (state?.custom && state.base && !seen.has(state.base)) {
    add({ url: state.base, host: hostOf(state.base), name: tr("network.customMirror") });
  }
  return out;
}

/**
 * Lightweight line switcher state shared by desktop PlayerControls and mobile fullscreen.
 * Reads only local `lineState` until the popover is opened so `discoverMirrors` is never
 * fired eagerly on mount.
 */
export function useQuickLines({
  enabled,
  capabilitiesLines,
  sourceRev,
  lineEpoch,
  onSwitched,
  toast,
}: {
  enabled: boolean;
  capabilitiesLines: boolean;
  sourceRev: string;
  lineEpoch: number;
  onSwitched?: () => void;
  toast: (msg: string, icon?: Toast["icon"], tag?: string) => void;
}): QuickLinesController {
  const [state, setState] = useState<LineState | null>(null);
  const [mirrors, setMirrors] = useState<LineItem[] | null>(() => mirrorCacheBySource.get(sourceRev) ?? null);
  const [probes, setProbes] = useState<ProbeMap>(() => probeCacheBySource.get(sourceRev)?.map ?? {});
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [switching, setSwitching] = useState("");
  const [autoLineOn, setAutoLineOn] = useState(autoLineEnabled);

  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const applyingRef = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;
  const sourceRevRef = useRef(sourceRev);
  sourceRevRef.current = sourceRev;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setMirrors(mirrorCacheBySource.get(sourceRev) ?? null);
    setProbes(probeCacheBySource.get(sourceRev)?.map ?? {});
  }, [sourceRev]);

  const readLocalState = useCallback(() => {
    if (!capabilitiesLines) return;
    const seq = ++reqSeqRef.current;
    api.lineState().then((next) => {
      if (!mountedRef.current || seq !== reqSeqRef.current || !next) return;
      setState(next);
    }).catch(() => { /* offline/unsupported preview */ });
  }, [capabilitiesLines]);

  useEffect(() => {
    if (!enabled || !capabilitiesLines) {
      if (!capabilitiesLines) setState(null);
      return undefined;
    }
    readLocalState();
    setAutoLineOn(autoLineEnabled());
    const sync = () => { readLocalState(); setAutoLineOn(autoLineEnabled()); };
    const syncAuto = () => setAutoLineOn(autoLineEnabled());
    window.addEventListener("hg:line-changed", sync);
    window.addEventListener("hg:auto-line-changed", syncAuto);
    window.addEventListener("hg:source-changed", sync);
    return () => {
      window.removeEventListener("hg:line-changed", sync);
      window.removeEventListener("hg:auto-line-changed", syncAuto);
      window.removeEventListener("hg:source-changed", sync);
    };
  }, [enabled, capabilitiesLines, sourceRev, lineEpoch, readLocalState]);

  const probeList = useCallback(async (list: LineItem[], force = false) => {
    const rev = sourceRevRef.current;
    const cached = probeCacheBySource.get(rev);
    if (!force && cached && Date.now() - cached.at < PROBE_CACHE_TTL_MS && list.every((x) => x.url in cached.map)) {
      return;
    }
    const urls = list.map((x) => x.url).filter(Boolean);
    if (!urls.length) return;
    setProbing(true);
    try {
      const results = await api.lineProbe(urls);
      if (!mountedRef.current || sourceRevRef.current !== rev) return;
      setProbes((prev) => {
        const next = { ...prev };
        for (const r of results || []) next[r.url] = r;
        probeCacheBySource.set(rev, { at: Date.now(), map: next });
        return next;
      });
    } catch {
      /* probing is advisory only */
    } finally {
      if (mountedRef.current) setProbing(false);
    }
  }, []);

  const loadMirrorsAndProbe = useCallback(async (forceRefresh: boolean) => {
    if (!capabilitiesLines) return;
    const rev = sourceRevRef.current;
    let latestState = stateRef.current;
    try {
      const fresh = await api.lineState();
      if (mountedRef.current && fresh) {
        latestState = fresh;
        setState(fresh);
      }
    } catch { /* ignore */ }
    setAutoLineOn(autoLineEnabled());

    let latestMirrors = mirrorCacheBySource.get(rev) ?? null;
    if (forceRefresh || latestMirrors === null) {
      setLoading(true);
      try {
        const res = await api.lineMirrors();
        latestMirrors = res?.items || [];
        mirrorCacheBySource.set(rev, latestMirrors);
        if (mountedRef.current && sourceRevRef.current === rev) setMirrors(latestMirrors);
      } catch {
        latestMirrors = latestMirrors ?? [];
        if (mountedRef.current && sourceRevRef.current === rev) setMirrors(latestMirrors);
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    }

    const merged = mergeUniqueLines(latestState, latestMirrors);
    if (merged.length > 0) void probeList(merged, forceRefresh);
  }, [capabilitiesLines, probeList]);

  const loadOnOpen = useCallback(() => {
    void loadMirrorsAndProbe(false);
  }, [loadMirrorsAndProbe]);

  const refresh = useCallback(() => {
    triggerHaptic("tap");
    void loadMirrorsAndProbe(true);
  }, [loadMirrorsAndProbe]);

  const selectLine = useCallback(async (url: string): Promise<boolean> => {
    triggerHaptic("tap");
    const cur = stateRef.current;
    if (!url || applyingRef.current) return false;
    if (cur?.base === url) return true;
    const wasAuto = autoLineEnabled();
    applyingRef.current = true;
    setSwitching(url);
    try {
      await setAutoLine(false);
      const applied = await api.lineSet(url);
      tracePlayback("line.manual", { line: hostOf(applied), prev: hostOf(cur?.base ?? ""), custom: false, ok: true });
      if (mountedRef.current) {
        setState((prev) => (prev ? { ...prev, base: applied, custom: false } : prev));
        setAutoLineOn(false);
      }
      toast(
        cur?.custom
          ? tr("network.switchedToCustomOriginRequiresSigning", hostOf(applied))
          : tr("network.switchedToSessionPreserved", hostOf(applied)),
        "ok",
        "playback-hint",
      );
      window.dispatchEvent(new Event("hg:line-changed"));
      onSwitched?.();
      return true;
    } catch (e) {
      if (wasAuto) void setAutoLine(true);
      const errMsg = (e as Error).message || tr("network.switchFailed");
      tracePlayback("line.manual", { ok: false, err: errMsg });
      toast(errMsg, "info", "playback-hint");
      return false;
    } finally {
      applyingRef.current = false;
      if (mountedRef.current) setSwitching("");
    }
  }, [onSwitched, toast]);

  const toggleAutoLine = useCallback(async () => {
    triggerHaptic("tap");
    const next = !autoLineEnabled();
    try {
      await setAutoLine(next);
      if (mountedRef.current) setAutoLineOn(next);
      toast(
        next ? tr("settings.autoLineSelectionEnabled") : tr("settings.autoLineSelectionDisabledChooseA"),
        "info",
        "playback-hint",
      );
    } catch {
      toast(tr("settings.failedToPauseAutoLineSelection"), "info", "playback-hint");
    }
  }, [toast]);

  const items = useMemo(() => mergeUniqueLines(state, mirrors), [state, mirrors]);
  const fixedCount = state?.fixed?.length ?? 0;
  const hasCustomDiff = Boolean(state?.custom && state.base && state.default && state.base !== state.default);
  const canShow = capabilitiesLines && state !== null && (
    items.length > 1
    || fixedCount > 1
    || hasCustomDiff
    || (fixedCount === 1 && mirrors === null)
  );

  return {
    canShow,
    items,
    activeUrl: state?.base || "",
    custom: Boolean(state?.custom),
    probes,
    loading,
    probing,
    switching,
    autoLineOn,
    loadOnOpen,
    refresh,
    selectLine,
    toggleAutoLine,
  };
}

export function handlePopoverMenuKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  onClose: () => void,
) {
  const entries = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)')];
  const index = entries.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    onClose();
  } else if (event.key === "Tab") {
    onClose();
  } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && entries.length > 0) {
    event.preventDefault();
    event.stopPropagation();
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? entries.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
    entries[next]?.focus();
  }
}

export function QuickQualityMenuContent({
  options,
  activeId,
  onPick,
  onClose,
}: {
  options: readonly ResolvedQualityOption[];
  activeId: string | null;
  onPick: (option: ResolvedQualityOption) => void;
  onClose: () => void;
}) {
  return (
    <div
      className="player-popover-inner"
      role="menu"
      aria-label={tr("player.quality")}
      data-no-gesture="true"
      onKeyDownCapture={(e) => handlePopoverMenuKeyDown(e, onClose)}
    >
      <div className="player-popover-header">
        <span className="player-popover-title">{tr("player.quality")}</span>
      </div>
      <div className="player-popover-list scroll-y">
        {options.map((opt) => {
          const checked = opt.id === activeId;
          const showBadge = Boolean(opt.badge && opt.badge !== opt.label);
          return (
            <Button
              key={opt.id}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              className={`player-popover-option pressable${checked ? " is-active" : ""}`}
              onClick={() => {
                triggerHaptic("tap");
                onPick(opt);
                onClose();
              }}
            >
              <span className="player-popover-option-main">
                <span className="truncate">{opt.label}</span>
                {showBadge && <span className="player-quality-badge">{opt.badge}</span>}
              </span>
              {checked && <ICheck size={14} className="shrink-0" />}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

export function QuickLineMenuContent({
  lines,
  onClose,
  onOpenFullPicker,
}: {
  lines: QuickLinesController;
  onClose: () => void;
  onOpenFullPicker?: () => void;
}) {
  return (
    <div
      className="player-popover-inner player-line-popover-inner"
      role="menu"
      aria-label={tr("common.switchLine")}
      data-no-gesture="true"
      onKeyDownCapture={(e) => handlePopoverMenuKeyDown(e, onClose)}
    >
      <div className="player-popover-header">
        <span className="player-popover-title">
          <IGlobe size={13} strokeWidth={1.8} />
          <span>{tr("network.line")}</span>
        </span>
        <Button
          type="button"
          aria-label={tr("common.refresh")}
          title={tr("common.refresh")}
          disabled={lines.loading || lines.probing || Boolean(lines.switching)}
          className="player-popover-icon-btn pressable"
          onClick={lines.refresh}
        >
          <IRefresh size={13} strokeWidth={1.9} className={lines.loading || lines.probing ? "is-spinning" : ""} />
        </Button>
      </div>
      <div className="player-popover-list scroll-y">
        {lines.loading && lines.items.length === 0 ? (
          <div className="player-popover-empty">{tr("network.loading")}</div>
        ) : lines.items.length === 0 ? (
          <div className="player-popover-empty">{tr("network.currentSourceProvidesNoAlternative")}</div>
        ) : (
          lines.items.map((item) => {
            const current = item.url === lines.activeUrl;
            const probe = lines.probes[item.url];
            const host = item.host || hostOf(item.url);
            const title = item.name ? trDynamic(item.name) : host;
            const showSubHost = Boolean(item.name && host && host !== title);
            const latencyTone = !probe
              ? "is-idle"
              : !probe.ok
                ? "is-bad"
                : probe.ms <= 260
                  ? "is-good"
                  : "is-warn";
            const latencyText = lines.probing && !probe
              ? "…"
              : probe
                ? (probe.ok ? `${probe.ms}ms` : tr("common.failed"))
                : "";
            return (
              <Button
                key={item.url}
                type="button"
                role="menuitemradio"
                aria-checked={current}
                disabled={Boolean(lines.switching)}
                className={`player-popover-option player-line-option pressable${current ? " is-active" : ""}`}
                onClick={() => {
                  void lines.selectLine(item.url).then((ok) => {
                    if (ok) onClose();
                  });
                }}
              >
                <span className="player-line-option-copy">
                  <span className="player-line-option-title truncate">{title}</span>
                  {showSubHost && <span className="player-line-option-host truncate">{host}</span>}
                </span>
                <span className="player-line-option-meta">
                  {latencyText && <span className={`player-line-latency ${latencyTone}`}>{latencyText}</span>}
                  {current && <ICheck size={14} className="shrink-0" />}
                </span>
              </Button>
            );
          })
        )}
      </div>
      <div className="player-popover-footer">
        <Button
          type="button"
          aria-pressed={lines.autoLineOn}
          className={`player-popover-foot-btn pressable${lines.autoLineOn ? " is-on" : ""}`}
          onClick={() => { void lines.toggleAutoLine(); }}
        >
          <span className={`player-popover-dot${lines.autoLineOn ? " is-on" : ""}`} aria-hidden="true" />
          <span>{tr("player.autoLine")}</span>
        </Button>
        {onOpenFullPicker && (
          <Button
            type="button"
            aria-label={tr("player.moreLineSettings")}
            title={tr("player.moreLineSettings")}
            className="player-popover-foot-icon pressable"
            onClick={() => {
              triggerHaptic("tap");
              onClose();
              onOpenFullPicker();
            }}
          >
            <ISettings size={14} />
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * Compact, non-blocking floating popover anchored cleanly inside `.player-root`.
 * Automatically inherits `.fs-landscape` 90deg CSS rotation coordinates on mobile fullscreen.
 */
export function MobilePlayerPopover({
  open,
  anchor,
  rotated,
  onClose,
  children,
}: {
  open: boolean;
  anchor: "top-right" | "bottom-right";
  rotated: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const frame = requestAnimationFrame(() => {
      cardRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
    });
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    const removeBack = registerOverlayBack(() => {
      onClose();
      return true;
    });
    document.addEventListener("keydown", onEscape, true);
    return () => {
      cancelAnimationFrame(frame);
      removeBack();
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="mobile-player-popover-layer"
      data-no-gesture="true"
      data-rotated={rotated || undefined}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div
        ref={cardRef}
        className={`mobile-player-popover-card is-${anchor}`}
        data-no-gesture="true"
        onPointerDown={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
