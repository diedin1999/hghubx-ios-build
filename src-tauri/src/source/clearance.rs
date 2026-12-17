//! Unified per-source, per-origin isolated persistent cookie jar, learned WebView User-Agent,
//! and in-memory transient routing/cooldown state.
//!
//! Security & isolation invariants:
//! - Strictly keyed by `(source_id, normalized_origin)` and scoped to each source's
//!   authorized `origins` / `cookie_origins`.
//! - All captured cookies (auto-CF clearance, manual browser login capture, manual paste import,
//!   and paired LAN sync receive) persist uniformly to `<app_data_dir>/sources/<source_id>/cookies.json`
//!   (schema v2, backward-compatible with v1; Unix mode `0600`, atomic rename), completely separate
//!   from plugin KV (`state.json`) and `SessionStore`, and are never included in share links.
//! - Browser-fallback leases (`prefer_browser_until`), failure cooldowns (`failed_until`), and
//!   rejected-clearance markers stay in memory only.
//! - Raw cookie values and raw pasted inputs are never logged or returned to the frontend.

use super::manifest::{is_safe_id, is_wildcard_origin, origin_entry_matches};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(crate) const MAX_IMPORT_INPUT_BYTES: usize = 64 * 1024;
pub(crate) const MAX_COOKIES_PER_ORIGIN: usize = 64;
const MAX_ORIGINS_PER_SOURCE: usize = 16;
const MAX_COOKIE_NAME_BYTES: usize = 128;
const MAX_COOKIE_VALUE_BYTES: usize = 4096;
const MAX_LEARNED_UA_BYTES: usize = 512;
const MAX_TRACKED_ROUTING_SOURCES: usize = 64;
const PREFER_BROWSER_TTL: Duration = Duration::from_secs(15 * 60);
const SOLVE_FAILURE_COOLDOWN: Duration = Duration::from_secs(30);
const PERSISTED_SCHEMA_VERSION: u32 = 2;

static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

fn default_capture_source() -> String {
    "manual".to_string()
}

fn normalize_capture_source(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "browser" => "browser".to_string(),
        "manual" => "manual".to_string(),
        "auto" => "auto".to_string(),
        "lan" => "lan".to_string(),
        _ => "manual".to_string(),
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedOriginEntry {
    #[serde(default)]
    cookies: BTreeMap<String, String>,
    #[serde(default = "default_capture_source")]
    source: String,
    #[serde(default)]
    updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    learned_ua: Option<String>,
}

impl fmt::Debug for PersistedOriginEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PersistedOriginEntry")
            .field("cookie_count", &self.cookies.len())
            .field("source", &self.source)
            .field("updated_at", &self.updated_at)
            .field("has_learned_ua", &self.learned_ua.is_some())
            .finish()
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSourceCookiesV2 {
    version: u32,
    #[serde(default)]
    origins: BTreeMap<String, PersistedOriginEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    learned_ua: Option<String>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSourceCookiesV1 {
    #[serde(default)]
    origins: BTreeMap<String, BTreeMap<String, String>>,
}

#[derive(Clone, Default)]
struct SourcePersistedJar {
    origins: BTreeMap<String, PersistedOriginEntry>,
    learned_ua: Option<String>,
}

/// In-memory ephemeral routing & cooldown state (never persisted to disk).
#[derive(Debug, Clone)]
struct OriginRouting {
    updated_at: Instant,
    prefer_browser_until: Option<Instant>,
    failed_until: Option<Instant>,
    rejected_clearance: Option<String>,
}

impl OriginRouting {
    fn new(now: Instant) -> Self {
        Self {
            updated_at: now,
            prefer_browser_until: None,
            failed_until: None,
            rejected_clearance: None,
        }
    }

    fn prefers_browser(&self, now: Instant) -> bool {
        self.prefer_browser_until.is_some_and(|until| now < until)
    }

    fn is_in_cooldown(&self, now: Instant) -> bool {
        self.failed_until.is_some_and(|until| now < until)
    }

    fn is_live(&self, now: Instant) -> bool {
        self.prefers_browser(now) || self.is_in_cooldown(now)
    }
}

struct ClearanceStore {
    root: Option<PathBuf>,
    /// In-memory ephemeral routing/cooldown state keyed by `source_id -> normalized_origin`.
    routing: HashMap<String, HashMap<String, OriginRouting>>,
    /// Unified persisted cookie jars keyed by `source_id`.
    persisted: HashMap<String, SourcePersistedJar>,
    loaded: HashSet<String>,
}

impl ClearanceStore {
    fn new() -> Self {
        Self {
            root: None,
            routing: HashMap::new(),
            persisted: HashMap::new(),
            loaded: HashSet::new(),
        }
    }
}

static STORE: Lazy<RwLock<ClearanceStore>> = Lazy::new(|| RwLock::new(ClearanceStore::new()));
static IO_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

#[derive(Clone, Default)]
pub(crate) struct PreparedHttpClearance {
    pub cookies: BTreeMap<String, String>,
    pub learned_ua: Option<String>,
    pub sent_cf_clearance: Option<String>,
}

impl fmt::Debug for PreparedHttpClearance {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PreparedHttpClearance")
            .field("cookie_count", &self.cookies.len())
            .field("has_learned_ua", &self.learned_ua.is_some())
            .field("has_cf_clearance", &self.sent_cf_clearance.is_some())
            .finish()
    }
}

/// Safe per-origin metadata exposed to the frontend; never contains raw cookie values.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCookieOriginSummary {
    pub origin: String,
    pub count: usize,
    pub cookie_names: Vec<String>,
    pub has_clearance: bool,
    pub source: String,
    pub updated_at: u64,
}

/// Safe metadata exposed to the frontend; never contains raw cookie values.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCookieStatus {
    pub cookie_count: usize,
    pub manual_count: usize,
    pub clearance_count: usize,
    pub has_clearance: bool,
    pub has_learned_ua: bool,
    pub prefer_browser: bool,
    pub updated_at: Option<u64>,
    pub origins: Vec<SourceCookieOriginSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCookieOverviewItem {
    pub source_id: String,
    pub source_name: String,
    pub status: SourceCookieStatus,
}

/// Encrypted LAN v2 cookie transfer payload (never logged with raw values).
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSourceCookiesBundle {
    pub source_id: String,
    #[serde(default)]
    pub origins: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub learned_ua: Option<String>,
    #[serde(default)]
    pub updated_at: u64,
}

