import { invoke } from "@tauri-apps/api/core";

type AndroidOrientationBridge = {
  setOrientation?: (landscape: boolean) => void;
  setImmersive?: (enabled: boolean) => void;
};

function androidBridge(): AndroidOrientationBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __HG_ANDROID__?: AndroidOrientationBridge }).__HG_ANDROID__;
}

/**
 * Request or release landscape screen orientation across iOS, HarmonyOS, Android, and WebViews.
 * Preserves the Tauri `set_orientation` IPC command on all platforms so iOS/HarmonyOS native
 * orientation requests and browser tests observe the same contract.
 */
export function setMobileOrientation(landscape: boolean): void {
  try {
    void invoke("set_orientation", { landscape }).catch(() => {});
  } catch { /* ignore */ }
  const bridge = androidBridge();
  if (typeof bridge?.setOrientation === "function") {
    try { bridge.setOrientation(landscape); } catch { /* ignore */ }
    return;
  }
  if (typeof screen === "undefined") return;
  try {
    const orientation = screen.orientation as unknown as { lock?: (o: string) => Promise<void>; unlock?: () => void };
    if (landscape) orientation?.lock?.("landscape")?.catch(() => {});
    else orientation?.unlock?.();
  } catch { /* ignore */ }
}

let lastImmersive: boolean | null = null;
let lastImmersiveBridge: AndroidOrientationBridge | undefined;
let visibilityResetBound = false;

function ensureImmersiveVisibilityReset(): void {
  if (visibilityResetBound || typeof document === "undefined") return;
  visibilityResetBound = true;
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) lastImmersive = null;
  });
}

/**
 * Synchronize native mobile immersive system-bar visibility during fullscreen playback
 * across iOS, HarmonyOS (`set_immersive` IPC), and Android (`__HG_ANDROID__.setImmersive`).
 * Deduplicates consecutive identical transitions while resetting on foreground resume.
 */
export function setMobileImmersive(enabled: boolean): void {
  ensureImmersiveVisibilityReset();
  const bridge = androidBridge();
  if (lastImmersive === enabled && lastImmersiveBridge === bridge) return;
  lastImmersive = enabled;
  lastImmersiveBridge = bridge;
  try {
    void invoke("set_immersive", { enabled }).catch(() => {});
  } catch { /* ignore */ }
  if (typeof bridge?.setImmersive !== "function") return;
  try { bridge.setImmersive(enabled); } catch { /* ignore */ }
}
