use super::client::heal_proxy_transport;
use super::LAST_HEAL;
use std::time::{Duration, Instant};

pub fn redact_proxy(raw: &str) -> String {
    let Ok(url) = url::Url::parse(raw.trim()) else {
        return crate::i18n_err::key("network.proxyConfiguredRedacted");
    };
    let Some(host) = url.host_str().filter(|h| !h.is_empty()) else {
        return crate::i18n_err::key("network.proxyConfiguredRedacted");
    };
    match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    }
}

/// 看起来像代理 / 隧道问题（而不是目标站点本身不可达）。
pub fn is_proxy_error(e: &str) -> bool {
    let check = e.split_once(" ← ").map_or(e, |(_, chain)| chain);
    let lower = check.to_ascii_lowercase();
    lower.contains("tunnel") || lower.contains("proxy") || lower.contains("socks connect")
}

/// 请求失败后按需自愈：仅在代理隧道故障时失效代理池（3 秒节流），
/// 普通连接/超时/DNS 故障仅按失败主机精准失效 DNS 固定条目，不清空全局连接池与在播流请求头。
pub fn heal_client(reason: &str) {
    if is_proxy_error(reason) {
        let Ok(mut last) = LAST_HEAL.lock() else { return; };
        if last.is_some_and(|t| t.elapsed() < Duration::from_secs(3)) { return; }
        *last = Some(Instant::now());
        drop(last);
        heal_proxy_transport();
        return;
    }
    if crate::net_pool::is_connectish_error(reason) {
        if let Some(host) = crate::net_pool::extract_error_host(reason) {
            crate::net_pool::heal_host_dns(&host);
        }
    }
}

/// reqwest 的 `Display` 只有「error sending request for url (...)」，
/// 真正的原因（dns error / connection refused / invalid peer certificate）
/// 藏在 `source()` 链里。展开成一行，界面和 debug.log 才有排查价值。
pub fn err_text(e: &reqwest::Error) -> String {
    let mut out = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(s) = src {
        let t = s.to_string();
        if !t.is_empty() && !out.contains(&t) {
            out.push_str(" ← ");
            out.push_str(&t);
        }
        src = s.source();
    }
    redact_error_proxy_auth(&out)
}

fn scan_until(s: &str, stop_path: bool) -> usize {
    let mut depth = 0usize;
    let is_stop =
        |c: char| c.is_whitespace() || matches!(c, '\'' | '"' | '<' | '>' | ')' | '}' | ';' | '\\');
    for (idx, ch) in s.char_indices() {
        match ch {
            '[' => depth += 1,
            ']' if depth > 0 => depth -= 1,
            ']' => return idx,
            c if is_stop(c) || (stop_path && matches!(c, '/' | '?' | '#')) => return idx,
            _ => {}
        }
    }
    s.len()
}

/// Transport source chains are not guaranteed to redact proxy userinfo or signed
/// query parameters. Remove userinfo and query strings from embedded URLs while
/// keeping hosts, paths and useful failure details.
pub fn redact_error_proxy_auth(message: &str) -> String {
    let mut output = String::with_capacity(message.len());
    let mut rest = message;
    while let Some(separator) = rest.find("://") {
        output.push_str(&rest[..separator + 3]);
        let (authority, after_auth) =
            rest[separator + 3..].split_at(scan_until(&rest[separator + 3..], true));
        if let Some(at) = authority.rfind('@') {
            output.push_str("[redacted]@");
            output.push_str(&authority[at + 1..]);
        } else {
            output.push_str(authority);
        }
        let (tail, next) = after_auth.split_at(scan_until(after_auth, false));
        output.push_str(tail.split(['?', '#']).next().unwrap_or(tail));
        rest = next;
    }
    output.push_str(rest);
    output
}
