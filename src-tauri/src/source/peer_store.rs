//! Persistent paired-device store (`<app_data_dir>/lan_peers.json`) for cross-platform LAN interconnect.
//!
//! Security boundary:
//! - Secret `pair_key` is kept strictly inside Rust and never returned to WebViews, UDP discovery, or logs.
//! - Custom `Debug` implementation redacts `pair_key`.
//! - Verification uses constant-time byte comparison (`ring::constant_time::verify_slices_are_equal`).
//! - On Unix platforms, `lan_peers.json` is written atomically with `0600` permissions.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use base64::Engine;
#[allow(deprecated)]
use ring::constant_time::verify_slices_are_equal;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_PEERS: usize = 20;

fn default_protocol_version() -> u8 {
    1
}

fn default_peer_kind() -> String {
    "tv".into()
}

fn default_peer_edition() -> String {
    "tv".into()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedPeer {
    pub pair_id: String,
    pub pair_key: String,
    pub peer_device_id: String,
    pub name: String,
    pub last_ip: String,
    pub last_port: u16,
    pub paired_at: u64,
    pub last_synced_at: u64,
    #[serde(default = "default_protocol_version")]
    pub protocol_version: u8,
    #[serde(default = "default_peer_kind")]
    pub peer_kind: String,
    #[serde(default = "default_peer_edition")]
    pub peer_edition: String,
}

impl fmt::Debug for PairedPeer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairedPeer")
            .field("pair_id", &self.pair_id)
            .field("pair_key", &"[redacted]")
            .field("peer_device_id", &self.peer_device_id)
            .field("name", &self.name)
            .field("last_ip", &self.last_ip)
            .field("last_port", &self.last_port)
            .field("paired_at", &self.paired_at)
            .field("last_synced_at", &self.last_synced_at)
            .field("protocol_version", &self.protocol_version)
            .field("peer_kind", &self.peer_kind)
            .field("peer_edition", &self.peer_edition)
            .finish()
    }
}

/// Legacy v1 summary kept strictly intact for `tv_peer_list` / `tv_peer_remove`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedPeerSummary {
    pub pair_id: String,
    pub peer_device_id: String,
    pub name: String,
    pub last_ip: String,
    pub last_port: u16,
    pub paired_at: u64,
    pub last_synced_at: u64,
}

impl From<&PairedPeer> for PairedPeerSummary {
    fn from(p: &PairedPeer) -> Self {
        Self {
            pair_id: p.pair_id.clone(),
            peer_device_id: p.peer_device_id.clone(),
            name: p.name.clone(),
            last_ip: p.last_ip.clone(),
            last_port: p.last_port,
            paired_at: p.paired_at,
            last_synced_at: p.last_synced_at,
        }
    }
}

/// V2 summary returned by `lan_list_peers`. Never includes `pair_key`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPairedPeerSummary {
    pub pair_id: String,
    pub peer_device_id: String,
    pub name: String,
    pub last_ip: String,
    pub last_port: u16,
    pub paired_at: u64,
    pub last_synced_at: u64,
    pub protocol_version: u8,
    pub peer_kind: String,
    pub peer_edition: String,
}

