//! Network diagnostics and draft proxy probing.
//!
//! Extracted from `crate::net` so transport, client caching and edge request
//! handling stay separate from settings-only diagnostic reporting.

use crate::net::{
    base, build_client, client_for_dns, env_proxy_set, err_text, gnome_proxy, proxy_active,
    proxy_override, redact_proxy, system_proxy_enabled, ProxyRoute,
};
use crate::network_policy;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::time::{Duration, Instant};

#[cfg(test)]
fn dns_summary(addrs: impl IntoIterator<Item = SocketAddr>) -> Value {
    let mut ips: Vec<_> = addrs.into_iter().map(|addr| addr.ip()).collect();
    ips.sort_unstable();
    ips.dedup();
    let has_fake_ip = ips.iter().any(|ip| {
        let v4 = match ip {
            std::net::IpAddr::V4(v4) => Some(*v4),
            std::net::IpAddr::V6(v6) => v6.to_ipv4_mapped(),
        };
        v4.is_some_and(|ip| {
            let [a, b, _, _] = ip.octets();
            a == 198 && (b == 18 || b == 19)
        })
    });
    json!({ "count": ips.len(), "has_fake_ip": has_fake_ip })
}

/// IPv4 地址分类。诊断要能回答「解析到的是正常公网，还是被投毒/被接管」。
fn ipv4_kind(o: [u8; 4]) -> &'static str {
    let v4 = std::net::Ipv4Addr::from(o);
    if v4.is_loopback() {
        "loopback"
    } else if o == [0, 0, 0, 0] {
        "unspecified"
    } else if o[0] == 198 && (o[1] == 18 || o[1] == 19) {
        // Clash / Surge 系 TUN 的 fake-ip 网段：TUN 一关这个地址就不可路由。
        "fake_ip"
    } else if v4.is_private() {
        "private"
    } else if v4.is_link_local() {
        "link_local"
    } else if v4.is_broadcast() {
        "broadcast"
    } else {
        "public"
    }
}

fn ip_kind(ip: std::net::IpAddr) -> &'static str {
    match ip {
        std::net::IpAddr::V4(v4) => ipv4_kind(v4.octets()),
        std::net::IpAddr::V6(v6) => {
            if v6.is_loopback() {
                "loopback"
            } else if v6.is_unspecified() {
                "unspecified"
            } else if let Some(v4) = v6.to_ipv4_mapped() {
                ipv4_kind(v4.octets())
            } else {
                "public"
            }
        }
    }
}

/// DNS 报告：数量 / 耗时 / 地址种类 / 是否 fake-ip。
///
/// **只把可疑地址原样列出**（回环、内网、保留段、fake-ip），公网答案只给数量——
/// 贴到公开 issue 里也不必泄露完整解析结果，但「被投毒到 127.0.0.1」这类
/// 一眼就能看见。
fn dns_report(addrs: &[SocketAddr], ms: u128) -> Value {
    let mut ips: Vec<std::net::IpAddr> = addrs.iter().map(|a| a.ip()).collect();
    ips.sort_unstable();
    ips.dedup();
    let mut kinds: Vec<&str> = ips.iter().map(|ip| ip_kind(*ip)).collect();
    kinds.sort_unstable();
    kinds.dedup();
    let suspicious: Vec<String> = ips
        .iter()
        .filter(|ip| ip_kind(**ip) != "public")
        .map(|ip| ip.to_string())
        .collect();
    json!({
        "ms": ms as u64,
        "count": ips.len(),
        "has_fake_ip": kinds.contains(&"fake_ip"),
        "kinds": kinds,
        "suspicious": suspicious,
    })
}

/// 独立 TCP socket 探测不使用应用层 HTTP 代理；内核 VPN/TUN 仍可能接管它。
async fn tcp_probe(addr: Option<SocketAddr>, timeout: Duration) -> Value {
    let Some(addr) = addr else {
        return json!({
            "mode": "direct_socket",
            "proxy_bypassed": true,
            "skipped": true,
            "reason": "diag.tcpSkippedNoDns",
        });
    };
    let started = Instant::now();
    let family = if addr.is_ipv4() { "IPv4" } else { "IPv6" };
    match tokio::time::timeout(timeout, tokio::net::TcpStream::connect(addr)).await {
        Ok(Ok(_)) => json!({
            "mode": "direct_socket",
            "proxy_bypassed": true,
            "family": family,
            "addr": addr.to_string(),
            "ok": true,
            "ms": started.elapsed().as_millis() as u64,
        }),
        Ok(Err(e)) => json!({
            "mode": "direct_socket",
            "proxy_bypassed": true,
            "family": family,
            "addr": addr.to_string(),
            "ok": false,
            "ms": started.elapsed().as_millis() as u64,
            "error": e.to_string(),
        }),
        Err(_) => json!({
            "mode": "direct_socket",
            "proxy_bypassed": true,
            "family": family,
            "addr": addr.to_string(),
            "ok": false,
            "timeout": true,
            "ms": timeout.as_millis() as u64,
            "error": "diag.tcpSynTimeout",
        }),
    }
}

