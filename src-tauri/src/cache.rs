//! Selective WebView & media cache maintenance with configurable limits.
//!
//! `clear_all_browsing_data` is intentionally not used: it also removes cookies,
//! local/session storage and other account state. Each platform purges only HTTP
//! or media disk/memory caches without touching login, favorites, history, or preferences.

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const DEFAULT_LIMIT_MB: u64 = 128;
const MIN_FINITE_LIMIT_MB: u64 = 32;
const MAX_FINITE_LIMIT_MB: u64 = 65536;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CacheBucketLimits {
    pub img_items: Option<usize>,
    pub img_bytes: Option<usize>,
    pub seg_items: Option<usize>,
    pub seg_bytes: Option<usize>,
    pub key_items: Option<usize>,
    pub key_bytes: Option<usize>,
    pub pl_items: Option<usize>,
    pub pl_bytes: Option<usize>,
}

static CACHE_LIMIT_MB: AtomicU64 = AtomicU64::new(DEFAULT_LIMIT_MB);
static CACHE_CONFIG_PATH: Lazy<Mutex<Option<PathBuf>>> = Lazy::new(|| Mutex::new(None));

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheConfigFile {
    limit_mb: u64,
}

pub fn current_limit_mb() -> u64 {
    CACHE_LIMIT_MB.load(Ordering::Acquire)
}

fn normalize_limit_mb(limit_mb: u64) -> Option<u64> {
    if limit_mb == 0 || (MIN_FINITE_LIMIT_MB..=MAX_FINITE_LIMIT_MB).contains(&limit_mb) {
        Some(limit_mb)
    } else {
        None
    }
}

pub fn bucket_limits(limit_mb: u64) -> CacheBucketLimits {
    if limit_mb == 0 {
        return CacheBucketLimits {
            img_items: None,
            img_bytes: None,
            seg_items: None,
            seg_bytes: None,
            key_items: None,
            key_bytes: None,
            pl_items: None,
            pl_bytes: None,
        };
    }
    let total = usize::try_from(limit_mb)
        .unwrap_or(MAX_FINITE_LIMIT_MB as usize)
        .saturating_mul(1024 * 1024);
    let img_bytes = (total * 40 / 100).max(4 * 1024 * 1024);
    let seg_bytes = (total * 53 / 100).max(8 * 1024 * 1024);
    let key_bytes = (total * 35 / 1000).max((512 * 1024).max(total.min(4 * 1024 * 1024) / 2));
    let pl_bytes = total
        .saturating_sub(img_bytes.saturating_add(seg_bytes).saturating_add(key_bytes))
        .max(512 * 1024);
    CacheBucketLimits {
        img_items: Some((img_bytes / (200 * 1024)).max(120)),
        img_bytes: Some(img_bytes),
        seg_items: Some((seg_bytes / (1024 * 1024)).max(24)),
        seg_bytes: Some(seg_bytes),
        key_items: Some((key_bytes / 16384).max(120)),
        key_bytes: Some(key_bytes),
        pl_items: Some((pl_bytes / 16384).max(60)),
        pl_bytes: Some(pl_bytes),
    }
}

pub fn max_segment_item_bytes() -> usize {
    match current_limit_mb() {
        0 => 64 * 1024 * 1024,
        512.. => 16 * 1024 * 1024,
        256.. => 8 * 1024 * 1024,
        _ => 4 * 1024 * 1024,
    }
}

pub fn bind(data_dir: &Path) {
    let path = data_dir.join("cache.json");
    let loaded = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<CacheConfigFile>(&bytes).ok())
        .and_then(|cfg| normalize_limit_mb(cfg.limit_mb))
        .unwrap_or(DEFAULT_LIMIT_MB);
    if let Ok(mut guard) = CACHE_CONFIG_PATH.lock() {
        *guard = Some(path);
    }
    CACHE_LIMIT_MB.store(loaded, Ordering::Release);
    crate::media::apply_cache_limits(&bucket_limits(loaded));
}

