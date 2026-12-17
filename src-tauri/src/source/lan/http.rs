//! Direct TCP HTTP/1.1 transport & v2 encrypted route handlers for LAN Interconnect.
//!
//! Security boundary:
//! - Strictly direct `tokio::net::TcpStream` — NEVER uses `reqwest`, system proxy, DNS, or HTTP redirects.
//! - Inbound TCP rejects non-RFC1918 IPv4 immediately (except `127.0.0.1` under `#[cfg(test)]`).
//! - Outbound TCP strictly requires allowed LAN IPv4 and `port >= 1024`.
//! - All socket errors are redacted with `crate::net::redact_error_proxy_auth`.

use super::crypto::{
    compute_accept_proof, compute_pair_proof_a, compute_pair_proof_b, compute_pairing_proof,
    constant_time_str_eq, derive_handshake_keys, random_b64url, EphemeralKeypair, SessionCipher,
};
use super::discovery::{is_allowed_lan_ipv4, is_allowed_lan_peer_ip, normalize_peer_ipv4};
use super::legacy;
use super::sync::{
    import_source_package_local, resolve_authorized_cookie_origins_for_lan,
    sanitize_lan_sync_payload, validate_handoff_payload, LanDiscoveredPeer, LanHandoffEvent,
    LanHandoffPayload, LanHandoffResult, LanIncomingRequest, LanSessionClosedEvent,
    LanSessionConnectedEvent, LanSourcesReceivedEvent, LanSyncPayload, LanSyncReceivedEvent,
    LocalImportOutcome, SourceCookiesUpdatedEvent, WireCatalogEntry,
};
use super::{
    ActiveLanSession, LanRuntime, PendingIncomingOutcome, PendingIncomingRequest,
};
use crate::source::clearance::LanSourceCookiesBundle;
use crate::source::manifest::{is_safe_id, MAX_PACKAGE_JSON_BYTES};
use crate::source::peer_store::{clean_device_name, now_secs, PairedPeer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::watch;

pub(crate) const MAX_HEADER_BYTES: usize = 8 * 1024;
pub(crate) const MAX_SYNC_BODY_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const MAX_V2_BODY_BYTES: usize = 20 * 1024 * 1024;
pub(crate) const MAX_CONNECT_BODY_BYTES: usize = 32 * 1024;
pub(crate) const MAX_CLIENT_RESP_BYTES: usize = MAX_V2_BODY_BYTES + 4096;
pub(crate) const CONN_TIMEOUT: Duration = Duration::from_secs(12);
pub(crate) const PENDING_REQUEST_TTL: Duration = Duration::from_secs(45);
pub(crate) const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
pub(crate) const MAX_RATE_PER_IP_PER_MIN: usize = 5;
const MAX_TRACKED_RATE_IPS: usize = 256;
const PAIR_CLOCK_SKEW_SECS: u64 = 60;

/// Per-IP sliding-window rate limiter (max 5 events per 60 seconds per source IPv4).
pub(crate) struct IpRateLimiter {
    hits: HashMap<Ipv4Addr, VecDeque<Instant>>,
}

impl IpRateLimiter {
    pub(crate) fn new() -> Self {
        Self {
            hits: HashMap::new(),
        }
    }

    pub(crate) fn is_limited(&mut self, ip: Ipv4Addr) -> bool {
        let now = Instant::now();
        if let Some(q) = self.hits.get_mut(&ip) {
            while q.front().is_some_and(|t| now.duration_since(*t) >= RATE_LIMIT_WINDOW) {
                q.pop_front();
            }
            q.len() >= MAX_RATE_PER_IP_PER_MIN
        } else {
            false
        }
    }

    /// Records an attempt and returns `true` if allowed, `false` if rate limit exceeded.
    pub(crate) fn record_and_check(&mut self, ip: Ipv4Addr) -> bool {
        let now = Instant::now();
        if self.hits.len() >= MAX_TRACKED_RATE_IPS && !self.hits.contains_key(&ip) {
            self.hits.retain(|_, q| {
                q.back()
                    .is_some_and(|t| now.duration_since(*t) < RATE_LIMIT_WINDOW)
            });
            if self.hits.len() >= MAX_TRACKED_RATE_IPS {
                if let Some(first_key) = self.hits.keys().next().copied() {
                    self.hits.remove(&first_key);
                }
            }
        }
        let q = self.hits.entry(ip).or_default();
        while q.front().is_some_and(|t| now.duration_since(*t) >= RATE_LIMIT_WINDOW) {
            q.pop_front();
        }
        if q.len() >= MAX_RATE_PER_IP_PER_MIN {
            return false;
        }
        q.push_back(now);
        true
    }
}

/* ───────────────────── Wire DTOs for v2 Handshake & Encrypted RPC ───────────────────── */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WirePeerIdentity {
    pub(crate) device_id: String,
    pub(crate) name: String,
    pub(crate) kind: String,
    pub(crate) edition: String,
    pub(crate) app_version: String,
    pub(crate) port: u16,
    #[serde(default)]
    pub(crate) caps: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2ConnectRequestBody {
    pub(crate) req_id: String,
    pub(crate) from_device_id: String,
    pub(crate) from_name: String,
    pub(crate) from_kind: String,
    pub(crate) from_edition: String,
    pub(crate) from_app_version: String,
    pub(crate) from_port: u16,
    pub(crate) ecdh_pub_a: String,
    pub(crate) nonce_a: String,
    pub(crate) want_remember: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pair_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ts: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pair_proof_a: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pairing_proof: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pairing_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2ConnectPollBody {
    pub(crate) req_id: String,
    pub(crate) from_device_id: String,
    pub(crate) nonce_a: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2CatalogResponse {
    pub(crate) device_id: String,
    pub(crate) name: String,
    pub(crate) kind: String,
    pub(crate) edition: String,
    pub(crate) sources: Vec<WireCatalogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2SourcePkgRequest {
    pub(crate) source_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2SourcePkgResponse {
    pub(crate) ok: bool,
    pub(crate) id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) raw: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2SourcePushRequest {
    pub(crate) raw: String,
    pub(crate) overwrite_conflicts: bool,
    pub(crate) activate_if_none: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cookies: Option<LanSourceCookiesBundle>,
}

impl std::fmt::Debug for V2SourcePushRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("V2SourcePushRequest")
            .field("raw_len", &self.raw.len())
            .field("overwrite_conflicts", &self.overwrite_conflicts)
            .field("activate_if_none", &self.activate_if_none)
            .field("has_cookies", &self.cookies.is_some())
            .finish()
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2SourceCookiesPushRequest {
    pub(crate) source_id: String,
    pub(crate) cookies: LanSourceCookiesBundle,
}

impl std::fmt::Debug for V2SourceCookiesPushRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("V2SourceCookiesPushRequest")
            .field("source_id", &self.source_id)
            .field("cookies", &"[redacted]")
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2SourceCookiesPushResponse {
    pub(crate) ok: bool,
    pub(crate) source_id: String,
    pub(crate) cookie_count: usize,
    pub(crate) origin_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2SourcePushResponse {
    pub(crate) status: String, // "imported" | "skipped" | "failed"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) summary: Option<crate::source::store::InstalledSourceSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2LibrarySyncResponse {
    pub(crate) ok: bool,
    pub(crate) remote_payload: LanSyncPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V2ByeRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
}

/* ───────────────────── Raw HTTP/1.1 Framing Helpers ───────────────────── */

pub(crate) async fn write_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.shutdown().await;
}

pub(crate) async fn write_json(stream: &mut TcpStream, status: &str, val: &Value) {
    let body = val.to_string();
    write_response(stream, status, "application/json; charset=utf-8", body.as_bytes()).await;
}

pub(crate) fn query_param(target: &str, name: &str) -> Option<String> {
    let (_, query) = target.split_once('?')?;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

fn max_body_for_path(path: &str) -> (usize, &'static str) {
    match path {
        "/v2/connect/request" | "/v2/connect/poll" | "/v2/connect/cancel" | "/v2/bye" => {
            (MAX_CONNECT_BODY_BYTES, "body_too_large")
        }
        "/v2/source/cookies/push" => (1024 * 1024, "body_too_large_v2"),
        "/v2/catalog" | "/v2/source/pkg" | "/v2/source/push" | "/v2/library/sync"
        | "/v2/handoff" => (MAX_V2_BODY_BYTES, "body_too_large_v2"),
        "/sync" | "/pair" | "/peer/sync" => (MAX_SYNC_BODY_BYTES, "body_too_large_sync"),
        _ => (MAX_PACKAGE_JSON_BYTES, "body_too_large"),
    }
}

pub(crate) async fn read_http_request(
    stream: &mut TcpStream,
) -> Result<(String, String, HashMap<String, String>, Vec<u8>), &'static str> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.map_err(|_| "read_err")?;
        if n == 0 {
            return Err("eof");
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err("header_too_large");
        }
    };

    let head = std::str::from_utf8(&buf[..header_end]).map_err(|_| "bad_utf8")?;
    let mut lines = head.split("\r\n");
    let first = lines.next().ok_or("empty_req")?;
    let mut parts = first.split_whitespace();
    let method = parts.next().ok_or("bad_req")?.to_ascii_uppercase();
    let target = parts.next().ok_or("bad_req")?.to_string();
    let path = target.split('?').next().unwrap_or("");
    let (max_body, too_large_err) = max_body_for_path(path);

    let mut headers = HashMap::new();
    let mut content_length: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "content-length" {
                content_length = val.parse::<usize>().map_err(|_| "bad_len")?;
                if content_length > max_body {
                    return Err(too_large_err);
                }
            }
            headers.insert(key, val);
        }
    }

    let mut body = buf[(header_end + 4)..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp).await.map_err(|_| "read_err")?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
        if body.len() > max_body {
            return Err(too_large_err);
        }
    }
    body.truncate(content_length);
    Ok((method, target, headers, body))
}

/* ───────────────────── Direct Outbound LAN HTTP Client ───────────────────── */

pub(crate) async fn post_lan_http_bytes(
    ip: Ipv4Addr,
    port: u16,
    path_and_query: &str,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
    timeout_secs: u64,
) -> Result<(u16, Vec<u8>), String> {
    if !is_allowed_lan_ipv4(ip) {
        return Err(crate::i18n_err::key("error.lanPrivateIpv4Only"));
    }
    if port < 1024 {
        return Err(crate::i18n_err::key("error.lanPeerPortInvalid"));
    }

    let addr = SocketAddr::new(IpAddr::V4(ip), port);
    let mut stream = tokio::time::timeout(Duration::from_secs(6), TcpStream::connect(addr))
        .await
        .map_err(|_| crate::i18n_err::key("error.lanConnectTimeout"))?
        .map_err(|e| {
            crate::i18n_err::fmt2(
                "error.lanConnectFailed",
                format!("{ip}:{port}"),
                crate::net::redact_error_proxy_auth(&e.to_string()),
            )
        })?;

    let mut head = format!(
        "POST {path_and_query} HTTP/1.1\r\nHost: {ip}:{port}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");

    let resp = tokio::time::timeout(Duration::from_secs(timeout_secs), async {
        stream.write_all(head.as_bytes()).await.map_err(|e| {
            crate::i18n_err::fmt1(
                "error.lanSendFailed",
                crate::net::redact_error_proxy_auth(&e.to_string()),
            )
        })?;
        stream.write_all(body).await.map_err(|e| {
            crate::i18n_err::fmt1(
                "error.lanSendFailed",
                crate::net::redact_error_proxy_auth(&e.to_string()),
            )
        })?;
        stream.flush().await.map_err(|e| {
            crate::i18n_err::fmt1(
                "error.lanSendFailed",
                crate::net::redact_error_proxy_auth(&e.to_string()),
            )
        })?;
        let mut buf = Vec::with_capacity(4096);
        let mut tmp = [0u8; 4096];
        loop {
            let n = stream.read(&mut tmp).await.map_err(|e| {
                crate::i18n_err::fmt1(
                    "error.lanReadResponseFailed",
                    crate::net::redact_error_proxy_auth(&e.to_string()),
                )
            })?;
            if n == 0 {
                break;
            }
            if buf.len() + n > MAX_CLIENT_RESP_BYTES {
                return Err(crate::i18n_err::key("error.lanResponseTooLarge"));
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        Ok::<Vec<u8>, String>(buf)
    })
    .await
    .map_err(|_| crate::i18n_err::key("error.lanResponseTimeout"))??;

    let Some(split) = resp.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err(crate::i18n_err::key("error.lanInvalidResponse"));
    };
    let status_line = std::str::from_utf8(&resp[..split])
        .unwrap_or("")
        .lines()
        .next()
        .unwrap_or("");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| crate::i18n_err::key("error.lanInvalidResponse"))?;
    let resp_body = resp[(split + 4)..].to_vec();
    Ok((status, resp_body))
}

pub(crate) async fn post_lan_http_text(
    ip: Ipv4Addr,
    port: u16,
    path_and_query: &str,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<(u16, String), String> {
    let (status, bytes) =
        post_lan_http_bytes(ip, port, path_and_query, content_type, extra_headers, body, 20).await?;
    Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
}

/// Sends an AES-256-GCM encrypted RPC over an established v2 session and decrypts the response.
pub(crate) async fn post_encrypted_rpc<Req: Serialize, Resp: for<'de> Deserialize<'de>>(
    session: &ActiveLanSession,
    path: &str,
    req: &Req,
    timeout_secs: u64,
) -> Result<Resp, String> {
    let req_bytes = serde_json::to_vec(req)
        .map_err(|e| crate::i18n_err::fmt1("error.lanSerializeFailed", e))?;
    let req_scope = format!("POST|{path}");
    let frame = session
        .cipher
        .seal(&session.session_id, &req_scope, &req_bytes)?;
    let (status, resp_bytes) = post_lan_http_bytes(
        session.peer_ip,
        session.peer_port,
        path,
        "application/octet-stream",
        &[("X-HG-Session-Id", &session.session_id)],
        &frame,
        timeout_secs,
    )
    .await?;

    if status == 401 || status == 404 {
        return Err(crate::i18n_err::key("error.lanSessionExpired"));
    }
    if status >= 400 {
        let parsed: Value = serde_json::from_slice(&resp_bytes).unwrap_or(Value::Null);
        let msg = parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| crate::i18n_err::fmt1("error.lanPeerRequestHttpFailed", status));
        return Err(msg);
    }

    let resp_scope = format!("RESP|{path}");
    let plain = session
        .cipher
        .open(&session.session_id, &resp_scope, &resp_bytes)?;
    serde_json::from_slice::<Resp>(&plain)
        .map_err(|_| crate::i18n_err::key("error.lanInvalidResponse"))
}

/* ───────────────────── Inbound TCP Request Dispatcher ───────────────────── */

pub(crate) async fn handle_tcp_connection(
    mut stream: TcpStream,
    peer_addr: SocketAddr,
    runtime: Arc<LanRuntime>,
) {
    // Mandatory inbound RFC1918 enforcement BEFORE reading any bytes.
    if !is_allowed_lan_peer_ip(peer_addr.ip()) {
        return;
    }
    let Some(peer_v4) = normalize_peer_ipv4(peer_addr.ip()) else {
        return;
    };

    let parsed = match tokio::time::timeout(CONN_TIMEOUT, read_http_request(&mut stream)).await {
        Ok(Ok(req)) => req,
        Ok(Err("body_too_large")) => {
            write_json(
                &mut stream,
                "413 Payload Too Large",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanBodyTooLarge") }),
            )
            .await;
            return;
        }
        Ok(Err("body_too_large_sync")) => {
            write_json(
                &mut stream,
                "413 Payload Too Large",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanSyncDataTooLarge") }),
            )
            .await;
            return;
        }
        Ok(Err("body_too_large_v2")) => {
            write_json(
                &mut stream,
                "413 Payload Too Large",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanTransferTooLarge") }),
            )
            .await;
            return;
        }
        _ => {
            write_response(&mut stream, "400 Bad Request", "text/plain; charset=utf-8", b"Bad Request")
                .await;
            return;
        }
    };

    let (method, target, headers, body) = parsed;
    let path = target.split('?').next().unwrap_or("");

    if path.starts_with("/v2/") {
        handle_v2_route(&mut stream, peer_v4, &runtime, &method, path, &headers, &body).await;
        return;
    }

    // Legacy v1 TV compatibility routes (`/`, `/push`, `/sync`, `/pair`, `/peer/sync`).
    if runtime.serves_legacy_tv() {
        legacy::handle_legacy_route(&mut stream, peer_v4, &runtime, &method, &target, &headers, &body)
            .await;
        return;
    }

    write_response(&mut stream, "404 Not Found", "text/plain; charset=utf-8", b"Not Found").await;
}

async fn handle_v2_route(
    stream: &mut TcpStream,
    peer_v4: Ipv4Addr,
    runtime: &Arc<LanRuntime>,
    method: &str,
    path: &str,
    headers: &HashMap<String, String>,
    body: &[u8],
) {
    if method != "POST" {
        write_response(stream, "405 Method Not Allowed", "text/plain; charset=utf-8", b"Method Not Allowed")
            .await;
        return;
    }

    match path {
        "/v2/connect/request" => handle_v2_connect_request(stream, peer_v4, runtime, body).await,
        "/v2/connect/poll" => handle_v2_connect_poll(stream, runtime, body).await,
        "/v2/connect/cancel" => handle_v2_connect_cancel(stream, runtime, body).await,
        "/v2/catalog" | "/v2/source/pkg" | "/v2/source/push" | "/v2/source/cookies/push"
        | "/v2/library/sync" | "/v2/handoff" | "/v2/bye" => {
            handle_v2_encrypted_route(stream, runtime, path, headers, body).await;
        }
        _ => {
            write_response(stream, "404 Not Found", "text/plain; charset=utf-8", b"Not Found").await;
        }
    }
}

async fn handle_v2_connect_request(
    stream: &mut TcpStream,
    peer_v4: Ipv4Addr,
    runtime: &Arc<LanRuntime>,
    body: &[u8],
) {
    let req: V2ConnectRequestBody = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(_) => {
            write_json(
                stream,
                "400 Bad Request",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanConnectRequestInvalid") }),
            )
            .await;
            return;
        }
    };

    if req.req_id.trim().is_empty()
        || req.req_id.len() > 64
        || req.from_device_id.trim().is_empty()
        || req.from_device_id.len() > 64
        || req.nonce_a.len() < 12
        || req.nonce_a.len() > 64
        || req.ecdh_pub_a.len() < 32
        || req.ecdh_pub_a.len() > 256
    {
        write_json(
            stream,
            "400 Bad Request",
            &json!({ "ok": false, "error": crate::i18n_err::key("error.lanConnectRequestInvalid") }),
        )
        .await;
        return;
    }

    let from_name = clean_device_name(&req.from_name, "lan.unknownDevice");
    let from_kind = match req.from_kind.as_str() {
        "phone" | "desktop" | "tv" => req.from_kind.clone(),
        _ => "phone".into(),
    };
    let from_edition: String = match req.from_edition.as_str() {
        "tv" => "tv".into(),
        _ => "standard".into(),
    };
    let self_ident = runtime.self_wire_identity();
    let is_discoverable = runtime.is_discoverable();

    // Path 1: Paired-peer mutual HMAC fast-path (allowed in BOTH discoverable and background-only mode).
    if let (Some(pair_id), Some(ts), Some(proof_a)) = (
        req.pair_id.as_deref().filter(|s| !s.is_empty()),
        req.ts,
        req.pair_proof_a.as_deref().filter(|s| !s.is_empty()),
    ) {
        if runtime.is_ip_rate_limited(peer_v4) {
            write_json(
                stream,
                "429 Too Many Requests",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanAuthTooManyAttempts") }),
            )
            .await;
            return;
        }

        let now = now_secs();
        if now.abs_diff(ts) > PAIR_CLOCK_SKEW_SECS {
            let _ = runtime.record_ip_attempt(peer_v4);
            write_json(
                stream,
                "401 Unauthorized",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanClockSkewTooLarge") }),
            )
            .await;
            return;
        }

        let Some(peer_rec) = runtime.peer_store.get_by_pair_id(pair_id) else {
            let _ = runtime.record_ip_attempt(peer_v4);
            write_json(
                stream,
                "401 Unauthorized",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanPeerUnpaired"), "code": "unpaired" }),
            )
            .await;
            return;
        };

        let expected_a = compute_pair_proof_a(
            &peer_rec.pair_key,
            &req.req_id,
            ts,
            &req.nonce_a,
            &req.ecdh_pub_a,
        );
        if !constant_time_str_eq(&expected_a, proof_a) {
            let _ = runtime.record_ip_attempt(peer_v4);
            write_json(
                stream,
                "401 Unauthorized",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanPairCredInvalid"), "code": "unpaired" }),
            )
            .await;
            return;
        }

        let replay_key = format!("pair|{pair_id}|{}|{}", req.req_id, req.nonce_a);
        if !runtime.check_replay(replay_key) {
            write_json(
                stream,
                "401 Unauthorized",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanHandshakeReplay") }),
            )
            .await;
            return;
        }

        let kp_b = match EphemeralKeypair::generate() {
            Ok(k) => k,
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let pub_b = kp_b.pub_b64();
        let nonce_b = match random_b64url(16) {
            Ok(n) => n,
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let shared = match kp_b.agree(&req.ecdh_pub_a) {
            Ok(s) => s,
            Err(e) => {
                write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let derived = match derive_handshake_keys(&shared, &req.nonce_a, &nonce_b) {
            Ok(d) => d,
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let cipher = match SessionCipher::new_responder(&derived.session_key) {
            Ok(c) => Arc::new(c),
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let session_id = match random_b64url(16) {
            Ok(id) => id,
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let proof_b = compute_pair_proof_b(
            &peer_rec.pair_key,
            &req.req_id,
            ts,
            &req.nonce_a,
            &nonce_b,
            &req.ecdh_pub_a,
            &pub_b,
        );

        let peer_info = LanDiscoveredPeer {
            device_id: req.from_device_id.clone(),
            name: from_name.clone(),
            kind: from_kind.clone(),
            edition: from_edition.clone(),
            app_version: req.from_app_version.clone(),
            ip: peer_v4.to_string(),
            port: req.from_port,
            protocol_version: 2,
            paired: true,
            pair_id: Some(pair_id.to_string()),
            last_seen_at: now,
            online: true,
            caps: vec![
                "sources".into(),
                "library".into(),
                "prefs".into(),
                "handoff".into(),
                "cookies".into(),
            ],
        };

        let _ = runtime.peer_store.touch_peer_meta(
            pair_id,
            &peer_v4.to_string(),
            req.from_port,
            Some(&from_name),
            Some(&from_kind),
            Some(&from_edition),
            Some(2),
        );

        runtime.insert_session(ActiveLanSession {
            session_id: session_id.clone(),
            peer: peer_info.clone(),
            peer_ip: peer_v4,
            peer_port: req.from_port,
            pair_id: Some(pair_id.to_string()),
            cipher,
            created_at: Instant::now(),
        });

        runtime.emit_json(
            "hg:lan-session-connected",
            &LanSessionConnectedEvent {
                session_id: session_id.clone(),
                peer: peer_info,
                pair_id: Some(pair_id.to_string()),
                sas: None,
            },
        );

        write_json(
            stream,
            "200 OK",
            &json!({
                "status": "accepted",
                "sessionId": session_id,
                "ecdhPubB": pub_b,
                "nonceB": nonce_b,
                "proofB": proof_b,
                "peer": self_ident,
                "pairId": pair_id,
            }),
        )
        .await;
        return;
    }

    // Non-paired paths strictly require discoverable mode (never allowed in background-only mode).
    if !is_discoverable {
        write_json(
            stream,
            "403 Forbidden",
            &json!({ "ok": false, "error": crate::i18n_err::key("error.lanPeerNotDiscoverable") }),
        )
        .await;
        return;
    }

    // Path 2: QR token or 4-digit PIN code HMAC proof fast-path.
    if let (Some(proof), Some(mode)) = (
        req.pairing_proof.as_deref().filter(|s| !s.is_empty()),
        req.pairing_mode.as_deref().filter(|s| !s.is_empty()),
    ) {
        if runtime.is_ip_rate_limited(peer_v4) {
            write_json(
                stream,
                "429 Too Many Requests",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanAuthTooManyAttempts") }),
            )
            .await;
            return;
        }
        let secret_opt = runtime.active_pairing_secret(mode);
        let Some(secret) = secret_opt else {
            write_json(
                stream,
                "403 Forbidden",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanPairingExpiredRefresh") }),
            )
            .await;
            return;
        };
        let expected = compute_pairing_proof(&secret, &req.ecdh_pub_a, &req.nonce_a);
        if !constant_time_str_eq(&expected, proof) {
            let _ = runtime.record_ip_attempt(peer_v4);
            write_json(
                stream,
                "403 Forbidden",
                &json!({ "ok": false, "error": crate::i18n_err::key("error.lanPairingProofInvalid") }),
            )
            .await;
            return;
        }

        let kp_b = match EphemeralKeypair::generate() {
            Ok(k) => k,
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let pub_b = kp_b.pub_b64();
        let nonce_b = match random_b64url(16) {
            Ok(n) => n,
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let shared = match kp_b.agree(&req.ecdh_pub_a) {
            Ok(s) => s,
            Err(e) => {
                write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let derived = match derive_handshake_keys(&shared, &req.nonce_a, &nonce_b) {
            Ok(d) => d,
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let cipher = match SessionCipher::new_responder(&derived.session_key) {
            Ok(c) => Arc::new(c),
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };
        let session_id = match random_b64url(16) {
            Ok(id) => id,
            Err(e) => {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
                return;
            }
        };

        let now = now_secs();
        let pair_id = if req.want_remember {
            if let Ok(pid) = random_b64url(12) {
                let _ = runtime.peer_store.upsert(PairedPeer {
                    pair_id: pid.clone(),
                    pair_key: derived.pair_key.clone(),
                    peer_device_id: req.from_device_id.clone(),
                    name: from_name.clone(),
                    last_ip: peer_v4.to_string(),
                    last_port: req.from_port,
                    paired_at: now,
                    last_synced_at: now,
                    protocol_version: 2,
                    peer_kind: from_kind.clone(),
                    peer_edition: from_edition.clone(),
                });
                Some(pid)
            } else {
                None
            }
        } else {
            None
        };

        let accept_proof = compute_accept_proof(
            &derived.session_key,
            &req.req_id,
            &session_id,
            pair_id.as_deref(),
        );

        let peer_info = LanDiscoveredPeer {
            device_id: req.from_device_id.clone(),
            name: from_name,
            kind: from_kind,
            edition: from_edition,
            app_version: req.from_app_version,
            ip: peer_v4.to_string(),
            port: req.from_port,
            protocol_version: 2,
            paired: pair_id.is_some(),
            pair_id: pair_id.clone(),
            last_seen_at: now,
            online: true,
            caps: vec![
                "sources".into(),
                "library".into(),
                "prefs".into(),
                "handoff".into(),
                "cookies".into(),
            ],
        };

        runtime.insert_session(ActiveLanSession {
            session_id: session_id.clone(),
            peer: peer_info.clone(),
            peer_ip: peer_v4,
            peer_port: req.from_port,
            pair_id: pair_id.clone(),
            cipher,
            created_at: Instant::now(),
        });

        runtime.emit_json(
            "hg:lan-session-connected",
            &LanSessionConnectedEvent {
                session_id: session_id.clone(),
                peer: peer_info,
                pair_id: pair_id.clone(),
                sas: Some(derived.sas.clone()),
            },
        );
        runtime.emit_peers_changed();

        write_json(
            stream,
            "200 OK",
            &json!({
                "status": "accepted",
                "sessionId": session_id,
                "ecdhPubB": pub_b,
                "nonceB": nonce_b,
                "acceptProof": accept_proof,
                "peer": self_ident,
                "pairId": pair_id,
                "remembered": pair_id.is_some(),
            }),
        )
        .await;
        return;
    }

    // Path 3: 1-tap unpaired path (requires user confirmation with 4-digit SAS).
    if !runtime.record_ip_attempt(peer_v4) {
        write_json(
            stream,
            "429 Too Many Requests",
            &json!({ "ok": false, "error": crate::i18n_err::key("error.lanConnectRateLimited") }),
        )
        .await;
        return;
    }

    let kp_b = match EphemeralKeypair::generate() {
        Ok(k) => k,
        Err(e) => {
            write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
            return;
        }
    };
    let pub_b = kp_b.pub_b64();
    let nonce_b = match random_b64url(16) {
        Ok(n) => n,
        Err(e) => {
            write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
            return;
        }
    };
    let shared = match kp_b.agree(&req.ecdh_pub_a) {
        Ok(s) => s,
        Err(e) => {
            write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": e })).await;
            return;
        }
    };
    let derived = match derive_handshake_keys(&shared, &req.nonce_a, &nonce_b) {
        Ok(d) => d,
        Err(e) => {
            write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": e })).await;
            return;
        }
    };

    let (tx, rx) = watch::channel(PendingIncomingOutcome::Pending);
    let pending = PendingIncomingRequest {
        req_id: req.req_id.clone(),
        from_device_id: req.from_device_id.clone(),
        from_name: from_name.clone(),
        from_kind: from_kind.clone(),
        from_edition: from_edition.clone(),
        from_app_version: req.from_app_version.clone(),
        from_ip: peer_v4,
        from_port: req.from_port,
        nonce_a: req.nonce_a.clone(),
        sas: derived.sas.clone(),
        session_key: derived.session_key,
        pair_key: derived.pair_key,
        want_remember: req.want_remember,
        expires_at: Instant::now() + PENDING_REQUEST_TTL,
        outcome_tx: tx,
        outcome_rx: rx,
    };

    if !runtime.try_set_pending_incoming(pending) {
        write_json(
            stream,
            "429 Too Many Requests",
            &json!({ "ok": false, "error": crate::i18n_err::key("error.lanPeerBusy") }),
        )
        .await;
        return;
    }

    runtime.emit_json(
        "hg:lan-incoming-request",
        &LanIncomingRequest {
            req_id: req.req_id.clone(),
            from_device_id: req.from_device_id,
            from_name,
            from_kind,
            from_edition,
            ip: peer_v4.to_string(),
            sas: derived.sas,
            want_remember: req.want_remember,
            expires_in_sec: PENDING_REQUEST_TTL.as_secs(),
        },
    );

    write_json(
        stream,
        "202 Accepted",
        &json!({
            "status": "pending",
            "reqId": req.req_id,
            "ecdhPubB": pub_b,
            "nonceB": nonce_b,
            "peer": self_ident,
            "expiresInSec": PENDING_REQUEST_TTL.as_secs(),
        }),
    )
    .await;
}

async fn handle_v2_connect_poll(
    stream: &mut TcpStream,
    runtime: &Arc<LanRuntime>,
    body: &[u8],
) {
    let req: V2ConnectPollBody = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(_) => {
            write_json(stream, "400 Bad Request", &json!({ "status": "timeout" })).await;
            return;
        }
    };

    let Some(mut rx) = runtime.subscribe_pending_incoming(&req.req_id, &req.from_device_id, &req.nonce_a) else {
        write_json(stream, "200 OK", &json!({ "status": "timeout" })).await;
        return;
    };

    let current = rx.borrow().clone();
    let outcome = if matches!(current, PendingIncomingOutcome::Pending) {
        let wait = tokio::time::timeout(Duration::from_secs(8), rx.changed()).await;
        match wait {
            Ok(Ok(())) => rx.borrow().clone(),
            _ => rx.borrow().clone(),
        }
    } else {
        current
    };

    let self_ident = runtime.self_wire_identity();
    match outcome {
        PendingIncomingOutcome::Pending => {
            if runtime.is_pending_expired(&req.req_id) {
                runtime.clear_pending_if(&req.req_id);
                write_json(stream, "200 OK", &json!({ "status": "timeout" })).await;
            } else {
                write_json(stream, "200 OK", &json!({ "status": "pending" })).await;
            }
        }
        PendingIncomingOutcome::Accepted {
            session_id,
            pair_id,
            remembered,
            accept_proof,
        } => {
            runtime.clear_pending_if(&req.req_id);
            write_json(
                stream,
                "200 OK",
                &json!({
                    "status": "accepted",
                    "sessionId": session_id,
                    "pairId": pair_id,
                    "remembered": remembered,
                    "acceptProof": accept_proof,
                    "peer": self_ident,
                }),
            )
            .await;
        }
        PendingIncomingOutcome::Rejected => {
            runtime.clear_pending_if(&req.req_id);
            write_json(stream, "200 OK", &json!({ "status": "rejected" })).await;
        }
        PendingIncomingOutcome::Cancelled => {
            runtime.clear_pending_if(&req.req_id);
            write_json(stream, "200 OK", &json!({ "status": "cancelled" })).await;
        }
    }
}

async fn handle_v2_connect_cancel(
    stream: &mut TcpStream,
    runtime: &Arc<LanRuntime>,
    body: &[u8],
) {
    if let Ok(req) = serde_json::from_slice::<V2ConnectPollBody>(body) {
        runtime.cancel_pending_incoming(&req.req_id, &req.from_device_id, &req.nonce_a);
    }
    write_json(stream, "200 OK", &json!({ "ok": true })).await;
}

async fn import_received_lan_cookies(
    runtime: &Arc<LanRuntime>,
    peer_name: &str,
    source_id: &str,
    bundle: LanSourceCookiesBundle,
) -> Result<(usize, usize), String> {
    let sid = source_id.trim().to_string();
    if sid.is_empty() || !is_safe_id(&sid) {
        return Err(crate::i18n_err::key("error.lanRequestFormatInvalid"));
    }
    let bundle_sid = bundle.source_id.trim();
    if !bundle_sid.is_empty() && bundle_sid != sid {
        return Err(crate::i18n_err::key("error.lanRequestFormatInvalid"));
    }

    let store = Arc::clone(&runtime.source_store);
    let apply_side_effects = runtime.apply_global_side_effects;
    let import_sid = sid.clone();
    let (source_name, cookie_count, origin_count) = tokio::task::spawn_blocking(move || {
        let pkg = store
            .get_package(&import_sid)
            .ok_or_else(|| crate::i18n_err::key("error.lanPeerSourceNotInstalled"))?;
        let source_name = pkg.manifest.name.clone();
        let authorized_origins =
            resolve_authorized_cookie_origins_for_lan(&store, &import_sid, &pkg, apply_side_effects);
        let status = crate::source::clearance::import_lan_cookies(
            &import_sid,
            bundle,
            &authorized_origins,
        )?;
        Ok::<(String, usize, usize), String>((
            source_name,
            status.cookie_count,
            status.origins.len(),
        ))
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;

    if runtime.apply_global_side_effects {
        let app_handle = runtime.tauri_app_handle();
        crate::source::browser_fetch::clear_for_source(app_handle.as_ref(), &sid);
    }

    runtime.emit_json(
        "hg:source-cookies-updated",
        &SourceCookiesUpdatedEvent {
            source_id: Some(sid),
            source_name: Some(source_name),
            from_lan: true,
            from_name: Some(peer_name.to_string()),
            cookie_count,
            origin_count,
        },
    );

    Ok((cookie_count, origin_count))
}

async fn handle_v2_encrypted_route(
    stream: &mut TcpStream,
    runtime: &Arc<LanRuntime>,
    path: &str,
    headers: &HashMap<String, String>,
    body: &[u8],
) {
    let session_id = headers
        .get("x-hg-session-id")
        .map(String::as_str)
        .unwrap_or("");
    let Some(session) = runtime.get_session(session_id) else {
        write_json(
            stream,
            "401 Unauthorized",
            &json!({ "ok": false, "error": crate::i18n_err::key("error.lanSessionExpired") }),
        )
        .await;
        return;
    };

    let req_scope = format!("POST|{path}");
    let plaintext = match session.cipher.open(&session.session_id, &req_scope, body) {
        Ok(pt) => pt,
        Err(err) => {
            write_json(stream, "401 Unauthorized", &json!({ "ok": false, "error": err })).await;
            return;
        }
    };

    let resp_plain: Result<Vec<u8>, String> = match path {
        "/v2/catalog" => {
            let ident = runtime.self_wire_identity();
            let sources: Vec<WireCatalogEntry> = runtime
                .source_store
                .catalog_records()
                .iter()
                .map(WireCatalogEntry::from)
                .collect();
            let resp = V2CatalogResponse {
                device_id: ident.device_id,
                name: ident.name,
                kind: ident.kind,
                edition: ident.edition,
                sources,
            };
            serde_json::to_vec(&resp).map_err(|_| crate::i18n_err::key("error.lanEncodeFailed"))
        }
        "/v2/source/pkg" => {
            let parsed = serde_json::from_slice::<V2SourcePkgRequest>(&plaintext)
                .map_err(|_| crate::i18n_err::key("error.lanRequestFormatInvalid"));
            match parsed {
                Ok(req) => {
                    let resp = match runtime.source_store.get_package_raw(req.source_id.trim()) {
                        Some(raw) => V2SourcePkgResponse {
                            ok: true,
                            id: req.source_id,
                            raw: Some(raw),
                            error: None,
                        },
                        None => V2SourcePkgResponse {
                            ok: false,
                            id: req.source_id,
                            raw: None,
                            error: Some(crate::i18n_err::key("error.lanPeerSourceNotInstalled")),
                        },
                    };
                    serde_json::to_vec(&resp)
                        .map_err(|_| crate::i18n_err::key("error.lanEncodeFailed"))
                }
                Err(e) => Err(e),
            }
        }
        "/v2/source/push" => {
            let parsed = serde_json::from_slice::<V2SourcePushRequest>(&plaintext)
                .map_err(|_| crate::i18n_err::key("error.lanRequestFormatInvalid"));
            match parsed {
                Ok(req) => {
                    let attached_cookies = req.cookies;
                    let resp = match import_source_package_local(
                        Arc::clone(&runtime.source_store),
                        &req.raw,
                        req.overwrite_conflicts,
                        req.activate_if_none,
                        runtime.apply_global_side_effects,
                    )
                    .await
                    {
                        Ok(LocalImportOutcome::Imported(summary)) => {
                            let summary = *summary;
                            runtime.emit_json(
                                "hg:lan-sources-received",
                                &LanSourcesReceivedEvent {
                                    from_device_id: session.peer.device_id.clone(),
                                    from_name: session.peer.name.clone(),
                                    imported: vec![summary.clone()],
                                    skipped: Vec::new(),
                                },
                            );
                            if let Some(bundle) = attached_cookies {
                                let _ = import_received_lan_cookies(
                                    runtime,
                                    &session.peer.name,
                                    &summary.id,
                                    bundle,
                                )
                                .await;
                            }
                            V2SourcePushResponse {
                                status: "imported".into(),
                                id: Some(summary.id.clone()),
                                summary: Some(summary),
                                error: None,
                            }
                        }
                        Ok(LocalImportOutcome::Skipped(id)) => {
                            runtime.emit_json(
                                "hg:lan-sources-received",
                                &LanSourcesReceivedEvent {
                                    from_device_id: session.peer.device_id.clone(),
                                    from_name: session.peer.name.clone(),
                                    imported: Vec::new(),
                                    skipped: vec![id.clone()],
                                },
                            );
                            if let Some(bundle) = attached_cookies {
                                let _ = import_received_lan_cookies(
                                    runtime,
                                    &session.peer.name,
                                    &id,
                                    bundle,
                                )
                                .await;
                            }
                            V2SourcePushResponse {
                                status: "skipped".into(),
                                id: Some(id),
                                summary: None,
                                error: None,
                            }
                        }
                        Err(err) => V2SourcePushResponse {
                            status: "failed".into(),
                            id: None,
                            summary: None,
                            error: Some(err),
                        },
                    };
                    serde_json::to_vec(&resp)
                        .map_err(|_| crate::i18n_err::key("error.lanEncodeFailed"))
                }
                Err(e) => Err(e),
            }
        }
        "/v2/source/cookies/push" => {
            let parsed = serde_json::from_slice::<V2SourceCookiesPushRequest>(&plaintext)
                .map_err(|_| crate::i18n_err::key("error.lanRequestFormatInvalid"));
            match parsed {
                Ok(req) => {
                    let target_id = req.source_id.trim().to_string();
                    match import_received_lan_cookies(
                        runtime,
                        &session.peer.name,
                        &target_id,
                        req.cookies,
                    )
                    .await
                    {
                        Ok((cookie_count, origin_count)) => {
                            let resp = V2SourceCookiesPushResponse {
                                ok: true,
                                source_id: target_id,
                                cookie_count,
                                origin_count,
                            };
                            serde_json::to_vec(&resp)
                                .map_err(|_| crate::i18n_err::key("error.lanEncodeFailed"))
                        }
                        Err(e) => Err(e),
                    }
                }
                Err(e) => Err(e),
            }
        }
        "/v2/library/sync" => {
            let parsed = serde_json::from_slice::<LanSyncPayload>(&plaintext)
                .map_err(|_| crate::i18n_err::key("error.lanRequestFormatInvalid"));
            match parsed {
                Ok(incoming) => {
                    let clean_incoming = sanitize_lan_sync_payload(incoming, &runtime.source_store);
                    let local_snap = runtime.local_sync_snapshot();
                    runtime.emit_json(
                        "hg:lan-sync-received",
                        &LanSyncReceivedEvent {
                            from_device_id: session.peer.device_id.clone(),
                            from_name: session.peer.name.clone(),
                            payload: clean_incoming,
                        },
                    );
                    if let Some(ref pid) = session.pair_id {
                        let _ = runtime.peer_store.touch_sync(
                            pid,
                            &session.peer_ip.to_string(),
                            session.peer_port,
                        );
                    }
                    let resp = V2LibrarySyncResponse {
                        ok: true,
                        remote_payload: local_snap,
                    };
                    serde_json::to_vec(&resp)
                        .map_err(|_| crate::i18n_err::key("error.lanEncodeFailed"))
                }
                Err(e) => Err(e),
            }
        }
        "/v2/handoff" => {
            let parsed = serde_json::from_slice::<LanHandoffPayload>(&plaintext)
                .map_err(|_| crate::i18n_err::key("error.lanRequestFormatInvalid"))
                .and_then(|p| validate_handoff_payload(&p));
            match parsed {
                Ok(clean_payload) => {
                    let source_installed = runtime
                        .source_store
                        .get_package(&clean_payload.source_id)
                        .is_some();
                    runtime.emit_json(
                        "hg:lan-handoff",
                        &LanHandoffEvent {
                            from_device_id: session.peer.device_id.clone(),
                            from_name: session.peer.name.clone(),
                            from_kind: session.peer.kind.clone(),
                            payload: clean_payload,
                            source_installed,
                        },
                    );
                    let resp = LanHandoffResult {
                        ok: true,
                        source_installed,
                    };
                    serde_json::to_vec(&resp)
                        .map_err(|_| crate::i18n_err::key("error.lanEncodeFailed"))
                }
                Err(e) => Err(e),
            }
        }
        "/v2/bye" => {
            let reason = serde_json::from_slice::<V2ByeRequest>(&plaintext)
                .ok()
                .and_then(|b| b.reason)
                .or_else(|| Some("peer_closed".into()));
            runtime.remove_session(&session.session_id);
            runtime.emit_json(
                "hg:lan-session-closed",
                &LanSessionClosedEvent {
                    session_id: session.session_id.clone(),
                    reason,
                },
            );
            Ok(br#"{"ok":true}"#.to_vec())
        }
        _ => Err(crate::i18n_err::key("error.lanUnknownEndpoint")),
    };

    match resp_plain {
        Ok(pt) => {
            let resp_scope = format!("RESP|{path}");
            match session.cipher.seal(&session.session_id, &resp_scope, &pt) {
                Ok(frame) => {
                    write_response(stream, "200 OK", "application/octet-stream", &frame).await;
                }
                Err(err) => {
                    write_json(
                        stream,
                        "500 Internal Server Error",
                        &json!({ "ok": false, "error": err }),
                    )
                    .await;
                }
            }
        }
        Err(err) => {
            write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": err })).await;
        }
    }
}
