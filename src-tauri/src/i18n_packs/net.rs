//! Network transport for official i18n packs:
//! - Hardcoded `zxsos/HGhubX` Release `i18n-packs` origin (never accepts arbitrary URLs).
//! - Dual-track security:
//!   * When `TRUSTED_KEYS` is populated, `registry.v2.json` + `registry.v2.json.sig` may use mirrors
//!     and MUST pass Ed25519 signature verification + monotonic revision check.
//!   * While `TRUSTED_KEYS` is empty (bootstrap mode), `registry.v2.json` is fetched strictly via
//!     direct GitHub with `release-assets/objects.githubusercontent.com` redirect whitelist;
//!     mirrors are only used for pack JSON files locked by `fileSha256`.

use super::{
    schema, store, verify, DownloadProgressEvent, InstalledPackSummary, RegistryPackEntry,
    RegistrySnapshot, MAX_PACK_BYTES, MAX_REGISTRY_BYTES, MAX_SIG_BYTES, REGISTRY_ASSET_NAME,
    REGISTRY_SIG_ASSET_NAME, RELEASE_TAG, REPO,
};
use serde_json::json;
use std::path::Path;
use std::time::{Duration, Instant};
use tauri::Emitter;
use url::Url;

const MIRROR_PREFIXES: &[&str] = &["https://gh-proxy.com/", "https://ghfast.top/"];
const REGISTRY_CACHE_TTL_SECS: u64 = 300;
const REGISTRY_TIMEOUT: Duration = Duration::from_secs(15);
const PACK_TIMEOUT: Duration = Duration::from_secs(30);

fn canonical_asset_url(filename: &str) -> Result<Url, String> {
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
    {
        return Err(crate::i18n_err::key("error.i18nInvalidAssetUrl"));
    }
    Url::parse(&format!(
        "https://github.com/{REPO}/releases/download/{RELEASE_TAG}/{filename}"
    ))
    .map_err(|_| crate::i18n_err::key("error.i18nInvalidAssetUrl"))
}

async fn get_direct_once(
    target: &Url,
    timeout: Duration,
    public_dns: bool,
) -> Result<reqwest::Response, String> {
    let (pinned, client) = crate::net::client_for_dns(target.as_str(), public_dns).await?;
    client
        .get(pinned)
        .timeout(timeout)
        .header("Accept", "application/octet-stream, application/json")
        .send()
        .await
        .map_err(|err| crate::net::err_text(&err))
}

async fn get_direct_with_doh(target: &Url, timeout: Duration) -> Result<reqwest::Response, String> {
    match get_direct_once(target, timeout, false).await {
        Err(error)
            if !crate::net::proxy_active(target) && crate::media_dns::eligible(target, &error) =>
        {
            get_direct_once(target, timeout, true).await
        }
        result => result,
    }
}

/// Direct GitHub Release download with strict redirect host whitelist.
async fn get_direct_github(url: &Url, timeout: Duration) -> Result<reqwest::Response, String> {
    const MAX_REDIRECTS: usize = 5;
    let mut target = url.clone();
    for hop in 0..=MAX_REDIRECTS {
        let response = get_direct_with_doh(&target, timeout).await?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(response);
        }
        if hop == MAX_REDIRECTS {
            return Err(crate::i18n_err::key("error.downloadRedirectLimit"));
        }
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| crate::i18n_err::key("error.downloadRedirectMissingLocation"))?;
        let next = crate::network_policy::redirect_target(&target, location)?;
        if next.scheme() != "https"
            || next.port().is_some()
            || next.fragment().is_some()
            || !matches!(
                next.host_str(),
                Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
            )
        {
            return Err(crate::i18n_err::key("error.downloadOfficialRedirectOnly"));
        }
        target = next;
    }
    Err(crate::i18n_err::key("error.downloadRedirectLimit"))
}

