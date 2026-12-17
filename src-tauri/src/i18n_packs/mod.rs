//! Official downloadable i18n language packs: registry fetch, Ed25519/SHA-256 verification,
//! atomic on-disk persistence under `<app_data_dir>/i18n/v2/`, and Tauri IPC commands.
//!
//! Only official v2 semantic-key packs published from `zxsos/HGhubX` Release `i18n-packs`
//! are accepted; there is intentionally no arbitrary URL or local-file import path.

pub(crate) mod commands;
mod net;
mod schema;
mod store;
mod verify;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub use store::bind;

pub(crate) const REPO: &str = "zxsos/HGhubX";
pub(crate) const RELEASE_TAG: &str = "i18n-packs";
pub(crate) const PACK_SCHEMA_VERSION: &str = "hghubx-i18n-pack/v2";
pub(crate) const REGISTRY_SCHEMA_VERSION: &str = "hghubx-i18n-registry/v2";
pub(crate) const REGISTRY_ASSET_NAME: &str = "registry.v2.json";
pub(crate) const REGISTRY_SIG_ASSET_NAME: &str = "registry.v2.json.sig";
pub(crate) const MAX_PACK_BYTES: usize = 512 * 1024;
pub(crate) const MAX_REGISTRY_BYTES: usize = 256 * 1024;
pub(crate) const MAX_SIG_BYTES: usize = 4 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryPackEntry {
    pub locale: String,
    pub name: String,
    pub native_name: String,
    pub html_lang: String,
    pub dir: String,
    pub tier: String,
    pub pack_version: String,
    pub author: String,
    pub translated_keys: u32,
    pub total_keys: u32,
    pub coverage: u8,
    pub size_bytes: u64,
    pub file_sha256: String,
    pub asset: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryDocument {
    pub schema_version: String,
    pub revision: u64,
    pub generated_at: String,
    pub source_key_count: u32,
    pub source_keys_sha256: String,
    pub packs: Vec<RegistryPackEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrySnapshot {
    pub revision: u64,
    pub generated_at: String,
    pub source_key_count: u32,
    pub packs: Vec<RegistryPackEntry>,
    pub stale: bool,
    pub verified_signature: bool,
    pub fetched_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPackSummary {
    pub locale: String,
    pub name: String,
    pub native_name: String,
    pub html_lang: String,
    pub dir: String,
    pub pack_version: String,
    pub author: String,
    pub file_sha256: String,
    pub size_bytes: u64,
    pub installed_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedPack {
    pub locale: String,
    pub name: String,
    pub native_name: String,
    pub html_lang: String,
    pub dir: String,
    pub pack_version: String,
    pub author: String,
    pub file_sha256: String,
    pub messages: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgressEvent {
    pub locale: String,
    pub phase: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<u8>,
}
