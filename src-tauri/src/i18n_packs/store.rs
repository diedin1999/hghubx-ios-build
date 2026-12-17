//! Atomic on-disk store for installed official i18n packs and cached registry under
//! `<app_data_dir>/i18n/v2/`. Immune to media/WebView cache clears (`cache.rs`).

use super::{
    schema, InstalledPackSummary, LoadedPack, RegistryDocument, RegistryPackEntry,
};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

static ROOT_DIR: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));
static IO_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));
static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledIndexFile {
    schema_version: u8,
    packs: HashMap<String, InstalledPackSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CachedRegistry {
    pub fetched_at: u64,
    pub verified_signature: bool,
    pub document: RegistryDocument,
}

pub fn bind(data_dir: &Path) {
    let dir = data_dir.join("i18n").join("v2");
    if let Ok(mut guard) = ROOT_DIR.write() {
        *guard = Some(dir);
    }
}

pub(crate) fn resolve_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Ok(guard) = ROOT_DIR.read() {
        if let Some(dir) = guard.as_ref() {
            return Ok(dir.clone());
        }
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| crate::i18n_err::key("error.i18nAppDataDirUnavailable"))?
        .join("i18n")
        .join("v2");
    if let Ok(mut guard) = ROOT_DIR.write() {
        *guard = Some(dir.clone());
    }
    Ok(dir)
}

pub(crate) fn unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|_| crate::i18n_err::key("error.i18nStoreSaveFailed"))?;
    }
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{seq}"));
    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(crate::i18n_err::key("error.i18nStoreSaveFailed"));
    }
    fs::rename(&tmp, path).map_err(|_| {
        let _ = fs::remove_file(&tmp);
        crate::i18n_err::key("error.i18nStoreSaveFailed")
    })
}

fn index_path(root: &Path) -> PathBuf {
    root.join("installed.json")
}

fn pack_path(root: &Path, locale: &str) -> PathBuf {
    root.join("packs").join(format!("{locale}.json"))
}

fn registry_cache_path(root: &Path) -> PathBuf {
    root.join("registry-cache.json")
}

fn read_index(root: &Path) -> Result<InstalledIndexFile, String> {
    let path = index_path(root);
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice::<InstalledIndexFile>(&bytes)
            .map_err(|_| crate::i18n_err::key("error.i18nStoreReadFailed")),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(InstalledIndexFile {
            schema_version: 1,
            packs: HashMap::new(),
        }),
        Err(_) => Err(crate::i18n_err::key("error.i18nStoreReadFailed")),
    }
}

fn write_index(root: &Path, index: &InstalledIndexFile) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(index)
        .map_err(|_| crate::i18n_err::key("error.i18nStoreSaveFailed"))?;
    write_atomic(&index_path(root), &bytes)
}

fn sorted_summaries(packs: &HashMap<String, InstalledPackSummary>) -> Vec<InstalledPackSummary> {
    let mut out: Vec<InstalledPackSummary> = packs.values().cloned().collect();
    out.sort_by(|a, b| a.locale.cmp(&b.locale));
    out
}

pub(crate) fn list_installed(root: &Path) -> Result<Vec<InstalledPackSummary>, String> {
    let _guard = IO_LOCK
        .lock()
        .map_err(|_| crate::i18n_err::key("error.i18nStoreLockFailed"))?;
    let mut index = read_index(root)?;
    let before = index.packs.len();
    index.packs.retain(|locale, summary| {
        schema::validate_locale(locale).is_ok()
            && summary.locale == *locale
            && pack_path(root, locale).is_file()
    });
    if index.packs.len() != before {
        let _ = write_index(root, &index);
    }
    Ok(sorted_summaries(&index.packs))
}

