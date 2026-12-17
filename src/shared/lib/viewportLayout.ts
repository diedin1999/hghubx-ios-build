import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isIos, isMobile } from "../api/api";
import { isTv } from "../../edition";

export type DuoPose =
  | "off"
  | "outer-port"
  | "outer-land"
  | "inner-open"
  | "inner-book"
  | "inner-port"
  | "inner-seated";

export type DuoBarEdge = "right" | "left" | "bottom";
export type ViewportSplitMode = "none" | "side-third" | "side-half" | "seated";
export type DuoSplitMode = ViewportSplitMode;

export type AspectTier = "tall" | "standard" | "wide" | "square";
export type ViewportSizeClass = "compact" | "medium" | "expanded";
export type SheetPresentationMode = "bottom" | "side-drawer" | "modal";

export type IosDuoNativeSnapshot = {
  winW?: number;
  winH?: number;
  winX?: number;
  screenW?: number;
  screenH?: number;
  verticalBarEdge?: "left" | "right" | "none" | null;
  topInset?: number;
  bottomInset?: number;
  leftInset?: number;
  rightInset?: number;
  foldAxis?: "vertical" | "horizontal" | null;
  hingeGap?: number;
};

export type IosDuoLayout = {
  active: boolean;
  pose: DuoPose;
  barEdge: DuoBarEdge;
  splitMode: DuoSplitMode;
  dockWidth: string;
  topStageHeight: string;
  hingeGap: number;
  outerLandscapeCompressed: boolean;
  /** True when an unfolded inner display or tablet stage is active (open, book, portrait, or seated). */
  isInner: boolean;
};

export type ViewportLayout = IosDuoLayout & {
  aspectTier: AspectTier;
  sizeClass: ViewportSizeClass;
  sheetMode: SheetPresentationMode;
  shortLandscape: boolean;
};

export const OFF_DUO_LAYOUT: ViewportLayout = {
  active: false,
  pose: "off",
  barEdge: "bottom",
  splitMode: "none",
  dockWidth: "0px",
  topStageHeight: "50%",
  hingeGap: 0,
  outerLandscapeCompressed: false,
  isInner: false,
  aspectTier: "tall",
  sizeClass: "compact",
  sheetMode: "bottom",
  shortLandscape: false,
};

type SegmentRect = {
  left: number;
  top: number;
  width: number;
  height: number;
  right?: number;
  bottom?: number;
};

type NativeDivision = { axis: "horizontal" | "vertical"; before: number; after: number };

type DuoWindow = Window & {
  __HG_IOS_DUO__?: IosDuoNativeSnapshot | null;
  __HG_IOS_DUO_FOLD__?: NativeDivision | null;
  viewport?: { segments?: readonly SegmentRect[] | null };
};