async fn get_mirror_with_doh(url: &str, timeout: Duration) -> Result<reqwest::Response, String> {
    match crate::net::get_with_dns(url, timeout, Some("application/octet-stream"), None, false).await
    {
        Ok(resp) => Ok(resp),
        Err(first_err) => {
            let can_fallback = Url::parse(url).ok().is_some_and(|target| {
                !crate::net::proxy_active(&target) && crate::media_dns::eligible(&target, &first_err)
            });
            if can_fallback {
                crate::net::get_with_dns(url, timeout, Some("application/octet-stream"), None, true)
                    .await
            } else {
                Err(first_err)
            }
        }
    }
}

enum TransportCandidate {
    Direct(Url),
    Mirror { label: String, url: String },
}

impl TransportCandidate {
    fn label(&self) -> &str {
        match self {
            Self::Direct(_) => "github.com",
            Self::Mirror { label, .. } => label.as_str(),
        }
    }

    async fn send(&self, timeout: Duration) -> Result<reqwest::Response, String> {
        match self {
            Self::Direct(url) => get_direct_github(url, timeout).await,
            Self::Mirror { url, .. } => get_mirror_with_doh(url, timeout).await,
        }
    }
}

fn mirror_and_direct_candidates_with_proxy(
    canonical: &Url,
    use_direct_first: bool,
) -> Vec<TransportCandidate> {
    let mirrors: Vec<TransportCandidate> = MIRROR_PREFIXES
        .iter()
        .filter_map(|prefix| {
            let host = Url::parse(prefix).ok()?.host_str()?.to_string();
            Some(TransportCandidate::Mirror {
                label: host,
                url: format!("{prefix}{}", canonical.as_str()),
            })
        })
        .collect();
    let mut out = Vec::with_capacity(mirrors.len() + 1);
    if use_direct_first {
        out.push(TransportCandidate::Direct(canonical.clone()));
        out.extend(mirrors);
    } else {
        out.extend(mirrors);
        out.push(TransportCandidate::Direct(canonical.clone()));
    }
    out
}

fn mirror_and_direct_candidates(canonical: &Url) -> Vec<TransportCandidate> {
    mirror_and_direct_candidates_with_proxy(canonical, crate::net::proxy_active(canonical))
}

async fn read_bounded<F>(
    mut resp: reqwest::Response,
    max_bytes: usize,
    expected_total: Option<u64>,
    mut on_chunk: F,
) -> Result<(Vec<u8>, u16), String>
where
    F: FnMut(u64, Option<u64>),
{
    let status = resp.status().as_u16();
    if status == 404 {
        return Ok((Vec::new(), 404));
    }
    if !resp.status().is_success() {
        return Err(format!("HTTP {status}"));
    }
    let content_len = resp.content_length().filter(|&n| n > 0);
    if content_len.is_some_and(|n| n > max_bytes as u64) {
        return Err(crate::i18n_err::key("error.i18nResponseTooLarge"));
    }
    let total = expected_total.filter(|&n| n > 0).or(content_len);
    if total.is_some_and(|n| n > max_bytes as u64) {
        return Err(crate::i18n_err::key("error.i18nResponseTooLarge"));
    }
    let initial_cap = total
        .map(|n| usize::try_from(n).unwrap_or(max_bytes).min(max_bytes))
        .unwrap_or(16 * 1024);
    let mut buf = Vec::with_capacity(initial_cap);
    let mut last_emit: Option<Instant> = None;

    loop {
        let next = tokio::time::timeout(Duration::from_secs(15), resp.chunk())
            .await
            .map_err(|_| crate::i18n_err::key("error.downloadReadTimeout"))?
            .map_err(|e| crate::net::err_text(&e))?;
        let Some(chunk) = next else {
            break;
        };
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(crate::i18n_err::key("error.i18nResponseTooLarge"));
        }
        buf.extend_from_slice(&chunk);
        if last_emit.is_none_or(|t| t.elapsed() >= Duration::from_millis(80)) {
            last_emit = Some(Instant::now());
            on_chunk(buf.len() as u64, total);
        }
    }
    on_chunk(buf.len() as u64, total.or(Some(buf.len() as u64)));
    Ok((buf, status))
}

