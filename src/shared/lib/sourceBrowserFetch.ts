import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api, isAndroid, type BrowserFetchBridgeResult } from "../api/api";

type AndroidBrowserFetchOp = "navigate" | "eval" | "setVisible" | "cookies";

type AndroidBrowserFetchBridge = {
  browserFetch?: (payloadJson: string) => boolean;
  clearBrowserFetch?: (sourceId: string) => void;
};

type AndroidBrowserFetchEvent = {
  requestId: string;
  token: string;
  op: AndroidBrowserFetchOp;
  sourceId: string;
  title?: string;
  url?: string;
  allowedOrigins?: string[];
  cookies?: Record<string, string>;
  script?: string;
  visible?: boolean;
  dark?: boolean;
  allowAnyHttpsNav?: boolean;
  manualCapture?: boolean;
  saveLabel?: string;
  reloadLabel?: string;
  cancelLabel?: string;
};

type AndroidBrowserFetchClearEvent = {
  sourceId?: string | null;
};

type BrowserFetchCallbackWindow = Window & {
  __HG_ANDROID__?: AndroidBrowserFetchBridge;
  __HG_ANDROID_BFETCH_CB__?: (requestId: string, resultJson: string) => void;
};

type PendingTokenEntry = {
  token: string;
  timer: ReturnType<typeof setTimeout>;
};

const PENDING_TOKEN_TTL_MS = 60_000;
const FORBIDDEN_COOKIE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const pendingTokens = new Map<string, PendingTokenEntry>();
let installed = false;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSupportedOp(op: unknown): op is AndroidBrowserFetchOp {
  return op === "navigate" || op === "eval" || op === "setVisible" || op === "cookies";
}

function clampStatus(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(65535, Math.trunc(value)));
}

function clampLoadSeq(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)));
}

function sanitizeCookies(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) {
    return {};
  }
  const clean: Record<string, string> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_COOKIE_KEYS.has(key)) continue;
    const entry = value[key];
    if (typeof entry === "string") {
      clean[key] = entry;
    }
  }
  return clean;
}

function makeFailedResult(error: string): BrowserFetchBridgeResult {
  return {
    ok: false,
    status: 0,
    url: "",
    loadSeq: 0,
    userCancelled: false,
    userConfirmed: false,
    hiddenOnNav: false,
    cookies: {},
    error,
  };
}

function parseBridgeResult(resultJson: string): BrowserFetchBridgeResult {
  try {
    const raw: unknown = JSON.parse(resultJson);
    if (!isPlainObject(raw)) {
      return makeFailedResult("error.sourceBrowserFetchFailed");
    }
    const parsed: BrowserFetchBridgeResult = {
      ok: raw.ok === true,
      status: clampStatus(raw.status),
      url: typeof raw.url === "string" ? raw.url : "",
      loadSeq: clampLoadSeq(raw.loadSeq),
      userCancelled: raw.userCancelled === true,
      userConfirmed: raw.userConfirmed === true,
      hiddenOnNav: raw.hiddenOnNav === true,
      cookies: sanitizeCookies(raw.cookies),
    };
    if (typeof raw.value === "string") {
      parsed.value = raw.value;
    }
    if (typeof raw.error === "string") {
      parsed.error = raw.error;
    }
    return parsed;
  } catch {
    return makeFailedResult("error.sourceBrowserFetchFailed");
  }
}

function takePendingToken(requestId: string): string | undefined {
  const entry = pendingTokens.get(requestId);
  if (!entry) return undefined;
  clearTimeout(entry.timer);
  pendingTokens.delete(requestId);
  return entry.token;
}

function setPendingToken(requestId: string, token: string): void {
  const existing = pendingTokens.get(requestId);
  if (existing) {
    clearTimeout(existing.timer);
    pendingTokens.delete(requestId);
  }
  const entry: PendingTokenEntry = {
    token,
    timer: setTimeout(() => {
      if (pendingTokens.get(requestId) === entry) {
        pendingTokens.delete(requestId);
      }
    }, PENDING_TOKEN_TTL_MS),
  };
  pendingTokens.set(requestId, entry);
}

function clearPendingTokens(): void {
  for (const entry of pendingTokens.values()) {
    clearTimeout(entry.timer);
  }
  pendingTokens.clear();
}

function failImmediately(requestId: string, token: string, error: string): void {
  void api
    .sourceBrowserFetchComplete(requestId, token, makeFailedResult(error))
    .catch(() => {});
}