pub(crate) fn read_pack(root: &Path, raw_locale: &str) -> Result<LoadedPack, String> {
    let locale = schema::validate_locale(raw_locale)?;
    let (expected_sha, bytes) = {
        let _guard = IO_LOCK
            .lock()
            .map_err(|_| crate::i18n_err::key("error.i18nStoreLockFailed"))?;
        let index = read_index(root)?;
        let expected_sha = index
            .packs
            .get(&locale)
            .map(|s| s.file_sha256.clone())
            .ok_or_else(|| crate::i18n_err::key("error.i18nPackNotInstalled"))?;
        let path = pack_path(root, &locale);
        let bytes =
            fs::read(&path).map_err(|_| crate::i18n_err::key("error.i18nPackNotInstalled"))?;
        (expected_sha, bytes)
    };
    let (parsed, actual_sha) =
        schema::validate_pack_bytes(&bytes, &locale, Some(&expected_sha))?;
    Ok(LoadedPack {
        locale: parsed.locale,
        name: parsed.name,
        native_name: parsed.native_name,
        html_lang: parsed.html_lang,
        dir: parsed.dir,
        pack_version: parsed.pack_version,
        author: parsed.author,
        file_sha256: actual_sha,
        messages: parsed.messages,
    })
}

pub(crate) fn save_pack(
    root: &Path,
    raw_locale: &str,
    bytes: &[u8],
    entry: &RegistryPackEntry,
) -> Result<InstalledPackSummary, String> {
    let locale = schema::validate_locale(raw_locale)?;
    let (parsed, actual_sha) =
        schema::validate_pack_bytes(bytes, &locale, Some(&entry.file_sha256))?;
    let _guard = IO_LOCK
        .lock()
        .map_err(|_| crate::i18n_err::key("error.i18nStoreLockFailed"))?;
    let mut index = read_index(root)?;
    write_atomic(&pack_path(root, &locale), bytes)?;
    index.schema_version = 1;
    let summary = InstalledPackSummary {
        locale: parsed.locale,
        name: parsed.name,
        native_name: parsed.native_name,
        html_lang: parsed.html_lang,
        dir: parsed.dir,
        pack_version: parsed.pack_version,
        author: parsed.author,
        file_sha256: actual_sha,
        size_bytes: bytes.len() as u64,
        installed_at: unix_secs(),
        coverage: Some(entry.coverage),
        tier: Some(entry.tier.clone()),
    };
    index.packs.insert(locale, summary.clone());
    write_index(root, &index)?;
    Ok(summary)
}

pub(crate) fn remove_pack(
    root: &Path,
    raw_locale: &str,
) -> Result<Vec<InstalledPackSummary>, String> {
    let locale = schema::validate_locale(raw_locale)?;
    let _guard = IO_LOCK
        .lock()
        .map_err(|_| crate::i18n_err::key("error.i18nStoreLockFailed"))?;
    let mut index = read_index(root)?;
    let path = pack_path(root, &locale);
    if path.exists() {
        fs::remove_file(&path).map_err(|_| crate::i18n_err::key("error.i18nRemoveFailed"))?;
    }
    index.packs.remove(&locale);
    write_index(root, &index)?;
    Ok(sorted_summaries(&index.packs))
}

pub(crate) fn load_cached_registry(root: &Path) -> Option<CachedRegistry> {
    let _guard = IO_LOCK.lock().ok()?;
    let bytes = fs::read(registry_cache_path(root)).ok()?;
    let mut cached = serde_json::from_slice::<CachedRegistry>(&bytes).ok()?;
    schema::validate_registry_doc(&mut cached.document).ok()?;
    Some(cached)
}

pub(crate) fn save_cached_registry(
    root: &Path,
    document: &RegistryDocument,
    verified_signature: bool,
) -> Result<u64, String> {
    let _guard = IO_LOCK
        .lock()
        .map_err(|_| crate::i18n_err::key("error.i18nStoreLockFailed"))?;
    let fetched_at = unix_secs();
    let payload = CachedRegistry {
        fetched_at,
        verified_signature,
        document: document.clone(),
    };
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|_| crate::i18n_err::key("error.i18nStoreSaveFailed"))?;
    write_atomic(&registry_cache_path(root), &bytes)?;
    Ok(fetched_at)
}
