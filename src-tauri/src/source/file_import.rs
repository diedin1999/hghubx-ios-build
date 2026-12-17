//! Cross-platform FIFO queue and validator for external `.json` / `.hgsrc` source files
//! delivered by the OS file manager, Finder, Explorer, drag-and-drop, or iOS share/open flow.
//!
//! Matches Android's `SourceFileImports.kt` contract:
//! - Max 20 MiB (`MAX_IMPORT_PAYLOAD_BYTES`), max 8 queued items, deduplicated by canonical path.
//! - Rejects CLI flags, non-`.json`/`.hgsrc` extensions, pseudo-filesystems (`/proc/`, `/sys/`,
//!   `/dev/`), and non-regular files (directories/FIFOs/sockets/devices) before and after open.
//! - Strips leading UTF-8 BOM, validates `hghubx-src://` / `hghubx-bundle://` or top-level JSON object `{...}`
//!   using zero-DOM streaming validation, and maps failures to `too_large` / `empty` / `invalid_json` / `read_failed`.
//! - Never transfers multi-megabyte payloads through `peek` or the JS bridge: `peek`/`ack` return
//!   lightweight metadata only (`hasPayload: true`, `input: ""`), while `source_resolve_file_import(id)`
//!   loads the queued payload directly on the Rust side (from in-memory `Arc<String>` on desktop/iOS,
//!   or from `<app_cache_dir>/pending-source-imports/<id>.json` staged by `SourceFileImports.kt` on Android).
//! - Never logs raw paths or file contents; exposes only a bounded basename to the frontend.

use once_cell::sync::Lazy;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

#[cfg(not(target_env = "ohos"))]
use std::fs::File;
#[cfg(not(target_env = "ohos"))]
use std::io::Read;
#[cfg(not(target_env = "ohos"))]
use std::path::Path;
#[cfg(not(target_env = "ohos"))]
use tauri::Manager;

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
use std::collections::HashSet;
#[cfg(not(any(target_os = "android", target_env = "ohos")))]
use std::path::PathBuf;

#[cfg(not(target_env = "ohos"))]
const MAX_BYTES: usize = super::manifest::MAX_IMPORT_PAYLOAD_BYTES;
#[cfg(not(any(target_os = "android", target_env = "ohos")))]
const MAX_PENDING: usize = 8;
#[cfg(not(any(target_os = "android", target_env = "ohos")))]
const DISPLAY_NAME_LIMIT: usize = 120;

/// Pending external source file metadata waiting for frontend consumption via `peek` / `ack`.
///
/// The payload itself stays on the native/Rust side (`has_payload = true`, `input = ""`) so
/// multi-megabyte JSON bundles never cross the JS bridge repeatedly.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingSourceFile {
    pub id: String,
    pub name: String,
    pub input: String,
    pub error: String,
    pub has_payload: bool,
}

struct QueueItem {
    message: PendingSourceFile,
    #[cfg(not(any(target_os = "android", target_env = "ohos")))]
    payload: Option<Arc<String>>,
    #[cfg(not(any(target_os = "android", target_env = "ohos")))]
    key: String,
}

#[derive(Default)]
struct QueueState {
    queue: VecDeque<QueueItem>,
    #[cfg(not(any(target_os = "android", target_env = "ohos")))]
    pending_reads: HashSet<String>,
    #[cfg(not(any(target_os = "android", target_env = "ohos")))]
    next_seq: u64,
}

static STATE: Lazy<Mutex<QueueState>> = Lazy::new(|| Mutex::new(QueueState::default()));

/// Returns lightweight metadata for the head item without consuming it.
pub(crate) fn peek() -> Option<PendingSourceFile> {
    let state = STATE.lock().unwrap_or_else(|e| e.into_inner());
    state.queue.front().map(|item| item.message.clone())
}

/// Removes the head item iff its `id` matches (freeing any queued payload), then returns the next head item.
pub(crate) fn ack(id: &str) -> Option<PendingSourceFile> {
    let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());
    if state
        .queue
        .front()
        .is_some_and(|item| item.message.id == id)
    {
        state.queue.pop_front();
    }
    state.queue.front().map(|item| item.message.clone())
}

#[tauri::command]
pub async fn source_peek_file_import() -> Option<PendingSourceFile> {
    peek()
}

#[tauri::command]
pub async fn source_ack_file_import(id: String) -> Option<PendingSourceFile> {
    ack(&id)
}

#[cfg(target_os = "android")]
fn is_safe_pending_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