export function installAndroidBrowserFetchBridge(): () => void {
  if (!isAndroid || typeof window === "undefined" || installed) {
    return () => {};
  }
  installed = true;
  const win = window as BrowserFetchCallbackWindow;
  let disposed = false;
  let listenFailed = false;
  const unlisteners: UnlistenFn[] = [];

  const onResult = (requestId: string, resultJson: string) => {
    if (typeof requestId !== "string" || !requestId) return;
    const token = takePendingToken(requestId);
    if (!token) return;
    const parsed =
      typeof resultJson === "string"
        ? parseBridgeResult(resultJson)
        : makeFailedResult("error.sourceBrowserFetchFailed");
    void api.sourceBrowserFetchComplete(requestId, token, parsed).catch(() => {
      failImmediately(requestId, token, "error.sourceBrowserFetchFailed");
    });
  };

  win.__HG_ANDROID_BFETCH_CB__ = onResult;

  const register = <T,>(
    eventName: string,
    handler: (event: { payload: T }) => void,
  ): Promise<UnlistenFn> =>
    listen<T>(eventName, handler).then((unlisten) => {
      if (disposed || listenFailed) {
        unlisten();
      } else {
        unlisteners.push(unlisten);
      }
      return unlisten;
    });

  void Promise.all([
    register<AndroidBrowserFetchEvent>("hg:android-browser-fetch", (event) => {
      if (disposed) return;
      const payload = event.payload;
      if (!payload?.requestId || !payload?.token) return;
      if (!isSupportedOp(payload.op)) {
        failImmediately(payload.requestId, payload.token, "error.sourceBrowserFetchFailed");
        return;
      }
      const bridge = win.__HG_ANDROID__;
      if (!bridge || typeof bridge.browserFetch !== "function") {
        failImmediately(payload.requestId, payload.token, "error.sourceBrowserFetchUnavailable");
        return;
      }
      setPendingToken(payload.requestId, payload.token);
      try {
        const forwarded: Omit<AndroidBrowserFetchEvent, "token"> = {
          requestId: payload.requestId,
          op: payload.op,
          sourceId: typeof payload.sourceId === "string" ? payload.sourceId : "",
          ...(payload.title != null ? { title: payload.title } : {}),
          ...(payload.url != null ? { url: payload.url } : {}),
          ...(payload.allowedOrigins != null ? { allowedOrigins: payload.allowedOrigins } : {}),
          ...(payload.cookies != null ? { cookies: payload.cookies } : {}),
          ...(payload.script != null ? { script: payload.script } : {}),
          ...(payload.visible != null ? { visible: payload.visible } : {}),
          ...(payload.dark != null ? { dark: payload.dark } : {}),
          ...(payload.allowAnyHttpsNav != null ? { allowAnyHttpsNav: payload.allowAnyHttpsNav } : {}),
          ...(payload.manualCapture != null ? { manualCapture: payload.manualCapture } : {}),
          ...(payload.saveLabel != null ? { saveLabel: payload.saveLabel } : {}),
          ...(payload.reloadLabel != null ? { reloadLabel: payload.reloadLabel } : {}),
          ...(payload.cancelLabel != null ? { cancelLabel: payload.cancelLabel } : {}),
        };
        const started = bridge.browserFetch(JSON.stringify(forwarded));
        if (!started) {
          const pending = takePendingToken(payload.requestId);
          if (pending) {
            failImmediately(payload.requestId, pending, "error.sourceBrowserFetchUnavailable");
          }
        }
      } catch {
        const pending = takePendingToken(payload.requestId);
        if (pending) {
          failImmediately(payload.requestId, pending, "error.sourceBrowserFetchFailed");
        }
      }
    }),
    register<AndroidBrowserFetchClearEvent>("hg:android-browser-fetch-clear", (event) => {
      if (disposed) return;
      const bridge = win.__HG_ANDROID__;
      if (bridge && typeof bridge.clearBrowserFetch === "function") {
        try {
          bridge.clearBrowserFetch(event.payload?.sourceId ?? "");
        } catch {
          // Ignore bridge clear failure.
        }
      }
    }),
  ])
    .then(() => {
      if (disposed) return;
      void api
        .sourceBrowserFetchComplete("__ready__", "__ready__", {
          ok: true,
          status: 0,
          url: "",
          cookies: {},
        })
        .catch(() => {});
    })
    .catch(() => {
      listenFailed = true;
      while (unlisteners.length > 0) {
        unlisteners.pop()?.();
      }
    });

  return () => {
    if (disposed) return;
    disposed = true;
    installed = false;
    clearPendingTokens();
    if (win.__HG_ANDROID_BFETCH_CB__ === onResult) {
      delete win.__HG_ANDROID_BFETCH_CB__;
    }
    while (unlisteners.length > 0) {
      unlisteners.pop()?.();
    }
  };
}