fn persist_limit_mb(limit_mb: u64) -> Result<(), String> {
    let path = CACHE_CONFIG_PATH
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    let Some(path) = path else {
        return Ok(());
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let bytes = serde_json::to_vec_pretty(&CacheConfigFile { limit_mb })
        .map_err(|e| crate::i18n_err::fmt1("error.cacheSerializeFailed", e))?;
    let tmp = path.with_extension("json.tmp");
    if let Err(err) = std::fs::write(&tmp, &bytes) {
        return Err(crate::i18n_err::fmt1("error.cacheWriteFailed", err));
    }
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        crate::i18n_err::fmt1("error.cacheSaveFailed", e)
    })
}

pub fn set_limit_mb(app: &tauri::AppHandle, limit_mb: u64) -> Result<CacheStatsReport, String> {
    let valid = normalize_limit_mb(limit_mb)
        .ok_or_else(|| crate::i18n_err::key("error.cacheLimitRangeInvalid"))?;
    persist_limit_mb(valid)?;
    CACHE_LIMIT_MB.store(valid, Ordering::Release);
    crate::media::apply_cache_limits(&bucket_limits(valid));
    Ok(cache_stats(app))
}

const DEFERRED_DROP_MIN_BYTES: usize = 64 * 1024;
const MAX_DEFERRED_DROP_BYTES: usize = 64 * 1024 * 1024;

struct DeferredDropQueue {
    items: Vec<Box<dyn std::any::Any + Send>>,
    bytes: usize,
    draining: bool,
}

static DEFERRED_DROP: Lazy<Mutex<DeferredDropQueue>> = Lazy::new(|| {
    Mutex::new(DeferredDropQueue {
        items: Vec::new(),
        bytes: 0,
        draining: false,
    })
});

struct DeferredDrainGuard {
    active: bool,
}

impl Drop for DeferredDrainGuard {
    fn drop(&mut self) {
        if self.active {
            let batch = {
                let mut q = DEFERRED_DROP.lock().unwrap_or_else(|e| e.into_inner());
                q.bytes = 0;
                q.draining = false;
                std::mem::take(&mut q.items)
            };
            drop(batch);
        }
    }
}

fn drain_deferred_drops(mut guard: DeferredDrainGuard) {
    loop {
        let batch = {
            let mut q = DEFERRED_DROP.lock().unwrap_or_else(|e| e.into_inner());
            if q.items.is_empty() {
                q.bytes = 0;
                q.draining = false;
                guard.active = false;
                return;
            }
            q.bytes = 0;
            std::mem::take(&mut q.items)
        };
        drop(batch);
    }
}

/// Offload large evicted cache buffers (`>= 64 KiB`) onto a single-flight Tokio blocking
/// drainer so callers never stall on `munmap` / allocator teardown while holding cache mutexes.
#[inline(never)]
fn defer_drop<T: Send + 'static>(payload: T, bytes: usize) {
    let Some(handle) = crate::runtime_handle() else {
        drop(payload);
        return;
    };
    let boxed: Box<dyn std::any::Any + Send> = Box::new(payload);
    let mut rejected = None;
    let mut spawn_guard = None;
    {
        let mut q = DEFERRED_DROP.lock().unwrap_or_else(|e| e.into_inner());
        if !q.items.is_empty() && q.bytes.saturating_add(bytes) > MAX_DEFERRED_DROP_BYTES {
            rejected = Some(boxed);
        } else {
            q.items.push(boxed);
            q.bytes = q.bytes.saturating_add(bytes);
            if !q.draining {
                q.draining = true;
                spawn_guard = Some(DeferredDrainGuard { active: true });
            }
        }
    }
    drop(rejected);
    if let Some(guard) = spawn_guard {
        handle.spawn_blocking(move || drain_deferred_drops(guard));
    }
}

