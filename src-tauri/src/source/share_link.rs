//! Anonymous short-link uploader and part fetcher backed exclusively by `shz.al`.
//!
//! - Uploads use multipart `POST https://shz.al/` with explicit 24h TTL (`e=1d`).
//! - Multi-chunk shares upload with bounded 2-way concurrency, then upload
//!   a compressed `bundleVersion: 2` index manifest (`hghubx-bundle://`) referencing
//!   only validated `https://shz.al/<slug>` links.
//! - Every HTTP call goes through `host_http_request*` with strict origin pinning,
//!   bounded timeout/size, and strict HTTPS + `shz.al` host + single-segment path checks.
//! - Never logs payload contents or `manageUrl` deletion passwords.

use super::manifest::{
    encode_share_bundle_index, MAX_IMPORT_PAYLOAD_BYTES, MAX_SHARE_LINK_PAYLOAD_BYTES,
};
use super::runtime::{host_http_request, host_http_request_with_body_limit};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceTransferProgressEvent {
    kind: &'static str,
    phase: &'static str,
    current: usize,
    total: usize,
    percent: Option<u8>,
}

pub(crate) fn emit_transfer_progress(
    app: &tauri::AppHandle,
    kind: &'static str,
    phase: &'static str,
    current: usize,
    total: usize,
    percent: Option<u8>,
) {
    let _ = app.emit(
        "hg:source-transfer-progress",
        SourceTransferProgressEvent {
            kind,
            phase,
            current,
            total,
            percent: percent.map(|p| p.min(100)),
        },
    );
}

const SHARE_LINK_HOST: &str = "shz.al";
const SHARE_LINK_ORIGIN: &str = "https://shz.al";
const SHARE_LINK_ENDPOINT: &str = "https://shz.al/";
const SHARE_LINK_UPLOAD_TIMEOUT_SECS: u64 = 45;
const SHARE_LINK_FETCH_TIMEOUT_SECS: u64 = 30;
const SHARE_LINK_UPLOAD_CONCURRENCY: usize = 2;
const SHARE_LINK_INDEX_DELAY_MS: u64 = 150;
const MAX_SHARE_RESPONSE_BYTES: usize = 16 * 1024;
const MULTIPART_BOUNDARY_BASE: &str = "----HGhubX.Share.Boundary.v1";

enum UploadFailure {
    TooLarge,
    RateLimited(u64),
    Http(u16),
    InvalidResponse,
    Transport(String),
}

fn safe_slug_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn validate_shz_al_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    let valid_host = parsed
        .host_str()
        .is_some_and(|h| h.eq_ignore_ascii_case(SHARE_LINK_HOST));
    if parsed.scheme() != "https"
        || !valid_host
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let path = parsed.path().trim_matches('/');
    if !safe_slug_segment(path) {
        return None;
    }
    Some(format!("{SHARE_LINK_ORIGIN}/{path}"))
}

pub(crate) fn validate_share_part_url(raw: &str) -> Result<String, String> {
    validate_shz_al_url(raw).ok_or_else(|| crate::i18n_err::key("error.sourceSharePartUrlInvalid"))
}

fn parse_shz_al_response(text: &str) -> Result<String, UploadFailure> {
    let json: Value = serde_json::from_str(text).map_err(|_| UploadFailure::InvalidResponse)?;
    let raw_url = json
        .get("url")
        .and_then(Value::as_str)
        .ok_or(UploadFailure::InvalidResponse)?;
    validate_shz_al_url(raw_url).ok_or(UploadFailure::InvalidResponse)
}

fn parse_retry_after_secs(resp: &Value) -> u64 {
    resp.get("headers")
        .and_then(|h| h.get("retry-after"))
        .and_then(Value::as_str)
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|s| s.clamp(1, 5))
        .unwrap_or(2)
}

fn build_shz_multipart(payload: &str) -> (String, String) {
    let mut boundary = MULTIPART_BOUNDARY_BASE.to_string();
    while payload.contains(&boundary) {
        boundary.push_str(".x");
    }
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"c\"\r\n\r\n{payload}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"e\"\r\n\r\n1d\r\n--{boundary}--\r\n"
    );
    let content_type = format!("multipart/form-data; boundary={boundary}");
    (content_type, body)
}

async fn upload_once(payload: &str) -> Result<String, UploadFailure> {
    let (content_type, body) = build_shz_multipart(payload);
    let mut headers = HashMap::with_capacity(2);
    headers.insert("Content-Type".to_string(), content_type);
    headers.insert("Accept".to_string(), "application/json".to_string());

    let allowed = [SHARE_LINK_ORIGIN.to_string()];
    let resp = host_http_request_with_body_limit(
        "POST",
        SHARE_LINK_ENDPOINT,
        &headers,
        Some(body.as_bytes()),
        Some(&allowed),
        MAX_SHARE_LINK_PAYLOAD_BYTES + 4096,
        MAX_SHARE_RESPONSE_BYTES,
        SHARE_LINK_UPLOAD_TIMEOUT_SECS,
    )
    .await
    .map_err(UploadFailure::Transport)?;

    let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0) as u16;
    if status == 206 || status == 413 {
        return Err(UploadFailure::TooLarge);
    }
    if status == 429 {
        return Err(UploadFailure::RateLimited(parse_retry_after_secs(&resp)));
    }
    if status != 200 && status != 201 {
        return Err(UploadFailure::Http(status));
    }
    let text = resp.get("text").and_then(Value::as_str).unwrap_or("");
    parse_shz_al_response(text)
}

