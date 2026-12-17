import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isAndroid, isHarmony } from "../api/api";
import { readStorage, STORAGE_KEYS } from "../storage/storage";
import { applyDynamicColor } from "./dynamicColor";

export type ResolvedTheme = "dark" | "light";

type AndroidSystemBarBridge = {
  setSystemBarTheme?: (dark: boolean) => void;
};

type NativeCaptureLabels = {
  saveLabel?: string;
  reloadLabel?: string;
  cancelLabel?: string;
};

let nativeSystemTheme: ResolvedTheme | null = null;
let nativeInitialized = false;
let ownerCount = 0;
let baseBarTheme: ResolvedTheme | null = null;
let lastSyncedBarTheme: ResolvedTheme | null = null;
let lastSyncedAppTheme: ResolvedTheme | null = null;
let lastSyncedVerifyTitle: string | null = null;
let lastSyncedCaptureLabelsKey: string | null = null;
let lastSyncedCaptureLabels: NativeCaptureLabels | null = null;
let lastSyncedAndroidBridge: AndroidSystemBarBridge | undefined;
const darkSystemBarTokens = new Set<symbol>();
const listeners = new Set<() => void>();

function resolveDocumentTheme(): ResolvedTheme {
  if (baseBarTheme !== null) return baseBarTheme;
  if (typeof document !== "undefined" && document.documentElement.classList.contains("theme-light")) {
    return "light";
  }
  return "dark";
}

function androidSystemBarBridge(): AndroidSystemBarBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __HG_ANDROID__?: AndroidSystemBarBridge }).__HG_ANDROID__;
}

function normalizeTheme(value: unknown): ResolvedTheme | null {
  return value === "dark" || value === "light" ? value : null;
}

function readMatchMediaTheme(): ResolvedTheme {
  try {
    return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

/**
 * 解析当前系统深浅色：HarmonyOS 下因底层 ArkWeb 默认关闭 `darkMode`，优先采用原生
 * `OpenHarmonyApp::config().color_mode` / `WindowEvent::ThemeChanged` 上报值，
 * 尚未返回或非鸿蒙平台回退标准 `prefers-color-scheme` 媒体查询。
 */
export function resolveSystemTheme(): ResolvedTheme {
  if (nativeSystemTheme !== null) return nativeSystemTheme;
  return readMatchMediaTheme();
}

/**
 * 同步原生状态栏/导航栏图标颜色（HarmonyOS 经 `set_system_bar_theme` IPC，Android 经 `__HG_ANDROID__.setSystemBarTheme`）。
 * 启动遮罩（`data-hg-launching`）覆盖期间保持 `#071218` + 白色系统栏图标，
 * 退场后再同步到实际生效主题；当存在全黑媒体/取景表面持有 `retainDarkSystemBarSurface()` 令牌时，
 * 浅色模式下仍临时保持白色系统栏图标并在释放后恢复；连续相同值去重，切回前台时重置去重并复核。
 */
export function syncNativeSystemBarTheme(theme: ResolvedTheme): void {
  baseBarTheme = theme;
  if ((!isHarmony && !isAndroid) || typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.dataset.appEdition === "tv" || root.hasAttribute("data-hg-launching")) return;
  const effective: ResolvedTheme = darkSystemBarTokens.size > 0 ? "dark" : theme;
  if (isAndroid) {
    const bridge = androidSystemBarBridge();
    if (typeof bridge?.setSystemBarTheme !== "function") return;
    if (lastSyncedBarTheme === effective && lastSyncedAndroidBridge === bridge) return;
    lastSyncedBarTheme = effective;
    lastSyncedAndroidBridge = bridge;
    try {
      bridge.setSystemBarTheme(effective === "dark");
    } catch { /* ignore */ }
    return;
  }
  if (lastSyncedBarTheme === effective) return;
  lastSyncedBarTheme = effective;
  try {
    void invoke("set_system_bar_theme", { dark: effective === "dark" }).catch(() => {});
  } catch { /* ignore */ }
}

/**
 * 同步应用实际深浅色主题与安全验证窗本地化标题到 Rust 宿主（不受视频全黑状态栏覆写影响）。
 */
export function syncNativeAppTheme(theme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.dataset.appEdition === "tv") return;
  if (lastSyncedAppTheme === theme) return;
  lastSyncedAppTheme = theme;
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  try {
    void invoke("sync_app_theme", {
      dark: theme === "dark",
      verifyTitle: lastSyncedVerifyTitle ?? undefined,
      saveLabel: lastSyncedCaptureLabels?.saveLabel ?? undefined,
      reloadLabel: lastSyncedCaptureLabels?.reloadLabel ?? undefined,
      cancelLabel: lastSyncedCaptureLabels?.cancelLabel ?? undefined,
    }).catch(() => {});
  } catch { /* ignore */ }
}

/**
 * 将当前界面语言的「安全验证」标题与移动端交互按钮文案同步给原生验证窗与卡片顶栏。
 */
export function syncNativeVerifyTitle(title: string, labels?: NativeCaptureLabels): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.dataset.appEdition === "tv") return;
  const clean = title.trim();
  const cleanLabels: NativeCaptureLabels | null = labels
    ? {
        saveLabel: labels.saveLabel?.trim() || undefined,
        reloadLabel: labels.reloadLabel?.trim() || undefined,
        cancelLabel: labels.cancelLabel?.trim() || undefined,
      }
    : lastSyncedCaptureLabels;
  const labelsKey = cleanLabels
    ? `${cleanLabels.saveLabel ?? ""}\0${cleanLabels.reloadLabel ?? ""}\0${cleanLabels.cancelLabel ?? ""}`
    : "";
  if (!clean || (lastSyncedVerifyTitle === clean && lastSyncedCaptureLabelsKey === labelsKey)) return;
  lastSyncedVerifyTitle = clean;
  lastSyncedCaptureLabels = cleanLabels;
  lastSyncedCaptureLabelsKey = labelsKey;
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  const dark = resolveDocumentTheme() === "dark";
  try {
    void invoke("sync_app_theme", {
      dark,
      verifyTitle: clean,
      saveLabel: cleanLabels?.saveLabel ?? undefined,
      reloadLabel: cleanLabels?.reloadLabel ?? undefined,
      cancelLabel: cleanLabels?.cancelLabel ?? undefined,
    }).catch(() => {});
  } catch { /* ignore */ }
}