struct LruNode<V> {
    key: Arc<str>,
    value: V,
    bytes: usize,
    prev: Option<usize>,
    next: Option<usize>,
}

/// Bounded or unlimited in-memory cache with automatic O(1) LRU eviction when capped.
pub struct LruCache<V> {
    index: HashMap<Arc<str>, usize>,
    nodes: Vec<Option<LruNode<V>>>,
    free: Vec<usize>,
    head: Option<usize>,
    tail: Option<usize>,
    total_bytes: usize,
    max_items: Option<usize>,
    max_bytes: Option<usize>,
}

impl<V> LruCache<V> {
    pub fn new(max_items: usize, max_bytes: usize) -> Self {
        Self {
            index: HashMap::new(),
            nodes: Vec::new(),
            free: Vec::new(),
            head: None,
            tail: None,
            total_bytes: 0,
            max_items: Some(max_items),
            max_bytes: Some(max_bytes),
        }
    }

    fn detach(&mut self, idx: usize) {
        let (prev, next) = {
            let Some(node) = self.nodes[idx].as_mut() else {
                return;
            };
            (node.prev.take(), node.next.take())
        };
        match prev {
            Some(p) => {
                if let Some(prev_node) = self.nodes[p].as_mut() {
                    prev_node.next = next;
                }
            }
            None => self.head = next,
        }
        match next {
            Some(n) => {
                if let Some(next_node) = self.nodes[n].as_mut() {
                    next_node.prev = prev;
                }
            }
            None => self.tail = prev,
        }
    }

    fn push_front(&mut self, idx: usize) {
        let old_head = self.head;
        if let Some(node) = self.nodes[idx].as_mut() {
            node.prev = None;
            node.next = old_head;
        }
        match old_head {
            Some(h) => {
                if let Some(head_node) = self.nodes[h].as_mut() {
                    head_node.prev = Some(idx);
                }
            }
            None => self.tail = Some(idx),
        }
        self.head = Some(idx);
    }

    fn move_to_front(&mut self, idx: usize) {
        if self.head == Some(idx) {
            return;
        }
        self.detach(idx);
        self.push_front(idx);
    }

    fn pop_lru_node(&mut self) -> Option<LruNode<V>> {
        let idx = self.tail?;
        self.detach(idx);
        let node = self.nodes[idx].take();
        if let Some(ref evicted) = node {
            self.index.remove(&evicted.key);
            self.total_bytes = self.total_bytes.saturating_sub(evicted.bytes);
        }
        self.free.push(idx);
        node
    }

    pub fn set_limits(&mut self, max_items: Option<usize>, max_bytes: Option<usize>)
    where
        V: Send + 'static,
    {
        self.max_items = max_items;
        self.max_bytes = max_bytes;
        let mut evicted = Vec::new();
        let mut evicted_bytes = 0usize;
        self.evict_excess(false, 0, &mut evicted, &mut evicted_bytes);
        if self.index.is_empty() {
            self.nodes.clear();
            self.free.clear();
        }
        if evicted_bytes >= DEFERRED_DROP_MIN_BYTES {
            defer_drop(evicted, evicted_bytes);
        }
    }

    fn evict_excess(
        &mut self,
        reserve_slot: bool,
        incoming_bytes: usize,
        evicted: &mut Vec<LruNode<V>>,
        evicted_bytes: &mut usize,
    ) {
        let slot = usize::from(reserve_slot);
        while !self.index.is_empty()
            && (self
                .max_items
                .is_some_and(|m| self.index.len().saturating_add(slot) > m)
                || self
                    .max_bytes
                    .is_some_and(|m| self.total_bytes.saturating_add(incoming_bytes) > m))
        {
            let Some(node) = self.pop_lru_node() else {
                break;
            };
            *evicted_bytes = evicted_bytes.saturating_add(node.bytes);
            evicted.push(node);
        }
    }

