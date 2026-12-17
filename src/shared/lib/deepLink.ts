import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../api/api";

declare global {
  interface Window {
    __HG_DEEP_LINK__?: string;
    __HG_DEEP_LINK_HANDLED__?: string;
  }
}

type AndroidDeepLinkBridge = {
  takeDeepLink?: () => string | null;
};

function takeAndroidDeepLink(): string | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as Window & { __HG_ANDROID__?: AndroidDeepLinkBridge }).__HG_ANDROID__;
  if (typeof bridge?.takeDeepLink !== "function") return null;
  try {
    // Android WebView @JavascriptInterface methods require the bridge object as `this`.
    const raw = bridge.takeDeepLink();
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function hasTauriEventRuntime(): boolean {
  if (typeof window === "undefined") return false;
  const internals = (window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: unknown; transformCallback?: unknown };
  }).__TAURI_INTERNALS__;
  return typeof internals?.invoke === "function" && typeof internals?.transformCallback === "function";
}

export function extractDeepLinkTarget(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("hghubx://")) return null;
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.replace(/^\/+|\/+$/g, "").toLowerCase();
    if (host !== "import" && path !== "import") return null;
    const target = (u.searchParams.get("url") || u.searchParams.get("src") || u.searchParams.get("code") || "").trim();
    return target || null;
  } catch {
    return null;
  }
}

export function usePendingDeepLink(): [string | null, () => void] {
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    const accept = (raw: string | null | undefined) => {
      if (!raw) return;
      if (window.__HG_DEEP_LINK_HANDLED__ === raw) return;
      const target = extractDeepLinkTarget(raw);
      if (!target) return;
      window.__HG_DEEP_LINK_HANDLED__ = raw;
      delete window.__HG_DEEP_LINK__;
      setPending(target);
    };

    accept(window.__HG_DEEP_LINK__);
    accept(takeAndroidDeepLink());
    void api.sourceTakeDeepLink().then(accept).catch(() => {});

    const onEvent = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      accept(typeof detail === "string" ? detail : window.__HG_DEEP_LINK__);
      void api.sourceTakeDeepLink().catch(() => {});
    };
    window.addEventListener("hg:deep-link", onEvent);

    let unlistenTauri: (() => void) | null = null;
    if (hasTauriEventRuntime()) {
      try {
        void listen<string>("hg:deep-link", (event) => {
          if (disposed) return;
          accept(typeof event.payload === "string" ? event.payload : window.__HG_DEEP_LINK__);
          void api.sourceTakeDeepLink().catch(() => {});
        })
          .then((fn) => {
            if (disposed) fn();
            else unlistenTauri = fn;
          })
          .catch(() => {});
      } catch {
        // Ignore non-Tauri or partially mocked environments.
      }
    }

    return () => {
      disposed = true;
      window.removeEventListener("hg:deep-link", onEvent);
      unlistenTauri?.();
    };
  }, []);

  return [pending, () => {
    delete window.__HG_DEEP_LINK_HANDLED__;
    setPending(null);
  }];
}