impl fmt::Debug for LanSourceCookiesBundle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let total_cookies: usize = self.origins.values().map(BTreeMap::len).sum();
        f.debug_struct("LanSourceCookiesBundle")
            .field("source_id", &self.source_id)
            .field("origin_count", &self.origins.len())
            .field("cookie_count", &total_cookies)
            .field("has_learned_ua", &self.learned_ua.is_some())
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportedCookieEntry {
    #[serde(default)]
    name: String,
    #[serde(default)]
    value: String,
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    expiration_date: Option<f64>,
    #[serde(default)]
    expires: Option<f64>,
}

fn unix_secs_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn unix_secs_f64() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub(crate) fn is_valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_COOKIE_NAME_BYTES
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

pub(crate) fn is_valid_cookie_value(val: &str) -> bool {
    val.len() <= MAX_COOKIE_VALUE_BYTES
        && val
            .bytes()
            .all(|b| b >= 0x20 && b != 0x7f && b != b';' && b != b'\r' && b != b'\n')
}

fn is_cookie_attribute_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "path"
            | "domain"
            | "expires"
            | "max-age"
            | "samesite"
            | "secure"
            | "httponly"
            | "partitioned"
            | "priority"
            | "version"
            | "comment"
    )
}

pub(crate) fn sanitize_user_agent(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_LEARNED_UA_BYTES {
        return None;
    }
    if trimmed
        .bytes()
        .any(|b| b < 0x20 || b == 0x7f || b == b'\r' || b == b'\n')
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub(crate) fn is_ephemeral_challenge_cookie(name: &str) -> bool {
    name.as_bytes()
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"cf_chl_"))
}

fn sanitize_cookie_map<'a, I>(iter: I) -> BTreeMap<String, String>
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    let mut clean = BTreeMap::new();
    for (raw_k, raw_v) in iter {
        let name = raw_k.trim();
        let val = raw_v.trim();
        if name.is_empty() || val.is_empty() || is_ephemeral_challenge_cookie(name) {
            continue;
        }
        if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
            continue;
        }
        if clean.len() >= MAX_COOKIES_PER_ORIGIN && !clean.contains_key(name) {
            break;
        }
        clean.insert(name.to_string(), val.to_string());
    }
    clean
}

fn find_cf_clearance(cookies: &BTreeMap<String, String>) -> Option<String> {
    cookies
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("cf_clearance"))
        .map(|(_, v)| v.clone())
}

fn normalize_origin_key(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_ascii_lowercase()
}

fn origin_string(u: &url::Url) -> String {
    u.origin().ascii_serialization().to_ascii_lowercase()
}

fn origin_allowed(target: &url::Url, allowed: &[String]) -> bool {
    allowed
        .iter()
        .any(|entry| origin_entry_matches(target, entry))
}

fn cookie_file_path(root: &Path, source_id: &str) -> Option<PathBuf> {
    if !is_safe_id(source_id) {
        return None;
    }
    Some(root.join(source_id).join("cookies.json"))
}

fn read_jar_from_disk(root: &Path, source_id: &str) -> Option<SourcePersistedJar> {
    let path = cookie_file_path(root, source_id)?;
    let bytes = fs::read(path).ok()?;
    let raw_val: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let version = raw_val.get("version").and_then(serde_json::Value::as_u64);
    if version == Some(0) {
        return None;
    }

    let mut sanitized_origins: BTreeMap<String, PersistedOriginEntry> = BTreeMap::new();
    let mut learned_ua: Option<String> = None;

    if version.is_some_and(|v| v >= 2) {
        let parsed: PersistedSourceCookiesV2 = serde_json::from_value(raw_val).ok()?;
        learned_ua = parsed.learned_ua.as_deref().and_then(sanitize_user_agent);
        for (raw_origin, entry) in parsed.origins {
            if sanitized_origins.len() >= MAX_ORIGINS_PER_SOURCE {
                break;
            }
            let origin_key = normalize_origin_key(&raw_origin);
            if !origin_key.starts_with("https://") {
                continue;
            }
            let clean_cookies = sanitize_cookie_map(
                entry
                    .cookies
                    .iter()
                    .map(|(k, v)| (k.as_str(), v.as_str())),
            );
            let entry_ua = entry.learned_ua.as_deref().and_then(sanitize_user_agent);
            if learned_ua.is_none() && entry_ua.is_some() {
                learned_ua = entry_ua.clone();
            }
            if !clean_cookies.is_empty() {
                sanitized_origins.insert(
                    origin_key,
                    PersistedOriginEntry {
                        cookies: clean_cookies,
                        source: normalize_capture_source(&entry.source),
                        updated_at: entry.updated_at,
                        learned_ua: entry_ua,
                    },
                );
            }
        }
    } else {
        let parsed: PersistedSourceCookiesV1 = serde_json::from_value(raw_val).ok()?;
        for (raw_origin, raw_map) in parsed.origins {
            if sanitized_origins.len() >= MAX_ORIGINS_PER_SOURCE {
                break;
            }
            let origin_key = normalize_origin_key(&raw_origin);
            if !origin_key.starts_with("https://") {
                continue;
            }
            let clean_cookies = sanitize_cookie_map(
                raw_map.iter().map(|(k, v)| (k.as_str(), v.as_str())),
            );
            if !clean_cookies.is_empty() {
                sanitized_origins.insert(
                    origin_key,
                    PersistedOriginEntry {
                        cookies: clean_cookies,
                        source: "manual".to_string(),
                        updated_at: 0,
                        learned_ua: None,
                    },
                );
            }
        }
    }

    (!sanitized_origins.is_empty() || learned_ua.is_some()).then_some(SourcePersistedJar {
        origins: sanitized_origins,
        learned_ua,
    })
}

fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
    }
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{seq}"));
    fs::write(&tmp, bytes).map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        crate::i18n_err::fmt1("error.sourceStoreIoFailed", e)
    })
}

enum PersistAction {
    None,
    Write(PathBuf, Vec<u8>),
    Delete(PathBuf),
}

