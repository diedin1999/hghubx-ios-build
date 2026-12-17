import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api, isMobile } from "../api/api";
import { tr, useLocale } from "../i18n";
import { IGlobe, IRefresh } from "./icons";
import { Button } from "./ios/controls";
import { Loader } from "./ios/effects";
import { DialogHeader, Modal } from "./ui";

type VerifyMode = "auto" | "manual";

type VerifyUiEvent = {
  open?: boolean;
  title?: string;
  mode?: VerifyMode | string;
  url?: string;
  embedded?: boolean;
};

type VerifyUiState = {
  open: boolean;
  title: string;
  mode: VerifyMode;
  host: string;
  embedded: boolean;
};

const CLOSED_STATE: VerifyUiState = {
  open: false,
  title: "",
  mode: "auto",
  host: "",
  embedded: false,
};

function extractSafeHost(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("about:")) return "";
  try {
    return new URL(trimmed).hostname;
  } catch {
    const stripped = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0] ?? "";
    return stripped.replace(/:.*$/, "").trim();
  }
}

/**
 * 桌面端应用内站点验证 / 登录捕获取 Cookie 弹窗：
 * - `embedded: true` 时在应用内居中 Modal 卡片内预留矩形视口槽位，通过 `browser_verify_bounds`
 *   将内嵌子 WebView 精确对齐到槽位，用户完成登录或验证后点击「保存 Cookie 并完成」回传。
 * - `embedded: false` 时（如无边框独立子窗回退）在窗口底部呈现紧凑控制卡片，避免被居中验证窗遮挡。
 */