async fn fetch_registry_bytes_signed() -> Result<(Vec<u8>, String), String> {
    let reg_url = canonical_asset_url(REGISTRY_ASSET_NAME)?;
    let sig_url = canonical_asset_url(REGISTRY_SIG_ASSET_NAME)?;
    let direct_first = crate::net::proxy_active(&reg_url);
    let reg_candidates = mirror_and_direct_candidates_with_proxy(&reg_url, direct_first);
    let sig_candidates = mirror_and_direct_candidates_with_proxy(&sig_url, direct_first);

    let mut errors = Vec::new();
    for (reg_cand, sig_cand) in reg_candidates.iter().zip(sig_candidates.iter()) {
        let label = reg_cand.label().to_string();
        let attempt: Result<Vec<u8>, String> = async {
            let reg_resp = reg_cand.send(REGISTRY_TIMEOUT).await?;
            let (reg_bytes, reg_status) =
                read_bounded(reg_resp, MAX_REGISTRY_BYTES, None, |_, _| {}).await?;
            if reg_status == 404 {
                return Err(crate::i18n_err::key("error.i18nRegistryNotPublished"));
            }
            let sig_resp = sig_cand.send(REGISTRY_TIMEOUT).await?;
            let (sig_bytes, sig_status) =
                read_bounded(sig_resp, MAX_SIG_BYTES, None, |_, _| {}).await?;
            if sig_status == 404 {
                return Err(crate::i18n_err::key("error.i18nRegistrySigMissing"));
            }
            verify::verify_registry_signature(&reg_bytes, &sig_bytes)?;
            Ok(reg_bytes)
        }
        .await;
        match attempt {
            Ok(reg_bytes) => return Ok((reg_bytes, label)),
            Err(err) => errors.push(crate::i18n_err::fmt2(
                "error.remoteSourceAttempt",
                &label,
                &err,
            )),
        }
    }
    Err(crate::i18n_err::fmt1(
        "error.i18nRegistryFetchFailed",
        crate::i18n_err::join(&errors),
    ))
}

async fn fetch_registry_bytes_direct() -> Result<Vec<u8>, String> {
    let reg_url = canonical_asset_url(REGISTRY_ASSET_NAME)?;
    let resp = get_direct_github(&reg_url, REGISTRY_TIMEOUT).await?;
    let (bytes, status) = read_bounded(resp, MAX_REGISTRY_BYTES, None, |_, _| {}).await?;
    if status == 404 {
        return Err(crate::i18n_err::key("error.i18nRegistryNotPublished"));
    }
    Ok(bytes)
}

fn snapshot_from_cached(cached: store::CachedRegistry, stale: bool) -> RegistrySnapshot {
    RegistrySnapshot {
        revision: cached.document.revision,
        generated_at: cached.document.generated_at,
        source_key_count: cached.document.source_key_count,
        packs: cached.document.packs,
        stale,
        verified_signature: cached.verified_signature,
        fetched_at: cached.fetched_at,
    }
}