type DuoNavigator = Navigator & {
  devicePosture?: {
    type?: string;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
};

function readViewportSegments(): readonly SegmentRect[] {
  if (typeof window === "undefined") return [];
  try {
    const segs = (window as DuoWindow).viewport?.segments;
    return Array.isArray(segs) ? segs : [];
  } catch {
    return [];
  }
}

function readDevicePosture(): string | null {
  if (typeof navigator === "undefined") return null;
  try {
    return (navigator as DuoNavigator).devicePosture?.type ?? null;
  } catch {
    return null;
  }
}

function isIpadLike(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
}

function matchMediaSafe(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

function isEditableFocused(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || Boolean(el.isContentEditable);
}

function resolveAspectTier(w: number, h: number): AspectTier {
  const short = Math.min(w, h);
  const long = Math.max(w, h);
  const ratio = long / short;
  if (ratio <= 1.38) return "square";
  if (ratio <= 1.68) return "wide";
  if (ratio < 2.05) return "standard";
  return "tall";
}

function resolveSizeClass(w: number, h: number): ViewportSizeClass {
  const short = Math.min(w, h);
  if (short < 560) return "compact";
  if (w < 840) return "medium";
  return "expanded";
}

function resolveSheetMode(
  sizeClass: ViewportSizeClass,
  splitMode: ViewportSplitMode,
  w: number,
  h: number,
): SheetPresentationMode {
  if (splitMode === "side-half") return "side-drawer";
  if (sizeClass === "compact") return w > h ? "side-drawer" : "bottom";
  if (sizeClass === "medium") return "side-drawer";
  return "modal";
}

/**
 * True only for handheld compact non-square phone slabs (`short < 560`, `ratio > 1.38`, `splitMode === "none"`).
 * Unfolded foldables, tablets/iPads, half-folded postures, and ~1:1 flip covers stay `false` so physical
 * rotation or unfolding never forces phone-only landscape fullscreen.
 */
export function isAutoFullscreenSlab(
  w: number,
  h: number,
  splitMode: ViewportSplitMode = "none",
): boolean {
  if (w <= 0 || h <= 0 || splitMode !== "none") return false;
  const short = Math.min(w, h);
  return short < 560 && Math.max(w, h) / short > 1.38;
}

let preImeDims: { w: number; h: number } | null = null;
let imeDimsHeld = false;

function resolveEffectiveViewportDims(rawW: number, rawH: number): { w: number; h: number } {
  if (
    preImeDims !== null
    && isEditableFocused()
    && Math.abs(rawW - preImeDims.w) <= 1
    && rawH < preImeDims.h
  ) {
    imeDimsHeld = true;
    return preImeDims;
  }
  imeDimsHeld = false;
  preImeDims = { w: rawW, h: rawH };
  return preImeDims;
}

function finalizeViewportLayout(
  duo: IosDuoLayout,
  aspectTier: AspectTier,
  sizeClass: ViewportSizeClass,
  w: number,
  h: number,
): ViewportLayout {
  return {
    ...duo,
    aspectTier,
    sizeClass,
    sheetMode: resolveSheetMode(sizeClass, duo.splitMode, w, h),
    shortLandscape: w > h && h <= 520 && duo.splitMode === "none",
  };
}

/**
 * Single source of truth for cross-platform viewport aspect tier, size class, sheet presentation,
 * foldable/tablet split posture, and iOS 27 Duo side status-bar geometry.
 */
export function resolveViewportLayout(enabled = true): ViewportLayout {
  if (typeof window === "undefined") return OFF_DUO_LAYOUT;
  const rawW = window.innerWidth;
  const rawH = window.innerHeight;
  if (rawW <= 0 || rawH <= 0) return OFF_DUO_LAYOUT;

  const { w, h } = resolveEffectiveViewportDims(rawW, rawH);
  const aspectTier = resolveAspectTier(w, h);
  const sizeClass = resolveSizeClass(w, h);

  if (!enabled) {
    return finalizeViewportLayout(OFF_DUO_LAYOUT, aspectTier, sizeClass, w, h);
  }

  const { __HG_IOS_DUO__: native, __HG_IOS_DUO_FOLD__: division } = window as DuoWindow;
  const isIosUa = typeof navigator !== "undefined" && /iPhone|iPod/i.test(navigator.userAgent || "");
  const allowIosSideBar = (Boolean(native) || isIos || isIosUa) && !isIpadLike();

  // A null native division is authoritative too: opening flat clears the fold.
  const segments = division === undefined ? readViewportSegments() : [];
  const posture = division === undefined ? readDevicePosture() : null;

  const natL = typeof native?.leftInset === "number" && Number.isFinite(native.leftInset) ? native.leftInset : 0;
  const natR = typeof native?.rightInset === "number" && Number.isFinite(native.rightInset) ? native.rightInset : 0;
  const inferredSideEdge: "left" | "right" | null =
    allowIosSideBar
      ? natR >= 44 && natL <= 24 ? "right"
        : natL >= 44 && natR <= 24 ? "left"
          : null
      : null;

  const hasSplitBounds = allowIosSideBar
    && Boolean(native?.screenW && native?.winW && native.winW < native.screenW * 0.85);
  let splitEdge: "left" | "right" | null = null;
  if (allowIosSideBar) {
    if (native?.verticalBarEdge === "left" || native?.verticalBarEdge === "right") {
      splitEdge = native.verticalBarEdge;
    } else if (hasSplitBounds && native) {
      if (typeof native.winX === "number" && Number.isFinite(native.winX)) {
        const centerX = native.winX + (native.winW ?? w) / 2;
        splitEdge = centerX < (native.screenW ?? w) / 2 ? "left" : "right";
      } else {
        splitEdge = inferredSideEdge;
      }
    }
  }
  const sideEdge = allowIosSideBar ? (splitEdge ?? inferredSideEdge) : null;

  const hasVertSegments = segments.length >= 2 && segments[1].top >= segments[0].top + segments[0].height - 1;
  const hasHorizSegments = segments.length >= 2 && segments[1].left >= segments[0].left + segments[0].width - 1;

  // 1. Vertical fold / clamshell half-fold -> Seated / Laptop flex mode (top video + bottom deck).
  const nativeSeated = division?.axis === "horizontal" ? division : null;
  if (
    nativeSeated
    || (division === undefined && (
      hasVertSegments
      || matchMediaSafe("(vertical-viewport-segments: 2)")
      || native?.foldAxis === "horizontal"
      || (!hasHorizSegments && posture === "folded" && h > w)
    ))
  ) {
    const s0 = hasVertSegments ? segments[0] : null;
    const s1 = hasVertSegments ? segments[1] : null;
    const top = nativeSeated ? Math.floor(Math.round(h * nativeSeated.before * 100) / 100) : null;
    const hingeGap = nativeSeated && top !== null ? Math.ceil(Math.round(h * nativeSeated.after * 100) / 100) - top
      : s0 && s1 ? Math.max(0, Math.round(s1.top - (s0.top + s0.height)))
        : Math.max(0, Math.round(native?.hingeGap ?? 0));
    return finalizeViewportLayout({
      active: true,
      pose: "inner-seated",
      barEdge: "bottom",
      splitMode: "seated",
      dockWidth: "0px",
      topStageHeight: top !== null ? `${top}px` : s0 ? `${Math.round(s0.height)}px` : `calc(50% - ${Math.round(hingeGap / 2)}px)`,
      hingeGap,
      outerLandscapeCompressed: false,
      isInner: true,
    }, aspectTier, sizeClass, w, h);
  }

  // 2. Horizontal fold segments -> Partially folded book pose (1/2 + 1/2 aligned to hinge).
  const nativeBook = division?.axis === "vertical" ? division : null;
  if (
    nativeBook
    || (division === undefined && (
      hasHorizSegments
      || matchMediaSafe("(horizontal-viewport-segments: 2)")
      || native?.foldAxis === "vertical"
      || (posture === "folded" && w >= 560 && w >= h)
    ))
  ) {
    const s0 = hasHorizSegments ? segments[0] : null;
    const s1 = hasHorizSegments ? segments[1] : null;
    const right = nativeBook ? Math.ceil(Math.round(w * nativeBook.after * 100) / 100) : null;
    const hingeGap = nativeBook && right !== null ? right - Math.floor(Math.round(w * nativeBook.before * 100) / 100)
      : s0 && s1 ? Math.max(0, Math.round(s1.left - (s0.left + s0.width)))
        : Math.max(0, Math.round(native?.hingeGap ?? 0));
    const dockWidth = right !== null ? `${w - right}px`
      : s1 ? `${Math.round(s1.width)}px`
        : `calc(50% - ${Math.round(hingeGap / 2)}px)`;
    return finalizeViewportLayout({
      active: true,
      pose: "inner-book",
      barEdge: allowIosSideBar ? (sideEdge ?? "right") : "bottom",
      splitMode: "side-half",
      dockWidth,
      topStageHeight: "100%",
      hingeGap,
      outerLandscapeCompressed: false,
      isInner: true,
    }, aspectTier, sizeClass, w, h);
  }

  // 3. iOS Duo Split View multitasking sub-window on inner display: outer-edge vertical controls.
  if (allowIosSideBar && sideEdge && hasSplitBounds) {
    const isLand = w > h;
    return finalizeViewportLayout({
      active: true,
      pose: isLand ? "outer-land" : "outer-port",
      barEdge: sideEdge,
      splitMode: "none",
      dockWidth: "0px",
      topStageHeight: "100%",
      hingeGap: 0,
      outerLandscapeCompressed: isLand,
      isInner: false,
    }, aspectTier, sizeClass, w, h);
  }

  // 4. Unfolded landscape foldable, tri-fold, or landscape tablet -> 2/3 stage + 1/3 dock.
  if (sizeClass !== "compact" && w >= 680 && w >= h) {
    return finalizeViewportLayout({
      active: true,
      pose: "inner-open",
      barEdge: allowIosSideBar ? (sideEdge ?? "right") : "bottom",
      splitMode: "side-third",
      dockWidth: "clamp(280px, 36%, 390px)",
      topStageHeight: "100%",
      hingeGap: 0,
      outerLandscapeCompressed: false,
      isInner: true,
    }, aspectTier, sizeClass, w, h);
  }

  // 5. Unfolded portrait foldable or portrait tablet.
  if (sizeClass !== "compact" && (h > w || w < 680)) {
    return finalizeViewportLayout({
      active: true,
      pose: "inner-port",
      barEdge: allowIosSideBar ? (sideEdge ?? "bottom") : "bottom",
      splitMode: "none",
      dockWidth: "0px",
      topStageHeight: "100%",
      hingeGap: 0,
      outerLandscapeCompressed: false,
      isInner: true,
    }, aspectTier, sizeClass, w, h);
  }

  // 6. iOS Duo closed outer display & Display Zoom side-edge fallback (strictly iOS Duo only).
  if (allowIosSideBar) {
    if (w >= 380 && w < 560 && h >= 500 && h < 780 && h > w && h / w <= 1.68) {
      return finalizeViewportLayout({
        active: true,
        pose: "outer-port",
        barEdge: sideEdge ?? "right",
        splitMode: "none",
        dockWidth: "0px",
        topStageHeight: "100%",
        hingeGap: 0,
        outerLandscapeCompressed: false,
        isInner: false,
      }, aspectTier, sizeClass, w, h);
    }

    if (h >= 380 && h < 560 && w >= 500 && w < 780 && w > h && w / h <= 1.68) {
      return finalizeViewportLayout({
        active: true,
        pose: "outer-land",
        barEdge: sideEdge ?? "right",
        splitMode: "none",
        dockWidth: "0px",
        topStageHeight: "100%",
        hingeGap: 0,
        outerLandscapeCompressed: true,
        isInner: false,
      }, aspectTier, sizeClass, w, h);
    }

    if (sideEdge && Math.max(w, h) / Math.min(w, h) <= 1.85) {
      const isLand = w > h;
      const isWideInner = w >= 700 && isLand;
      return finalizeViewportLayout({
        active: true,
        pose: isWideInner ? "inner-open" : isLand ? "outer-land" : "outer-port",
        barEdge: sideEdge,
        splitMode: isWideInner ? "side-third" : "none",
        dockWidth: isWideInner ? "clamp(280px, 36%, 390px)" : "0px",
        topStageHeight: "100%",
        hingeGap: 0,
        outerLandscapeCompressed: isLand && !isWideInner,
        isInner: isWideInner,
      }, aspectTier, sizeClass, w, h);
    }
  }

  return finalizeViewportLayout(OFF_DUO_LAYOUT, aspectTier, sizeClass, w, h);
}

export function resolveIosDuoLayout(enabled: boolean): IosDuoLayout {
  return resolveViewportLayout(enabled);
}

function sameViewportLayout(a: ViewportLayout, b: ViewportLayout): boolean {
  return a.active === b.active
    && a.pose === b.pose
    && a.barEdge === b.barEdge
    && a.splitMode === b.splitMode
    && a.dockWidth === b.dockWidth
    && a.topStageHeight === b.topStageHeight
    && a.hingeGap === b.hingeGap
    && a.outerLandscapeCompressed === b.outerLandscapeCompressed
    && a.isInner === b.isInner
    && a.aspectTier === b.aspectTier
    && a.sizeClass === b.sizeClass
    && a.sheetMode === b.sheetMode
    && a.shortLandscape === b.shortLandscape;
}

type NativeSafeAreaProp = "--native-sat" | "--native-sab" | "--native-sal" | "--native-sar";
type DuoStyleProp = "--duo-panel-w" | "--duo-top-h" | "--duo-hinge-gap" | "--duo-bar-clearance";

let cachedPostureLayout: ViewportLayout = OFF_DUO_LAYOUT;
let cachedPlainLayout: ViewportLayout = OFF_DUO_LAYOUT;
const postureListeners = new Set<() => void>();
const plainListeners = new Set<() => void>();
const ownedNativeSafeAreaVars = new Map<NativeSafeAreaProp, string>();
const appliedDuoStyleVars = new Map<DuoStyleProp, string>();
let nativeSyncTimer = 0;

let postureSubscribers = 0;
let plainSubscribers = 0;
let bootRootSyncInstalled = false;
let rootSyncPostureCount = 0;
let rootSyncPlainCount = 0;
let teardownGlobals: (() => void) | null = null;
let duoStylesLoader: (() => void) | null = null;
let duoStylesTriggered = false;

function maybeLoadDuoStyles(active: boolean) {
  if (!active || duoStylesTriggered || !duoStylesLoader) return;
  duoStylesTriggered = true;
  duoStylesLoader();
}

function setDatasetIfChanged(root: HTMLElement, key: string, value: string | undefined) {
  if (value === undefined) {
    if (root.dataset[key] !== undefined) delete root.dataset[key];
  } else if (root.dataset[key] !== value) {
    root.dataset[key] = value;
  }
}

function clearOwnedNativeSafeAreaVars() {
  if (typeof document === "undefined" || ownedNativeSafeAreaVars.size === 0) return;
  const root = document.documentElement;
  for (const prop of ownedNativeSafeAreaVars.keys()) {
    root.style.removeProperty(prop);
  }
  ownedNativeSafeAreaVars.clear();
}

function syncNativeSafeAreaVars(enabled: boolean, active: boolean) {
  if (typeof document === "undefined" || !enabled || !active) return;
  const native = (window as DuoWindow).__HG_IOS_DUO__;
  if (!native) {
    clearOwnedNativeSafeAreaVars();
    return;
  }
  const root = document.documentElement;
  const setVar = (prop: NativeSafeAreaProp, value: number | undefined) => {
    if (typeof value === "number" && Number.isFinite(value)) {
      const next = `${Math.max(0, Math.round(value))}px`;
      if (ownedNativeSafeAreaVars.get(prop) !== next) {
        root.style.setProperty(prop, next);
        ownedNativeSafeAreaVars.set(prop, next);
      }
    } else if (ownedNativeSafeAreaVars.delete(prop)) {
      root.style.removeProperty(prop);
    }
  };
  setVar("--native-sat", native.topInset);
  setVar("--native-sab", native.bottomInset);
  setVar("--native-sal", native.leftInset);
  setVar("--native-sar", native.rightInset);
}

let lastBaseRootLayout: {
  aspectTier: AspectTier;
  sizeClass: ViewportSizeClass;
  splitMode: ViewportSplitMode;
  sheetMode: SheetPresentationMode;
  shortLandscape: boolean;
} | null = null;

function syncBaseRootAttributes(layout: ViewportLayout) {
  if (isTv || typeof document === "undefined") return;
  const root = document.documentElement;
  if (
    lastBaseRootLayout !== null
    && lastBaseRootLayout.aspectTier === layout.aspectTier
    && lastBaseRootLayout.sizeClass === layout.sizeClass
    && lastBaseRootLayout.splitMode === layout.splitMode
    && lastBaseRootLayout.sheetMode === layout.sheetMode
    && lastBaseRootLayout.shortLandscape === layout.shortLandscape
    && root.dataset.aspectTier === layout.aspectTier
  ) {
    return;
  }
  setDatasetIfChanged(root, "aspectTier", layout.aspectTier);
  setDatasetIfChanged(root, "sizeClass", layout.sizeClass);
  setDatasetIfChanged(root, "splitMode", layout.splitMode);
  setDatasetIfChanged(root, "sheetMode", layout.sheetMode);
  setDatasetIfChanged(root, "shortLandscape", layout.shortLandscape ? "true" : undefined);
  lastBaseRootLayout = {
    aspectTier: layout.aspectTier,
    sizeClass: layout.sizeClass,
    splitMode: layout.splitMode,
    sheetMode: layout.sheetMode,
    shortLandscape: layout.shortLandscape,
  };
}

function setDuoStyleVar(root: HTMLElement, prop: DuoStyleProp, value: string) {
  if (appliedDuoStyleVars.get(prop) !== value) {
    root.style.setProperty(prop, value);
    appliedDuoStyleVars.set(prop, value);
  }
}

function clearDuoRootAttributes() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  setDatasetIfChanged(root, "iosDuoPose", undefined);
  setDatasetIfChanged(root, "iosDuoBarEdge", undefined);
  setDatasetIfChanged(root, "iosDuoSplit", undefined);
  if (appliedDuoStyleVars.size > 0) {
    for (const prop of appliedDuoStyleVars.keys()) {
      root.style.removeProperty(prop);
    }
    appliedDuoStyleVars.clear();
  }
  clearOwnedNativeSafeAreaVars();
}

function recomputeAndNotify(triggerNativeSync = false) {
  const usePostureForRoot = rootSyncPostureCount > 0
    ? true
    : rootSyncPlainCount > 0
      ? false
      : isMobile;
  const needPosture = postureSubscribers > 0 || rootSyncPostureCount > 0 || (bootRootSyncInstalled && !isTv && usePostureForRoot);
  const needPlain = plainSubscribers > 0 || (bootRootSyncInstalled && !isTv && !usePostureForRoot);

  let postureChanged = false;
  let plainChanged = false;

  if (needPosture) {
    const nextPosture = resolveViewportLayout(true);
    if (!sameViewportLayout(cachedPostureLayout, nextPosture)) {
      cachedPostureLayout = nextPosture;
      postureChanged = true;
      postureListeners.forEach((fn) => fn());
    }
    if (cachedPostureLayout.active) {
      maybeLoadDuoStyles(true);
    }
  }
  if (needPlain) {
    const nextPlain = resolveViewportLayout(false);
    if (!sameViewportLayout(cachedPlainLayout, nextPlain)) {
      cachedPlainLayout = nextPlain;
      plainChanged = true;
      plainListeners.forEach((fn) => fn());
    }
  }

  if (bootRootSyncInstalled && !isTv && (postureChanged || plainChanged || lastBaseRootLayout === null)) {
    syncBaseRootAttributes(usePostureForRoot ? cachedPostureLayout : cachedPlainLayout);
  }

  if (rootSyncPostureCount > 0) {
    if (cachedPostureLayout.active) {
      syncNativeSafeAreaVars(true, true);
    } else {
      clearOwnedNativeSafeAreaVars();
    }
  }

  if (triggerNativeSync && (postureSubscribers > 0 || rootSyncPostureCount > 0) && isIos) {
    window.clearTimeout(nativeSyncTimer);
    nativeSyncTimer = window.setTimeout(() => {
      void invoke("sync_ios_layout").catch(() => {});
    }, 120);
  }
}

function hasAnyGlobalConsumer(): boolean {
  return postureSubscribers > 0 || plainSubscribers > 0 || bootRootSyncInstalled;
}

function ensureGlobalListeners() {
  if (teardownGlobals || typeof window === "undefined") return;
  let resizeRaf = 0;
  const onResize = () => {
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = 0;
      recomputeAndNotify(true);
    });
  };
  const onViewportChange = () => recomputeAndNotify(true);
  const onNativeMetrics = () => recomputeAndNotify(false);
  const onFocusOut = () => {
    if (!imeDimsHeld || preImeDims === null) return;
    recomputeAndNotify(false);
  };
  const vv = window.visualViewport;
  const mqlH = typeof window.matchMedia === "function" ? window.matchMedia("(horizontal-viewport-segments: 2)") : null;
  const mqlV = typeof window.matchMedia === "function" ? window.matchMedia("(vertical-viewport-segments: 2)") : null;
  const posture = (navigator as DuoNavigator).devicePosture;

  window.addEventListener("resize", onResize);
  window.addEventListener("orientationchange", onViewportChange);
  window.addEventListener("focusout", onFocusOut);
  window.addEventListener("hg:ios-duo-metrics", onNativeMetrics);
  vv?.addEventListener("resize", onResize);
  mqlH?.addEventListener?.("change", onViewportChange);
  mqlV?.addEventListener?.("change", onViewportChange);
  posture?.addEventListener?.("change", onViewportChange);

  teardownGlobals = () => {
    if (resizeRaf) {
      window.cancelAnimationFrame(resizeRaf);
      resizeRaf = 0;
    }
    window.clearTimeout(nativeSyncTimer);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("orientationchange", onViewportChange);
    window.removeEventListener("focusout", onFocusOut);
    window.removeEventListener("hg:ios-duo-metrics", onNativeMetrics);
    vv?.removeEventListener("resize", onResize);
    mqlH?.removeEventListener?.("change", onViewportChange);
    mqlV?.removeEventListener?.("change", onViewportChange);
    posture?.removeEventListener?.("change", onViewportChange);
    teardownGlobals = null;
  };
}