/**
 * 声明当前处于全黑媒体/取景界面（如首页视频流、视频播放栈页、沉浸全屏、全屏扫码），
 * 在浅色模式下临时保持原生状态栏与导航栏图标为浅色（`dark = true`）；
 * 返回幂等释放函数，所有持有者释放后自动恢复文档主题对应的图标色。
 */
export function retainDarkSystemBarSurface(): () => void {
  const token = Symbol("dark-system-bar");
  darkSystemBarTokens.add(token);
  syncNativeSystemBarTheme(resolveDocumentTheme());
  let released = false;
  return () => {
    if (released) return;
    released = true;
    darkSystemBarTokens.delete(token);
    syncNativeSystemBarTheme(resolveDocumentTheme());
  };
}

function applyPreStoreTheme(theme: ResolvedTheme): void {
  if (ownerCount > 0 || typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.dataset.appEdition === "tv") return;
  const pref = readStorage(STORAGE_KEYS.theme);
  if (pref === "light" || pref === "dark") return;
  root.classList.toggle("theme-light", theme === "light");
  root.style.colorScheme = theme;
  root.dataset.theme = theme;
  applyDynamicColor(theme);
  syncNativeSystemBarTheme(theme);
  syncNativeAppTheme(theme);
}

function acceptNativeTheme(raw: unknown): boolean {
  const next = normalizeTheme(raw);
  if (next === null) return false;
  const changed = nativeSystemTheme !== next;
  nativeSystemTheme = next;
  if (changed) {
    listeners.forEach((fn) => fn());
    applyPreStoreTheme(next);
  } else if (ownerCount === 0) {
    applyPreStoreTheme(next);
  }
  return changed;
}

export function refreshNativeSystemTheme(): Promise<boolean> {
  if (!isHarmony) return Promise.resolve(false);
  try {
    return invoke<string | null>("system_theme")
      .then((value) => acceptNativeTheme(value))
      .catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

/**
 * 在应用入口初始化原生系统主题与系统栏图标色同步：
 * HarmonyOS 拉取冷启动系统深浅色并订阅运行期 `hg:system-theme` 事件；
 * Android 与 HarmonyOS 均在切回前台时复核原生系统栏图标色。
 */
export function initSystemTheme(): void {
  if ((!isHarmony && !isAndroid) || nativeInitialized) return;
  nativeInitialized = true;
  if (isHarmony) {
    void refreshNativeSystemTheme();
    try {
      void listen<string>("hg:system-theme", (event) => {
        acceptNativeTheme(event.payload);
      }).catch(() => {});
    } catch { /* ignore */ }
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      lastSyncedBarTheme = null;
      lastSyncedAndroidBridge = undefined;
      if (isHarmony) {
        void refreshNativeSystemTheme().then((changed) => {
          if ((changed && listeners.size > 0) || lastSyncedBarTheme !== null || typeof document === "undefined") return;
          const root = document.documentElement;
          if (root.dataset.appEdition === "tv" || root.hasAttribute("data-hg-launching")) return;
          syncNativeSystemBarTheme(root.classList.contains("theme-light") ? "light" : "dark");
        });
        return;
      }
      const root = document.documentElement;
      if (root.dataset.appEdition === "tv" || root.hasAttribute("data-hg-launching")) return;
      syncNativeSystemBarTheme(root.classList.contains("theme-light") ? "light" : "dark");
    });
  }
}

/** 标记 `AppProvider` 已接管文档主题，防止启动阶段兜底逻辑在用户手选主题后改写 DOM。 */
export function claimSystemThemeOwner(): () => void {
  ownerCount += 1;
  return () => {
    ownerCount = Math.max(0, ownerCount - 1);
  };
}

/** 订阅系统深浅色变化（合并标准 `matchMedia` 与鸿蒙原生 `hg:system-theme`）。 */
export function subscribeSystemTheme(listener: () => void): () => void {
  initSystemTheme();
  if (isHarmony) void refreshNativeSystemTheme();
  listeners.add(listener);
  let media: MediaQueryList | null = null;
  try {
    media = matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener?.("change", listener);
  } catch { /* ignore */ }
  return () => {
    listeners.delete(listener);
    media?.removeEventListener?.("change", listener);
  };
}
