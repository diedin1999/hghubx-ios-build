//! Standard desktop updater: trust the installed format, official release,
//! and the authenticated version in Tauri's package signature, not IPC data.

mod installed;

use super::{
    download_candidates, encode_hex, github, is_newer, official_release_asset, parse_sha256_digest,
    stable_version, standard_release_version, ApkTransfer, DownloadCandidate, DownloadControl,
};
use installed::Kind;
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::{sync::Mutex, time::{Duration, Instant}};
use tauri_plugin_updater::UpdaterExt;
use url::Url;

const SOURCE: &str = "github.com";
const MANIFEST: &str = "latest.json";
const MAX_MANIFEST_BYTES: u64 = 128 * 1024;
const MAX_PACKAGE_BYTES: u64 = 128 * 1024 * 1024;
const RESERVATION_TTL: Duration = Duration::from_secs(30);
const CANCELED: &str = "desktop_update_canceled";
const PENDING_RESTART: &str = "desktop_update_pending_restart";
static DOWNLOAD: Lazy<DownloadControl> = Lazy::new(DownloadControl::new);
static ATTEMPTS: Mutex<Attempts> = Mutex::new(Attempts {
    next_id: 0,
    active: None,
    pending_restart: false,
});

struct Attempts {
    next_id: u32,
    active: Option<(u32, Phase)>,
    pending_restart: bool,
}

#[derive(Clone, Copy)]
enum Phase {
    Reserved(Instant),
    Running,
    Installing,
}

impl Attempts {
    fn expire_reservation(&mut self) {
        if matches!(self.active, Some((_, Phase::Reserved(deadline))) if Instant::now() >= deadline) {
            self.active = None;
        }
    }
}

struct Attempt(u32);

impl Attempt {
    fn start(id: u32) -> Result<(Self, u64), String> {
        let mut state = ATTEMPTS
            .lock()
            .map_err(|_| crate::i18n_err::key("error.updateStateUnavailable"))?;
        state.expire_reservation();
        if state.pending_restart {
            return Err(PENDING_RESTART.into());
        }
        if !matches!(state.active, Some((reserved, Phase::Reserved(_))) if reserved == id) {
            return Err(CANCELED.into());
        }
        state.active = Some((id, Phase::Running));
        Ok((Self(id), DOWNLOAD.begin()))
    }

    fn handoff(&self, seq: u64) -> Result<(), String> {
        let mut state = ATTEMPTS
            .lock()
            .map_err(|_| crate::i18n_err::key("error.updateStateUnavailable"))?;
        if !matches!(state.active, Some((id, Phase::Running)) if id == self.0)
            || DOWNLOAD.ensure_active(seq).is_err()
        {
            return Err(CANCELED.into());
        }
        state.active = Some((self.0, Phase::Installing));
        Ok(())
    }

    fn installed(&self) {
        if let Ok(mut state) = ATTEMPTS.lock() {
            if matches!(state.active, Some((id, Phase::Installing)) if id == self.0) {
                state.pending_restart = true;
            }
        }
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        if let Ok(mut state) = ATTEMPTS.lock() {
            if state.active.is_some_and(|(id, _)| id == self.0) {
                state.active = None;
            }
        }
    }
}

pub(crate) fn public_key() -> Option<&'static str> {
    option_env!("TAURI_UPDATER_PUBLIC_KEY").map(str::trim).filter(|key| !key.is_empty())
}

async fn installed_kind(app: &tauri::AppHandle) -> Option<Kind> {
    if app.config().identifier != "com.hghubx.app" || public_key().is_none() {
        return None;
    }
    tauri::async_runtime::spawn_blocking(installed::detect).await.ok().flatten()
}

pub(super) async fn capability(app: tauri::AppHandle) -> Option<Value> {
    if ATTEMPTS.lock().ok()?.pending_restart {
        return Some(json!({"pendingRestart": true}));
    }
    let kind = installed_kind(&app).await?;
    Some(json!({"kind": kind.name()}))
}