const getServerSnapshot = () => OFF_DUO_LAYOUT;
const getPostureSnapshot = () => cachedPostureLayout;
const getPlainSnapshot = () => cachedPlainLayout;

function subscribePosture(fn: () => void) {
  if (postureSubscribers === 0) {
    cachedPostureLayout = resolveViewportLayout(true);
    if (cachedPostureLayout.active) maybeLoadDuoStyles(true);
  }
  postureListeners.add(fn);
  postureSubscribers += 1;
  ensureGlobalListeners();
  return () => {
    postureListeners.delete(fn);
    postureSubscribers = Math.max(0, postureSubscribers - 1);
    if (!hasAnyGlobalConsumer()) teardownGlobals?.();
  };
}

function subscribePlain(fn: () => void) {
  if (plainSubscribers === 0) {
    cachedPlainLayout = resolveViewportLayout(false);
  }
  plainListeners.add(fn);
  plainSubscribers += 1;
  ensureGlobalListeners();
  return () => {
    plainListeners.delete(fn);
    plainSubscribers = Math.max(0, plainSubscribers - 1);
    if (!hasAnyGlobalConsumer()) teardownGlobals?.();
  };
}

/**
 * Reactive cross-platform viewport & posture hook.
 * Always tracks `aspectTier`, `sizeClass`, `sheetMode`, and `shortLandscape`; resolves foldable/tablet
 * split postures and iOS Duo geometry when `enabled` is true.
 */
