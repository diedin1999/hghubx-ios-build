import { BASE_MESSAGES, isMessageKey, tr, trDynamic, type MessageKey } from "../i18n";

export type ApiErrorCode =
  | "AUTH_401"
  | `HTTP_${number}`
  | "NET_TIMEOUT"
  | "NET_DNS"
  | "NET_PROXY"
  | "NET_TLS"
  | "NET_CONN"
  | "NET_REDIRECT"
  | "SEC_POLICY"
  | "SRC_CANCELLED"
  | "SRC_SITE_ACCESS"
  | "SRC_TIMEOUT"
  | "SRC_UNSUPPORTED"
  | "SRC_PARSE"
  | "SRC_RUNTIME"
  | "APP_ERROR";

export type ClassifiedApiError = {
  code: ApiErrorCode;
  reasonCode: string;
  message: string;
  networkish: boolean;
  status: string | null;
  logSummary: string;
  needsSiteAccess?: boolean;
};

export type ApiCallError = Error & {
  code?: ApiErrorCode;
  reasonCode?: string;
  networkish?: boolean;
  needsSiteAccess?: boolean;
};

const I18N_ENVELOPE_PREFIX = "@@i18n:";
const I18N_JOIN_PREFIX = "@@i18n_join:";
const SEMANTIC_KEY_RE = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;
const KNOWN_WIRE_NS_RE =
  /^(?:error|source|diag|tv|i18n|lan|update|network|settings|shared|account|common|lines|proxy|app|nav|feed|player|content|search|discover|posts)\.[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)*$/;

const JS_STACK_TAIL = /\s+at\s+[^\n]*(?:\([^)]*\)|eval_script[^\n]*)[\s\S]*$/i;
const ANY_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)'"<>]+/gi;
const WRAPPED_SRC_PREFIX_RE = /^(?:(?:视频源执行失败：|SRC_RUNTIME:)\s*)(?:Error:\s*)?/i;

const HTTP_STATUS_RE = /^(?:(?:视频源执行失败：|SRC_RUNTIME:)\s*)?(?:Error:\s*)?HTTP\s+(\d{3})\b/i;

// Structured Category-2 codes emitted by Rust / source plugins (evaluated BEFORE legacy regexes).
const STRUCTURED_SRC_CANCELLED_RE = /\bSRC_CANCELLED\b/;
const STRUCTURED_SRC_SITE_ACCESS_RE =
  /^(?:(?:视频源执行失败：|SRC_RUNTIME:|APP_ERROR:)\s*)?(?:Error:\s*)?(SRC_COOKIE_REQUIRED|SRC_SITE_VERIFY)(?:\s*[:：]\s*([\s\S]*))?$/i;
const STRUCTURED_SRC_TIMEOUT_RE = /\bSRC_TIMEOUT\b/;
const STRUCTURED_CROSS_ORIGIN_REDIRECT_RE = /\bNET_REDIRECT_CROSS_ORIGIN(?::|\b)/;
const STRUCTURED_SEC_POLICY_RE =
  /\b(SEC_POLICY_(?:CONTROL_CHAR|AUTH_URL|INTERNAL_HOST|LOCAL_HOST|PRIVATE_ADDR|HTTPS_ONLY|HTTPS_DOWNGRADE|ALLOWLIST))(?::|\b)/;
const STRUCTURED_REDIRECT_FAIL_RE = /\bNET_REDIRECT_(?:LIMIT|MISSING_LOCATION|DENIED|INVALID|ABORTED)\b/;
const STRUCTURED_NET_TIMEOUT_RE = /\bNET_TIMEOUT\b/;
const STRUCTURED_NET_DNS_RE = /\bNET_DNS_(?:NO_ADDR|TIMEOUT|FAILED|DOH)(?::|\b)/;
const STRUCTURED_SRC_UNSUPPORTED_RE = /\bSRC_UNSUPPORTED(?::|\b)/;
const STRUCTURED_SRC_PARSE_RE = /\bSRC_PARSE(?:_(?:BODY_LIMIT|HTML_LIMIT|JSON))?(?::|\b)/;
const STRUCTURED_SRC_RUNTIME_RE = /\bSRC_RUNTIME(?::|\b)/;
const STRUCTURED_SOURCE_IMPORT_HTML_RE = /^SOURCE_IMPORT_HTML_PAGE$/;
const STRUCTURED_SOURCE_IMPORT_HTTP_RE = /^SOURCE_IMPORT_HTTP:(\d{3})\b/;
const STRUCTURED_UPDATE_STALE_RE = /^UPDATE_STALE_RELEASE$/;
const STRUCTURED_DOWNLOAD_CANCELED_RE = /^DOWNLOAD_CANCELED$/;