pub(super) fn reserve(app: &tauri::AppHandle) -> Result<Value, String> {
    if app.config().identifier != "com.hghubx.app" || public_key().is_none() {
        return Err(crate::i18n_err::key("error.updateInstallMethodUnsupported"));
    }
    let mut state = ATTEMPTS
        .lock()
        .map_err(|_| crate::i18n_err::key("error.updateStateUnavailable"))?;
    state.expire_reservation();
    if state.pending_restart {
        return Err(PENDING_RESTART.into());
    }
    if state.active.is_some() {
        return Err(crate::i18n_err::key("error.updateAlreadyInProgress"));
    }
    // IDs are never reused in this process; stale IPC cannot affect a retry.
    let id = state
        .next_id
        .checked_add(1)
        .ok_or_else(|| crate::i18n_err::key("error.updateRestartRequired"))?;
    state.next_id = id;
    state.active = Some((id, Phase::Reserved(Instant::now() + RESERVATION_TTL)));
    Ok(json!({"attemptId": id}))
}

pub(super) fn cancel(attempt_id: u32) -> bool {
    let Ok(mut state) = ATTEMPTS.lock() else { return false };
    state.expire_reservation();
    match state.active {
        Some((id, Phase::Reserved(_))) if id == attempt_id => {
            state.active = None;
            true
        }
        Some((id, Phase::Running)) if id == attempt_id => {
            DOWNLOAD.begin();
            true
        }
        _ => false,
    }
}

struct ReleaseAsset {
    url: Url,
    size: u64,
    sha256: String,
}

fn prioritize_source(candidates: &mut [DownloadCandidate], preferred: Option<&str>) {
    if let Some(source) = preferred {
        if let Some(pos) = candidates.iter().position(|c| c.label() == source) {
            candidates[..=pos].rotate_right(1);
        }
    }
}

impl ReleaseAsset {
    fn read(release: &Value, tag: &str, name: &str, max_bytes: u64) -> Result<Self, String> {
        let asset = official_release_asset(release, tag, name)
            .ok_or_else(|| crate::i18n_err::key("error.updateNoMatchingAsset"))?;
        let url = asset.get("browser_download_url").and_then(Value::as_str)
            .and_then(|raw| Url::parse(raw).ok())
            .ok_or_else(|| crate::i18n_err::key("error.updateInvalidAssetUrl"))?;
        let size = asset.get("size").and_then(Value::as_u64).filter(|size| (1..=max_bytes).contains(size))
            .ok_or_else(|| crate::i18n_err::key("error.updateInvalidAssetSize"))?;
        let sha256 = asset.get("digest").and_then(Value::as_str).and_then(parse_sha256_digest)
            .ok_or_else(|| crate::i18n_err::key("error.updateInvalidDigest"))?;
        Ok(Self { url, size, sha256 })
    }

    async fn bytes_from_candidate(
        &self,
        candidate: &DownloadCandidate,
        request_timeout: Duration,
        progress: Option<&ApkTransfer<'_>>,
    ) -> Result<Vec<u8>, String> {
        if let Some(progress) = progress {
            progress.progress("connecting", 0, Some(self.size), Some(0));
        }
        let mut response = tokio::time::timeout(
            Duration::from_secs(12),
            candidate.send(request_timeout),
        ).await.map_err(|_| crate::i18n_err::key("error.downloadConnectTimeout"))??;
        if !response.status().is_success() {
            return Err(crate::i18n_err::fmt1("error.updateGithubHttp", response.status().as_u16()));
        }
        if response.content_length().is_some_and(|length| length != self.size) {
            return Err(crate::i18n_err::key("error.updateSizeMismatch"));
        }
        let mut bytes = Vec::new();
        let mut hasher = ring::digest::Context::new(&ring::digest::SHA256);
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        loop {
            let chunk = tokio::time::timeout(Duration::from_secs(15), response.chunk()).await
                .map_err(|_| crate::i18n_err::key("error.downloadReadTimeout"))?
                .map_err(|err| crate::net::err_text(&err))?;
            let Some(chunk) = chunk else { break };
            if (bytes.len() as u64).saturating_add(chunk.len() as u64) > self.size {
                return Err(crate::i18n_err::key("error.updateSizeMismatch"));
            }
            hasher.update(&chunk);
            bytes.extend_from_slice(&chunk);
            if let Some(progress) = progress.filter(|_| last_emit.elapsed() >= Duration::from_millis(120)) {
                last_emit = Instant::now();
                let downloaded = bytes.len() as u64;
                progress.progress("downloading", downloaded, Some(self.size), Some((downloaded * 100 / self.size).min(99) as u8));
            }
        }
        if bytes.len() as u64 != self.size || encode_hex(hasher.finish().as_ref()) != self.sha256 {
            return Err(crate::i18n_err::key("error.updateIntegrityVerifyFailed"));
        }
        Ok(bytes)
    }

