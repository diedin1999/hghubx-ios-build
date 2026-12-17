/**
 * 网络诊断报告：把 `net_diag` 的 JSON 变成人一眼能读的分段文本。
 *
 * 设计目标——用户点一下「网络诊断」复制出来的东西，直接贴到 issue 里，
 * 维护者不用问「你说的是哪个错」：
 *
 *   1. 第一行是结论（verdict + summary），不用读数据就能定性
 *   2. 分段给耗时/状态，扫一眼就知道卡在 DNS、TCP 还是 TLS
 *   3. 建议直接可执行
 *   4. 原始 JSON 附在末尾，机器也能解析
 */

import { formatDiagnosticError } from "../api/errorFormat";
import { getLocale, isMessageKey, N_, tr, trDynamic, type MessageKey } from "../i18n";

type Json = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const ms = (v: unknown): string => {
  const n = num(v);
  return n == null ? "?" : `${n}ms`;
};

const pad = (label: string, width = getLocale().startsWith("zh") ? 10 : 18) =>
  label + " ".repeat(Math.max(label.length >= width ? 2 : 0, width - label.length));

/** 结论 → 一句话人话（verdict 是稳定的英文码，方便 grep 统计） */
const VERDICT_KEYS: Record<string, MessageKey> = {
  ok: N_("diag.report.verdictOk"),
  ok_proxy: N_("diag.report.verdictOkProxy"),
  fake_ip: N_("diag.report.verdictFakeIp"),
  dns_fail: N_("diag.report.verdictDnsFail"),
  dns_false_alarm: N_("diag.report.verdictDnsFalseAlarm"),
  dns_hijack: N_("diag.report.verdictDnsHijack"),
  tcp_timeout: N_("diag.report.verdictTcpTimeout"),
  tcp_refused: N_("diag.report.verdictTcpRefused"),
  tls_intercept: N_("diag.report.verdictTlsIntercept"),
  tls_fail: N_("diag.report.verdictTlsFail"),
  proxy_fail: N_("diag.report.verdictProxyFail"),
  cross_origin_redirect: N_("diag.report.verdictCrossOriginRedirect"),
  http_fail: N_("diag.report.verdictHttpFail"),
  http_status: N_("diag.report.verdictHttpStatus"),
  no_source: N_("diag.report.verdictNoSource"),
  unknown: N_("diag.report.verdictUnknown"),
};

function verdictText(verdict: string): string | null {
  const key = VERDICT_KEYS[verdict];
  return key ? tr(key) : null;
}

function diagText(v: unknown): string {
  const raw = str(v);
  return raw ? trDynamic(raw) : "";
}

function diagErr(v: unknown): string {
  const raw = str(v);
  return raw ? formatDiagnosticError(raw) : "";
}

function diagSummary(v: unknown): string {
  const raw = str(v);
  if (!raw) return "";
  if (raw.startsWith("@@i18n:")) {
    try {
      const parsed: unknown = JSON.parse(raw.slice(7));
      if (Array.isArray(parsed) && parsed.length >= 1 && typeof parsed[0] === "string" && isMessageKey(parsed[0])) {
        const [key, ...rest] = parsed as [MessageKey, ...unknown[]];
        const args = rest.map((item) => (typeof item === "string" ? formatDiagnosticError(item) : String(item ?? "")));
        return tr(key, ...args);
      }
    } catch {
      /* fall through to trDynamic */
    }
  }
  return formatDiagnosticError(raw);
}