impl From<&PairedPeer> for LanPairedPeerSummary {
    fn from(p: &PairedPeer) -> Self {
        Self {
            pair_id: p.pair_id.clone(),
            peer_device_id: p.peer_device_id.clone(),
            name: p.name.clone(),
            last_ip: p.last_ip.clone(),
            last_port: p.last_port,
            paired_at: p.paired_at,
            last_synced_at: p.last_synced_at,
            protocol_version: p.protocol_version,
            peer_kind: p.peer_kind.clone(),
            peer_edition: p.peer_edition.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanDeviceConfig {
    pub device_id: String,
    pub device_name: String,
    pub allow_background: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeersFile {
    #[serde(default)]
    device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_name: Option<String>,
    #[serde(default)]
    allow_background_sync: bool,
    #[serde(default)]
    peers: Vec<PairedPeer>,
}

struct PeerState {
    path: Option<PathBuf>,
    device_id: String,
    device_name: Option<String>,
    allow_background_sync: bool,
    peers: Vec<PairedPeer>,
}

pub(crate) fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(crate) fn random_b64url(num_bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; num_bytes];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| crate::i18n_err::key("error.lanRandomKeyFailed"))?;
    Ok(B64_URL.encode(&buf))
}

pub(crate) fn default_platform_device_name(edition: &str) -> String {
    if edition.eq_ignore_ascii_case("tv") {
        return "HGhubX TV".into();
    }
    #[cfg(target_os = "ios")]
    {
        "iPhone".into()
    }
    #[cfg(target_os = "android")]
    {
        "Android".into()
    }
    #[cfg(target_env = "ohos")]
    {
        "HarmonyOS".into()
    }
    #[cfg(target_os = "macos")]
    {
        "Mac".into()
    }
    #[cfg(target_os = "windows")]
    {
        "Windows".into()
    }
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    {
        "Linux".into()
    }
}

pub(crate) fn clean_device_name(raw: &str, fallback: &str) -> String {
    let clean: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(40)
        .collect();
    if clean.is_empty() {
        fallback.to_string()
    } else {
        clean
    }
}

fn fallback_device_id() -> String {
    random_b64url(12).unwrap_or_else(|_| format!("hg-{}", now_secs()))
}

fn save_file(path: &Path, state: &PeerState) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(&PeersFile {
        device_id: state.device_id.clone(),
        device_name: state.device_name.clone(),
        allow_background_sync: state.allow_background_sync,
        peers: state.peers.clone(),
    })
    .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e))?;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        f.write_all(&body)
            .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e))?;
        let _ = f.sync_all();
    }
    #[cfg(not(unix))]
    {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e))?;
        f.write_all(&body)
            .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e))?;
    }

    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        crate::i18n_err::fmt1("error.lanPeerSaveFailed", e)
    })?;
    Ok(())
}

pub struct PeerStore {
    inner: RwLock<PeerState>,
}

#[allow(deprecated)]
pub(crate) fn const_time_eq(a: &[u8], b: &[u8]) -> bool {
    verify_slices_are_equal(a, b).is_ok()
}