    pub fn contains(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    pub fn get(&mut self, key: &str) -> Option<V>
    where
        V: Clone,
    {
        let idx = *self.index.get(key)?;
        self.move_to_front(idx);
        self.nodes[idx].as_ref().map(|node| node.value.clone())
    }

    pub fn insert(&mut self, key: String, value: V, bytes: usize)
    where
        V: Send + 'static,
    {
        if self.max_items == Some(0) || self.max_bytes.is_some_and(|m| bytes > m) {
            if bytes >= DEFERRED_DROP_MIN_BYTES {
                defer_drop(value, bytes);
            }
            return;
        }
        let mut evicted = Vec::new();
        let mut evicted_bytes = 0usize;
        if let Some(old_idx) = self.index.remove(key.as_str()) {
            self.detach(old_idx);
            if let Some(old) = self.nodes[old_idx].take() {
                self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
                evicted_bytes = evicted_bytes.saturating_add(old.bytes);
                evicted.push(old);
            }
            self.free.push(old_idx);
        }
        self.evict_excess(true, bytes, &mut evicted, &mut evicted_bytes);
        let key_arc: Arc<str> = Arc::from(key);
        let node = LruNode {
            key: Arc::clone(&key_arc),
            value,
            bytes,
            prev: None,
            next: None,
        };
        let idx = if let Some(slot) = self.free.pop() {
            self.nodes[slot] = Some(node);
            slot
        } else {
            let slot = self.nodes.len();
            self.nodes.push(Some(node));
            slot
        };
        self.push_front(idx);
        self.index.insert(key_arc, idx);
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        if evicted_bytes >= DEFERRED_DROP_MIN_BYTES {
            defer_drop(evicted, evicted_bytes);
        }
    }

    #[cfg(test)]
    pub fn remove(&mut self, key: &str) {
        if let Some(idx) = self.index.remove(key) {
            self.detach(idx);
            if let Some(node) = self.nodes[idx].take() {
                self.total_bytes = self.total_bytes.saturating_sub(node.bytes);
            }
            self.free.push(idx);
        }
    }

    pub fn clear(&mut self)
    where
        V: Send + 'static,
    {
        let evicted_bytes = self.total_bytes;
        let old_index = std::mem::take(&mut self.index);
        let old_nodes = std::mem::take(&mut self.nodes);
        self.free.clear();
        self.head = None;
        self.tail = None;
        self.total_bytes = 0;
        if evicted_bytes >= DEFERRED_DROP_MIN_BYTES {
            defer_drop((old_index, old_nodes), evicted_bytes);
        }
    }

    pub fn stats(&self) -> (usize, usize, usize) {
        (
            self.index.len(),
            self.total_bytes,
            self.max_bytes.unwrap_or(0),
        )
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStatsReport {
    pub used_bytes: u64,
    pub memory_bytes: u64,
    pub disk_bytes: u64,
    pub limit_bytes: u64,
    pub limit_mb: u64,
    pub unlimited: bool,
    pub image_count: usize,
    pub segment_count: usize,
    pub playlist_count: usize,
}

fn dir_bytes_recursive(dir: &Path, depth: usize) -> u64 {
    if depth > 8 {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_file() {
            if let Ok(meta) = entry.metadata() {
                total = total.saturating_add(meta.len());
            }
        } else if ft.is_dir() {
            total = total.saturating_add(dir_bytes_recursive(&entry.path(), depth + 1));
        }
    }
    total
}

#[cfg(any(
    target_os = "linux",
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
fn remove_dir_contents_best_effort(dir: &Path, skip_top_names: &[&str]) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
            if skip_top_names
                .iter()
                .any(|skip| name.eq_ignore_ascii_case(skip) || name.to_ascii_lowercase().starts_with(skip))
            {
                continue;
            }
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            let _ = std::fs::remove_file(&path);
        } else if meta.is_dir() {
            let _ = std::fs::remove_dir_all(&path);
        } else {
            let _ = std::fs::remove_file(&path);
        }
    }
}