impl PersistAction {
    fn apply(self) -> Result<(), String> {
        match self {
            PersistAction::None => Ok(()),
            PersistAction::Write(path, bytes) => write_atomic_private(&path, &bytes),
            PersistAction::Delete(path) => {
                if let Err(err) = fs::remove_file(&path) {
                    if err.kind() != std::io::ErrorKind::NotFound {
                        return Err(crate::i18n_err::fmt1("error.sourceStoreIoFailed", err));
                    }
                }
                Ok(())
            }
        }
    }
}

fn serialize_jar(jar: &SourcePersistedJar) -> Result<Vec<u8>, String> {
    let payload = PersistedSourceCookiesV2 {
        version: PERSISTED_SCHEMA_VERSION,
        origins: jar.origins.clone(),
        learned_ua: jar.learned_ua.clone(),
    };
    serde_json::to_vec(&payload)
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))
}

fn ensure_jar_loaded(source_id: &str) {
    if !is_safe_id(source_id) {
        return;
    }
    let root = {
        let g = STORE.read().unwrap_or_else(|e| e.into_inner());
        if g.root.is_none() || g.loaded.contains(source_id) {
            return;
        }
        g.root.clone()
    };
    let Some(root) = root else {
        return;
    };
    let loaded = read_jar_from_disk(&root, source_id);
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    if g.root.as_deref() == Some(root.as_path()) && !g.loaded.contains(source_id) {
        if let Some(jar) = loaded {
            g.persisted.insert(source_id.to_string(), jar);
        }
        g.loaded.insert(source_id.to_string());
    }
}

pub(crate) fn bind(app_data_dir: &Path) {
    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    g.root = Some(app_data_dir.join("sources"));
    g.routing.clear();
    g.persisted.clear();
    g.loaded.clear();
}

fn cookie_host_matches(cookie_host: &str, target_host: &str) -> bool {
    let dom = cookie_host
        .trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let host = target_host
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if dom.is_empty() || host.is_empty() {
        return false;
    }
    if host == dom {
        return true;
    }
    if host.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    host.len() > dom.len()
        && host.ends_with(&dom)
        && host.as_bytes()[host.len() - dom.len() - 1] == b'.'
}

fn evict_oldest_origin_if_full(origins: &mut BTreeMap<String, PersistedOriginEntry>, keep_key: &str) {
    if origins.contains_key(keep_key) || origins.len() < MAX_ORIGINS_PER_SOURCE {
        return;
    }
    if let Some(oldest_key) = origins
        .iter()
        .min_by_key(|(_, e)| e.updated_at)
        .map(|(k, _)| k.clone())
    {
        origins.remove(&oldest_key);
    }
}

fn collect_persisted_cookies_and_ua_locked(
    store: &ClearanceStore,
    source_id: &str,
    target_url: &url::Url,
) -> (BTreeMap<String, String>, Option<String>) {
    let mut out = BTreeMap::new();
    let Some(jar) = store.persisted.get(source_id) else {
        return (out, None);
    };
    let exact_origin = origin_string(target_url);
    let mut learned_ua: Option<String> = None;

    if let Some(entry) = jar.origins.get(&exact_origin) {
        if entry.learned_ua.is_some() {
            learned_ua = entry.learned_ua.clone();
        }
        for (k, v) in &entry.cookies {
            if out.len() >= MAX_COOKIES_PER_ORIGIN && !out.contains_key(k) {
                break;
            }
            out.insert(k.clone(), v.clone());
        }
    }

    // Also include parent-domain cookies saved under a sibling authorized origin
    // (e.g. saved for `https://example.com` while hitting `https://api.example.com`).
    if let Some(target_host) = target_url.host_str() {
        for (stored_origin, entry) in &jar.origins {
            if stored_origin == &exact_origin {
                continue;
            }
            let Ok(parsed) = url::Url::parse(stored_origin) else {
                continue;
            };
            let Some(stored_host) = parsed.host_str() else {
                continue;
            };
            if cookie_host_matches(stored_host, target_host) {
                if learned_ua.is_none() && entry.learned_ua.is_some() {
                    learned_ua = entry.learned_ua.clone();
                }
                for (k, v) in &entry.cookies {
                    if !out.contains_key(k) && out.len() < MAX_COOKIES_PER_ORIGIN {
                        out.insert(k.clone(), v.clone());
                    }
                }
            }
        }
    }

    if learned_ua.is_none() {
        learned_ua = jar.learned_ua.clone();
    }
    (out, learned_ua)
}

pub(crate) fn persisted_cookies_for_origin(
    source_id: &str,
    target_url: &url::Url,
    cookie_origins: &[String],
) -> BTreeMap<String, String> {
    if cookie_origins.is_empty() || !origin_allowed(target_url, cookie_origins) {
        return BTreeMap::new();
    }
    ensure_jar_loaded(source_id);
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());
    collect_persisted_cookies_and_ua_locked(&g, source_id, target_url).0
}

pub(crate) fn prepare_http_request(
    source_id: &str,
    target_url: &url::Url,
    cookie_origins: &[String],
    explicit_cookies: &BTreeMap<String, String>,
) -> PreparedHttpClearance {
    if cookie_origins.is_empty() || !origin_allowed(target_url, cookie_origins) {
        return PreparedHttpClearance {
            cookies: explicit_cookies.clone(),
            learned_ua: None,
            sent_cf_clearance: None,
        };
    }

    ensure_jar_loaded(source_id);
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());
    let (mut merged, learned_ua) =
        collect_persisted_cookies_and_ua_locked(&g, source_id, target_url);

    for (k, v) in explicit_cookies {
        if merged.len() < MAX_COOKIES_PER_ORIGIN || merged.contains_key(k) {
            merged.insert(k.clone(), v.clone());
        }
    }

    let sent_cf_clearance = find_cf_clearance(&merged);
    PreparedHttpClearance {
        cookies: merged,
        learned_ua,
        sent_cf_clearance,
    }
}

pub(crate) fn should_prefer_browser(source_id: &str, origin: &str) -> bool {
    let origin_key = normalize_origin_key(origin);
    let now = Instant::now();
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());
    g.routing
        .get(source_id)
        .and_then(|origins| origins.get(&origin_key))
        .is_some_and(|entry| entry.prefers_browser(now))
}

pub(crate) fn is_in_failure_cooldown(source_id: &str, origin: &str) -> bool {
    let origin_key = normalize_origin_key(origin);
    let now = Instant::now();
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());
    g.routing
        .get(source_id)
        .and_then(|origins| origins.get(&origin_key))
        .is_some_and(|entry| entry.is_in_cooldown(now))
}