export function useViewportLayout(enabled = true): ViewportLayout {
  const layout = useSyncExternalStore(
    enabled ? subscribePosture : subscribePlain,
    enabled ? getPostureSnapshot : getPlainSnapshot,
    getServerSnapshot,
  );
  useEffect(() => {
    if (
      typeof window !== "undefined"
      && (preImeDims === null || window.innerWidth !== preImeDims.w || window.innerHeight !== preImeDims.h)
    ) {
      recomputeAndNotify(false);
    }
    if (!enabled && postureSubscribers === 0 && rootSyncPostureCount === 0) {
      cachedPostureLayout = OFF_DUO_LAYOUT;
      clearOwnedNativeSafeAreaVars();
    }
  }, [enabled]);
  return layout;
}

export function useIosDuoLayout(enabled: boolean): IosDuoLayout {
  return useViewportLayout(enabled);
}

function toViewportLayout(layout: IosDuoLayout | ViewportLayout, enabled: boolean): ViewportLayout {
  if ("aspectTier" in layout && "sizeClass" in layout && "sheetMode" in layout && "shortLandscape" in layout) {
    return layout;
  }
  const base = resolveViewportLayout(enabled);
  const w = typeof window !== "undefined" ? window.innerWidth : 0;
  const h = typeof window !== "undefined" ? window.innerHeight : 0;
  return {
    ...layout,
    aspectTier: base.aspectTier,
    sizeClass: base.sizeClass,
    sheetMode: resolveSheetMode(base.sizeClass, layout.splitMode, w, h),
    shortLandscape: w > h && h <= 520 && layout.splitMode === "none",
  };
}