export default function BrowserVerifyOverlay() {
  useLocale();
  const [state, setState] = useState<VerifyUiState>(CLOSED_STATE);
  const [saving, setSaving] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);
  const lastBoundsRef = useRef("");

  useEffect(() => {
    if (isMobile || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return undefined;
    }
    let alive = true;
    let unlisten: UnlistenFn | null = null;
    void listen<VerifyUiEvent>("hg:browser-verify-state", (event) => {
      if (!alive) return;
      const payload = event.payload;
      if (!payload || typeof payload !== "object") return;
      if (payload.open === true) {
        const mode: VerifyMode = payload.mode === "manual" ? "manual" : "auto";
        const host = extractSafeHost(typeof payload.url === "string" ? payload.url : "");
        setState((prev) => ({
          open: true,
          title: typeof payload.title === "string" ? payload.title.trim() : prev.title,
          mode,
          host: host || (prev.open ? prev.host : ""),
          embedded: payload.embedded === true,
        }));
      } else {
        setSaving(false);
        lastBoundsRef.current = "";
        setState(CLOSED_STATE);
      }
    }).then((fn) => {
      if (alive) {
        unlisten = fn;
      } else {
        fn();
      }
    }).catch(() => {});
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  const syncBounds = useCallback(() => {
    const el = slotRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.left);
    const y = Math.round(rect.top);
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (width <= 0 || height <= 0) return;
    const key = `${x},${y},${width},${height}`;
    if (lastBoundsRef.current === key) return;
    lastBoundsRef.current = key;
    void api.browserVerifyBounds(x, y, width, height).catch(() => {});
  }, []);

  useLayoutEffect(() => {
    if (isMobile || !state.open || !state.embedded) {
      lastBoundsRef.current = "";
      return undefined;
    }
    const el = slotRef.current;
    if (!el) return undefined;
    lastBoundsRef.current = "";
    syncBounds();
    const rafId = window.requestAnimationFrame(() => syncBounds());
    // Re-sync after the modal's 180ms open transform animation settles so child webview aligns pixel-exact.
    const settleTimer = window.setTimeout(() => syncBounds(), 220);
    const dialog = el.closest<HTMLElement>('[role="dialog"]');
    const onAnimEnd = () => syncBounds();
    dialog?.addEventListener("animationend", onAnimEnd);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => syncBounds());
      ro.observe(el);
    }
    window.addEventListener("resize", syncBounds);
    window.addEventListener("scroll", syncBounds, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
      dialog?.removeEventListener("animationend", onAnimEnd);
      ro?.disconnect();
      window.removeEventListener("resize", syncBounds);
      window.removeEventListener("scroll", syncBounds, true);
    };
  }, [state.open, state.embedded, state.mode, syncBounds]);

  if (isMobile || !state.open) return null;

  const isManual = state.mode === "manual";
  const heading = isManual ? tr("source.browserCaptureTitle") : tr("source.browserVerifyTitle");
  const verifyLabel = tr("source.browserVerifyTitle");
  const cleanTitle = (() => {
    const raw = state.title.trim();
    if (!raw) return "";
    for (const prefix of [heading, verifyLabel]) {
      if (!prefix) continue;
      if (raw === prefix) return "";
      const withDot = `${prefix} · `;
      if (raw.startsWith(withDot)) return raw.slice(withDot.length).trim();
    }
    return raw;
  })();

  const focusWindow = () => {
    void api.browserVerifyFocus().catch(() => {});
  };
  const reloadCapture = () => {
    void api.browserVerifyReload().catch(() => {});
  };
  const cancelVerify = () => {
    setSaving(false);
    lastBoundsRef.current = "";
    setState(CLOSED_STATE);
    void api.browserVerifyCancel().catch(() => {});
  };
  const confirmCapture = () => {
    if (saving) return;
    setSaving(true);
    void api.browserVerifyConfirm()
      .then((accepted) => {
        if (!accepted) setSaving(false);
      })
      .catch(() => setSaving(false));
  };

  const hostPill = state.host ? (
    <span className="inline-flex items-center gap-1.5 max-w-[240px] px-2.5 py-1 rounded-full bg-s2 border border-[var(--ios-edge)] text-[11.5px] font-mono text-mut truncate">
      <IGlobe size={12} className="shrink-0 text-dim" aria-hidden="true" />
      <span className="truncate">{state.host}</span>
    </span>
  ) : null;

  if (state.embedded) {
    return (
      <Modal open onClose={cancelVerify} dismissible={false} label={heading} width={820}>
        <div className="flex flex-col min-h-0">
          <DialogHeader
            title={heading}
            subtitle={cleanTitle || undefined}
            actions={
              <div className="flex items-center gap-2 shrink-0">
                {hostPill}
                <Button
                  type="button"
                  disabled={saving}
                  onClick={reloadCapture}
                  aria-label={tr("common.refresh")}
                  title={tr("common.refresh")}
                  className="ios-icon-button"
                >
                  <IRefresh size={16} />
                </Button>
              </div>
            }
            onClose={cancelVerify}
            closeDisabled={saving}
          />
          <div
            ref={slotRef}
            data-browser-verify-slot=""
            className="relative w-full h-[min(68dvh,560px)] bg-s2 overflow-hidden"
          >
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <Loader label={tr("common.loading")} />
            </div>
          </div>
          <div className="shrink-0 px-4 py-3 border-t border-[var(--ios-edge)] flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-[12.5px] text-mut min-w-0">
              {!isManual && <Loader className="w-4 h-4 shrink-0" />}
              <span className="truncate">
                {isManual ? tr("source.browserCaptureActionHint") : tr("source.browserVerifyWaiting")}
              </span>
            </div>
            <div className="flex items-center gap-2.5 shrink-0 ml-auto">
              <Button
                type="button"
                variant="secondary"
                disabled={saving}
                onClick={cancelVerify}
                className="min-h-9 px-4 text-[13px] font-medium"
              >
                {isManual ? tr("common.cancel") : tr("source.browserVerifyCancel")}
              </Button>
              {isManual && (
                <Button
                  type="button"
                  variant="primary"
                  disabled={saving}
                  aria-busy={saving || undefined}
                  onClick={confirmCapture}
                  className="min-h-9 px-4 text-[13px] font-semibold"
                >
                  {saving ? tr("source.browserCaptureSaving") : tr("source.browserCaptureSave")}
                </Button>
              )}
            </div>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open
      onClose={cancelVerify}
      dismissible={false}
      label={heading}
      width={400}
      className="self-end mb-4"
    >
      <DialogHeader
        title={heading}
        subtitle={cleanTitle ? tr("source.browserVerifyInProgress", cleanTitle) : undefined}
        onClose={cancelVerify}
        closeDisabled={saving}
      />
      <div className="p-4 flex flex-col gap-3">
        {hostPill && <div className="flex justify-center">{hostPill}</div>}
        {isManual && (
          <Button
            type="button"
            variant="primary"
            disabled={saving}
            aria-busy={saving || undefined}
            onClick={confirmCapture}
            className="w-full min-h-10 text-[13.5px] font-semibold"
          >
            {saving ? tr("source.browserCaptureSaving") : tr("source.browserCaptureSave")}
          </Button>
        )}
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant={isManual ? "secondary" : "primary"}
            disabled={saving}
            className="flex-1 min-h-9 text-[13px]"
            onClick={focusWindow}
          >
            {tr("source.browserVerifyFocusWindow")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={saving}
            aria-label={tr("common.refresh")}
            title={tr("common.refresh")}
            className="min-h-9 px-3 text-[13px]"
            onClick={reloadCapture}
          >
            {tr("common.refresh")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={saving}
            className="min-h-9 px-3 text-[13px]"
            onClick={cancelVerify}
          >
            {isManual ? tr("common.cancel") : tr("source.browserVerifyCancel")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