fn prune_routing_locked(
    routing: &mut HashMap<String, HashMap<String, OriginRouting>>,
    now: Instant,
) {
    routing.retain(|_, origins| {
        origins.retain(|_, e| e.is_live(now));
        !origins.is_empty()
    });
}

fn ensure_routing_entry<'a>(
    routing: &'a mut HashMap<String, HashMap<String, OriginRouting>>,
    source_id: &str,
    origin_key: String,
    now: Instant,
) -> &'a mut OriginRouting {
    prune_routing_locked(routing, now);
    if !routing.contains_key(source_id) && routing.len() >= MAX_TRACKED_ROUTING_SOURCES {
        if let Some(evict_id) = routing.keys().next().cloned() {
            routing.remove(&evict_id);
        }
    }
    let origins = routing.entry(source_id.to_string()).or_default();
    if !origins.contains_key(&origin_key) && origins.len() >= MAX_ORIGINS_PER_SOURCE {
        if let Some(oldest_key) = origins
            .iter()
            .min_by_key(|(_, e)| e.updated_at)
            .map(|(k, _)| k.clone())
        {
            origins.remove(&oldest_key);
        }
    }
    origins
        .entry(origin_key)
        .or_insert_with(|| OriginRouting::new(now))
}

/// Record cookies and/or learned User-Agent captured from an in-app browser session
/// (either manual browser login capture with `replace_origin = true` or automatic
/// challenge clearance with `replace_origin = false`).
pub(crate) fn record_browser_cookies(
    source_id: &str,
    origin: &str,
    cookies: &BTreeMap<String, String>,
    user_agent: Option<&str>,
    capture_source: &str,
    replace_origin: bool,
) -> Result<(), String> {
    if !is_safe_id(source_id) {
        return Err(crate::i18n_err::key("error.sourceInvalidId"));
    }
    let origin_key = normalize_origin_key(origin);
    if !origin_key.starts_with("https://") {
        return Ok(());
    }
    let clean_ua = user_agent.and_then(sanitize_user_agent);
    let clean_cookies = sanitize_cookie_map(cookies.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    if clean_cookies.is_empty() && clean_ua.is_none() {
        return Ok(());
    }

    ensure_jar_loaded(source_id);
    let now = Instant::now();
    let now_secs = unix_secs_u64();
    let norm_source = normalize_capture_source(capture_source);

    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let persist_action = {
        let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
        prune_routing_locked(&mut g.routing, now);
        if replace_origin {
            if let Some(origins) = g.routing.get_mut(source_id) {
                origins.remove(&origin_key);
                if origins.is_empty() {
                    g.routing.remove(source_id);
                }
            }
        } else {
            let incoming_cf = find_cf_clearance(&clean_cookies);
            if let Some(origins) = g.routing.get_mut(source_id) {
                if let Some(entry) = origins.get_mut(&origin_key) {
                    if incoming_cf.is_some() && entry.rejected_clearance != incoming_cf {
                        entry.rejected_clearance = None;
                        entry.prefer_browser_until = None;
                    }
                    entry.failed_until = None;
                    entry.updated_at = now;
                    if !entry.is_live(now) {
                        origins.remove(&origin_key);
                    }
                }
                if origins.is_empty() {
                    g.routing.remove(source_id);
                }
            }
        }

        let mut changed = false;
        let jar = g.persisted.entry(source_id.to_string()).or_default();
        if clean_cookies.is_empty() {
            if let Some(ua) = clean_ua {
                if jar.learned_ua.as_ref() != Some(&ua) {
                    jar.learned_ua = Some(ua.clone());
                    changed = true;
                }
                if let Some(entry) = jar.origins.get_mut(&origin_key) {
                    if entry.learned_ua.as_ref() != Some(&ua) {
                        entry.learned_ua = Some(ua);
                        changed = true;
                    }
                }
            }
        } else if replace_origin {
            evict_oldest_origin_if_full(&mut jar.origins, &origin_key);
            jar.origins.insert(
                origin_key,
                PersistedOriginEntry {
                    cookies: clean_cookies,
                    source: norm_source,
                    updated_at: now_secs,
                    learned_ua: clean_ua.clone(),
                },
            );
            if let Some(ua) = clean_ua {
                jar.learned_ua = Some(ua);
            }
            changed = true;
        } else {
            evict_oldest_origin_if_full(&mut jar.origins, &origin_key);
            if let Some(entry) = jar.origins.get_mut(&origin_key) {
                for (k, v) in clean_cookies {
                    if entry.cookies.get(&k).map(String::as_str) != Some(v.as_str())
                        && (entry.cookies.len() < MAX_COOKIES_PER_ORIGIN
                            || entry.cookies.contains_key(&k))
                    {
                        entry.cookies.insert(k, v);
                        changed = true;
                    }
                }
                if let Some(ref ua) = clean_ua {
                    if entry.learned_ua.as_ref() != Some(ua) {
                        entry.learned_ua = Some(ua.clone());
                        changed = true;
                    }
                }
                if changed {
                    entry.updated_at = now_secs;
                }
            } else {
                jar.origins.insert(
                    origin_key,
                    PersistedOriginEntry {
                        cookies: clean_cookies,
                        source: norm_source,
                        updated_at: now_secs,
                        learned_ua: clean_ua.clone(),
                    },
                );
                changed = true;
            }
            if let Some(ua) = clean_ua {
                if jar.learned_ua.as_ref() != Some(&ua) {
                    jar.learned_ua = Some(ua);
                    changed = true;
                }
            }
        }
        g.loaded.insert(source_id.to_string());

        if changed {
            if let Some(path) = g
                .root
                .as_deref()
                .and_then(|root| cookie_file_path(root, source_id))
            {
                let bytes = serialize_jar(
                    g.persisted
                        .get(source_id)
                        .expect("persisted jar inserted above"),
                )?;
                PersistAction::Write(path, bytes)
            } else {
                PersistAction::None
            }
        } else {
            PersistAction::None
        }
    };

    persist_action.apply()
}

pub(crate) fn mark_prefer_browser(
    source_id: &str,
    origin: &str,
    rejected_cf: Option<String>,
) {
    let origin_key = normalize_origin_key(origin);
    if !origin_key.starts_with("https://") {
        return;
    }
    let now = Instant::now();
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    let entry = ensure_routing_entry(&mut g.routing, source_id, origin_key, now);
    entry.prefer_browser_until = Some(now + PREFER_BROWSER_TTL);
    entry.updated_at = now;
    if rejected_cf.is_some() {
        entry.rejected_clearance = rejected_cf;
    }
}

pub(crate) fn record_solve_failure(source_id: &str, origin: &str) {
    let origin_key = normalize_origin_key(origin);
    if !origin_key.starts_with("https://") {
        return;
    }
    let now = Instant::now();
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    let entry = ensure_routing_entry(&mut g.routing, source_id, origin_key, now);
    entry.failed_until = Some(now + SOLVE_FAILURE_COOLDOWN);
    entry.updated_at = now;
}

/// Strip ONLY `cf_clearance` (case-insensitive) from persisted cookies across all sources
/// and reset in-memory prefer-browser/cooldown state, preserving all login/session cookies.
/// Called when switching proxy nodes/modes.
pub(crate) fn clear_cf_clearance_all() {
    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (root, unloaded_ids) = {
        let g = STORE.read().unwrap_or_else(|e| e.into_inner());
        let root = g.root.clone();
        let mut unloaded = Vec::new();
        if let Some(ref dir) = root {
            if let Ok(entries) = fs::read_dir(dir) {
                for entry in entries.flatten() {
                    let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                        continue;
                    };
                    if !is_safe_id(&name) || g.loaded.contains(&name) {
                        continue;
                    }
                    if entry.path().join("cookies.json").is_file() {
                        unloaded.push(name);
                    }
                }
            }
        }
        (root, unloaded)
    };

    let mut disk_loaded: Vec<(String, Option<SourcePersistedJar>)> = Vec::new();
    if let Some(ref dir) = root {
        for sid in unloaded_ids {
            disk_loaded.push((sid.clone(), read_jar_from_disk(dir, &sid)));
        }
    }

    let actions: Vec<PersistAction> = {
        let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
        if g.root == root {
            for (sid, maybe_jar) in disk_loaded {
                if !g.loaded.contains(&sid) {
                    if let Some(jar) = maybe_jar {
                        g.persisted.insert(sid.clone(), jar);
                    }
                    g.loaded.insert(sid);
                }
            }
        }
        g.routing.clear();

        let mut actions = Vec::new();
        let mut emptied_sources = Vec::new();
        let active_root = g.root.clone();

        for (sid, jar) in &mut g.persisted {
            let mut changed = false;
            for entry in jar.origins.values_mut() {
                let before = entry.cookies.len();
                entry
                    .cookies
                    .retain(|name, _| !name.eq_ignore_ascii_case("cf_clearance"));
                if entry.cookies.len() != before {
                    changed = true;
                }
            }
            let before_origins = jar.origins.len();
            jar.origins.retain(|_, entry| !entry.cookies.is_empty());
            if jar.origins.len() != before_origins {
                changed = true;
            }
            if !changed {
                continue;
            }
            let file = active_root
                .as_deref()
                .and_then(|r| cookie_file_path(r, sid));
            if jar.origins.is_empty() {
                emptied_sources.push(sid.clone());
                if let Some(path) = file {
                    actions.push(PersistAction::Delete(path));
                }
            } else if let Some(path) = file {
                if let Ok(bytes) = serialize_jar(jar) {
                    actions.push(PersistAction::Write(path, bytes));
                }
            }
        }

        for sid in emptied_sources {
            g.persisted.remove(&sid);
        }
        actions
    };

    for action in actions {
        let _ = action.apply();
    }
}