#[cfg(target_os = "android")]
fn read_android_staged_file(cache_dir: &Path, id: &str) -> Result<Arc<String>, &'static str> {
    if !is_safe_pending_id(id) {
        return Err("read_failed");
    }
    let dir = cache_dir.join("pending-source-imports");
    let canonical_dir = std::fs::canonicalize(&dir).map_err(|_| "read_failed")?;
    let candidate = canonical_dir.join(format!("{id}.json"));
    let canonical_file = std::fs::canonicalize(&candidate).map_err(|_| "read_failed")?;
    if canonical_file.parent() != Some(canonical_dir.as_path()) {
        return Err("read_failed");
    }
    let pre_meta = std::fs::metadata(&canonical_file).map_err(|_| "read_failed")?;
    if !pre_meta.is_file() || pre_meta.len() > MAX_BYTES as u64 {
        return Err("read_failed");
    }
    let file = File::open(&canonical_file).map_err(|_| "read_failed")?;
    let post_meta = file.metadata().map_err(|_| "read_failed")?;
    if !post_meta.is_file() || post_meta.len() > MAX_BYTES as u64 {
        return Err("read_failed");
    }
    let mut bytes = Vec::with_capacity((post_meta.len() as usize).min(MAX_BYTES + 1));
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "read_failed")?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err("read_failed");
    }
    let text = String::from_utf8(bytes).map_err(|_| "read_failed")?;
    Ok(Arc::new(text))
}

/// Loads the staged external file payload for `id` directly inside Rust without round-tripping through JS.
pub(crate) async fn read_payload_for_import(
    app: &tauri::AppHandle,
    id: &str,
) -> Result<Arc<String>, String> {
    #[cfg(not(any(target_os = "android", target_env = "ohos")))]
    {
        let _ = app;
        let state = STATE.lock().unwrap_or_else(|e| e.into_inner());
        state
            .queue
            .iter()
            .find(|item| item.message.id == id)
            .and_then(|item| item.payload.clone())
            .ok_or_else(|| crate::i18n_err::key("app.failedToReadFile"))
    }
    #[cfg(target_os = "android")]
    {
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|_| crate::i18n_err::key("app.failedToReadFile"))?;
        let id_owned = id.to_string();
        tokio::task::spawn_blocking(move || read_android_staged_file(&cache_dir, &id_owned))
            .await
            .map_err(|_| crate::i18n_err::key("app.failedToReadFile"))?
            .map_err(|_| crate::i18n_err::key("app.failedToReadFile"))
    }
    #[cfg(target_env = "ohos")]
    {
        let _ = (app, id);
        Err(crate::i18n_err::key("app.failedToReadFile"))
    }
}