/**
 * Idempotent boot-time root attribute sync (`!isTv`) so pre-App surfaces (`UsageAgreement`,
 * `SourceOnboarding`) and standalone pages receive `data-aspect-tier`, `data-size-class`,
 * `data-split-mode`, `data-sheet-mode`, and `data-short-landscape` before `App` mounts.
 * Optionally registers the lazy `ios-duo.css` stylesheet loader triggered only when `layout.active`.
 */
export function installViewportLayoutRootSync(loadDuoStyles?: () => void): void {
  if (loadDuoStyles) duoStylesLoader = loadDuoStyles;
  if (isTv || typeof window === "undefined" || typeof document === "undefined") return;
  if (bootRootSyncInstalled) {
    if (cachedPostureLayout.active) maybeLoadDuoStyles(true);
    return;
  }
  bootRootSyncInstalled = true;
  const usePosture = rootSyncPostureCount > 0 ? true : rootSyncPlainCount > 0 ? false : isMobile;
  if (usePosture) {
    cachedPostureLayout = resolveViewportLayout(true);
    syncBaseRootAttributes(cachedPostureLayout);
    if (cachedPostureLayout.active) maybeLoadDuoStyles(true);
  } else {
    cachedPlainLayout = resolveViewportLayout(false);
    syncBaseRootAttributes(cachedPlainLayout);
  }
  ensureGlobalListeners();
}