fn is_allowed_diag_origin(final_origin: &str, current_base: &str, allowed: &[String]) -> bool {
    let matches_exact = |entry: &str| {
        url::Url::parse(entry)
            .ok()
            .is_some_and(|u| u.origin().ascii_serialization().eq_ignore_ascii_case(final_origin))
    };
    if matches_exact(current_base) {
        return true;
    }
    let Ok(final_url) = url::Url::parse(final_origin) else {
        return false;
    };
    allowed
        .iter()
        .any(|entry| crate::source::manifest::origin_entry_matches(&final_url, entry))
}

/// HTTP 探测反映 App 实际请求路径；TCP 探测是独立 socket，不能据此覆盖 HTTP 结果。
fn verdict(dns: &Value, tcp: &Value, http: &Value) -> (&'static str, String, Vec<String>) {
    let dns_err = dns.get("error").and_then(|v| v.as_str());
    let fake = dns.get("has_fake_ip").and_then(|v| v.as_bool()).unwrap_or(false);
    let kinds = dns.get("kinds").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let suspicious = dns.get("suspicious").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let status = http.get("status").and_then(|v| v.as_u64());
    let http_err = http.get("error").and_then(|v| v.as_str()).unwrap_or("");
    let tcp_ok = tcp.get("ok").and_then(|v| v.as_bool());
    let proxy_configured = http
        .get("proxy_configured")
        .and_then(|value| value.as_bool())
        .unwrap_or(false);

    if http.get("cross_origin_redirect").and_then(|v| v.as_bool()).unwrap_or(false) {
        let dest = http
            .get("redirected_origin")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("diag.otherDomain");
        let summary = match status {
            Some(code) => crate::i18n_err::fmt2("diag.summaryCrossOriginRedirectStatus", dest, code),
            None => crate::i18n_err::fmt1("diag.summaryCrossOriginRedirect", dest),
        };
        return (
            "cross_origin_redirect",
            summary,
            vec![
                crate::i18n_err::key("diag.adviceCrossOriginExpired"),
                crate::i18n_err::key("diag.adviceCrossOriginSwitch"),
            ],
        );
    }

    // 实际 HTTP 响应优先；TCP 探测可能走不同路径（例如应用请求经 GNOME 代理）。
    if let Some(code @ 200..=399) = status {
        if dns_err.is_some() {
            return (
                "dns_false_alarm",
                crate::i18n_err::fmt1("diag.summaryDnsFalseAlarm", code),
                vec![],
            );
        }
        if fake {
            return (
                "ok_proxy",
                crate::i18n_err::fmt1("diag.summaryFakeIpOk", code),
                vec![],
            );
        }
        if proxy_configured || tcp_ok == Some(false) {
            let summary = if tcp_ok == Some(false) {
                crate::i18n_err::fmt1("diag.summaryHttpOkDirectTcpFailed", code)
            } else {
                crate::i18n_err::fmt1("diag.summaryHttpOk", code)
            };
            return ("ok_proxy", summary, vec![]);
        }
        if kinds.iter().any(|kind| {
            matches!(kind.as_str(), Some("loopback" | "unspecified" | "private"))
        }) {
            return (
                "dns_hijack",
                crate::i18n_err::fmt1("diag.summaryDnsNonPublicHttpOk", code),
                vec![crate::i18n_err::key("diag.adviceCheckLocalDnsVpnProxy")],
            );
        }
        return (
            "ok",
            crate::i18n_err::fmt1("diag.summaryOk", code),
            vec![],
        );
    }

    // 收到 HTTP 错误状态也表示请求路径已到达 HTTP 服务，不能归因于直连 TCP 探测。
    if let Some(code) = status {
        return (
            "http_status",
            crate::i18n_err::fmt1("diag.summaryHttpStatus", code),
            vec![crate::i18n_err::key("diag.adviceCheckAccountOrRetry")],
        );
    }

    // DNS 失败且没有可用的 HTTP 响应时再判 DNS 故障。
    if let Some(e) = dns_err.filter(|_| http_err.is_empty()) {
        if proxy_configured {
            return (
                "proxy_fail",
                crate::i18n_err::fmt1("diag.summaryProxyAndDnsFail", e),
                vec![
                    crate::i18n_err::key("diag.adviceCheckLocalProxyService"),
                    crate::i18n_err::key("diag.adviceConnectProxyOrSwitchNetwork"),
                ],
            );
        }
        return (
            "dns_fail",
            crate::i18n_err::fmt1("diag.summaryDnsFail", e),
            vec![
                crate::i18n_err::key("diag.adviceDisableTunMode"),
                crate::i18n_err::key("diag.adviceCompareWifiCellular"),
                crate::i18n_err::key("diag.adviceAndroidPrivateDns"),
            ],
        );
    }
    if fake && http_err.is_empty() {
        return (
            "fake_ip",
            crate::i18n_err::fmt1(
                "diag.summaryFakeIp",
                suspicious
                    .first()
                    .and_then(|v| v.as_str())
                    .unwrap_or("198.18.x.x"),
            ),
            vec![
                crate::i18n_err::key("diag.adviceDisableProxyTun"),
                crate::i18n_err::key("diag.adviceKeepProxyStable"),
            ],
        );
    }
    if http_err.is_empty()
        && kinds
            .iter()
            .any(|k| matches!(k.as_str(), Some("loopback" | "unspecified" | "private")))
    {
        return (
            "dns_hijack",
            crate::i18n_err::key("diag.summaryDnsHijack"),
            vec![
                crate::i18n_err::key("diag.adviceChangeDnsRestart"),
                crate::i18n_err::key("diag.adviceDisablePowerSaverNetworkBoost"),
            ],
        );
    }
    if !http_err.is_empty() {
        let lower = http_err.to_lowercase();
        let plaintext_on_tls =
            lower.contains("invalidcontenttype") || lower.contains("corrupt message");
        if proxy_configured {
            let summary_key = match (tcp_ok == Some(false), plaintext_on_tls) {
                (false, false) => "diag.summaryProxyHttpFail",
                (true, false) => "diag.summaryProxyHttpFailTcpFailed",
                (false, true) => "diag.summaryProxyHttpFailPlaintextTls",
                (true, true) => "diag.summaryProxyHttpFailTcpFailedPlaintextTls",
            };
            let mut advice = Vec::new();
            if plaintext_on_tls {
                advice.push(crate::i18n_err::key("diag.adviceProxyPlaintextTls"));
            }
            advice.push(crate::i18n_err::key("diag.adviceCheckLocalProxyService"));
            advice.push(crate::i18n_err::key("diag.adviceDisableProxyHttpsDecrypt"));
            return (
                "proxy_fail",
                crate::i18n_err::fmt1(summary_key, http_err),
                advice,
            );
        }
        let certificate = lower.contains("certificate");
        let handshake = plaintext_on_tls
            || lower.contains("tls")
            || lower.contains("ssl")
            || lower.contains("handshake");
        return (
            if certificate {
                "tls_intercept"
            } else if handshake {
                "tls_fail"
            } else {
                "http_fail"
            },
            if certificate {
                crate::i18n_err::fmt1("diag.summaryTlsCertFail", http_err)
            } else if plaintext_on_tls {
                crate::i18n_err::fmt1("diag.summaryPlaintextOnTls", http_err)
            } else if handshake {
                crate::i18n_err::fmt1("diag.summaryTlsHandshakeFail", http_err)
            } else if tcp_ok == Some(false) {
                crate::i18n_err::fmt1("diag.summaryHttpAndTcpFail", http_err)
            } else {
                crate::i18n_err::fmt1("diag.summaryHttpFail", http_err)
            },
            if certificate {
                vec![
                    crate::i18n_err::key("diag.adviceCheckHttpsDecryptAndClock"),
                    crate::i18n_err::key("diag.adviceCompareNetworkOrProxyNode"),
                ]
            } else if plaintext_on_tls {
                vec![
                    crate::i18n_err::key("diag.advicePlaintextTlsLocalProxy"),
                    crate::i18n_err::key("diag.adviceSwitchDnsProxyOrNetwork"),
                ]
            } else if handshake {
                vec![
                    crate::i18n_err::key("diag.adviceCheckSystemProxyOrVpn"),
                    crate::i18n_err::key("diag.adviceRetryOtherNetworkToIsolate"),
                ]
            } else if tcp_ok == Some(false) {
                vec![
                    crate::i18n_err::key("diag.adviceCheckRouterVpnFirewall"),
                    crate::i18n_err::key("diag.adviceDoNotBlameIspOnTcpTimeout"),
                ]
            } else {
                vec![crate::i18n_err::key("diag.adviceRetryOrCheckNetworkProxy")]
            },
        );
    }
    if tcp_ok == Some(false) {
        let timeout = tcp.get("timeout").and_then(|v| v.as_bool()).unwrap_or(false);
        return (
            if timeout { "tcp_timeout" } else { "tcp_refused" },
            if timeout {
                crate::i18n_err::key("diag.summaryDirectTcpTimeout")
            } else {
                crate::i18n_err::fmt1(
                    "diag.summaryDirectTcpFail",
                    tcp.get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("diag.unknownReason"),
                )
            },
            vec![
                crate::i18n_err::key("diag.adviceCheckDefaultRouteVpnFirewall"),
                crate::i18n_err::key("diag.adviceCompareNetworkTcpDirect"),
            ],
        );
    }
    ("unknown", crate::i18n_err::key("diag.summaryUnknown"), vec![])
}