    async fn bytes(
        &self,
        seq: u64,
        preferred_source: Option<&str>,
        on_progress: Option<&tauri::ipc::Channel<Value>>,
    ) -> Result<(Vec<u8>, String), String> {
        let mut candidates = download_candidates(&self.url);
        prioritize_source(&mut candidates, preferred_source);
        let total_attempts = candidates.len();
        let request_timeout = if on_progress.is_some() {
            Duration::from_secs(240)
        } else {
            Duration::from_secs(20)
        };
        let mut failures = Vec::with_capacity(total_attempts);
        for (idx, candidate) in candidates.iter().enumerate() {
            if DOWNLOAD.ensure_active(seq).is_err() {
                return Err(CANCELED.into());
            }
            let source_label = candidate.label();
            let transfer = on_progress.map(|channel| ApkTransfer {
                control: &DOWNLOAD,
                seq,
                source: source_label,
                attempt: idx + 1,
                total_attempts,
                expected_size: Some(self.size),
                expected_sha256: Some(&self.sha256),
                on_progress: channel,
            });
            match self
                .bytes_from_candidate(candidate, request_timeout, transfer.as_ref())
                .await
            {
                Ok(bytes) => return Ok((bytes, source_label.to_string())),
                Err(err) => {
                    if DOWNLOAD.ensure_active(seq).is_err() {
                        return Err(CANCELED.into());
                    }
                    failures.push(crate::i18n_err::fmt2(
                        "error.remoteSourceAttempt",
                        source_label,
                        &err,
                    ));
                }
            }
        }
        Err(crate::i18n_err::fmt1(
            "error.updateDownloadFailed",
            crate::i18n_err::join(&failures),
        ))
    }
}

async fn prepare(
    app: &tauri::AppHandle,
    kind: Kind,
    expected_tag: &str,
    seq: u64,
    on_progress: &tauri::ipc::Channel<Value>,
) -> Result<(tauri_plugin_updater::Update, Vec<u8>, String), String> {
    let response = tokio::time::timeout(Duration::from_secs(12), github::latest())
        .await.map_err(|_| crate::i18n_err::key("error.downloadConnectTimeout"))??;
    let release: Value = if super::is_github_rate_limited(response.status()) {
        tokio::time::timeout(
            Duration::from_secs(20),
            super::fallback::fetch_standard_release_for_download(|version| {
                vec![MANIFEST.to_string(), kind.filename(version)]
            }),
        )
        .await
        .map_err(|_| crate::i18n_err::key("error.downloadConnectTimeout"))??
        .ok_or_else(|| crate::i18n_err::key("error.updateStableOnly"))?
    } else if !response.status().is_success() {
        return Err(crate::i18n_err::fmt1("error.updateGithubHttp", response.status().as_u16()));
    } else {
        response.json().await.map_err(|err| crate::net::err_text(&err))?
    };
    let version = standard_release_version(&release).filter(|v| stable_version(v))
        .ok_or_else(|| crate::i18n_err::key("error.updateStableOnly"))?;
    let tag = format!("v{version}");
    if tag != expected_tag {
        return Err(crate::i18n_err::key("error.updateStaleRelease"));
    }
    if !is_newer(version, env!("CARGO_PKG_VERSION")) {
        return Err(crate::i18n_err::key("error.updateAlreadyLatest"));
    }

    let manifest = ReleaseAsset::read(&release, &tag, MANIFEST, MAX_MANIFEST_BYTES)?;
    let package = ReleaseAsset::read(&release, &tag, &kind.filename(version), MAX_PACKAGE_BYTES)?;
    let (manifest_bytes, manifest_source) = manifest.bytes(seq, None, None).await?;
    let metadata: Value = serde_json::from_slice(&manifest_bytes)
        .map_err(|_| crate::i18n_err::key("error.updateDesktopManifestInvalid"))?;
    if metadata["version"].as_str() != Some(version) && metadata["version"].as_str() != Some(tag.as_str()) {
        return Err(crate::i18n_err::key("error.updateDesktopManifestMismatch"));
    }
    let platform = &metadata["platforms"][kind.platform()];
    if platform["url"].as_str() != Some(package.url.as_str())
        || !platform["signature"].as_str().is_some_and(|sig| !sig.is_empty() && sig.len() <= 4096)
    {
        return Err(crate::i18n_err::key("error.updateDesktopManifestMismatch"));
    }
    let updater = app.updater_builder().target(kind.platform()).endpoints(vec![manifest.url])
        .and_then(|builder| builder.build())
        .map_err(|_| crate::i18n_err::key("error.updateDesktopPrepareFailed"))?;
    // No updater-plugin network request. restore_update requires the version
    // in the authenticated signature comment, independent of remote JSON.
    let update = updater.restore_update(metadata)
        .map_err(|_| crate::i18n_err::key("error.updateDesktopManifestInvalid"))?
        .ok_or_else(|| crate::i18n_err::key("error.updateAlreadyLatest"))?;
    if update.version != version || update.download_url != package.url {
        return Err(crate::i18n_err::key("error.updateDesktopManifestMismatch"));
    }
    let (bytes, package_source) = package.bytes(seq, Some(&manifest_source), Some(on_progress)).await?;
    let verify_progress = ApkTransfer {
        control: &DOWNLOAD,
        seq,
        source: &package_source,
        attempt: 1,
        total_attempts: 1,
        expected_size: Some(package.size),
        expected_sha256: Some(&package.sha256),
        on_progress,
    };
    verify_progress.progress("verifying", package.size, Some(package.size), Some(100));
    update.verify(&bytes).map_err(|_| crate::i18n_err::key("error.updateDesktopSignatureFailed"))?;
    Ok((update, bytes, package_source))
}