/// Clear ONLY in-memory routing/cooldowns across all sources (used on cache clear).
/// Persisted cookies and learned User-Agents are untouched.
pub(crate) fn clear_transient_routing_all() {
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    g.routing.clear();
}

/// Clear ONLY in-memory routing/cooldowns for a single source (used on account logout
/// or before starting manual site verification). Never touches other sources.
pub(crate) fn clear_transient_routing_for_source(source_id: &str) {
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    g.routing.remove(source_id);
}

pub(crate) fn clear_origin_for_source(
    source_id: &str,
    origin: &str,
) -> Result<SourceCookieStatus, String> {
    if !is_safe_id(source_id) {
        return Err(crate::i18n_err::key("error.sourceInvalidId"));
    }
    let origin_key = normalize_origin_key(origin);
    ensure_jar_loaded(source_id);

    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let action = {
        let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
        if let Some(origins) = g.routing.get_mut(source_id) {
            origins.remove(&origin_key);
            if origins.is_empty() {
                g.routing.remove(source_id);
            }
        }
        let mut changed = false;
        let mut delete_jar = false;
        if let Some(jar) = g.persisted.get_mut(source_id) {
            if jar.origins.remove(&origin_key).is_some() {
                changed = true;
                jar.learned_ua = jar.origins.values().find_map(|e| e.learned_ua.clone());
            }
            if jar.origins.is_empty() {
                delete_jar = true;
            }
        }
        if delete_jar {
            g.persisted.remove(source_id);
        }
        g.loaded.insert(source_id.to_string());

        if !changed {
            PersistAction::None
        } else if let Some(path) = g
            .root
            .as_deref()
            .and_then(|root| cookie_file_path(root, source_id))
        {
            if delete_jar {
                PersistAction::Delete(path)
            } else if let Some(jar) = g.persisted.get(source_id) {
                PersistAction::Write(path, serialize_jar(jar)?)
            } else {
                PersistAction::Delete(path)
            }
        } else {
            PersistAction::None
        }
    };

    action.apply()?;
    Ok(status_for_source(source_id))
}

pub(crate) fn clear_all_for_source(source_id: &str) -> Result<(), String> {
    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = {
        let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
        g.routing.remove(source_id);
        g.persisted.remove(source_id);
        g.loaded.insert(source_id.to_string());
        g.root
            .as_deref()
            .and_then(|root| cookie_file_path(root, source_id))
    };
    if let Some(file) = path {
        PersistAction::Delete(file).apply()?;
    }
    Ok(())
}

pub(crate) fn clear_all_sources() -> Result<(), String> {
    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let root = {
        let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
        g.routing.clear();
        g.persisted.clear();
        g.loaded.clear();
        g.root.clone()
    };
    if let Some(dir) = root {
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(crate::i18n_err::fmt1("error.sourceStoreIoFailed", err)),
        };
        for entry in entries.flatten() {
            let cookie_path = entry.path().join("cookies.json");
            if cookie_path.exists() {
                PersistAction::Delete(cookie_path).apply()?;
            }
        }
    }
    Ok(())
}