#[cfg(target_env = "ohos")]
const OHOS_ARKWEB_CACHE_SUBDIRS: &[&str] = &[
    "web/Cache",
    "web/Code Cache",
    "web/GPUCache",
];

const DISK_CACHE_STATS_TTL: Duration = Duration::from_secs(2);

struct DiskCacheStatsEntry {
    dir: PathBuf,
    bytes: u64,
    measured_at: Instant,
}

static DISK_CACHE_STATS: Lazy<Mutex<Option<DiskCacheStatsEntry>>> = Lazy::new(|| Mutex::new(None));

fn invalidate_disk_cache_stats() {
    *DISK_CACHE_STATS.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

fn measure_disk_cache_bytes(cache_dir: &Path) -> u64 {
    #[cfg(target_os = "windows")]
    {
        // On Windows, app_cache_dir() equals %LOCALAPPDATA%\<id>, which also contains
        // EBWebView/Default/Local Storage & Cookies. Measure only pure cache subdirectories.
        let targets = [
            cache_dir.join("updates"),
            cache_dir.join("EBWebView/Default/Cache/Cache_Data"),
            cache_dir.join("EBWebView/Default/Code Cache"),
            cache_dir.join("EBWebView/Default/GPUCache"),
        ];
        targets
            .into_iter()
            .map(|p| dir_bytes_recursive(&p, 0))
            .sum()
    }
    #[cfg(target_env = "ohos")]
    {
        // On HarmonyOS, app_cache_dir() contains ArkWeb's `web/` profile (Local Storage,
        // Session Storage, IndexedDB, Cookies). Measure only non-web entries plus pure
        // ArkWeb HTTP/Code/GPU cache subdirectories to stay aligned with clear_all().
        let mut total = 0u64;
        if let Ok(entries) = std::fs::read_dir(cache_dir) {
            for entry in entries.flatten() {
                if entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case("web") || name.to_ascii_lowercase().starts_with("web"))
                {
                    continue;
                }
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                if ft.is_file() {
                    if let Ok(meta) = entry.metadata() {
                        total = total.saturating_add(meta.len());
                    }
                } else if ft.is_dir() {
                    total = total.saturating_add(dir_bytes_recursive(&entry.path(), 1));
                }
            }
        }
        for sub in OHOS_ARKWEB_CACHE_SUBDIRS {
            total = total.saturating_add(dir_bytes_recursive(&cache_dir.join(sub), 0));
        }
        total
    }
    #[cfg(not(any(target_os = "windows", target_env = "ohos")))]
    {
        dir_bytes_recursive(cache_dir, 0)
    }
}

fn disk_cache_bytes(app: &tauri::AppHandle) -> u64 {
    use tauri::Manager;
    let Ok(cache_dir) = app.path().app_cache_dir() else {
        return 0;
    };
    {
        let guard = DISK_CACHE_STATS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref entry) = *guard {
            if entry.dir == cache_dir && entry.measured_at.elapsed() < DISK_CACHE_STATS_TTL {
                return entry.bytes;
            }
        }
    }
    let bytes = measure_disk_cache_bytes(&cache_dir);
    let mut guard = DISK_CACHE_STATS.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(DiskCacheStatsEntry {
        dir: cache_dir,
        bytes,
        measured_at: Instant::now(),
    });
    bytes
}