pub(super) async fn install(
    app: tauri::AppHandle,
    expected_tag: String,
    attempt_id: u32,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    let (attempt, seq) = Attempt::start(attempt_id)?;
    if !expected_tag.strip_prefix('v').is_some_and(stable_version) {
        return Err(crate::i18n_err::key("error.updateStableOnly"));
    }
    let initial_progress = ApkTransfer {
        control: &DOWNLOAD, seq, source: SOURCE, attempt: 1, total_attempts: 1,
        expected_size: None, expected_sha256: None, on_progress: &on_progress,
    };
    initial_progress.progress("connecting", 0, None, Some(0));
    let (kind, update, bytes, source) = tokio::select! {
        biased;
        _ = DOWNLOAD.cancelled(seq) => return Err(CANCELED.into()),
        result = async {
            let kind = installed_kind(&app).await
                .ok_or_else(|| crate::i18n_err::key("error.updateInstallMethodUnsupported"))?;
            let (update, bytes, source) = tokio::time::timeout(
                Duration::from_secs(260), prepare(&app, kind, &expected_tag, seq, &on_progress),
            ).await.map_err(|_| crate::i18n_err::key("error.updateDownloadTimeout"))??;
            // Recheck provenance immediately before handoff, e.g. after local removal.
            if installed_kind(&app).await != Some(kind) {
                return Err(crate::i18n_err::key("error.updateInstallChanged"));
            }
            Ok::<_, String>((kind, update, bytes, source))
        } => result?,
    };
    attempt.handoff(seq)?;
    let size = bytes.len() as u64;
    let handoff_progress = ApkTransfer {
        control: &DOWNLOAD, seq, source: &source, attempt: 1, total_attempts: 1,
        expected_size: Some(size), expected_sha256: None, on_progress: &on_progress,
    };
    handoff_progress.progress("installing", size, Some(size), Some(100));
    let restart_required = kind.name() != "nsis";
    tauri::async_runtime::spawn_blocking(move || {
        // The native installer keeps ownership of the slot if IPC disconnects.
        installed::install(kind, update, bytes)?;
        if restart_required {
            attempt.installed();
        }
        Ok::<_, String>(())
    }).await.map_err(|_| crate::i18n_err::key("error.updateSystemInstallIncomplete"))??;
    handoff_progress.progress("ready", size, Some(size), Some(100));
    Ok(json!({"ok": true, "restartRequired": restart_required}))
}