impl PeerStore {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(PeerState {
                path: None,
                device_id: fallback_device_id(),
                device_name: None,
                allow_background_sync: false,
                peers: Vec::new(),
            }),
        }
    }

    pub fn bind(&self, app_data_dir: &Path) {
        let path = app_data_dir.join("lan_peers.json");
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.path = Some(path.clone());
        if let Ok(bytes) = fs::read(&path) {
            if let Ok(parsed) = serde_json::from_slice::<PeersFile>(&bytes) {
                if !parsed.device_id.trim().is_empty() {
                    guard.device_id = parsed.device_id;
                }
                guard.device_name = parsed
                    .device_name
                    .map(|n| clean_device_name(&n, ""))
                    .filter(|n| !n.is_empty());
                guard.allow_background_sync = parsed.allow_background_sync;
                guard.peers = parsed.peers.into_iter().take(MAX_PEERS).collect();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
                }
                return;
            }
        }
        let _ = save_file(&path, &guard);
    }

    pub fn device_id(&self) -> String {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .device_id
            .clone()
    }

    pub fn device_name(&self) -> Option<String> {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .device_name
            .clone()
    }

    pub fn effective_device_name(&self, edition: &str) -> String {
        self.device_name()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| default_platform_device_name(edition))
    }

    pub fn allow_background_sync(&self) -> bool {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .allow_background_sync
    }

    pub fn config(&self, edition: &str) -> LanDeviceConfig {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let name = guard
            .device_name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| default_platform_device_name(edition));
        LanDeviceConfig {
            device_id: guard.device_id.clone(),
            device_name: name,
            allow_background: guard.allow_background_sync,
        }
    }

    pub fn update_config(
        &self,
        device_name: Option<String>,
        allow_background: Option<bool>,
        edition: &str,
    ) -> Result<LanDeviceConfig, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut changed = false;
        if let Some(raw_name) = device_name {
            let cleaned = clean_device_name(&raw_name, "");
            let next_name = if cleaned.is_empty() { None } else { Some(cleaned) };
            if guard.device_name != next_name {
                guard.device_name = next_name;
                changed = true;
            }
        }
        if let Some(bg) = allow_background {
            if guard.allow_background_sync != bg {
                guard.allow_background_sync = bg;
                changed = true;
            }
        }
        if changed {
            if let Some(path) = guard.path.clone() {
                save_file(&path, &guard)?;
            }
        }
        let name = guard
            .device_name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| default_platform_device_name(edition));
        Ok(LanDeviceConfig {
            device_id: guard.device_id.clone(),
            device_name: name,
            allow_background: guard.allow_background_sync,
        })
    }

    pub fn list_summaries(&self) -> Vec<PairedPeerSummary> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<PairedPeerSummary> = guard.peers.iter().map(PairedPeerSummary::from).collect();
        out.sort_by(|a, b| {
            b.last_synced_at
                .cmp(&a.last_synced_at)
                .then(b.paired_at.cmp(&a.paired_at))
        });
        out
    }

    pub fn list_lan_summaries(&self) -> Vec<LanPairedPeerSummary> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<LanPairedPeerSummary> =
            guard.peers.iter().map(LanPairedPeerSummary::from).collect();
        out.sort_by(|a, b| {
            b.last_synced_at
                .cmp(&a.last_synced_at)
                .then(b.paired_at.cmp(&a.paired_at))
        });
        out
    }

    pub fn has_peers(&self) -> bool {
        !self
            .inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .peers
            .is_empty()
    }

    pub fn has_peer_device_id(&self, device_id: &str) -> bool {
        let trimmed = device_id.trim();
        if trimmed.is_empty() {
            return false;
        }
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .peers
            .iter()
            .any(|p| !p.peer_device_id.is_empty() && p.peer_device_id == trimmed)
    }

    pub fn paired_ids(&self) -> Vec<String> {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .peers
            .iter()
            .map(|p| p.pair_id.clone())
            .collect()
    }

    pub fn get_by_pair_id(&self, pair_id: &str) -> Option<PairedPeer> {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .peers
            .iter()
            .find(|p| p.pair_id == pair_id)
            .cloned()
    }

    pub fn verify_pair(&self, pair_id: &str, pair_key: &str) -> Option<PairedPeer> {
        if pair_id.is_empty() || pair_key.is_empty() {
            return None;
        }
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let peer = guard.peers.iter().find(|p| p.pair_id == pair_id)?;
        if const_time_eq(peer.pair_key.as_bytes(), pair_key.as_bytes()) {
            Some(peer.clone())
        } else {
            None
        }
    }

    pub fn upsert(&self, peer: PairedPeer) -> Result<PairedPeerSummary, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard
            .peers
            .retain(|p| p.peer_device_id != peer.peer_device_id && p.pair_id != peer.pair_id);
        guard.peers.insert(0, peer.clone());
        if guard.peers.len() > MAX_PEERS {
            guard.peers.truncate(MAX_PEERS);
        }
        if let Some(path) = guard.path.clone() {
            save_file(&path, &guard)?;
        }
        Ok(PairedPeerSummary::from(&peer))
    }

    pub fn touch_sync(&self, pair_id: &str, ip: &str, port: u16) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if let Some(idx) = guard.peers.iter().position(|p| p.pair_id == pair_id) {
            if !ip.is_empty() {
                guard.peers[idx].last_ip = ip.to_string();
            }
            if port >= 1024 {
                guard.peers[idx].last_port = port;
            }
            guard.peers[idx].last_synced_at = now_secs();
            if let Some(path) = guard.path.clone() {
                save_file(&path, &guard)?;
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn touch_peer_meta(
        &self,
        pair_id: &str,
        ip: &str,
        port: u16,
        name: Option<&str>,
        kind: Option<&str>,
        edition: Option<&str>,
        protocol_version: Option<u8>,
    ) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if let Some(idx) = guard.peers.iter().position(|p| p.pair_id == pair_id) {
            if !ip.is_empty() {
                guard.peers[idx].last_ip = ip.to_string();
            }
            if port >= 1024 {
                guard.peers[idx].last_port = port;
            }
            if let Some(n) = name {
                let clean = clean_device_name(n, "");
                if !clean.is_empty() {
                    guard.peers[idx].name = clean;
                }
            }
            if let Some(k) = kind.filter(|s| !s.is_empty()) {
                guard.peers[idx].peer_kind = k.to_string();
            }
            if let Some(e) = edition.filter(|s| !s.is_empty()) {
                guard.peers[idx].peer_edition = e.to_string();
            }
            if let Some(v) = protocol_version.filter(|&v| v >= 1) {
                guard.peers[idx].protocol_version = v;
            }
            guard.peers[idx].last_synced_at = now_secs();
            if let Some(path) = guard.path.clone() {
                save_file(&path, &guard)?;
            }
        }
        Ok(())
    }

    pub fn remove(&self, pair_id: &str) -> Result<Vec<PairedPeerSummary>, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let before = guard.peers.len();
        guard.peers.retain(|p| p.pair_id != pair_id);
        if guard.peers.len() != before {
            if let Some(path) = guard.path.clone() {
                save_file(&path, &guard)?;
            }
        }
        let mut out: Vec<PairedPeerSummary> = guard.peers.iter().map(PairedPeerSummary::from).collect();
        out.sort_by(|a, b| {
            b.last_synced_at
                .cmp(&a.last_synced_at)
                .then(b.paired_at.cmp(&a.paired_at))
        });
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_v1_json_upgrades_losslessly_with_safe_defaults_and_redacted_debug() {
        let dir = std::env::temp_dir().join(format!(
            "hghubx-peer-store-v1-{}-{}",
            std::process::id(),
            now_secs()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let legacy_json = r#"{
          "deviceId": "dev-legacy-1",
          "peers": [
            {
              "pairId": "pair-abc",
              "pairKey": "SUPER_SECRET_KEY_VALUE_DO_NOT_LEAK",
              "peerDeviceId": "tv-device-9",
              "name": "客厅电视",
              "lastIp": "192.168.1.50",
              "lastPort": 17656,
              "pairedAt": 1700000000,
              "lastSyncedAt": 1700000100
            }
          ]
        }"#;
        fs::write(dir.join("lan_peers.json"), legacy_json).unwrap();

        let store = PeerStore::new();
        store.bind(&dir);

        assert_eq!(store.device_id(), "dev-legacy-1");
        assert!(!store.allow_background_sync());
        assert_eq!(store.device_name(), None);

        let peer = store.get_by_pair_id("pair-abc").expect("legacy peer loaded");
        assert_eq!(peer.protocol_version, 1);
        assert_eq!(peer.peer_kind, "tv");
        assert_eq!(peer.peer_edition, "tv");
        assert!(store
            .verify_pair("pair-abc", "SUPER_SECRET_KEY_VALUE_DO_NOT_LEAK")
            .is_some());
        assert!(store.verify_pair("pair-abc", "wrong-key").is_none());

        let dbg = format!("{peer:?}");
        assert!(
            !dbg.contains("SUPER_SECRET_KEY_VALUE_DO_NOT_LEAK"),
            "Debug leaked pair_key: {dbg}"
        );
        assert!(dbg.contains("[redacted]"));

        // Persist config update and verify Unix 0600 permissions + roundtrip.
        let cfg = store
            .update_config(Some("书房电脑".into()), Some(true), "standard")
            .unwrap();
        assert_eq!(cfg.device_name, "书房电脑");
        assert!(cfg.allow_background);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join("lan_peers.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "lan_peers.json must have 0600 permissions");
        }

        let reloaded = PeerStore::new();
        reloaded.bind(&dir);
        assert_eq!(reloaded.device_name().as_deref(), Some("书房电脑"));
        assert!(reloaded.allow_background_sync());
        assert_eq!(reloaded.list_lan_summaries().len(), 1);

        let _ = fs::remove_dir_all(&dir);
    }
}