// Legacy regex fallbacks (kept for third-party JS source plugins and regression tests).
const PROXY_FAIL_RE = /\b(?:proxy|tunnel|socks5?h?|InvalidContentType|corrupt message)\b/i;
const TIMEOUT_FAIL_RE = /\b(?:timed?\s*out|timeout|deadline has elapsed)\b|请求超时|连接超时/i;
const DNS_FAIL_RE = /\b(?:dns error|failed to lookup|name or service not known|nodename nor servname|no such host|temporary failure in name resolution)\b|没有可用的\s*DNS|备用\s*DNS|DNS\s*解析/i;
const TLS_FAIL_RE = /\b(?:tls|ssl|handshake|certificate|webpki|unknown issuer|unexpected eof while reading)\b|证书/i;
const CONN_FAIL_RE = /\b(?:error sending request|error decoding response body|request or response body error|connection refused|connection reset|connection closed|broken pipe|network is unreachable|host is unreachable|channel closed|incomplete message|unexpected end of file|tcp connect error|client error \(connect\)|hyper::Error)\b/i;
const SEC_POLICY_HTTPS_DOWNGRADE_RE = /禁止\s*HTTPS\s*降级/i;
const SEC_POLICY_HTTPS_ONLY_RE = /严格模式下仅允许/i;
const SEC_POLICY_PRIVATE_ADDR_RE = /禁止访问普通内网|禁止访问本机/i;
const SEC_POLICY_ALLOWLIST_RE = /目标域名未在视频源/i;
const SEC_POLICY_RE = /严格模式下仅允许|禁止访问普通内网|禁止访问本机|禁止访问应用内部协议|禁止\s*HTTPS\s*降级|目标域名未在视频源|目标地址含控制字符|目标只允许不带认证信息的/i;
const CROSS_ORIGIN_REDIRECT_RE = /重定向目标不在/i;
const REDIRECT_FAIL_RE = /重定向次数超|重定向已拒绝|重定向缺少|重定向异常终止/i;
const SRC_TIMEOUT_RE = /视频源脚本执行超时/i;
const SRC_UNSUPPORTED_RE = /当前视频源未实现该方法/i;
const SRC_PARSE_RE = /视频源返回\s*JSON\s*无效|JSON\.parse|Unexpected token|响应体超出上限|HTML\s*文本超出解析上限/i;
const SRC_RUNTIME_RE = /视频源执行失败|加载视频源脚本失败|初始化\s*QuickJS|视频源沙箱线程异常|视频源未导出有效对象|eval_script|\b(?:TypeError|ReferenceError|SyntaxError|RangeError):/i;
const SITE_ACCESS_REASON_KEYS = new Set([
  "error.sourceSiteVerifyIncomplete",
  "error.sourceBrowserFetchInteractiveUnsupportedTv",
  "error.sourceBrowserFetchNeedsVerification",
  "error.sourceCookieRequired",
  "error.sourceSiteVerifyRequired",
]);
const SITE_ACCESS_HINT_RE =
  /\b(?:cookie|cookies|cf_clearance|cloudflare|turnstile|captcha|anti-?bot|bot\s+check|interactive\s+verification|site\s+verif(?:y|ication)|sign\s+in|log\s+in|http[\s_]*403)\b|站点验证|站點驗證|人机验证|人機驗證|人工完成验证|人工完成驗證|安全验证|安全驗證|请先登录|請先登入|需要登录|需要登入/i;

const MAX_RECENT_SITE_ACCESS_MESSAGES = 64;
const recentSiteAccessMessages = new Set<string>();

function rememberSiteAccessMessage(message: string): void {
  const key = message.trim();
  if (key.length < 2) return;
  if (recentSiteAccessMessages.has(key)) return;
  recentSiteAccessMessages.add(key);
  if (recentSiteAccessMessages.size > MAX_RECENT_SITE_ACCESS_MESSAGES) {
    const oldest = recentSiteAccessMessages.values().next().value;
    if (oldest !== undefined) recentSiteAccessMessages.delete(oldest);
  }
}

