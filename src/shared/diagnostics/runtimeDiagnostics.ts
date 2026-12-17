import { APP_VERSION, LOCAL, isAndroid, isHarmony, isMobile, logLine, platform, webviewVersion } from "../api/api";
import { initPlaybackLog, tracePlayback } from "./playbackDiagnostics";
import { installViewportLayoutRootSync } from "../lib/viewportLayout";
import { readAndroidUiStyle } from "../storage/storage";
import { isTv } from "../../edition";

declare const __HGHUBX_IOS_DUO_CSS__: string | undefined;
declare const __HGHUBX_IOS_DUO_CSS_LEGACY__: string | undefined;
declare const __HGHUBX_ANDROID_MD3_CSS__: string | undefined;
declare const __HGHUBX_ANDROID_MD3_CSS_LEGACY__: string | undefined;

let iosDuoStylesLoaded = false;
let androidMd3StylesLoaded = false;

function isModernCssSupported(): boolean {
  if (typeof window === "undefined") return false;
  const cached = (window as Window & { __HG_MODERN_CSS__?: boolean }).__HG_MODERN_CSS__;
  if (typeof cached === "boolean") return cached;
  return (
    typeof (window as Window & { CSSLayerBlockRule?: unknown }).CSSLayerBlockRule === "function"
    && typeof CSS !== "undefined"
    && typeof CSS.supports === "function"
    && CSS.supports("height", "100dvh")
    && CSS.supports("color", "color-mix(in srgb,red,blue)")
    && CSS.supports("translate", "0")
  );
}

function appendStandaloneStylesheet(asset: string, attrName: string, datasetKey: "hgIosDuo" | "hgMd3"): void {
  if (!asset || document.head.querySelector(`link[${attrName}="1"]`)) return;
  const base = import.meta.env.BASE_URL || "/";
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = `${base.endsWith("/") ? base : `${base}/`}${asset.replace(/^\/+/, "")}`;
  link.dataset[datasetKey] = "1";
  document.head.appendChild(link);
}

export function ensureIosDuoStyles(): void {
  if (isTv || !isMobile || iosDuoStylesLoaded || typeof document === "undefined") return;
  iosDuoStylesLoaded = true;
  if (import.meta.env.DEV) {
    void import("../../styles/ios-duo.css");
    return;
  }
  const modern = typeof __HGHUBX_IOS_DUO_CSS__ === "string" ? __HGHUBX_IOS_DUO_CSS__ : "";
  const legacy = typeof __HGHUBX_IOS_DUO_CSS_LEGACY__ === "string" ? __HGHUBX_IOS_DUO_CSS_LEGACY__ : "";
  const asset = isModernCssSupported() ? (modern || legacy) : (legacy || modern);
  appendStandaloneStylesheet(asset, "data-hg-ios-duo", "hgIosDuo");
}

export function ensureAndroidMd3Styles(): void {
  if (
    isTv
    || !isAndroid
    || isHarmony
    || androidMd3StylesLoaded
    || typeof document === "undefined"
    || document.documentElement.dataset.appEdition === "tv"
  ) {
    return;
  }
  androidMd3StylesLoaded = true;
  if (import.meta.env.DEV) {
    void import("../../styles/md3.css");
    return;
  }
  const modern = typeof __HGHUBX_ANDROID_MD3_CSS__ === "string" ? __HGHUBX_ANDROID_MD3_CSS__ : "";
  const legacy = typeof __HGHUBX_ANDROID_MD3_CSS_LEGACY__ === "string" ? __HGHUBX_ANDROID_MD3_CSS_LEGACY__ : "";
  const asset = isModernCssSupported() ? (modern || legacy) : (legacy || modern);
  appendStandaloneStylesheet(asset, "data-hg-md3", "hgMd3");
}

export function initRuntimeDiagnostics(): void {
  if (readAndroidUiStyle() === "md3") ensureAndroidMd3Styles();
  if (!isTv) installViewportLayoutRootSync(ensureIosDuoStyles);
}

initRuntimeDiagnostics();