pub(crate) fn status_for_source(source_id: &str) -> SourceCookieStatus {
    ensure_jar_loaded(source_id);
    let now = Instant::now();
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());

    let mut manual_names: HashSet<String> = HashSet::new();
    let mut clearance_names: HashSet<String> = HashSet::new();
    let mut combined_names: HashSet<String> = HashSet::new();
    let mut has_clearance = false;
    let mut has_learned_ua = false;
    let mut latest_updated_at: Option<u64> = None;
    let mut origins = Vec::new();

    if let Some(jar) = g.persisted.get(source_id) {
        if jar.learned_ua.is_some() {
            has_learned_ua = true;
        }
        for (origin, entry) in &jar.origins {
            if entry.cookies.is_empty() {
                continue;
            }
            if entry.learned_ua.is_some() {
                has_learned_ua = true;
            }
            let mut origin_has_clearance = false;
            let mut cookie_names = Vec::with_capacity(entry.cookies.len());
            let is_manual = entry.source == "manual";
            let is_auto_or_browser = entry.source == "auto" || entry.source == "browser";
            for name in entry.cookies.keys() {
                cookie_names.push(name.clone());
                let lower = name.to_ascii_lowercase();
                if lower == "cf_clearance" {
                    has_clearance = true;
                    origin_has_clearance = true;
                    clearance_names.insert(lower.clone());
                } else if is_auto_or_browser {
                    clearance_names.insert(lower.clone());
                }
                if is_manual {
                    manual_names.insert(lower.clone());
                }
                combined_names.insert(lower);
            }
            if entry.updated_at > 0 {
                latest_updated_at = Some(
                    latest_updated_at
                        .map_or(entry.updated_at, |cur| cur.max(entry.updated_at)),
                );
            }
            origins.push(SourceCookieOriginSummary {
                origin: origin.clone(),
                count: cookie_names.len(),
                cookie_names,
                has_clearance: origin_has_clearance,
                source: entry.source.clone(),
                updated_at: entry.updated_at,
            });
        }
    }

    let prefer_browser = g
        .routing
        .get(source_id)
        .is_some_and(|map| map.values().any(|entry| entry.prefers_browser(now)));

    SourceCookieStatus {
        cookie_count: combined_names.len(),
        manual_count: manual_names.len(),
        clearance_count: clearance_names.len(),
        has_clearance,
        has_learned_ua,
        prefer_browser,
        updated_at: latest_updated_at,
        origins,
    }
}

pub(crate) fn list_all_source_cookie_statuses(
    sources: &[(String, String)],
) -> Vec<SourceCookieOverviewItem> {
    let mut out = Vec::new();
    for (source_id, source_name) in sources {
        let status = status_for_source(source_id);
        if status.cookie_count > 0 {
            out.push(SourceCookieOverviewItem {
                source_id: source_id.clone(),
                source_name: source_name.clone(),
                status,
            });
        }
    }
    out.sort_by(|a, b| {
        b.status
            .updated_at
            .unwrap_or(0)
            .cmp(&a.status.updated_at.unwrap_or(0))
            .then_with(|| a.source_name.cmp(&b.source_name))
            .then_with(|| a.source_id.cmp(&b.source_id))
    });
    out
}

fn collect_authorized_fixed_origins(allowed_fixed_origins: &[String]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in allowed_fixed_origins {
        if is_wildcard_origin(raw) {
            continue;
        }
        let Ok(parsed) = crate::network_policy::parse_target(raw) else {
            continue;
        };
        if parsed.scheme() != "https" {
            continue;
        }
        let Some(host) = parsed.host_str() else {
            continue;
        };
        let key = origin_string(&parsed);
        if seen.insert(key.clone()) {
            out.push((key, host.to_ascii_lowercase()));
        }
        if out.len() >= MAX_ORIGINS_PER_SOURCE {
            break;
        }
    }
    out
}

fn strip_httponly_prefix(line: &str) -> Option<&str> {
    let prefix = line.get(..10)?;
    if prefix.eq_ignore_ascii_case("#httponly_") {
        Some(&line[10..])
    } else {
        None
    }
}

fn is_netscape_data_line_shape(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    let effective = if let Some(rest) = strip_httponly_prefix(trimmed) {
        rest
    } else if trimmed.starts_with('#') {
        return false;
    } else {
        trimmed
    };
    let mut cols = effective.split('\t');
    let (Some(domain), Some(flag), Some(_path), Some(secure), Some(exp), Some(name), Some(_val), None) = (
        cols.next(),
        cols.next(),
        cols.next(),
        cols.next(),
        cols.next(),
        cols.next(),
        cols.next(),
        cols.next(),
    ) else {
        return false;
    };
    let flag = flag.trim();
    let secure = secure.trim();
    !domain.trim().is_empty()
        && !name.trim().is_empty()
        && (flag.eq_ignore_ascii_case("true") || flag.eq_ignore_ascii_case("false"))
        && (secure.eq_ignore_ascii_case("true") || secure.eq_ignore_ascii_case("false"))
        && exp.trim().parse::<f64>().is_ok_and(f64::is_finite)
}

fn looks_like_netscape_cookies_txt(trimmed: &str) -> bool {
    let first_line_lower = trimmed
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if first_line_lower.starts_with("# netscape http cookie file")
        || first_line_lower.starts_with("# http cookie file")
    {
        return true;
    }
    trimmed.lines().any(is_netscape_data_line_shape)
}