function isSemanticKeyToken(value: string): boolean {
  return value.length <= 96 && (isMessageKey(value) || KNOWN_WIRE_NS_RE.test(value));
}

function extractEnvelopeKey(raw: string): string | null {
  if (!raw.startsWith(I18N_ENVELOPE_PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(raw.slice(I18N_ENVELOPE_PREFIX.length));
    if (
      Array.isArray(parsed) &&
      parsed.length >= 1 &&
      typeof parsed[0] === "string" &&
      parsed[0].length <= 96 &&
      SEMANTIC_KEY_RE.test(parsed[0])
    ) {
      return parsed[0];
    }
  } catch {
    /* malformed envelope */
  }
  return null;
}

function formatI18nEnvelopeForLog(raw: string, depth = 0): string {
  if (depth >= 4) return raw.replace(ANY_URL, "[url]");
  if (raw.startsWith(I18N_JOIN_PREFIX)) {
    try {
      const parsed: unknown = JSON.parse(raw.slice(I18N_JOIN_PREFIX.length));
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) =>
            typeof item === "string"
              ? formatI18nEnvelopeForLog(item, depth + 1)
              : String(item ?? "").replace(ANY_URL, "[url]"),
          )
          .filter(Boolean)
          .join("; ");
      }
    } catch {
      /* malformed envelope */
    }
  } else if (raw.startsWith(I18N_ENVELOPE_PREFIX)) {
    try {
      const parsed: unknown = JSON.parse(raw.slice(I18N_ENVELOPE_PREFIX.length));
      if (Array.isArray(parsed) && parsed.length >= 1 && typeof parsed[0] === "string") {
        const [key, ...args] = parsed as [string, ...unknown[]];
        if (!args.length) return key;
        const rendered = args.map((arg) =>
          typeof arg === "string"
            ? formatI18nEnvelopeForLog(arg, depth + 1)
            : String(arg ?? "").replace(ANY_URL, "[url]"),
        );
        return `${key}(${rendered.join(", ")})`;
      }
    } catch {
      /* malformed envelope */
    }
  }
  return raw.replace(ANY_URL, "[url]");
}

/** Append a unified error code to a user-facing reason using locale punctuation. */
export function formatErrorWithCode(reason: string, code: string): string {
  return tr("error.withCode", reason, code);
}

/** Strip JS stacks and embedded URLs so diagnostic logs stay readable and URL-free. */
export function sanitizeErrorForLog(raw: string): string {
  const expanded =
    raw.startsWith(I18N_ENVELOPE_PREFIX) || raw.startsWith(I18N_JOIN_PREFIX)
      ? formatI18nEnvelopeForLog(raw)
      : raw;
  const withoutStack = expanded.replace(JS_STACK_TAIL, "").split(/\r?\n/)[0] ?? expanded;
  const withoutUrls = withoutStack.replace(ANY_URL, "[url]").replace(/\s+/g, " ").trim();
  return withoutUrls.length > 140 ? `${withoutUrls.slice(0, 140)}…` : withoutUrls;
}