pub(crate) async fn fetch_registry(
    root: &Path,
    force_refresh: bool,
) -> Result<RegistrySnapshot, String> {
    let require_sig = verify::has_trusted_keys();
    let root_for_load = root.to_path_buf();
    let cached = tokio::task::spawn_blocking(move || store::load_cached_registry(&root_for_load))
        .await
        .ok()
        .flatten();
    let now = store::unix_secs();

    if !force_refresh {
        if let Some(ref c) = cached {
            let trust_ok = !require_sig || c.verified_signature;
            if trust_ok && now.saturating_sub(c.fetched_at) < REGISTRY_CACHE_TTL_SECS {
                return Ok(snapshot_from_cached(c.clone(), false));
            }
        }
    }

    let prev_revision = cached
        .as_ref()
        .filter(|c| !require_sig || c.verified_signature)
        .map(|c| c.document.revision);
    let net_result: Result<(Vec<u8>, bool, String), String> = if require_sig {
        fetch_registry_bytes_signed()
            .await
            .map(|(reg, src)| (reg, true, src))
    } else {
        fetch_registry_bytes_direct()
            .await
            .map(|reg| (reg, false, "github.com".to_string()))
    };

    match net_result {
        Ok((reg_bytes, verified_signature, source)) => {
            let doc = schema::validate_registry_bytes(&reg_bytes)?;
            verify::check_revision_monotonic(prev_revision, doc.revision)?;
            let root_for_save = root.to_path_buf();
            let doc_for_save = doc.clone();
            let fetched_at = tokio::task::spawn_blocking(move || {
                store::save_cached_registry(&root_for_save, &doc_for_save, verified_signature)
            })
            .await
            .map_err(|_| crate::i18n_err::key("error.i18nStoreSaveFailed"))??;
            if crate::playback_log::enabled() {
                crate::playback_log::record(
                    "i18n.registry_fetched",
                    json!({
                        "source": source,
                        "revision": doc.revision,
                        "packs": doc.packs.len(),
                        "verified_signature": verified_signature,
                    }),
                );
            }
            Ok(RegistrySnapshot {
                revision: doc.revision,
                generated_at: doc.generated_at,
                source_key_count: doc.source_key_count,
                packs: doc.packs,
                stale: false,
                verified_signature,
                fetched_at,
            })
        }
        Err(err) => {
            if let Some(c) = cached {
                if !require_sig || c.verified_signature {
                    return Ok(snapshot_from_cached(c, true));
                }
            }
            Err(err)
        }
    }
}

fn emit_progress(
    app: &tauri::AppHandle,
    locale: &str,
    phase: &str,
    downloaded: u64,
    total: Option<u64>,
    percent: Option<u8>,
) {
    let _ = app.emit(
        "i18n:download-progress",
        DownloadProgressEvent {
            locale: locale.to_string(),
            phase: phase.to_string(),
            downloaded,
            total,
            percent,
        },
    );
}

enum PackFetchOutcome {
    Bytes { bytes: Vec<u8>, source: String },
    NotFound,
}

async fn download_pack_bytes(
    app: &tauri::AppHandle,
    entry: &RegistryPackEntry,
) -> Result<PackFetchOutcome, String> {
    let sha = schema::validate_sha256_hex(&entry.file_sha256)?;
    schema::validate_asset_name(&entry.asset, &entry.locale, &sha)?;
    let canonical = canonical_asset_url(&entry.asset)?;
    let candidates = mirror_and_direct_candidates(&canonical);
    let mut errors = Vec::new();
    let mut saw_any_404 = false;

    for cand in &candidates {
        let label = cand.label().to_string();
        let attempt: Result<PackFetchOutcome, String> = async {
            let resp = cand.send(PACK_TIMEOUT).await?;
            let (bytes, status) = read_bounded(
                resp,
                MAX_PACK_BYTES,
                Some(entry.size_bytes),
                |downloaded, total| {
                    let pct = total
                        .filter(|&t| t > 0)
                        .map(|t| ((downloaded.saturating_mul(100)) / t).min(99) as u8);
                    emit_progress(app, &entry.locale, "downloading", downloaded, total, pct);
                },
            )
            .await?;
            if status == 404 {
                return Ok(PackFetchOutcome::NotFound);
            }
            emit_progress(
                app,
                &entry.locale,
                "verifying",
                bytes.len() as u64,
                Some(bytes.len() as u64),
                Some(99),
            );
            schema::validate_pack_bytes(&bytes, &entry.locale, Some(&sha))?;
            Ok(PackFetchOutcome::Bytes {
                bytes,
                source: label.clone(),
            })
        }
        .await;

        match attempt {
            Ok(PackFetchOutcome::Bytes { bytes, source }) => {
                return Ok(PackFetchOutcome::Bytes { bytes, source });
            }
            Ok(PackFetchOutcome::NotFound) => {
                saw_any_404 = true;
                errors.push(crate::i18n_err::fmt2(
                    "error.remoteSourceAttempt",
                    &label,
                    "HTTP 404",
                ));
            }
            Err(err) => {
                errors.push(crate::i18n_err::fmt2(
                    "error.remoteSourceAttempt",
                    &label,
                    &err,
                ));
            }
        }
    }

    if saw_any_404 {
        return Ok(PackFetchOutcome::NotFound);
    }
    Err(crate::i18n_err::fmt1(
        "error.i18nPackDownloadFailed",
        crate::i18n_err::join(&errors),
    ))
}

