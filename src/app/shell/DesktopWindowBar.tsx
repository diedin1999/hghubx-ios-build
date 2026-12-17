import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { platform as envPlatform } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import { exitPortraitDock, getPortraitDockSnapshot } from "../../shared/model/portraitDock";
import { BrandMarkSvg } from "../../shared/ui/brandMark";
import ResizeHandles from "./ResizeHandles";

export { ResizeHandles };

export type DesktopWindowPlatform = typeof envPlatform;

export type AlwaysOnTopChangeDetail = {
  source: "button" | "shortcut";
  requested: boolean | null;
  active: boolean;
  failed?: boolean;
};

export const ALWAYS_ON_TOP_EVENT = "hg:always-on-top-changed";

export function isDesktopAlwaysOnTopPlatform(platform: DesktopWindowPlatform): boolean {
  return platform === "windows" || platform === "macos" || platform === "linux";
}

const appWindow = () => getCurrentWindow();

function WindowLogo({ size = 24 }: { size?: number }) {
  return <BrandMarkSvg size={size} idPrefix="logo-x-win" />;
}

function CaptionIcon({ size, strokeWidth = 1.5, children }: { size: number; strokeWidth?: number; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

/** Store-independent desktop window bar (drag region + native caption buttons). */
export function DesktopWindowBar({
  platform = envPlatform,
  leftTools,
  rightTools,
  className = "",
}: {
  platform?: DesktopWindowPlatform;
  leftTools?: ReactNode;
  rightTools?: ReactNode;
  className?: string;
}) {
  useLocale();
  const canAlwaysOnTop = isDesktopAlwaysOnTopPlatform(platform);
  const [maxed, setMaxed] = useState(false);
  /* macOS 原生全屏：红绿灯被系统隐藏，标题栏左侧 84px 让位要收回（见 index.css） */
  const [nativeFs, setNativeFs] = useState(false);
  const [pinned, setPinned] = useState(false);
  const pinnedRef = useRef(false);
  const pinBusyRef = useRef(false);
  const disposedRef = useRef(false);

  const toggleAlwaysOnTop = useCallback(async (source: "button" | "shortcut") => {
    if (!canAlwaysOnTop || pinBusyRef.current) return;
    pinBusyRef.current = true;
    let requested: boolean | null = null;
    try {
      const current = await appWindow().isAlwaysOnTop().catch(() => pinnedRef.current);
      requested = !current;
      await appWindow().setAlwaysOnTop(requested);
      const actual = Boolean(await appWindow().isAlwaysOnTop().catch(() => requested));
      pinnedRef.current = actual;
      if (!disposedRef.current) setPinned(actual);
      window.dispatchEvent(new CustomEvent<AlwaysOnTopChangeDetail>(ALWAYS_ON_TOP_EVENT, {
        detail: { source, requested, active: actual },
      }));
    } catch {
      const actual = Boolean(await appWindow().isAlwaysOnTop().catch(() => pinnedRef.current));
      pinnedRef.current = actual;
      if (!disposedRef.current) setPinned(actual);
      window.dispatchEvent(new CustomEvent<AlwaysOnTopChangeDetail>(ALWAYS_ON_TOP_EVENT, {
        detail: { source, requested, active: actual, failed: true },
      }));
    } finally {
      pinBusyRef.current = false;
    }
  }, [canAlwaysOnTop]);

  useEffect(() => {
    disposedRef.current = false;
    let un: (() => void) | undefined;
    const syncPinned = () => {
      if (disposedRef.current || !canAlwaysOnTop) return;
      appWindow().isAlwaysOnTop().then((v) => {
        if (!disposedRef.current) {
          const next = Boolean(v);
          pinnedRef.current = next;
          setPinned(next);
        }
      }).catch(() => {});
    };
    const sync = () => {
      if (disposedRef.current) return;
      appWindow().isMaximized().then((v) => { if (!disposedRef.current) setMaxed(v); }).catch(() => {});
      appWindow().isFullscreen().then((v) => { if (!disposedRef.current) setNativeFs(v); }).catch(() => {});
      syncPinned();
    };
    const onAlwaysOnTopChanged = (e: Event) => {
      const detail = (e as CustomEvent<AlwaysOnTopChangeDetail>).detail;
      if (!detail || disposedRef.current) return;
      const next = Boolean(detail.active);
      pinnedRef.current = next;
      setPinned(next);
    };
    sync();
    appWindow().onResized(sync)
      .then((f: () => void) => { if (disposedRef.current) { try { f(); } catch { /* ignore */ } } else un = f; }).catch(() => {});
    window.addEventListener("focus", syncPinned);
    window.addEventListener(ALWAYS_ON_TOP_EVENT, onAlwaysOnTopChanged);
    return () => {
      disposedRef.current = true;
      window.removeEventListener("focus", syncPinned);
      window.removeEventListener(ALWAYS_ON_TOP_EVENT, onAlwaysOnTopChanged);
      try { un?.(); } catch { /* ignore */ }
    };
  }, [canAlwaysOnTop]);

  useEffect(() => {
    if (!canAlwaysOnTop) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat || e.altKey) return;
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
      if (e.key.toLowerCase() !== "p") return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      e.preventDefault();
      e.stopPropagation();
      void toggleAlwaysOnTop("shortcut");
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canAlwaysOnTop, toggleAlwaysOnTop]);

  const handleToggleMaximize = useCallback(async () => {
    const win = appWindow();
    const dock = getPortraitDockSnapshot();
    if (dock.active || dock.busy) {
      await exitPortraitDock({ restoreMaximized: false });
      const alreadyMaxed = await win.isMaximized().catch(() => false);
      if (!alreadyMaxed) {
        await win.toggleMaximize().catch(() => {});
      }
      return;
    }
    await win.toggleMaximize().catch(() => {});
  }, []);

  const maxLabel = maxed ? tr("app.restore") : tr("app.maximize");
  const pinShortcutLabel = platform === "macos" ? "⌘+Shift+P" : "Ctrl+Shift+P";
  const pinKeyShortcut = platform === "macos" ? "Meta+Shift+P" : "Control+Shift+P";
  const pinTooltip = `${pinned ? tr("app.unpinWindow") : tr("app.alwaysOnTop")} (${pinShortcutLabel})`;
  return (
    <header
      className={`win-titlebar shrink-0 w-full ${nativeFs ? "is-native-fs" : ""} ${className}`.trim()}
      data-tauri-drag-region
      onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest("button")) void handleToggleMaximize(); }}
    >
      <div className="win-wordmark" data-tauri-drag-region>
        <WindowLogo size={24} />
        <span>HG<span className="win-wordmark-light">hub</span>X</span>
      </div>
      {leftTools}
      <div className="win-drag-region" data-tauri-drag-region />
      {rightTools}
      {canAlwaysOnTop && (
        <button
          type="button"
          data-ui="button"
          data-variant="ghost"
          className="ios-button ios-button-ghost win-caption-tool win-pin-btn"
          aria-label={tr("app.alwaysOnTop")}
          aria-pressed={pinned}
          aria-keyshortcuts={pinKeyShortcut}
          title={pinTooltip}
          onClick={() => { void toggleAlwaysOnTop("button"); }}
        >
          <CaptionIcon size={16} strokeWidth={1.65}>
            <path d="M12 17v5" />
            <path
              d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z"
              fill={pinned ? "currentColor" : "none"}
            />
          </CaptionIcon>
        </button>
      )}
      {/* macOS 用系统自带的红绿灯（titleBarStyle: Overlay），不画自绘按钮 */}
      {platform !== "macos" && (
        <div className="win-caption-buttons">
          <button type="button" data-ui="button" data-variant="ghost" className="ios-button ios-button-ghost"
            aria-label={tr("app.minimize")} title={tr("app.minimize")} onClick={() => appWindow().minimize().catch(() => {})}>
            <CaptionIcon size={15}><path d="M5 12h14" /></CaptionIcon>
          </button>
          <button type="button" data-ui="button" data-variant="ghost" className="ios-button ios-button-ghost"
            aria-label={maxLabel} title={maxLabel} onClick={() => { void handleToggleMaximize(); }}>
            {maxed ? (
              <CaptionIcon size={14}><rect x="4" y="8" width="12" height="12" rx="1.5" /><path d="M8 5V4h12v12h-1" /></CaptionIcon>
            ) : (
              <CaptionIcon size={14}><rect x="5.5" y="5.5" width="13" height="13" rx="1.5" /></CaptionIcon>
            )}
          </button>
          <button type="button" data-ui="button" data-variant="ghost" className="ios-button ios-button-ghost win-close"
            aria-label={tr("common.closeWindow")} title={tr("common.closeWindow")} onClick={() => appWindow().close().catch(() => {})}>
            <CaptionIcon size={16}><path d="m6 6 12 12" /><path d="M18 6 6 18" /></CaptionIcon>
          </button>
        </div>
      )}
    </header>
  );
}