/** Re-translate a persisted error reasonCode into the active locale. */
export function formatApiErrorReason(reasonCode: string): string | null {
  if (reasonCode === "NET_CONN_EMPTY") {
    return formatErrorWithCode(tr("error.requestFailedPleaseCheckYourNetwork"), "NET_CONN");
  }
  if (reasonCode === "AUTH_401") return "401";
  if (reasonCode === "HTTP_403") {
    return tr("error.httpForbiddenAccess");
  }
  if (reasonCode === "HTTP_404") {
    return tr("error.httpNotFound");
  }
  if (reasonCode === "HTTP_410") {
    return tr("error.httpGone");
  }
  if (reasonCode === "HTTP_429") {
    return tr("error.tooManyRequestsHttp429Please");
  }
  if (reasonCode === "HTTP_451") {
    return tr("error.httpRegionBlocked");
  }
  if (reasonCode === "HTTP_504") {
    return tr("error.httpGatewayTimeout");
  }
  if (reasonCode === "HTTP_500" || reasonCode === "HTTP_502" || reasonCode === "HTTP_503") {
    return tr("error.httpUpstreamServerError", reasonCode.slice(5));
  }
  const httpMatch = /^HTTP_(\d{3})$/.exec(reasonCode);
  if (httpMatch) {
    return tr("error.serverRequestFailedHttpRetryLater", httpMatch[1]);
  }
  switch (reasonCode) {
    case "NET_REDIRECT_CROSS_ORIGIN":
      return formatErrorWithCode(tr("error.sourceRedirectedToAnUnauthorized"), "NET_REDIRECT");
    case "SEC_POLICY_HTTPS_DOWNGRADE":
      return formatErrorWithCode(tr("error.secPolicyHttpsDowngrade"), "SEC_POLICY_HTTPS_DOWNGRADE");
    case "SEC_POLICY_HTTPS_ONLY":
      return formatErrorWithCode(tr("error.secPolicyHttpsOnly"), "SEC_POLICY_HTTPS_ONLY");
    case "SEC_POLICY_PRIVATE_ADDR":
    case "SEC_POLICY_LOCAL_HOST":
      return formatErrorWithCode(tr("error.secPolicyPrivateAddr"), "SEC_POLICY_PRIVATE_ADDR");
    case "SEC_POLICY_ALLOWLIST":
      return formatErrorWithCode(tr("error.secPolicyAllowlist"), "SEC_POLICY_ALLOWLIST");
    case "SEC_POLICY":
      return formatErrorWithCode(tr("error.requestBlockedBySecurityPolicyCheck"), "SEC_POLICY");
    case "NET_REDIRECT":
      return formatErrorWithCode(tr("error.requestRedirectErrorSwitchLineOr"), "NET_REDIRECT");
    case "NET_PROXY":
      return formatErrorWithCode(tr("error.proxyConnectionFailedCheckProxy"), "NET_PROXY");
    case "NET_TIMEOUT":
      return formatErrorWithCode(tr("error.requestTimedOutCheckYourNetwork"), "NET_TIMEOUT");
    case "NET_DNS":
      return formatErrorWithCode(tr("error.dnsLookupFailedCheckYourNetwork"), "NET_DNS");
    case "NET_TLS":
      return formatErrorWithCode(tr("error.secureConnectionHandshakeFailedCheck"), "NET_TLS");
    case "NET_CONN":
      return formatErrorWithCode(tr("error.networkConnectionFailedCheckYour"), "NET_CONN");
    case "SRC_CANCELLED":
      return tr("error.sourceSwitchedRequestCanceled");
    case "SRC_SITE_ACCESS":
    case "SRC_COOKIE_REQUIRED":
      return tr("error.sourceCookieRequired");
    case "SRC_SITE_VERIFY":
      return tr("error.sourceSiteVerifyRequired");
    case "SRC_TIMEOUT":
      return formatErrorWithCode(tr("error.videoSourceScriptTimedOutPlease"), "SRC_TIMEOUT");
    case "SRC_UNSUPPORTED":
      return formatErrorWithCode(tr("app.currentSourceDoesNotSupportThis"), "SRC_UNSUPPORTED");
    case "SRC_PARSE":
      return formatErrorWithCode(tr("error.invalidDataReturnedByVideoSource"), "SRC_PARSE");
    case "SRC_RUNTIME":
      return formatErrorWithCode(tr("error.videoSourceErrorRetryOrUpdate"), "SRC_RUNTIME");
    case "UPDATE_STALE_RELEASE":
      return tr("update.theLatestVersionChangedCheckAgain");
    case "DOWNLOAD_CANCELED":
      return tr("tv.downloadCanceled");
    default:
      if (isMessageKey(reasonCode) && !/\{\d+\}/.test(BASE_MESSAGES[reasonCode])) {
        return tr(reasonCode);
      }
      return null;
  }
}

function normalizeSecPolicyReason(token: string): string {
  if (token === "SEC_POLICY_HTTPS_DOWNGRADE") return "SEC_POLICY_HTTPS_DOWNGRADE";
  if (token === "SEC_POLICY_HTTPS_ONLY") return "SEC_POLICY_HTTPS_ONLY";
  if (token === "SEC_POLICY_PRIVATE_ADDR" || token === "SEC_POLICY_LOCAL_HOST") {
    return "SEC_POLICY_PRIVATE_ADDR";
  }
  if (token === "SEC_POLICY_ALLOWLIST") return "SEC_POLICY_ALLOWLIST";
  return "SEC_POLICY";
}