pub fn cache_stats(app: &tauri::AppHandle) -> CacheStatsReport {
    let (image_count, segment_count, playlist_count, mem_used, _mem_limit) =
        crate::media::cache_stats();
    let disk_used = disk_cache_bytes(app);
    let limit_mb = current_limit_mb();
    let unlimited = limit_mb == 0;
    let limit_bytes = if unlimited {
        0
    } else {
        limit_mb.saturating_mul(1024 * 1024)
    };
    CacheStatsReport {
        used_bytes: mem_used.saturating_add(disk_used),
        memory_bytes: mem_used,
        disk_bytes: disk_used,
        limit_bytes,
        limit_mb,
        unlimited,
        image_count,
        segment_count,
        playlist_count,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheClearReport {
    /// Whether a platform WebView HTTP/media cache was selectively cleared.
    pub web_cache: bool,
    pub platform: &'static str,
    pub freed_bytes: u64,
    pub remaining_bytes: u64,
}

pub async fn clear_all(webview: &tauri::Webview) -> Result<CacheClearReport, String> {
    use tauri::Manager;
    let app = webview.app_handle().clone();
    let app_before = app.clone();
    let before = tokio::task::spawn_blocking(move || cache_stats(&app_before).used_bytes)
        .await
        .unwrap_or(0);
    crate::media::clear_caches();
    crate::source::browser_fetch::clear_all(Some(&app));
    crate::source::clearance::clear_transient_routing_all();
    let cache_dir = app.path().app_cache_dir().ok();

    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    let web_cache = {
        linux::clear(webview).await?;
        if let Some(dir) = cache_dir {
            let _ = tokio::task::spawn_blocking(move || {
                crate::updater::cleanup_tv_updates(&dir);
                remove_dir_contents_best_effort(&dir, &["webkit"]);
            })
            .await;
        }
        true
    };

    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let web_cache = {
        apple::clear();
        if let Some(dir) = cache_dir {
            let _ = tokio::task::spawn_blocking(move || {
                crate::updater::cleanup_tv_updates(&dir);
                remove_dir_contents_best_effort(&dir, &[]);
            })
            .await;
        }
        true
    };

    #[cfg(target_os = "windows")]
    let web_cache = {
        if let Some(dir) = cache_dir {
            let _ = tokio::task::spawn_blocking(move || {
                crate::updater::cleanup_tv_updates(&dir);
                // Only remove WebView2 disk/code/GPU cache folders; never touch Local Storage or Cookies.
                for sub in [
                    "EBWebView/Default/Cache/Cache_Data",
                    "EBWebView/Default/Code Cache",
                    "EBWebView/Default/GPUCache",
                ] {
                    remove_dir_contents_best_effort(&dir.join(sub), &[]);
                }
            })
            .await;
        }
        true
    };

    #[cfg(target_os = "android")]
    let web_cache = {
        if let Some(dir) = cache_dir {
            let _ = tokio::task::spawn_blocking(move || {
                crate::updater::cleanup_tv_updates(&dir);
                // Live Chromium WebView HTTP cache is cleared via MainActivity's WebView.clearCache(true).
                remove_dir_contents_best_effort(&dir, &["webview"]);
            })
            .await;
        }
        false
    };

    #[cfg(target_env = "ohos")]
    let web_cache = {
        if let Some(dir) = cache_dir {
            let _ = tokio::task::spawn_blocking(move || {
                crate::updater::cleanup_tv_updates(&dir);
                // Preserve ArkWeb Local Storage, Session Storage, IndexedDB, and Cookies under `web/`
                // (Invariant 7); clear only non-web cache entries and ArkWeb's pure HTTP/Code/GPU caches.
                remove_dir_contents_best_effort(&dir, &["web"]);
                for sub in OHOS_ARKWEB_CACHE_SUBDIRS {
                    remove_dir_contents_best_effort(&dir.join(sub), &[]);
                }
            })
            .await;
        }
        true
    };

    #[cfg(not(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "ios",
        target_os = "windows",
        target_os = "android"
    )))]
    let web_cache = {
        if let Some(dir) = cache_dir {
            let _ = tokio::task::spawn_blocking(move || {
                crate::updater::cleanup_tv_updates(&dir);
            })
            .await;
        }
        false
    };

    invalidate_disk_cache_stats();
    let app_after = app.clone();
    let after = tokio::task::spawn_blocking(move || cache_stats(&app_after).used_bytes)
        .await
        .unwrap_or(0);
    #[cfg(target_env = "ohos")]
    let platform = "harmony";
    #[cfg(not(target_env = "ohos"))]
    let platform = std::env::consts::OS;
    Ok(CacheClearReport {
        web_cache,
        platform,
        freed_bytes: before.saturating_sub(after),
        remaining_bytes: after,
    })
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod apple {
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};

    pub(super) fn clear() {
        if let Some(cls) = AnyClass::get(c"NSURLCache") {
            let shared: Option<Retained<AnyObject>> = unsafe { msg_send![cls, sharedURLCache] };
            if let Some(cache) = shared {
                let _: () = unsafe { msg_send![&*cache, removeAllCachedResponses] };
            }
        }
    }
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
mod linux {
    use std::time::Duration;
    use webkit2gtk::{WebViewExt, WebsiteDataManagerExtManual, WebsiteDataTypes};