/// Editable URL is returned only to the settings form; effective is always redacted.
pub fn proxy_state() -> Value {
    let config = crate::proxy::snapshot();
    let current = base();
    let target = url::Url::parse(&current)
        .unwrap_or_else(|_| url::Url::parse("https://example.invalid").expect("static fallback url"));
    let route = ProxyRoute::for_config(&config, &target);
    let effective = if !route.active {
        None
    } else if let Some(explicit) = &route.explicit {
        Some(redact_proxy(explicit))
    } else {
        ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]
            .iter()
            .find_map(|key| std::env::var(key).ok().filter(|value| !value.trim().is_empty()))
            .map(|value| redact_proxy(&value))
            .or_else(|| Some("system".to_owned()))
    };
    json!({
        "mode": config.mode.as_str(), "url": config.url, "effective": effective,
        "system_proxy": system_proxy_enabled(), "env_proxy": env_proxy_set(),
    })
}

/// Probe origin reachability via `GET {origin}/` using an unsaved proxy route.
/// A draft never mutates app settings or cached clients. Bound the whole request,
/// including DNS, redirects and body, and do not echo untrusted response text.
pub async fn test_proxy(mode: &str, url: &str) -> Value {
    let config = match crate::proxy::Config::for_test(mode, url) {
        Ok(config) => config,
        Err(error) => return json!({"ok": false, "ms": 0, "error": error}),
    };
    let origin = base();
    if origin.is_empty() {
        return json!({"ok": false, "ms": 0, "error": "error.proxyTestNoSource"});
    }
    let started = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(8),
        probe_proxy_origin(&origin, &config, network_policy::strict_security()),
    )
    .await;
    let mut value = match result {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => json!({"ok": false, "error": error}),
        Err(_) => json!({"ok": false, "error": "error.proxyTestTimeout8s"}),
    };
    value["ms"] = json!(started.elapsed().as_millis() as u64);
    value
}