async fn resolve_registry_entry(
    root: &Path,
    locale: &str,
    force_refresh: bool,
) -> Result<RegistryPackEntry, String> {
    let snap = fetch_registry(root, force_refresh).await?;
    if let Some(found) = snap.packs.into_iter().find(|p| p.locale == locale) {
        return Ok(found);
    }
    if !force_refresh {
        let fresh = fetch_registry(root, true).await?;
        if let Some(found) = fresh.packs.into_iter().find(|p| p.locale == locale) {
            return Ok(found);
        }
    }
    Err(crate::i18n_err::key("error.i18nPackNotInRegistry"))
}

pub(crate) async fn download_and_install_pack(
    app: &tauri::AppHandle,
    root: &Path,
    raw_locale: &str,
) -> Result<InstalledPackSummary, String> {
    let locale = schema::validate_locale(raw_locale)?;
    emit_progress(app, &locale, "connecting", 0, None, Some(0));

    let result: Result<InstalledPackSummary, String> = async {
        let mut entry = resolve_registry_entry(root, &locale, false).await?;
        let (bytes, source) = match download_pack_bytes(app, &entry).await? {
            PackFetchOutcome::Bytes { bytes, source } => (bytes, source),
            PackFetchOutcome::NotFound => {
                // Asset may have rotated after TTL; force-refresh registry once and retry.
                let refreshed = resolve_registry_entry(root, &locale, true).await?;
                if refreshed.asset == entry.asset && refreshed.file_sha256 == entry.file_sha256 {
                    return Err(crate::i18n_err::key("error.i18nPackUnavailableRetry"));
                }
                entry = refreshed;
                match download_pack_bytes(app, &entry).await? {
                    PackFetchOutcome::Bytes { bytes, source } => (bytes, source),
                    PackFetchOutcome::NotFound => {
                        return Err(crate::i18n_err::key("error.i18nPackUnavailableRetry"));
                    }
                }
            }
        };
        let size = bytes.len() as u64;
        emit_progress(app, &locale, "saving", size, Some(size), Some(99));
        let root_buf = root.to_path_buf();
        let locale_owned = locale.clone();
        let entry_owned = entry.clone();
        let summary = tokio::task::spawn_blocking(move || {
            store::save_pack(&root_buf, &locale_owned, &bytes, &entry_owned)
        })
        .await
        .map_err(|_| crate::i18n_err::key("error.i18nStoreSaveFailed"))??;

        emit_progress(app, &locale, "ready", size, Some(size), Some(100));
        if crate::playback_log::enabled() {
            crate::playback_log::record(
                "i18n.pack_downloaded",
                json!({
                    "locale": summary.locale,
                    "version": summary.pack_version,
                    "size_bytes": summary.size_bytes,
                    "source": source,
                }),
            );
        }
        Ok(summary)
    }
    .await;

    if result.is_err() {
        emit_progress(app, &locale, "error", 0, None, None);
    }
    result
}