fn parse_netscape_cookies_txt(
    trimmed: &str,
    authorized_origins: &[(String, String)],
) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {
    let now = unix_secs_f64();
    let mut by_origin: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut saw_valid_cookie = false;
    let mut saw_domain_mismatch = false;

    for raw_line in trimmed.lines() {
        let line_trimmed = raw_line.trim();
        if line_trimmed.is_empty() {
            continue;
        }
        let effective = if let Some(rest) = strip_httponly_prefix(line_trimmed) {
            rest
        } else if line_trimmed.starts_with('#') {
            continue;
        } else {
            line_trimmed
        };
        let mut cols = effective.split('\t');
        let (
            Some(domain),
            Some(flag),
            Some(_path),
            Some(secure),
            Some(exp_str),
            Some(raw_name),
            Some(raw_val),
            None,
        ) = (
            cols.next(),
            cols.next(),
            cols.next(),
            cols.next(),
            cols.next(),
            cols.next(),
            cols.next(),
            cols.next(),
        )
        else {
            continue;
        };
        let domain = domain.trim();
        let flag = flag.trim();
        let secure = secure.trim();
        let name = raw_name.trim();
        let val = raw_val.trim();
        if !(flag.eq_ignore_ascii_case("true") || flag.eq_ignore_ascii_case("false"))
            || !(secure.eq_ignore_ascii_case("true") || secure.eq_ignore_ascii_case("false"))
        {
            continue;
        }
        let Ok(exp) = exp_str.trim().parse::<f64>() else {
            continue;
        };
        if !exp.is_finite() {
            continue;
        }
        if domain.is_empty() || name.is_empty() || val.is_empty() || is_ephemeral_challenge_cookie(name) {
            continue;
        }
        if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
            continue;
        }
        if exp > 0.0 && exp <= now {
            continue;
        }
        saw_valid_cookie = true;

        let mut matched_any = false;
        for (origin_key, origin_host) in authorized_origins {
            if cookie_host_matches(domain, origin_host) {
                matched_any = true;
                let bucket = by_origin.entry(origin_key.clone()).or_default();
                if bucket.len() < MAX_COOKIES_PER_ORIGIN || bucket.contains_key(name) {
                    bucket.insert(name.to_string(), val.to_string());
                }
            }
        }
        if !matched_any {
            saw_domain_mismatch = true;
        }
    }

    if by_origin.is_empty() {
        if saw_valid_cookie && saw_domain_mismatch {
            return Err(crate::i18n_err::key("error.sourceCookieDomainMismatch"));
        }
        return Err(crate::i18n_err::key("error.sourceCookieInvalidFormat"));
    }
    Ok(by_origin)
}

fn parse_cookie_header_text(raw: &str) -> Result<BTreeMap<String, String>, String> {
    let mut body = raw.trim();
    if let Some(rest) = body
        .strip_prefix("Cookie:")
        .or_else(|| body.strip_prefix("cookie:"))
        .or_else(|| body.strip_prefix("COOKIE:"))
    {
        body = rest.trim();
    }
    let mut cookies = BTreeMap::new();
    for line in body.lines() {
        let mut line_trim = line.trim();
        if line_trim.is_empty() {
            continue;
        }
        if let Some(rest) = line_trim
            .strip_prefix("Cookie:")
            .or_else(|| line_trim.strip_prefix("cookie:"))
            .or_else(|| line_trim.strip_prefix("Set-Cookie:"))
            .or_else(|| line_trim.strip_prefix("set-cookie:"))
        {
            line_trim = rest.trim();
        }
        for part in line_trim.split(';') {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Some((raw_name, raw_val)) = trimmed.split_once('=') else {
                // Skip bare RFC 6265 flags like `HttpOnly`, `Secure`, `Partitioned`.
                if is_cookie_attribute_name(trimmed) {
                    continue;
                }
                continue;
            };
            let name = raw_name.trim();
            let val = raw_val.trim();
            if name.is_empty()
                || val.is_empty()
                || is_cookie_attribute_name(name)
                || is_ephemeral_challenge_cookie(name)
            {
                continue;
            }
            if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
                continue;
            }
            if cookies.len() >= MAX_COOKIES_PER_ORIGIN && !cookies.contains_key(name) {
                break;
            }
            cookies.insert(name.to_string(), val.to_string());
        }
    }
    if cookies.is_empty() {
        return Err(crate::i18n_err::key("error.sourceCookieInvalidFormat"));
    }
    Ok(cookies)
}

fn parse_manual_cookie_input(
    raw: &str,
    authorized_origins: &[(String, String)],
) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.sourceCookieInputEmpty"));
    }
    if trimmed.len() > MAX_IMPORT_INPUT_BYTES {
        return Err(crate::i18n_err::key("error.sourceCookieInputTooLarge"));
    }

    if trimmed.starts_with('[') {
        let entries: Vec<ImportedCookieEntry> = serde_json::from_str(trimmed)
            .map_err(|_| crate::i18n_err::key("error.sourceCookieInvalidFormat"))?;
        let now = unix_secs_f64();
        let mut by_origin: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
        let mut saw_valid_cookie = false;
        let mut saw_domain_mismatch = false;

        for item in entries {
            let name = item.name.trim();
            let val = item.value.trim();
            if name.is_empty() || val.is_empty() || is_ephemeral_challenge_cookie(name) {
                continue;
            }
            if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
                continue;
            }
            let exp = item.expiration_date.or(item.expires);
            if let Some(ts) = exp {
                if ts > 0.0 && ts <= now {
                    continue;
                }
            }
            saw_valid_cookie = true;

            let domain_trimmed = item
                .domain
                .as_deref()
                .map(str::trim)
                .filter(|d| !d.is_empty());
            let mut matched_any = false;
            for (origin_key, origin_host) in authorized_origins {
                let matches = match domain_trimmed {
                    Some(dom) => cookie_host_matches(dom, origin_host),
                    None => true,
                };
                if matches {
                    matched_any = true;
                    let bucket = by_origin.entry(origin_key.clone()).or_default();
                    if bucket.len() < MAX_COOKIES_PER_ORIGIN || bucket.contains_key(name) {
                        bucket.insert(name.to_string(), val.to_string());
                    }
                }
            }
            if !matched_any && domain_trimmed.is_some() {
                saw_domain_mismatch = true;
            }
        }

        if by_origin.is_empty() {
            if saw_valid_cookie && saw_domain_mismatch {
                return Err(crate::i18n_err::key("error.sourceCookieDomainMismatch"));
            }
            return Err(crate::i18n_err::key("error.sourceCookieInvalidFormat"));
        }
        return Ok(by_origin);
    }

    if looks_like_netscape_cookies_txt(trimmed) {
        return parse_netscape_cookies_txt(trimmed, authorized_origins);
    }

    let parsed = parse_cookie_header_text(trimmed)?;
    let mut by_origin = BTreeMap::new();
    for (origin_key, _) in authorized_origins {
        by_origin.insert(origin_key.clone(), parsed.clone());
    }
    Ok(by_origin)
}