function classifyStructuredCode(sanitized: string, logSummary: string): ClassifiedApiError | null {
  if (STRUCTURED_SRC_CANCELLED_RE.test(sanitized)) {
    return {
      code: "SRC_CANCELLED",
      reasonCode: "SRC_CANCELLED",
      message: formatApiErrorReason("SRC_CANCELLED")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }
  const siteAccessMatch = STRUCTURED_SRC_SITE_ACCESS_RE.exec(sanitized);
  if (siteAccessMatch) {
    const signal = siteAccessMatch[1].toUpperCase();
    const detail = (siteAccessMatch[2] ?? "").trim();
    const message = detail
      ? trDynamic(detail)
      : formatApiErrorReason(signal) ?? tr("error.sourceCookieRequired");
    rememberSiteAccessMessage(message);
    return {
      code: "SRC_SITE_ACCESS",
      reasonCode: signal,
      message,
      networkish: false,
      status: null,
      logSummary,
      needsSiteAccess: true,
    };
  }
  if (STRUCTURED_SRC_TIMEOUT_RE.test(sanitized)) {
    return {
      code: "SRC_TIMEOUT",
      reasonCode: "SRC_TIMEOUT",
      message: formatApiErrorReason("SRC_TIMEOUT")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }
  if (STRUCTURED_CROSS_ORIGIN_REDIRECT_RE.test(sanitized)) {
    return {
      code: "NET_REDIRECT",
      reasonCode: "NET_REDIRECT_CROSS_ORIGIN",
      message: formatApiErrorReason("NET_REDIRECT_CROSS_ORIGIN")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }
  const secPolicyMatch = STRUCTURED_SEC_POLICY_RE.exec(sanitized);
  if (secPolicyMatch) {
    const reasonCode = normalizeSecPolicyReason(secPolicyMatch[1]);
    return {
      code: "SEC_POLICY",
      reasonCode,
      message: formatApiErrorReason(reasonCode)!,
      networkish: false,
      status: null,
      logSummary,
    };
  }
  if (STRUCTURED_REDIRECT_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_REDIRECT",
      reasonCode: "NET_REDIRECT",
      message: formatApiErrorReason("NET_REDIRECT")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }
  if (STRUCTURED_NET_TIMEOUT_RE.test(sanitized)) {
    return {
      code: "NET_TIMEOUT",
      reasonCode: "NET_TIMEOUT",
      message: formatApiErrorReason("NET_TIMEOUT")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }
  if (STRUCTURED_NET_DNS_RE.test(sanitized)) {
    return {
      code: "NET_DNS",
      reasonCode: "NET_DNS",
      message: formatApiErrorReason("NET_DNS")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }
  if (STRUCTURED_SRC_UNSUPPORTED_RE.test(sanitized)) {
    return {
      code: "SRC_UNSUPPORTED",
      reasonCode: "SRC_UNSUPPORTED",
      message: formatApiErrorReason("SRC_UNSUPPORTED")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }
  if (STRUCTURED_SRC_PARSE_RE.test(sanitized)) {
    return {
      code: "SRC_PARSE",
      reasonCode: "SRC_PARSE",
      message: formatApiErrorReason("SRC_PARSE")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }
  if (STRUCTURED_SOURCE_IMPORT_HTML_RE.test(sanitized)) {
    return {
      code: "APP_ERROR",
      reasonCode: "error.thisUrlReturnedAWebPage",
      message: tr("error.thisUrlReturnedAWebPage"),
      networkish: false,
      status: null,
      logSummary,
    };
  }
  const importHttp = STRUCTURED_SOURCE_IMPORT_HTTP_RE.exec(sanitized);
  if (importHttp) {
    return {
      code: "APP_ERROR",
      reasonCode: "error.remoteSourceUrlIsUnreachableHttp",
      message: tr("error.remoteSourceUrlIsUnreachableHttp", importHttp[1]),
      networkish: true,
      status: importHttp[1],
      logSummary,
    };
  }
  if (STRUCTURED_UPDATE_STALE_RE.test(sanitized)) {
    return {
      code: "APP_ERROR",
      reasonCode: "UPDATE_STALE_RELEASE",
      message: tr("update.theLatestVersionChangedCheckAgain"),
      networkish: false,
      status: null,
      logSummary,
    };
  }
  if (STRUCTURED_DOWNLOAD_CANCELED_RE.test(sanitized)) {
    return {
      code: "APP_ERROR",
      reasonCode: "tv.downloadCanceled",
      message: tr("tv.downloadCanceled"),
      networkish: false,
      status: null,
      logSummary,
    };
  }
  return null;
}

/** Translate structured Category-2 codes and i18n wire envelopes inside diagnostic report fields, leaving raw transport diagnostics readable. */
export function formatDiagnosticError(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const sanitized = trimmed.replace(JS_STACK_TAIL, "").replace(ANY_URL, "[url]");
  const structured = classifyStructuredCode(sanitized, trimmed);
  if (structured) return structured.message;
  if (STRUCTURED_SRC_RUNTIME_RE.test(sanitized)) {
    return formatApiErrorReason("SRC_RUNTIME")!;
  }
  return trDynamic(trimmed);
}

/** Classify any Tauri IPC / source sandbox error into a unified code + user-facing reason. */
export function classifyApiError(rawError: unknown): ClassifiedApiError {
  const raw = (
    typeof rawError === "string"
      ? rawError
      : rawError instanceof Error
        ? rawError.message
        : ""
  ).trim();

  if (!raw) {
    return {
      code: "NET_CONN",
      reasonCode: "NET_CONN_EMPTY",
      message: formatApiErrorReason("NET_CONN_EMPTY")!,
      networkish: true,
      status: null,
      logSummary: "empty error",
    };
  }

  const logSummary = sanitizeErrorForLog(raw);
  const sanitized = raw.replace(JS_STACK_TAIL, "").replace(ANY_URL, "[url]");

  if (raw === "401") {
    return { code: "AUTH_401", reasonCode: "AUTH_401", message: "401", networkish: false, status: "401", logSummary: "401" };
  }

  const httpMatch = HTTP_STATUS_RE.exec(sanitized);
  if (httpMatch) {
    const status = httpMatch[1];
    if (status === "401") {
      return { code: "AUTH_401", reasonCode: "AUTH_401", message: "401", networkish: false, status: "401", logSummary: "HTTP 401" };
    }
    const reasonCode = `HTTP_${Number(status)}`;
    const code = reasonCode as ApiErrorCode;
    const message = formatApiErrorReason(reasonCode)
      ?? tr("error.serverRequestFailedHttpRetryLater", status);
    const needsSiteAccess = status === "403";
    if (needsSiteAccess) rememberSiteAccessMessage(message);
    return {
      code,
      reasonCode,
      message,
      networkish: false,
      status,
      logSummary,
      ...(needsSiteAccess ? { needsSiteAccess: true } : {}),
    };
  }

  const structured = classifyStructuredCode(sanitized, logSummary);
  if (structured) return structured;

  const wireCandidate =
    raw.startsWith(I18N_ENVELOPE_PREFIX) || raw.startsWith(I18N_JOIN_PREFIX) || isSemanticKeyToken(raw)
      ? raw
      : (() => {
          const inner = sanitized.replace(WRAPPED_SRC_PREFIX_RE, "").trim();
          return inner !== sanitized &&
            (inner.startsWith(I18N_ENVELOPE_PREFIX) || inner.startsWith(I18N_JOIN_PREFIX) || isSemanticKeyToken(inner))
            ? inner
            : "";
        })();

  if (wireCandidate) {
    const reasonCode = wireCandidate.startsWith(I18N_ENVELOPE_PREFIX)
      ? (extractEnvelopeKey(wireCandidate) ?? "APP_ERROR")
      : wireCandidate.startsWith(I18N_JOIN_PREFIX)
        ? "APP_ERROR"
        : wireCandidate;
    const message = trDynamic(wireCandidate);
    const needsSiteAccess = SITE_ACCESS_REASON_KEYS.has(reasonCode) || SITE_ACCESS_HINT_RE.test(message);
    if (needsSiteAccess) rememberSiteAccessMessage(message);
    return {
      code: "APP_ERROR",
      reasonCode,
      message,
      networkish: false,
      status: null,
      logSummary,
      ...(needsSiteAccess ? { needsSiteAccess: true } : {}),
    };
  }

  if (SRC_TIMEOUT_RE.test(sanitized)) {
    return {
      code: "SRC_TIMEOUT",
      reasonCode: "SRC_TIMEOUT",
      message: formatApiErrorReason("SRC_TIMEOUT")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (CROSS_ORIGIN_REDIRECT_RE.test(sanitized)) {
    return {
      code: "NET_REDIRECT",
      reasonCode: "NET_REDIRECT_CROSS_ORIGIN",
      message: formatApiErrorReason("NET_REDIRECT_CROSS_ORIGIN")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (SEC_POLICY_RE.test(sanitized)) {
    const reasonCode = SEC_POLICY_HTTPS_DOWNGRADE_RE.test(sanitized)
      ? "SEC_POLICY_HTTPS_DOWNGRADE"
      : SEC_POLICY_HTTPS_ONLY_RE.test(sanitized)
        ? "SEC_POLICY_HTTPS_ONLY"
        : SEC_POLICY_PRIVATE_ADDR_RE.test(sanitized)
          ? "SEC_POLICY_PRIVATE_ADDR"
          : SEC_POLICY_ALLOWLIST_RE.test(sanitized)
            ? "SEC_POLICY_ALLOWLIST"
            : "SEC_POLICY";
    return {
      code: "SEC_POLICY",
      reasonCode,
      message: formatApiErrorReason(reasonCode)!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (REDIRECT_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_REDIRECT",
      reasonCode: "NET_REDIRECT",
      message: formatApiErrorReason("NET_REDIRECT")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (PROXY_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_PROXY",
      reasonCode: "NET_PROXY",
      message: formatApiErrorReason("NET_PROXY")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (TIMEOUT_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_TIMEOUT",
      reasonCode: "NET_TIMEOUT",
      message: formatApiErrorReason("NET_TIMEOUT")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (DNS_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_DNS",
      reasonCode: "NET_DNS",
      message: formatApiErrorReason("NET_DNS")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (TLS_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_TLS",
      reasonCode: "NET_TLS",
      message: formatApiErrorReason("NET_TLS")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (CONN_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_CONN",
      reasonCode: "NET_CONN",
      message: formatApiErrorReason("NET_CONN")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (SRC_UNSUPPORTED_RE.test(sanitized)) {
    return {
      code: "SRC_UNSUPPORTED",
      reasonCode: "SRC_UNSUPPORTED",
      message: formatApiErrorReason("SRC_UNSUPPORTED")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (SRC_PARSE_RE.test(sanitized)) {
    return {
      code: "SRC_PARSE",
      reasonCode: "SRC_PARSE",
      message: formatApiErrorReason("SRC_PARSE")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (STRUCTURED_SRC_RUNTIME_RE.test(sanitized) || SRC_RUNTIME_RE.test(sanitized)) {
    return {
      code: "SRC_RUNTIME",
      reasonCode: "SRC_RUNTIME",
      message: formatApiErrorReason("SRC_RUNTIME")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  // Pass through explicit business messages intact while translating any known base strings.
  const clean = logSummary || tr("error.requestFailedPleaseCheckYourNetwork");
  const message = trDynamic(clean);
  const needsSiteAccess = SITE_ACCESS_HINT_RE.test(sanitized) || SITE_ACCESS_HINT_RE.test(message);
  if (needsSiteAccess) rememberSiteAccessMessage(message);
  return {
    code: "APP_ERROR",
    reasonCode: "APP_ERROR",
    message,
    networkish: false,
    status: null,
    logSummary: clean,
    ...(needsSiteAccess ? { needsSiteAccess: true } : {}),
  };
}

/** A host/plugin verification signal, not a plain 403, a login failure or a translated hint. */
export function isSiteVerificationRequired(err: unknown): boolean {
  if (!err) return false;
  const reason = (typeof err === "object" && (err as ApiCallError).reasonCode)
    || classifyApiError(err instanceof Error ? err.message : err).reasonCode;
  return reason === "SRC_SITE_VERIFY" || reason === "error.sourceBrowserFetchNeedsVerification"
    || reason === "error.sourceSiteVerifyRequired";
}

/** Determine whether an error (Error object or display string) indicates missing site verification or cookies. */
export function isSiteAccessError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "object") {
    const meta = err as Partial<ApiCallError>;
    if (meta.needsSiteAccess === true || meta.code === "SRC_SITE_ACCESS" || meta.code === "HTTP_403") {
      return true;
    }
    if (
      meta.reasonCode === "SRC_COOKIE_REQUIRED"
      || meta.reasonCode === "SRC_SITE_VERIFY"
      || meta.reasonCode === "HTTP_403"
      || (typeof meta.reasonCode === "string" && SITE_ACCESS_REASON_KEYS.has(meta.reasonCode))
    ) {
      return true;
    }
  }
  const raw = (
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : ""
  ).trim();
  if (!raw) return false;
  if (recentSiteAccessMessages.has(raw)) return true;
  if (SITE_ACCESS_HINT_RE.test(raw)) return true;
  return Boolean(classifyApiError(raw).needsSiteAccess);
}

/** Extract a user-facing localized error message from any Tauri plain-string or Error rejection. */
export function formatUserError(err: unknown, fallbackKey?: MessageKey): string {
  const raw = (
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : ""
  ).replace(/^Error:\s*/i, "").trim();
  if (!raw) return fallbackKey ? tr(fallbackKey) : tr("common.failed");
  if (err instanceof Error && typeof (err as ApiCallError).code === "string") {
    return trDynamic(raw);
  }
  return classifyApiError(raw).message;
}

const REMOTE_SOURCE_HTTP_RE = /拉取远程视频源失败（HTTP\s+(\d{3})）/;
const SOURCE_HTML_PAGE_ERR = "该链接返回的是网页而非视频源文件，请填写原始文件链接或直接粘贴分享口令";
const EMBEDDED_NET_CODE_RE = /\b(NET_PROXY|NET_TIMEOUT|NET_DNS|NET_TLS|NET_CONN)\b/;

/** Tailor remote source import errors so network failures point to network/proxy instead of lines. */
export function formatSourceImportError(rawError: unknown): { message: string; networkish: boolean } {
  const errMeta = rawError instanceof Error ? (rawError as ApiCallError) : null;
  const raw = (
    typeof rawError === "string"
      ? rawError
      : rawError instanceof Error
        ? rawError.message
        : ""
  ).trim();
  if (!raw) return { message: tr("common.failed"), networkish: false };
  if (
    raw === "SOURCE_IMPORT_HTML_PAGE" ||
    raw === SOURCE_HTML_PAGE_ERR ||
    errMeta?.reasonCode === "error.thisUrlReturnedAWebPage"
  ) {
    return { message: tr("error.thisUrlReturnedAWebPage"), networkish: false };
  }
  const structuredHttp = STRUCTURED_SOURCE_IMPORT_HTTP_RE.exec(raw);
  if (structuredHttp) {
    return {
      message: tr("error.remoteSourceUrlIsUnreachableHttp", structuredHttp[1]),
      networkish: true,
    };
  }
  if (errMeta?.reasonCode === "error.remoteSourceUrlIsUnreachableHttp") {
    return { message: trDynamic(raw), networkish: true };
  }
  const remoteHttp = REMOTE_SOURCE_HTTP_RE.exec(raw);
  if (remoteHttp) {
    return {
      message: tr("error.remoteSourceUrlIsUnreachableHttp", remoteHttp[1]),
      networkish: true,
    };
  }
  const embeddedCode = EMBEDDED_NET_CODE_RE.exec(raw)?.[1] as ApiErrorCode | undefined;
  const classified = errMeta?.code ? null : classifyApiError(raw);
  const code = embeddedCode ?? errMeta?.code ?? classified!.code;
  if (code === "NET_PROXY") {
    return {
      message: formatErrorWithCode(tr("error.proxyConnectionErrorWhileFetching"), "NET_PROXY"),
      networkish: true,
    };
  }
  if (code === "NET_TIMEOUT" || code === "NET_DNS" || code === "NET_TLS" || code === "NET_CONN") {
    return {
      message: formatErrorWithCode(
        tr("error.cannotReachTheRemoteSourceUrl"),
        code,
      ),
      networkish: true,
    };
  }
  return { message: classified ? classified.message : trDynamic(raw), networkish: false };
}