/** Sync resolved viewport and Duo layout attributes/CSS variables onto `document.documentElement`. */
export function useViewportRootSync(layout: IosDuoLayout | ViewportLayout, enabled = true) {
  useEffect(() => {
    if (isTv || typeof document === "undefined") return undefined;
    if (enabled) rootSyncPostureCount += 1;
    else rootSyncPlainCount += 1;

    const resolved = toViewportLayout(layout, enabled);
    syncBaseRootAttributes(resolved);

    if (!enabled || !layout.active) {
      if (rootSyncPostureCount === 0 || (enabled && !layout.active)) {
        clearDuoRootAttributes();
      }
      return () => {
        if (enabled) rootSyncPostureCount = Math.max(0, rootSyncPostureCount - 1);
        else rootSyncPlainCount = Math.max(0, rootSyncPlainCount - 1);
      };
    }

    maybeLoadDuoStyles(true);
    const root = document.documentElement;
    setDatasetIfChanged(root, "iosDuoPose", layout.pose);
    setDatasetIfChanged(root, "iosDuoBarEdge", layout.barEdge);
    setDatasetIfChanged(root, "iosDuoSplit", layout.splitMode);
    setDuoStyleVar(root, "--duo-panel-w", layout.dockWidth);
    setDuoStyleVar(root, "--duo-top-h", layout.topStageHeight);
    setDuoStyleVar(root, "--duo-hinge-gap", `${layout.hingeGap}px`);
    setDuoStyleVar(root, "--duo-bar-clearance", layout.barEdge === "bottom" ? "0px" : "64px");
    syncNativeSafeAreaVars(true, true);

    return () => {
      rootSyncPostureCount = Math.max(0, rootSyncPostureCount - 1);
      if (rootSyncPostureCount === 0) {
        clearDuoRootAttributes();
      }
    };
  }, [enabled, layout]);

  useEffect(() => {
    if (isTv || !enabled || !isIos) return;
    void invoke("sync_ios_layout").catch(() => {});
  }, [enabled]);
}

export function useIosDuoRootSync(layout: IosDuoLayout, enabled: boolean) {
  useViewportRootSync(layout, enabled);
}