const STACK_LOC_RE = /(?:at\s+(?:[^\s(]+\s+\()?|\@)([^\s()]+?):(\d+):(\d+)\)?/;

// Disjoint branches prevent catastrophic backtracking while preserving bracketed IPv6 hosts.
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s"'<>)}\][\\]+|\[[^\s"'<>)}\]\\]*\])+/gi;

const OUTER_CLOSE = "(?![,;}\\]\\)\\r\\n]|$)";
const ESC_DQ_VAL = `\\\\"${OUTER_CLOSE}(?:\\\\\\\\[\\s\\S]|\\\\[^"\\\\\\r\\n]|[^"\\\\\\r\\n])*(?:\\\\")?`;
const DQ_VAL = `"${OUTER_CLOSE}(?:\\\\[\\s\\S]|[^"\\\\\\r\\n])*\\\\?"?`;
const SQ_VAL = `'${OUTER_CLOSE}(?:\\\\[\\s\\S]|[^'\\\\\\r\\n])*\\\\?'?`;
const QUOTED_VAL = `(?:${ESC_DQ_VAL}|${DQ_VAL}|${SQ_VAL})`;
const UNQUOTED_VAL = `(?:\\[redacted\\]|\\[url\\]|[^\\s,;}\\]\\)"'<>\\\\&\\[]|\\[(?!redacted\\]|url\\]))+`;
const SINGLE_VAL = `(?:${QUOTED_VAL}|${UNQUOTED_VAL})`;
const AUTH_PAIR = `[a-z0-9_-]+[ \\t]*=[ \\t]*${SINGLE_VAL}`;
const AUTH_PARAMS = `${AUTH_PAIR}(?:[ \\t]*,[ \\t\\r\\n]*${AUTH_PAIR})*`;

const SECRET_KEY_PATTERN =
  "(?:authorization|set[-_]cookie|cookie|passwd|password|pwd|secret|token|apikey|auth|key|[a-z0-9_-]+(?:token|secret|password|cookie|[_-]key))";

const COOKIE_HEADER_RE = /\b((?:set[-_])?cookie)[ \t]*:[ \t]*(?!["'])(?:[^\r\n}"']+)/gi;
const AUTH_HEADER_RE = new RegExp(
  `\\b(authorization)[ \\t]*([:=])[ \\t]*(?:(?:digest|oauth)[ \\t]+${AUTH_PARAMS}|(?:bearer|basic|token|digest|apikey|oauth|negotiate|ntlm)(?:[ \\t]+${SINGLE_VAL})?)`,
  "gi",
);
const KV_SECRET_RE = new RegExp(
  `(\\\\"|"|'|\\b)(${SECRET_KEY_PATTERN})\\1[ \\t]*([:=])[ \\t]*(?:${QUOTED_VAL}|(?:bearer|basic|token)[ \\t]+${SINGLE_VAL}|${UNQUOTED_VAL})`,
  "gi",
);
const STANDALONE_DIGEST_RE = new RegExp(`\\b(digest)[ \\t]+${AUTH_PARAMS}`, "gi");
const STANDALONE_AUTH_RE = new RegExp(`\\b(bearer|basic)[ \\t]+${SINGLE_VAL}`, "gi");

let listenersCleanup: (() => void) | null = null;
let bootDiagnosticsStarted = false;

function redactDiagnosticText(text: string): string {
  return text
    .replace(URL_RE, "[url]")
    .replace(COOKIE_HEADER_RE, "$1:[redacted]")
    .replace(AUTH_HEADER_RE, "$1$2[redacted]")
    .replace(KV_SECRET_RE, "$1$2$1$3[redacted]")
    .replace(STANDALONE_DIGEST_RE, "$1 [redacted]")
    .replace(STANDALONE_AUTH_RE, "$1 [redacted]");
}

function safeRawText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw === null || raw === undefined) return "";
  if (raw instanceof Error) {
    try {
      if (typeof raw.message === "string" && raw.message) return raw.message;
    } catch {
      // ignore throwing message getter
    }
    try {
      if (typeof raw.name === "string" && raw.name) return raw.name;
    } catch {
      // ignore throwing name getter
    }
  }
  try {
    return String(raw);
  } catch {
    try {
      return Object.prototype.toString.call(raw);
    } catch {
      return "[unprintable]";
    }
  }
}

/** Redact URLs, credentials, query params and tokens from runtime diagnostic strings. */
export function sanitizeDiagnosticText(raw: unknown, maxLen = 200): string {
  const cleaned = redactDiagnosticText(safeRawText(raw)).replace(/\s+/g, " ").trim();
  if (!cleaned) return "unknown";
  if (cleaned.length <= maxLen) return cleaned;
  let cut = maxLen;
  if (cut > 0) {
    const hi = cleaned.charCodeAt(cut - 1);
    const lo = cleaned.charCodeAt(cut);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) cut -= 1;
  }
  return `${cleaned.slice(0, cut)}…`;
}