pub(crate) fn import_manual_cookies(
    source_id: &str,
    raw: &str,
    allowed_fixed_origins: &[String],
) -> Result<SourceCookieStatus, String> {
    if !is_safe_id(source_id) {
        return Err(crate::i18n_err::key("error.sourceInvalidId"));
    }
    let authorized = collect_authorized_fixed_origins(allowed_fixed_origins);
    if authorized.is_empty() {
        return Err(crate::i18n_err::key("error.sourceBrowserNoOrigin"));
    }
    let imported = parse_manual_cookie_input(raw, &authorized)?;

    ensure_jar_loaded(source_id);
    let now_secs = unix_secs_u64();
    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let action = {
        let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
        let jar = g.persisted.entry(source_id.to_string()).or_default();
        for (origin_key, cookies) in imported {
            evict_oldest_origin_if_full(&mut jar.origins, &origin_key);
            jar.origins.insert(
                origin_key,
                PersistedOriginEntry {
                    cookies,
                    source: "manual".to_string(),
                    updated_at: now_secs,
                    learned_ua: None,
                },
            );
        }
        g.loaded.insert(source_id.to_string());
        // Keep source-level learned_ua only if another remaining origin still carries one.
        if let Some(jar) = g.persisted.get_mut(source_id) {
            jar.learned_ua = jar.origins.values().find_map(|e| e.learned_ua.clone());
        }
        // Clear stale routing/cooldowns so newly imported cookies take effect immediately.
        g.routing.remove(source_id);

        if let Some(path) = g
            .root
            .as_deref()
            .and_then(|root| cookie_file_path(root, source_id))
        {
            let bytes = serialize_jar(
                g.persisted
                    .get(source_id)
                    .expect("persisted jar inserted above"),
            )?;
            PersistAction::Write(path, bytes)
        } else {
            PersistAction::None
        }
    };

    action.apply()?;
    Ok(status_for_source(source_id))
}

pub(crate) fn export_source_cookies_for_lan(
    source_id: &str,
) -> Result<Option<LanSourceCookiesBundle>, String> {
    if !is_safe_id(source_id) {
        return Err(crate::i18n_err::key("error.sourceInvalidId"));
    }
    ensure_jar_loaded(source_id);
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());
    let Some(jar) = g.persisted.get(source_id) else {
        return Ok(None);
    };
    let mut origins: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut updated_at = 0u64;
    let mut learned_ua = jar.learned_ua.clone();
    for (origin, entry) in &jar.origins {
        if entry.cookies.is_empty() {
            continue;
        }
        if learned_ua.is_none() && entry.learned_ua.is_some() {
            learned_ua = entry.learned_ua.clone();
        }
        updated_at = updated_at.max(entry.updated_at);
        origins.insert(origin.clone(), entry.cookies.clone());
    }
    if origins.is_empty() {
        return Ok(None);
    }
    if updated_at == 0 {
        updated_at = unix_secs_u64();
    }
    Ok(Some(LanSourceCookiesBundle {
        source_id: source_id.to_string(),
        origins,
        learned_ua,
        updated_at,
    }))
}

pub(crate) fn import_lan_cookies(
    source_id: &str,
    bundle: LanSourceCookiesBundle,
    allowed_fixed_origins: &[String],
) -> Result<SourceCookieStatus, String> {
    if !is_safe_id(source_id) {
        return Err(crate::i18n_err::key("error.sourceInvalidId"));
    }
    if !bundle.source_id.is_empty() && bundle.source_id != source_id {
        return Err(crate::i18n_err::key("error.sourceInvalidId"));
    }
    if allowed_fixed_origins.is_empty() {
        return Err(crate::i18n_err::key("error.sourceBrowserNoOrigin"));
    }
    if bundle.origins.is_empty() {
        return Err(crate::i18n_err::key("error.sourceCookieInputEmpty"));
    }

    let mut validated: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut saw_valid_cookie = false;
    let mut saw_domain_mismatch = false;

    for (raw_origin, raw_cookies) in bundle.origins {
        let clean_cookies = sanitize_cookie_map(
            raw_cookies.iter().map(|(k, v)| (k.as_str(), v.as_str())),
        );
        if clean_cookies.is_empty() {
            continue;
        }
        saw_valid_cookie = true;
        let Ok(parsed) = crate::network_policy::parse_target(&raw_origin) else {
            saw_domain_mismatch = true;
            continue;
        };
        if parsed.scheme() != "https" || !origin_allowed(&parsed, allowed_fixed_origins) {
            saw_domain_mismatch = true;
            continue;
        }
        let origin_key = origin_string(&parsed);
        if validated.len() >= MAX_ORIGINS_PER_SOURCE && !validated.contains_key(&origin_key) {
            continue;
        }
        validated.insert(origin_key, clean_cookies);
    }

    if validated.is_empty() {
        if saw_valid_cookie && saw_domain_mismatch {
            return Err(crate::i18n_err::key("error.sourceCookieDomainMismatch"));
        }
        return Err(crate::i18n_err::key("error.sourceCookieInvalidFormat"));
    }

    let clean_ua = bundle.learned_ua.as_deref().and_then(sanitize_user_agent);
    let now_secs = unix_secs_u64();

    ensure_jar_loaded(source_id);
    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let action = {
        let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
        let jar = g.persisted.entry(source_id.to_string()).or_default();
        for (origin_key, cookies) in validated {
            evict_oldest_origin_if_full(&mut jar.origins, &origin_key);
            jar.origins.insert(
                origin_key,
                PersistedOriginEntry {
                    cookies,
                    source: "lan".to_string(),
                    updated_at: now_secs,
                    learned_ua: clean_ua.clone(),
                },
            );
        }
        if let Some(ua) = clean_ua {
            jar.learned_ua = Some(ua);
        }
        g.loaded.insert(source_id.to_string());
        // Clear stale routing/cooldowns so newly synced cookies take effect immediately.
        g.routing.remove(source_id);

        if let Some(path) = g
            .root
            .as_deref()
            .and_then(|root| cookie_file_path(root, source_id))
        {
            let bytes = serialize_jar(
                g.persisted
                    .get(source_id)
                    .expect("persisted jar inserted above"),
            )?;
            PersistAction::Write(path, bytes)
        } else {
            PersistAction::None
        }
    };

    action.apply()?;
    Ok(status_for_source(source_id))
}