export function formatNetDiag(raw: Json): string {
  const dns = obj(raw.dns);
  const tcp = obj(raw.tcp);
  const http = obj(raw.http);
  const env = obj(raw.env);
  const rt = obj(raw.runtime);

  const verdict = str(raw.verdict) || "unknown";
  const summary = diagSummary(raw.summary);
  const verdictLabel = verdictText(verdict);
  const lines: string[] = [];

  /* ── 头部：时间 + 结论 ── */
  const when = new Date().toLocaleString(getLocale(), { hour12: false });
  lines.push(tr("diag.report.title", when));
  lines.push("");
  lines.push(tr("diag.report.conclusionLine", summary || verdictLabel || verdict));
  lines.push(tr("diag.report.codeLine", verdict, verdictLabel ?? tr("diag.report.unclassified")));
  lines.push("");

  /* ── 环境 ── */
  lines.push(tr("diag.report.sectionRuntime"));
  const os = [str(rt.os), str(rt.arch)].filter(Boolean).join(" ");
  if (os) lines.push(`${pad(tr("diag.report.labelPlatform"))}${os}`);
  if (str(rt.ver)) lines.push(`${pad(tr("diag.report.labelVersion"))}${str(rt.ver)}`);
  lines.push(`${pad(tr("diag.report.labelLine"))}${str(raw.base) || "-"}`);
  lines.push(`${pad(tr("diag.report.labelHost"))}${str(raw.host) || "-"}`);
  lines.push("");

  /* ── DNS ── */
  lines.push("── DNS ───────────────────────────");
  const dnsReason = diagText(dns.reason);
  const dnsError = diagErr(dns.error);
  const dnsDetail = diagErr(dns.detail);
  if (dns.skipped) {
    lines.push(`${pad(tr("diag.report.labelStatus"))}${tr("diag.report.skippedWithReason", dnsReason || tr("diag.report.skipped"))}`);
  } else if (dnsError) {
    lines.push(
      `${pad(tr("diag.report.labelStatus"))}${tr("diag.report.failedWithReason", dnsError)}${dns.timeout ? tr("diag.report.timeout6s") : ` · ${ms(dns.ms)}`}`,
    );
    if (dnsDetail) lines.push(`${pad(tr("diag.report.labelReason"))}${dnsDetail}`);
  } else {
    const kinds = arr(dns.kinds).map(String);
    const count = num(dns.count);
    lines.push(`${pad(tr("diag.report.labelStatus"))}${tr("diag.report.dnsRecords", ms(dns.ms), count ?? 0)}`);
    lines.push(`${pad(tr("diag.report.labelType"))}${kinds.length ? kinds.join(", ") : "-"}`);
    const suspicious = arr(dns.suspicious).map(String);
    if (suspicious.length) lines.push(`${pad(tr("diag.report.labelSuspiciousAddr"))}${suspicious.join(", ")}`);
    if (dns.has_fake_ip) lines.push(`${pad(tr("diag.report.labelJudgement"))}${tr("diag.report.fakeIpDetected")}`);
  }
  lines.push("");

  /* ── TCP ── */
  lines.push("── TCP ───────────────────────────");
  const tcpReason = diagText(tcp.reason);
  const tcpError = diagErr(tcp.error);
  if (tcp.skipped) {
    lines.push(`${pad(tr("diag.report.labelStatus"))}${tr("diag.report.skippedWithReason", tcpReason || tr("diag.report.noDnsResult"))}`);
  } else {
    const ok = tcp.ok === true;
    const state = ok ? tr("diag.report.tcpConnectable") : tcp.timeout ? tr("diag.report.tcpTimeout") : tr("common.failed");
    const path = tcp.proxy_bypassed === true ? tr("diag.report.tcpDirectBypassed") : tr("diag.report.tcpSocketProbe");
    const family = str(tcp.family) ? `${str(tcp.family)} · ` : "";
    lines.push(`${pad(tr("diag.report.labelStatus"))}${path} · ${family}${state} · ${ms(tcp.ms)}`);
    if (str(tcp.addr)) lines.push(`${pad(tr("diag.report.labelTarget"))}${str(tcp.addr)}`);
    if (tcpError) lines.push(`${pad(tr("diag.report.labelError"))}${tcpError}`);
  }
  lines.push("");

  /* ── HTTP ── */
  lines.push("── HTTP ──────────────────────────");
  const httpReason = diagText(http.reason);
  const httpError = diagErr(http.error);
  if (http.skipped) {
    lines.push(`${pad(tr("diag.report.labelStatus"))}${tr("diag.report.skippedWithReason", httpReason || tr("diag.report.skipped"))}`);
  } else {
    const status = num(http.status);
    if (status != null) lines.push(`${pad(tr("diag.report.labelStatus"))}${status} · ${ms(http.ms)}`);
    else lines.push(`${pad(tr("diag.report.labelStatus"))}${tr("diag.report.failedWithReason", ms(http.ms))}`);
  }
  lines.push(
    `${pad(tr("diag.report.labelProxyPath"))}${
      http.proxy_configured === true
        ? tr("diag.report.httpProxyDetected")
        : http.proxy_configured === false
          ? tr("diag.report.httpProxyNotDetected")
          : tr("diag.report.notRecorded")
    }`,
  );
  if (str(http.kind)) lines.push(`${pad(tr("diag.report.labelErrorKind"))}${str(http.kind)}`);
  if (str(http.redirected_origin)) lines.push(`${pad(tr("diag.report.labelRedirectTarget"))}${str(http.redirected_origin)}`);
  if (httpError) lines.push(`${pad(tr("diag.report.labelError"))}${httpError}`);
  lines.push("");

  /* ── 应用代理 ── */
  if (str(env.app_proxy_mode)) {
    const labels: Record<string, string> = {
      system: tr("diag.report.proxyModeSystem"),
      custom: tr("diag.report.proxyModeCustom"),
      off: tr("diag.report.proxyModeOff"),
    };
    lines.push(tr("diag.report.sectionAppProxy"));
    lines.push(`${pad(tr("diag.report.labelMode"))}${labels[str(env.app_proxy_mode)] || str(env.app_proxy_mode)}`);
    const appProxy = diagText(env.app_proxy);
    if (appProxy) lines.push(`${pad(tr("diag.report.labelExit"))}${appProxy}`);
    lines.push("");
  }

  /* ── 代理环境变量 ── */
  const envLines = Object.entries(env)
    .map(([k, v]) => `${k}=${v == null ? "-" : typeof v === "string" ? trDynamic(v) : String(v)}`)
    .sort();
  lines.push(tr("diag.report.sectionSystemProxy"));
  lines.push(envLines.length ? envLines.join("  |  ") : tr("diag.report.noProxyEnv"));
  lines.push("");

  /* ── 建议 ── */
  const advice = arr(raw.advice).map((a) => trDynamic(String(a))).filter(Boolean);
  if (advice.length) {
    lines.push(tr("diag.report.sectionAdvice"));
    advice.forEach((a, i) => lines.push(`${i + 1}. ${a}`));
    lines.push("");
  }

  /* ── 原始数据 ── */
  lines.push(tr("diag.report.sectionRawJson"));
  lines.push(JSON.stringify(raw, null, 2));

  return lines.join("\n");
}

/** 一句话摘要，给 toast / 日志用，不占屏。 */
export function shortVerdict(raw: Json): string {
  const verdict = str(raw.verdict) || "unknown";
  return `${verdict} · ${diagSummary(raw.summary) || verdictText(verdict) || tr("diag.report.unknown")}`;
}