function sanitizeLocation(filename: string | undefined, lineno?: number, colno?: number): string {
  if (!filename) return "";
  const noQuery = filename.split(/[?#]/)[0] ?? "";
  const withoutOrigin = noQuery.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  const parts = withoutOrigin.split(/[\\/]/).filter(Boolean);
  const base = parts[parts.length - 1] ?? "";
  if (!base) return "";
  const safeBase = sanitizeDiagnosticText(base, 64);
  if (!safeBase || safeBase === "unknown" || safeBase === "[url]") return "";
  if (typeof lineno === "number" && lineno > 0) {
    return typeof colno === "number" && colno > 0 ? `${safeBase}:${lineno}:${colno}` : `${safeBase}:${lineno}`;
  }
  return safeBase;
}

function extractFirstFrameLocation(stack?: string): string {
  if (!stack) return "";
  for (const line of stack.split(/\r?\n/).slice(1)) {
    const match = STACK_LOC_RE.exec(line);
    if (!match) continue;
    const loc = sanitizeLocation(match[1], Number(match[2]), Number(match[3]));
    if (loc) return loc;
  }
  return "";
}

/** Log a sanitized runtime diagnostic event to both debug.log and playback diagnostics. */
export function reportRuntimeError(kind: string, detail: unknown, extra?: Record<string, unknown>): void {
  const safe = sanitizeDiagnosticText(detail);
  void logLine(`[${kind}] ${safe}`);
  tracePlayback(`app.${kind}`, { detail: safe, ...extra });
}

/** Install idempotent global window error and unhandledrejection listeners with redaction. */
export function installGlobalErrorListeners(): () => void {
  initRuntimeDiagnostics();
  if (listenersCleanup) return listenersCleanup;
  const onError = (e: ErrorEvent) => {
    let filename: string | undefined;
    let lineno: number | undefined;
    let colno: number | undefined;
    try {
      filename = typeof e.filename === "string" ? e.filename : undefined;
      lineno = typeof e.lineno === "number" ? e.lineno : undefined;
      colno = typeof e.colno === "number" ? e.colno : undefined;
    } catch {
      // ignore throwing location getters
    }
    const loc = sanitizeLocation(filename, lineno, colno);
    let rawDetail: unknown = "";
    try {
      rawDetail = e.message || e.error;
    } catch {
      rawDetail = "[unprintable]";
    }
    const msg = sanitizeDiagnosticText(rawDetail);
    reportRuntimeError("error", loc ? `${msg} @ ${loc}` : msg);
  };
  const onRejection = (e: PromiseRejectionEvent) => {
    let reason: unknown;
    try {
      reason = e.reason;
    } catch {
      reason = "[unprintable]";
    }
    const msg = sanitizeDiagnosticText(reason);
    let stack: string | undefined;
    try {
      if (reason instanceof Error && typeof reason.stack === "string") {
        stack = reason.stack;
      }
    } catch {
      // ignore throwing stack getter
    }
    const loc = extractFirstFrameLocation(stack);
    reportRuntimeError("reject", loc ? `${msg} @ ${loc}` : msg);
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  const cleanup = () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    if (listenersCleanup === cleanup) listenersCleanup = null;
  };
  listenersCleanup = cleanup;
  return cleanup;
}

/** Schedule one-time boot environment logging and optional iOS layout diagnostics. */
export function scheduleBootDiagnostics(options?: { layout?: boolean }): () => void {
  if (bootDiagnosticsStarted) return () => {};
  bootDiagnosticsStarted = true;
  let ran = false;
  const frame = window.requestAnimationFrame(() => {
    ran = true;
    const hasMediaSource = "MediaSource" in window || "ManagedMediaSource" in window;
    const edition = isTv ? "tv" : "standard";
    void logLine(
      `[env] ver=${APP_VERSION} edition=${edition} platform=${platform} webview=${webviewVersion} ` +
        `engine=${hasMediaSource ? "hls.js" : "native"} ` +
        `mss=${"MediaSource" in window ? "y" : "n"} media=${LOCAL} ` +
        `screen=${screen.width}x${screen.height} dpr=${devicePixelRatio} lang=${navigator.language}`,
    );
    void initPlaybackLog().then(() => {
      tracePlayback("app.env", {
        ver: APP_VERSION,
        edition,
        platform,
        webview: webviewVersion,
        engine: hasMediaSource ? "hls.js" : "native",
        media_source: "MediaSource" in window,
        managed_media_source: "ManagedMediaSource" in window,
        media_scheme: LOCAL.split(":")[0],
        screen: `${screen.width}x${screen.height}`,
        dpr: devicePixelRatio,
        lang: navigator.language,
      });
    });
    if (options?.layout !== false && !isTv && platform === "ios") {
      void import("./layoutDiagnostics")
        .then((mod) => mod.installLayoutDiagnostics())
        .catch(() => {});
    }
  });
  return () => {
    window.cancelAnimationFrame(frame);
    if (!ran) bootDiagnosticsStarted = false;
  };
}