fn failure_to_user_error(failure: UploadFailure) -> String {
    match failure {
        UploadFailure::TooLarge => crate::i18n_err::key("error.sourceSharePayloadTooLarge"),
        UploadFailure::RateLimited(_) => crate::i18n_err::key("error.sourceShareRateLimited"),
        UploadFailure::Http(status) => crate::i18n_err::fmt1("error.sourceShareUploadHttp", status),
        UploadFailure::InvalidResponse => crate::i18n_err::key("error.sourceShareInvalidResponse"),
        UploadFailure::Transport(err) => err,
    }
}

pub(crate) async fn upload_share_link(payload: &str) -> Result<String, String> {
    match upload_once(payload).await {
        Ok(url) => Ok(url),
        Err(UploadFailure::RateLimited(wait_secs)) => {
            tokio::time::sleep(Duration::from_secs(wait_secs)).await;
            upload_once(payload).await.map_err(failure_to_user_error)
        }
        Err(failure) => Err(failure_to_user_error(failure)),
    }
}

/// Upload one or more pre-packed share chunks to `shz.al`.
///
/// - A single chunk uploads directly in 1 request (backward compatible with v1 bundles).
/// - Multiple chunks upload with bounded 2-way concurrency (polite to `shz.al` while halving
///   wall-clock time), then wrap into one compressed `bundleVersion: 2` index manifest link.
pub(crate) async fn upload_share_chunks(
    app: &tauri::AppHandle,
    chunks: Vec<String>,
    total_sources: usize,
) -> Result<String, String> {
    if chunks.is_empty() {
        return Err(crate::i18n_err::key("error.sourceShareBundleEmpty"));
    }
    if chunks.len() == 1 {
        emit_transfer_progress(app, "export", "uploading", 1, 1, None);
        let url = upload_share_link(&chunks[0]).await?;
        emit_transfer_progress(app, "export", "uploading", 1, 1, Some(100));
        return Ok(url);
    }
    let total_parts = chunks.len();
    let total_steps = total_parts + 1;
    emit_transfer_progress(app, "export", "uploading", 0, total_parts, Some(25));

    let sem = Arc::new(Semaphore::new(SHARE_LINK_UPLOAD_CONCURRENCY));
    let mut join_set = JoinSet::new();
    for (idx, chunk) in chunks.into_iter().enumerate() {
        let permit_sem = Arc::clone(&sem);
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let url = upload_share_link(&chunk).await?;
            Ok::<(usize, String), String>((idx, url))
        });
    }

    let mut uploaded: Vec<(usize, String)> = Vec::with_capacity(total_parts);
    let mut done_parts = 0usize;
    while let Some(res) = join_set.join_next().await {
        match res {
            Ok(Ok(pair)) => {
                uploaded.push(pair);
                done_parts += 1;
                let pct = 25 + ((done_parts * 70) / total_steps) as u8;
                emit_transfer_progress(
                    app,
                    "export",
                    "uploading",
                    done_parts,
                    total_parts,
                    Some(pct),
                );
            }
            Ok(Err(err)) => {
                join_set.abort_all();
                return Err(err);
            }
            Err(_) => {
                join_set.abort_all();
                return Err(crate::i18n_err::key("error.sourceShareInvalidResponse"));
            }
        }
    }
    uploaded.sort_by_key(|(idx, _)| *idx);
    let part_urls: Vec<String> = uploaded.into_iter().map(|(_, u)| u).collect();

    let index_payload = encode_share_bundle_index(&part_urls, total_sources)?;
    emit_transfer_progress(
        app,
        "export",
        "uploadingIndex",
        total_parts,
        total_parts,
        Some(95),
    );
    tokio::time::sleep(Duration::from_millis(SHARE_LINK_INDEX_DELAY_MS)).await;
    let final_url = upload_share_link(&index_payload).await?;
    emit_transfer_progress(
        app,
        "export",
        "uploadingIndex",
        total_parts,
        total_parts,
        Some(100),
    );
    Ok(final_url)
}

/// Fetch one leaf chunk referenced by a `bundleVersion: 2` share index.
pub(crate) async fn fetch_share_part(
    url: &str,
    part_index: usize,
    total_parts: usize,
) -> Result<String, String> {
    let safe_url = validate_share_part_url(url)?;
    let allowed = [SHARE_LINK_ORIGIN.to_string()];
    let resp = host_http_request(
        "GET",
        &safe_url,
        &HashMap::new(),
        None,
        Some(&allowed),
        MAX_IMPORT_PAYLOAD_BYTES,
        SHARE_LINK_FETCH_TIMEOUT_SECS,
    )
    .await?;
    let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0);
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt3(
            "error.sourceSharePartHttp",
            part_index,
            total_parts,
            status,
        ));
    }
    let text = resp.get("text").and_then(Value::as_str).unwrap_or("");
    let ct = resp
        .get("headers")
        .and_then(|h| h.get("content-type"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let head = text.trim_start().as_bytes();
    let looks_html = ct.starts_with("text/html")
        || head
            .get(..14)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"<!doctype html"))
        || head
            .get(..5)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"<html"));
    if looks_html {
        return Err("SOURCE_IMPORT_HTML_PAGE".into());
    }
    Ok(text.to_string())
}