async fn probe_proxy_origin(
    origin: &str,
    config: &crate::proxy::Config,
    strict: bool,
) -> Result<Value, String> {
    if config.mode == crate::proxy::Mode::System {
        crate::net_pool::ensure_proxy_caches_warm().await;
    }
    let mut next = network_policy::parse_target_with_mode(&format!("{origin}/"), strict)?;
    for hop in 0..=5 {
        let route = ProxyRoute::for_config(config, &next);
        let addresses = if strict && !route.active {
            network_policy::resolve_target(&next, strict).await?
        } else {
            Vec::new()
        };
        let client = build_client(
            next.host_str().ok_or("error.targetMissingHost")?,
            &addresses,
            &route,
        )?;
        let response = client
            .get(next.clone())
            .header("Accept", "*/*")
            .send()
            .await
            .map_err(proxy_probe_error)?;
        let status = response.status().as_u16();
        if response.status().is_redirection() {
            if hop == 5 {
                return Err(crate::i18n_err::key("error.netDiagRedirectLimit"));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or("error.netDiagRedirectMissingLocation")?;
            if !matches!(status, 301..=303) {
                return Err(crate::i18n_err::key("error.netDiagRedirectDenied"));
            }
            next = network_policy::redirect_target_with_mode(&next, location, strict)?;
            continue;
        }
        return Ok(if (200..400).contains(&status) {
            json!({"ok": true, "status": status, "via": route.label()})
        } else {
            json!({"ok": false, "status": status, "via": route.label(), "error": "error.proxyTestTargetStatus"})
        });
    }
    Err(crate::i18n_err::key("error.netDiagRedirectLimit"))
}

fn proxy_probe_error(error: reqwest::Error) -> String {
    // reqwest's nested transport errors can contain the configured proxy URL.
    // Report the useful category without copying a credential-bearing address.
    let chain = crate::net::err_text(&error);
    if chain.contains("InvalidContentType") || chain.contains("corrupt message") {
        return crate::i18n_err::key("error.proxyTestPlaintextOnTls");
    }
    if error.is_timeout() {
        "error.proxyTestTimeout"
    } else if error.is_connect() {
        "error.proxyTestConnectFailed"
    } else if error.is_body() || error.is_decode() {
        "error.proxyTestReadFailed"
    } else {
        "error.proxyTestRequestFailed"
    }
    .into()
}

fn diag_env_json() -> Value {
    json!({
        "HTTP_PROXY": std::env::var("HTTP_PROXY").ok().map(|p| redact_proxy(&p)),
        "HTTPS_PROXY": std::env::var("HTTPS_PROXY").ok().map(|p| redact_proxy(&p)),
        "ALL_PROXY": std::env::var("ALL_PROXY").ok().map(|p| redact_proxy(&p)),
        "NO_PROXY": std::env::var("NO_PROXY").ok().map(|_| "diag.noProxyRedacted"),
        "HGHUBX_PROXY": proxy_override().map(|p| redact_proxy(&p)),
        "GNOME_PROXY": gnome_proxy().map(|p| redact_proxy(&p)),
        "system_proxy": system_proxy_enabled(),
        "app_proxy_mode": crate::proxy::mode().as_str(),
        "app_proxy": crate::proxy::custom_url().as_deref().map(redact_proxy),
    })
}

fn diag_runtime_json() -> Value {
    json!({
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "ver": option_env!("HGHUBX_APP_VERSION")
            .filter(|v| !v.is_empty())
            .unwrap_or(env!("CARGO_PKG_VERSION")),
    })
}

async fn diag_http_probe_with<F, Fut>(
    cur: &str,
    allowed_origins: &[String],
    timeout: Duration,
    strict: bool,
    proxy_configured: bool,
    mut next_hop_client: F,
) -> Value
where
    F: FnMut(url::Url) -> Fut,
    Fut: std::future::Future<Output = Result<(url::Url, std::sync::Arc<reqwest::Client>), String>>,
{
    let started = Instant::now();
    let outcome: Result<Value, String> = tokio::time::timeout(timeout, async {
        let mut next = network_policy::parse_target_with_mode(&format!("{cur}/"), strict)?;
        for hop in 0..=5 {
            let (target, http) = next_hop_client(next).await?;
            let response = http
                .get(target.clone())
                .timeout(timeout)
                .send()
                .await
                .map_err(|e| err_text(&e))?;
            let status = response.status().as_u16();
            if !matches!(status, 301 | 302 | 303 | 307 | 308) {
                return Ok(json!({
                    "status": status,
                    "proxy_configured": proxy_configured,
                    "ms": started.elapsed().as_millis() as u64,
                }));
            }
            if hop == 5 {
                return Err(crate::i18n_err::key("error.netDiagRedirectLimit"));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| crate::i18n_err::key("error.netDiagRedirectMissingLocation"))?;
            let redirected = network_policy::redirect_target_with_mode(&target, location, strict)?;
            let next_origin = redirected.origin().ascii_serialization();
            if !next_origin.is_empty() && !is_allowed_diag_origin(&next_origin, cur, allowed_origins) {
                return Ok(json!({
                    "status": status,
                    "proxy_configured": proxy_configured,
                    "ms": started.elapsed().as_millis() as u64,
                    "cross_origin_redirect": true,
                    "redirected_origin": next_origin,
                }));
            }
            next = redirected;
        }
        Err(crate::i18n_err::key("error.netDiagRedirectLimit"))
    })
    .await
    .unwrap_or_else(|_| Err(crate::i18n_err::key("error.netDiagTimeout")));
    match outcome {
        Ok(report) => report,
        Err(e) => json!({
            "kind": crate::playback_log::error_kind(&e),
            "error": e,
            "proxy_configured": proxy_configured,
            "ms": started.elapsed().as_millis() as u64,
        }),
    }
}

/// 网络自检：DNS / TCP / HTTP / 代理环境变量，用于远程定位「打不开」。
///
/// 结论直接给在 `verdict` / `summary` / `advice` 里，用户复制出去就能看懂。
pub async fn diagnose() -> Value {
    let cur = base();
    if cur.is_empty() {
        let env = tokio::task::spawn_blocking(diag_env_json)
            .await
            .unwrap_or_else(|_| diag_env_json());
        return json!({
            "verdict": "no_source",
            "summary": "diag.summaryNoSource",
            "advice": ["diag.adviceImportSourceFirst"],
            "base": "",
            "host": "",
            "dns": { "skipped": true, "reason": "error.sourceNotImported" },
            "tcp": { "skipped": true, "reason": "error.sourceNotImported" },
            "http": { "skipped": true, "reason": "error.sourceNotImported", "proxy_configured": false },
            "env": env,
            "runtime": diag_runtime_json(),
        });
    }
    let host = url::Url::parse(&cur)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .unwrap_or_default();

    // DNS：必须和真实请求走同一条解析路径（tokio lookup_host），
    // 否则会出现「诊断报解析失败、实际却打得开」的假阴性。
    let dns_started = Instant::now();
    let mut first_addr: Option<SocketAddr> = None;
    let dns = if host.is_empty() {
        json!({ "error": "diag.dnsMissingHost" })
    } else {
        match tokio::time::timeout(
            Duration::from_secs(6),
            tokio::net::lookup_host((host.as_str(), 443u16)),
        )
        .await
        {
            Ok(Ok(iter)) => {
                let addrs: Vec<SocketAddr> = iter.collect();
                let ms = dns_started.elapsed().as_millis();
                first_addr = addrs.first().copied();
                dns_report(&addrs, ms)
            }
            Ok(Err(e)) => json!({
                "error": "diag.dnsFailed",
                "detail": e.to_string(),
                "ms": dns_started.elapsed().as_millis() as u64,
            }),
            Err(_) => json!({
                "error": "diag.dnsTimeout",
                "timeout": true,
                "ms": 6000,
            }),
        }
    };

    // TCP 探测绕过应用 HTTP 代理；它的结果只表示 socket 直连路径，不代表 HTTP 路径。
    let tcp = tcp_probe(first_addr, Duration::from_secs(5)).await;

    crate::net_pool::ensure_proxy_caches_warm().await;
    let proxy_configured = url::Url::parse(&cur)
        .ok()
        .is_some_and(|target| proxy_active(&target));
    let mut allowed_origins = crate::source::active_allowed_origins();
    allowed_origins.extend(crate::lines::trusted_mirrors_snapshot());
    let http = diag_http_probe_with(
        &cur,
        &allowed_origins,
        Duration::from_secs(20),
        network_policy::strict_security(),
        proxy_configured,
        |next| async move { client_for_dns(next.as_str(), false).await },
    )
    .await;

    let (code, summary, advice) = verdict(&dns, &tcp, &http);
    let env = tokio::task::spawn_blocking(diag_env_json)
        .await
        .unwrap_or_else(|_| diag_env_json());

    json!({
        "verdict": code,
        "summary": summary,
        "advice": advice,
        "base": cur,
        "host": host,
        "dns": dns,
        "tcp": tcp,
        "http": http,
        "env": env,
        "runtime": diag_runtime_json(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn proxy_probe_checks_http_status_and_redirects() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let serving = std::thread::spawn(move || {
            for (idx, response) in [
                "HTTP/1.1 403 Forbidden\r\nContent-Length: 9\r\nConnection: close\r\n\r\nforbidden",
                "HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
            ]
            .into_iter()
            .enumerate()
            {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut req_line = String::new();
                reader.read_line(&mut req_line).unwrap();
                if idx == 2 {
                    assert!(req_line.starts_with("GET http://unresolved.fixture.invalid/next HTTP/1.1"));
                }
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                }
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        let config = crate::proxy::Config::for_test("custom", &format!("http://{address}")).unwrap();
        let denied = probe_proxy_origin("http://unresolved.fixture.invalid", &config, false)
            .await
            .unwrap();
        assert_eq!(denied["ok"], false);
        assert_eq!(denied["status"], 403);
        assert_eq!(denied["error"], "error.proxyTestTargetStatus");

        let redirected = probe_proxy_origin("http://unresolved.fixture.invalid", &config, false)
            .await
            .unwrap();
        assert_eq!(redirected["ok"], true);
        assert_eq!(redirected["status"], 200);
        serving.join().unwrap();
    }

    #[tokio::test]
    async fn proxy_probe_uses_get_and_does_not_save_draft() {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let serving = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            let mut length = 0;
            let mut auth = false;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.trim().is_empty() {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse::<usize>().unwrap();
                }
                if line.to_ascii_lowercase().starts_with("authorization:") {
                    auth = true;
                }
            }
            let mut body = vec![0; length];
            if length > 0 {
                reader.read_exact(&mut body).unwrap();
            }
            let data = "ok";
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}", data.len()).unwrap();
            (request, auth)
        });
        let before = crate::proxy::snapshot();
        let config = crate::proxy::Config::for_test("custom", &format!("http://{address}")).unwrap();
        // Host has no DNS record; only the explicitly supplied HTTP proxy can answer.
        let result = probe_proxy_origin("http://unresolved.fixture.invalid", &config, false)
            .await
            .unwrap();
        assert_eq!(result["ok"], true);
        let (request, auth) = serving.join().unwrap();
        assert!(request.starts_with("GET http://unresolved.fixture.invalid/ HTTP/1.1"));
        assert!(!auth);
        assert!(crate::proxy::snapshot() == before);
    }

    #[test]
    fn dns_diagnostics_only_expose_counts_and_fake_ip_presence() {
        let addrs: Vec<SocketAddr> = ["10.0.0.1:443", "198.18.0.2:443", "[::ffff:198.18.0.3]:443"]
            .into_iter()
            .map(|raw| raw.parse().unwrap())
            .collect();
        let summary = dns_summary(addrs);
        assert_eq!(summary, json!({"count": 3, "has_fake_ip": true}));
        assert!(!summary.to_string().contains("10.0.0.1"));
        assert!(!summary.to_string().contains("198.18"));
        assert_eq!(
            dns_summary(Vec::<SocketAddr>::new()),
            json!({"count":0,"has_fake_ip":false})
        );
    }

    #[test]
    fn diagnostic_http_success_overrides_a_failed_direct_tcp_probe() {
        let dns = json!({
            "count": 2,
            "has_fake_ip": false,
            "kinds": ["public"],
        });
        let tcp = json!({
            "mode": "direct_socket",
            "proxy_bypassed": true,
            "family": "IPv6",
            "ok": false,
            "timeout": true,
            "error": "diag.tcpSynTimeout",
        });
        let http = json!({ "status": 200, "proxy_configured": true });

        let (code, summary, advice) = verdict(&dns, &tcp, &http);
        assert_eq!(code, "ok_proxy");
        assert!(summary.contains("diag.summaryHttpOkDirectTcpFailed"));
        assert!(summary.contains("200"));
        assert!(advice.is_empty());
    }

    #[test]
    fn diagnostic_proxy_handshake_failure_does_not_blame_the_direct_route() {
        let dns = json!({
            "count": 2,
            "has_fake_ip": false,
            "kinds": ["public"],
        });
        let tcp = json!({
            "mode": "direct_socket",
            "proxy_bypassed": true,
            "family": "IPv6",
            "ok": false,
            "timeout": true,
            "error": "diag.tcpSynTimeout",
        });
        let http = json!({
            "proxy_configured": true,
            "kind": "transport_error",
            "error": "error sending request ← tls handshake eof",
        });

        let (code, summary, advice) = verdict(&dns, &tcp, &http);
        assert_eq!(code, "proxy_fail");
        assert!(summary.contains("diag.summaryProxyHttpFailTcpFailed"));
        assert!(!summary.contains("diag.summaryPlaintextOnTls"));
        assert!(advice.iter().any(|item| item == "diag.adviceCheckLocalProxyService"));
    }

    #[test]
    fn direct_tcp_failure_alone_is_not_reported_as_operator_blocking() {
        let dns = json!({
            "count": 1,
            "has_fake_ip": false,
            "kinds": ["public"],
        });
        let tcp = json!({ "ok": false, "timeout": true });
        let http = json!({
            "proxy_configured": false,
            "kind": "transport_error",
            "error": "connection timeout",
        });

        let (code, summary, _) = verdict(&dns, &tcp, &http);
        assert_eq!(code, "http_fail");
        assert!(summary.contains("diag.summaryHttpAndTcpFail"));
        assert!(!summary.contains("diag.summaryDirectTcpTimeout"));
    }

    #[test]
    fn diagnostic_http_error_status_is_not_overridden_by_direct_tcp_failure() {
        let dns = json!({ "count": 1, "has_fake_ip": false, "kinds": ["public"] });
        let tcp = json!({ "ok": false, "timeout": true });
        let http = json!({ "status": 503, "proxy_configured": true });

        let (code, summary, _) = verdict(&dns, &tcp, &http);
        assert_eq!(code, "http_status");
        assert!(summary.contains("503"));
    }

    #[tokio::test]
    async fn diag_http_probe_stops_before_disallowed_redirect_and_allows_publish_origins() {
        use std::io::{BufRead, BufReader, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let accepted = Arc::new(AtomicUsize::new(0));
        let accepted_srv = Arc::clone(&accepted);
        let serving = std::thread::spawn(move || {
            for response in [
                "HTTP/1.1 302 Found\r\nLocation: http://evil.timeout.invalid/ad\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 301 Moved Permanently\r\nLocation: http://publish.invalid/home\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                accepted_srv.fetch_add(1, Ordering::SeqCst);
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                }
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        let config = crate::proxy::Config::for_test("custom", &format!("http://{address}")).unwrap();
        let dns = json!({ "count": 1, "has_fake_ip": false, "kinds": ["public"] });
        let tcp = json!({ "ok": true });

        let disallowed = diag_http_probe_with(
            "http://origin-a.invalid",
            &[],
            Duration::from_secs(5),
            true,
            true,
            |next| {
                let config = config.clone();
                async move {
                    let route = ProxyRoute::for_config(&config, &next);
                    let host = next.host_str().ok_or("missing host")?;
                    let client = build_client(host, &[], &route)?;
                    Ok((next, Arc::new(client)))
                }
            },
        )
        .await;
        assert_eq!(accepted.load(Ordering::SeqCst), 1);
        assert_eq!(disallowed["status"], 302);
        assert_eq!(disallowed["cross_origin_redirect"], true);
        assert_eq!(disallowed["redirected_origin"], "http://evil.timeout.invalid");
        let (code, summary, _) = verdict(&dns, &tcp, &disallowed);
        assert_eq!(code, "cross_origin_redirect");
        assert!(summary.contains("http://evil.timeout.invalid"));

        let allowed = vec!["http://publish.invalid".to_string()];
        let permitted = diag_http_probe_with(
            "http://origin-a.invalid",
            &allowed,
            Duration::from_secs(5),
            true,
            true,
            |next| {
                let config = config.clone();
                async move {
                    let route = ProxyRoute::for_config(&config, &next);
                    let host = next.host_str().ok_or("missing host")?;
                    let client = build_client(host, &[], &route)?;
                    Ok((next, Arc::new(client)))
                }
            },
        )
        .await;
        assert_eq!(accepted.load(Ordering::SeqCst), 3);
        assert_eq!(permitted["status"], 200);
        assert!(permitted.get("cross_origin_redirect").is_none());
        let (ok_code, _, _) = verdict(&dns, &tcp, &permitted);
        assert_eq!(ok_code, "ok_proxy");
        serving.join().unwrap();
    }

    #[tokio::test]
    async fn diag_http_probe_rejects_missing_location_and_redirect_limit() {
        use std::io::{BufRead, BufReader, Write};
        use std::sync::Arc;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let serving = std::thread::spawn(move || {
            for response in [
                "HTTP/1.1 307 Temporary Redirect\r\nLocation:   \r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 308 Permanent Redirect\r\nLocation: /loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 308 Permanent Redirect\r\nLocation: /loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 308 Permanent Redirect\r\nLocation: /loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 308 Permanent Redirect\r\nLocation: /loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 308 Permanent Redirect\r\nLocation: /loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 308 Permanent Redirect\r\nLocation: /loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                }
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        let config = crate::proxy::Config::for_test("custom", &format!("http://{address}")).unwrap();

        let missing = diag_http_probe_with(
            "http://origin-a.invalid",
            &[],
            Duration::from_secs(5),
            true,
            true,
            |next| {
                let config = config.clone();
                async move {
                    let route = ProxyRoute::for_config(&config, &next);
                    let host = next.host_str().ok_or("missing host")?;
                    let client = build_client(host, &[], &route)?;
                    Ok((next, Arc::new(client)))
                }
            },
        )
        .await;
        assert_eq!(missing["error"], "error.netDiagRedirectMissingLocation");
        assert_eq!(missing["kind"], "redirect_error");

        let limited = diag_http_probe_with(
            "http://origin-a.invalid",
            &[],
            Duration::from_secs(5),
            true,
            true,
            |next| {
                let config = config.clone();
                async move {
                    let route = ProxyRoute::for_config(&config, &next);
                    let host = next.host_str().ok_or("missing host")?;
                    let client = build_client(host, &[], &route)?;
                    Ok((next, Arc::new(client)))
                }
            },
        )
        .await;
        assert_eq!(limited["error"], "error.netDiagRedirectLimit");
        assert_eq!(limited["kind"], "redirect_error");
        serving.join().unwrap();
    }

    /// 手动跑：`cargo test --lib -- --ignored net_diag::tests::diag -- --nocapture`
    /// 关掉 TUN、只留系统代理时跑一遍，能直接看出客户端有没有走代理。
    #[tokio::test]
    #[ignore = "联网测试：请求上游做网络自检，手动用 --ignored 运行"]
    async fn diag() {
        println!(
            "{}",
            serde_json::to_string_pretty(&diagnose().await).expect("json")
        );
    }
}