    fn safe_cache_types() -> WebsiteDataTypes {
        // Deliberately excludes COOKIES, LOCAL_STORAGE, SESSION_STORAGE,
        // INDEXEDDB_DATABASES, SERVICE_WORKER_REGISTRATIONS and HSTS.
        WebsiteDataTypes::MEMORY_CACHE
            | WebsiteDataTypes::DISK_CACHE
            | WebsiteDataTypes::OFFLINE_APPLICATION_CACHE
    }

    pub(super) async fn clear(webview: &tauri::Webview) -> Result<(), String> {
        let (done, result) = tokio::sync::oneshot::channel();
        webview
            .with_webview(move |platform| {
                let Some(manager) = platform.inner().website_data_manager() else {
                    let _ = done.send(Err(crate::i18n_err::key("error.webkitDataManagerUnavailable")));
                    return;
                };
                manager.clear(
                    safe_cache_types(),
                    webkit2gtk::glib::TimeSpan::from_seconds(0),
                    None::<&webkit2gtk::gio::Cancellable>,
                    move |outcome| {
                        let _ = done.send(outcome.map_err(|error| error.to_string()));
                    },
                );
            })
            .map_err(|error| crate::i18n_err::fmt1("error.webviewAccessFailed", error))?;

        match tokio::time::timeout(Duration::from_secs(20), result).await {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(error))) => Err(crate::i18n_err::fmt1("error.webkitCacheClearFailed", error)),
            Ok(Err(_)) => Err(crate::i18n_err::key("error.webkitCacheClearNoResult")),
            Err(_) => Err(crate::i18n_err::key("error.webkitCacheClearTimeout")),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::safe_cache_types;
        use webkit2gtk::WebsiteDataTypes;

        #[test]
        fn selective_clear_never_includes_account_or_preference_storage() {
            let types = safe_cache_types();
            assert!(types.contains(WebsiteDataTypes::MEMORY_CACHE));
            assert!(types.contains(WebsiteDataTypes::DISK_CACHE));
            assert!(!types.intersects(
                WebsiteDataTypes::COOKIES
                    | WebsiteDataTypes::LOCAL_STORAGE
                    | WebsiteDataTypes::SESSION_STORAGE
                    | WebsiteDataTypes::INDEXEDDB_DATABASES
                    | WebsiteDataTypes::SERVICE_WORKER_REGISTRATIONS
                    | WebsiteDataTypes::HSTS_CACHE
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::CacheClearReport;

    #[test]
    fn report_matches_frontend_camel_case_contract() {
        let value = serde_json::to_value(CacheClearReport {
            web_cache: true,
            platform: "linux",
            freed_bytes: 2048,
            remaining_bytes: 0,
        })
        .unwrap();
        assert_eq!(value["webCache"], true);
        assert_eq!(value["platform"], "linux");
        assert_eq!(value["freedBytes"], 2048);
        assert_eq!(value["remainingBytes"], 0);
    }
}