#[cfg(all(desktop, not(target_env = "ohos")))]
pub(crate) fn enqueue_desktop_arg(
    app: &tauri::AppHandle,
    raw: &std::ffi::OsStr,
    cwd: Option<&Path>,
) -> bool {
    let Some(path) = parse_desktop_path(raw, cwd) else {
        return false;
    };
    enqueue_path(app, path)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub(crate) fn enqueue_file_url(app: &tauri::AppHandle, url: &url::Url) -> bool {
    let Some(path) = file_url_to_local_path(url) else {
        return false;
    };
    enqueue_path(app, path)
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn file_url_to_local_path(url: &url::Url) -> Option<PathBuf> {
    if !url.scheme().eq_ignore_ascii_case("file") {
        return None;
    }
    // Reject remote/SMB file URLs (`file://host/...`) to prevent unintended network access.
    if !matches!(url.host_str(), None | Some("") | Some("localhost")) {
        return None;
    }
    let path = url.to_file_path().ok()?;
    if !has_supported_extension(&path) || is_forbidden_path(&path) {
        return None;
    }
    Some(path)
}

#[cfg(all(desktop, not(target_env = "ohos")))]
fn parse_desktop_path(raw: &std::ffi::OsStr, cwd: Option<&Path>) -> Option<PathBuf> {
    if raw.is_empty() {
        return None;
    }
    let lossy = raw.to_string_lossy();
    let trimmed_lossy = lossy.trim();
    if trimmed_lossy.is_empty() || trimmed_lossy.starts_with('-') {
        return None;
    }
    if let Some(text) = raw.to_str() {
        let trimmed = text.trim();
        if trimmed
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
        {
            let parsed = url::Url::parse(trimmed).ok()?;
            return file_url_to_local_path(&parsed);
        }
        // Reject other URI schemes (e.g. `hghubx://`, `http://`, `https://`).
        if trimmed.contains("://") {
            return None;
        }
    }

    let candidate = PathBuf::from(raw);
    let resolved = if candidate.is_relative() {
        if let Some(base) = cwd {
            base.join(&candidate)
        } else {
            std::env::current_dir().ok()?.join(&candidate)
        }
    } else {
        candidate
    };

    if !has_supported_extension(&resolved) || is_forbidden_path(&resolved) {
        return None;
    }
    Some(resolved)
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn has_supported_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json") || ext.eq_ignore_ascii_case("hgsrc"))
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn is_forbidden_path(path: &Path) -> bool {
    #[cfg(unix)]
    {
        for prefix in ["/proc", "/sys", "/dev"] {
            if path.starts_with(prefix) {
                return true;
            }
        }
    }
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if text.starts_with(r"\\.\") {
            return true;
        }
    }
    let _ = path;
    false
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn display_name(path: &Path) -> String {
    let raw = path
        .file_name()
        .map(|name| name.to_string_lossy())
        .unwrap_or_default();
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '/' && *ch != '\\')
        .take(DISPLAY_NAME_LIMIT)
        .collect();
    if cleaned.is_empty() {
        "source.json".to_string()
    } else {
        cleaned
    }
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn dedup_key(path: &Path) -> String {
    std::fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn enqueue_path(app: &tauri::AppHandle, path: PathBuf) -> bool {
    if !has_supported_extension(&path) || is_forbidden_path(&path) {
        return false;
    }
    let key = dedup_key(&path);
    let name = display_name(&path);

    let id = {
        let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());
        if state.pending_reads.contains(&key) || state.queue.iter().any(|item| item.key == key) {
            return false;
        }
        if state.queue.len() + state.pending_reads.len() >= MAX_PENDING {
            return false;
        }
        state.next_seq = state.next_seq.wrapping_add(1);
        let id = format!("file-{}-{}", std::process::id(), state.next_seq);
        state.pending_reads.insert(key.clone());
        id
    };

    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (message, payload) = read_and_validate_message(id, name, &path);
        {
            let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());
            state.pending_reads.remove(&key);
            if state.queue.len() < MAX_PENDING {
                state.queue.push_back(QueueItem {
                    message,
                    payload,
                    key,
                });
            }
        }
        notify_frontend(&handle);
    });
    true
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn notify_frontend(app: &tauri::AppHandle) {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    let main_webview = app.get_webview("main");
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    let main_webview = app.get_webview_window("main");
    if let Some(win) = main_webview {
        let _ = win.eval("window.dispatchEvent(new Event('hg:source-file'));");
    }
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn read_and_validate_message(
    id: String,
    name: String,
    path: &Path,
) -> (PendingSourceFile, Option<Arc<String>>) {
    let result = {
        #[cfg(target_os = "ios")]
        {
            crate::ios_layout::with_security_scoped_file(path, || read_bounded_regular_file(path))
        }
        #[cfg(not(target_os = "ios"))]
        {
            read_bounded_regular_file(path)
        }
    };

    match result.and_then(validate_bytes) {
        Ok(input) => (
            PendingSourceFile {
                id,
                name,
                input: String::new(),
                error: String::new(),
                has_payload: true,
            },
            Some(Arc::new(input)),
        ),
        Err(code) => (
            PendingSourceFile {
                id,
                name,
                input: String::new(),
                error: code.to_string(),
                has_payload: false,
            },
            None,
        ),
    }
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn read_bounded_regular_file(path: &Path) -> Result<Vec<u8>, &'static str> {
    if is_forbidden_path(path) {
        return Err("read_failed");
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| "read_failed")?;
    if is_forbidden_path(&canonical) {
        return Err("read_failed");
    }
    // Check metadata before `File::open` so special files (e.g. Unix FIFOs) cannot block open.
    let pre_meta = std::fs::metadata(&canonical).map_err(|_| "read_failed")?;
    if !pre_meta.is_file() {
        return Err("read_failed");
    }
    if pre_meta.len() > MAX_BYTES as u64 {
        return Err("too_large");
    }

    let file = File::open(&canonical).map_err(|_| "read_failed")?;
    let post_meta = file.metadata().map_err(|_| "read_failed")?;
    if !post_meta.is_file() {
        return Err("read_failed");
    }
    if post_meta.len() > MAX_BYTES as u64 {
        return Err("too_large");
    }

    let mut bytes = Vec::with_capacity((post_meta.len() as usize).min(MAX_BYTES + 1));
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "read_failed")?;
    if bytes.len() > MAX_BYTES {
        return Err("too_large");
    }
    Ok(bytes)
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn validate_bytes(bytes: Vec<u8>) -> Result<String, &'static str> {
    if bytes.len() > MAX_BYTES {
        return Err("too_large");
    }
    if bytes.is_empty() {
        return Err("empty");
    }
    let decoded = String::from_utf8(bytes).map_err(|_| "read_failed")?;
    let text = decoded.trim_start_matches('\u{FEFF}').trim();
    if text.is_empty() {
        return Err("empty");
    }
    if text.starts_with(super::manifest::SHARE_CODE_PREFIX)
        || text.starts_with(super::manifest::SHARE_BUNDLE_PREFIX)
    {
        return Ok(text.to_string());
    }
    if !text.starts_with('{') {
        return Err("invalid_json");
    }
    // Streaming syntax validation avoids building a multi-megabyte `serde_json::Value` DOM.
    match serde_json::from_str::<serde::de::IgnoredAny>(text) {
        Ok(_) => Ok(text.to_string()),
        Err(_) => Err("invalid_json"),
    }
}
