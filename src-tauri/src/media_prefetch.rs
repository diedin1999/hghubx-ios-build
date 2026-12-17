//! Concurrent HLS segment/key lookahead prefetch into the local media cache.
//!
//! hls.js downloads one media fragment at a time, leaving fast links idle between
//! segments and after seeks. When Rust rewrites a media playlist or serves a
//! segment, this module schedules a bounded lookahead window into `KEY_CACHE` /
//! `SEG_CACHE` via `media::load_segment_raw`, sharing single-flight coalescing
//! and cancelling queued work per playlist/stream group while skipping
//! `#EXT-X-BYTERANGE` and oversized uncacheable segments.

use once_cell::sync::Lazy;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Semaphore;
use tokio::task::AbortHandle;

const MAX_TRACKED_PLAYLISTS: usize = 16;
pub(crate) const MAX_SEGMENTS_PER_PLAYLIST: usize = 2048;
const MAX_UNCACHEABLE_URLS: usize = 256;
const MAX_VARIANT_GROUPS: usize = 64;
const INITIAL_SEGMENTS: usize = 2;
const LOOKAHEAD_SEGMENTS: usize = 2;
const MAX_CONCURRENT_PREFETCH: usize = 3;

pub(crate) struct ParsedPlaylist {
    pub(crate) is_master: bool,
    pub(crate) master_children: Vec<String>,
    pub(crate) init_urls: Vec<String>,
    pub(crate) segments: Vec<Arc<str>>,
    pub(crate) byterange_urls: Vec<Arc<str>>,
}

struct PlaylistEntry {
    id: u64,
    group_id: u64,
    urls: Vec<Arc<str>>,
    epoch: Arc<AtomicU64>,
    oversized_at_limit: Option<usize>,
    init_urls: Vec<Arc<str>>,
    segments: Vec<Arc<str>>,
}

#[derive(Clone)]
struct SingleMasterChild {
    group_id: u64,
    child_url: Arc<str>,
    prefix: Arc<str>,
}

#[derive(Default)]
struct PlaylistIndex {
    next_id: u64,
    next_group_id: u64,
    order: VecDeque<u64>,
    playlists: HashMap<u64, PlaylistEntry>,
    by_playlist_url: HashMap<Arc<str>, u64>,
    by_segment: HashMap<Arc<str>, (u64, usize)>,
    by_init: HashMap<Arc<str>, usize>,
    variant_groups: HashMap<Arc<str>, u64>,
    variant_group_order: VecDeque<Arc<str>>,
    single_master_children: HashMap<Arc<str>, SingleMasterChild>,
    single_master_order: VecDeque<Arc<str>>,
    /// Stream groups started with `startPosition > 0` (`&skip_init=1`): skip blind
    /// `seg[0..2]` warmup while still warming `#EXT-X-KEY`/`#EXT-X-MAP`, cleared
    /// once the player accesses a segment or starts from `t = 0`.
    skip_init_groups: HashSet<u64>,
    /// URLs that must not be prefetched: `usize::MAX` for `#EXT-X-BYTERANGE`
    /// resources, or the `max_segment_item_bytes()` ceiling at which the URL was
    /// observed to exceed the per-item cache limit.
    uncacheable: HashMap<Arc<str>, usize>,
    uncacheable_order: VecDeque<Arc<str>>,
}

impl PlaylistIndex {
    fn alloc_group_id(&mut self) -> u64 {
        self.next_group_id = self.next_group_id.wrapping_add(1);
        if self.next_group_id == 0 {
            self.next_group_id = 1;
        }
        self.next_group_id
    }

    fn record_variant_group(&mut self, child_url: &str, group_id: u64) {
        let key: Arc<str> = Arc::from(child_url);
        if self.variant_groups.insert(Arc::clone(&key), group_id).is_none() {
            self.variant_group_order.push_back(key);
            while self.variant_group_order.len() > MAX_VARIANT_GROUPS {
                if let Some(old) = self.variant_group_order.pop_front() {
                    self.variant_groups.remove(&old);
                }
            }
        }
    }

    fn record_single_master(&mut self, master_url: &str, group_id: u64, child_url: &str, prefix: &str) {
        let key: Arc<str> = Arc::from(master_url);
        let entry = SingleMasterChild {
            group_id,
            child_url: Arc::from(child_url),
            prefix: Arc::from(prefix),
        };
        if self.single_master_children.insert(Arc::clone(&key), entry).is_none() {
            self.single_master_order.push_back(key);
            while self.single_master_order.len() > MAX_VARIANT_GROUPS {
                if let Some(old) = self.single_master_order.pop_front() {
                    self.single_master_children.remove(&old);
                }
            }
        }
    }

    fn set_group_skip_init(&mut self, group_id: u64, skip_init: bool) {
        if skip_init {
            if self.skip_init_groups.len() >= MAX_VARIANT_GROUPS {
                self.skip_init_groups.clear();
            }
            self.skip_init_groups.insert(group_id);
        } else {
            self.skip_init_groups.remove(&group_id);
        }
    }

    fn record_uncacheable(&mut self, url: Arc<str>, limit: usize) {
        if let Some(existing) = self.uncacheable.get_mut(&url) {
            if limit == usize::MAX {
                *existing = usize::MAX;
            } else if *existing != usize::MAX {
                *existing = (*existing).max(limit);
            }
            return;
        }
        self.uncacheable.insert(Arc::clone(&url), limit);
        self.uncacheable_order.push_back(url);
        while self.uncacheable_order.len() > MAX_UNCACHEABLE_URLS {
            if let Some(old) = self.uncacheable_order.pop_front() {
                self.uncacheable.remove(&old);
            }
        }
    }

    fn is_uncacheable(&self, url: &str, current_limit: usize) -> bool {
        self.uncacheable
            .get(url)
            .is_some_and(|&recorded| recorded == usize::MAX || current_limit <= recorded)
    }

    fn remove_entry(&mut self, id: u64) -> Option<PlaylistEntry> {
        let old = self.playlists.remove(&id)?;
        for seg in &old.segments {
            if self.by_segment.get(seg.as_ref()).is_some_and(|&(eid, _)| eid == old.id) {
                self.by_segment.remove(seg.as_ref());
            }
        }
        for init in &old.init_urls {
            if let Some(count) = self.by_init.get_mut(init.as_ref()) {
                if *count > 1 {
                    *count -= 1;
                } else {
                    self.by_init.remove(init.as_ref());
                }
            }
        }
        for u in &old.urls {
            if self.by_playlist_url.get(u.as_ref()).copied() == Some(old.id) {
                self.by_playlist_url.remove(u.as_ref());
            }
        }
        Some(old)
    }

    fn recompute_oversized_flag(&self) {
        let any = self.playlists.values().any(|e| e.oversized_at_limit.is_some());
        HAS_OVERSIZED_PLAYLIST.store(any, Ordering::Release);
    }
}

struct InFlightEntry {
    id: u64,
    group_id: u64,
    playlist_epoch: Option<Arc<AtomicU64>>,
    expected_epoch: Arc<AtomicU64>,
    deferred_abort: bool,
    abort: AbortHandle,
}

#[derive(Default)]
struct InFlightTasks {
    next_id: u64,
    by_url: HashMap<String, InFlightEntry>,
    player_waiters: HashMap<String, usize>,
}

pub(crate) struct PlayerWaitGuard {
    url: String,
}

impl Drop for PlayerWaitGuard {
    fn drop(&mut self) {
        let deferred = {
            let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
            let mut still_waiting = false;
            if let Some(count) = g.player_waiters.get_mut(&self.url) {
                if *count > 1 {
                    *count -= 1;
                    still_waiting = true;
                } else {
                    g.player_waiters.remove(&self.url);
                }
            }
            if !still_waiting
                && g.by_url
                    .get(&self.url)
                    .is_some_and(|e| e.deferred_abort && !e.abort.is_finished())
            {
                g.by_url.remove(&self.url).map(|e| e.abort)
            } else {
                None
            }
        };
        if let Some(handle) = deferred {
            handle.abort();
        }
    }
}

/// Mark `url` as having an active player waiter sharing `segment::coalesce` so
/// lookahead cancellation never aborts an in-flight `OnceCell` download out from
/// under the player.
pub(crate) fn enter_player_wait(url: &str) -> PlayerWaitGuard {
    let owned = url.to_owned();
    {
        let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        *g.player_waiters.entry(owned.clone()).or_insert(0) += 1;
    }
    PlayerWaitGuard { url: owned }
}

struct InFlightGuard {
    url: String,
    id: u64,
    done: Arc<AtomicBool>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        if g.by_url.get(&self.url).is_some_and(|e| e.id == self.id) {
            g.by_url.remove(&self.url);
        }
    }
}

static INDEX: Lazy<Mutex<PlaylistIndex>> = Lazy::new(|| Mutex::new(PlaylistIndex::default()));
static IN_FLIGHT: Lazy<Mutex<InFlightTasks>> = Lazy::new(|| Mutex::new(InFlightTasks::default()));
static CLEAR_EPOCH: AtomicU64 = AtomicU64::new(0);
static ACTIVE_GROUP: AtomicU64 = AtomicU64::new(0);
static HAS_OVERSIZED_PLAYLIST: AtomicBool = AtomicBool::new(false);
static SEM: Lazy<Arc<Semaphore>> = Lazy::new(|| Arc::new(Semaphore::new(MAX_CONCURRENT_PREFETCH)));

pub(crate) fn contains_ascii_icase(haystack: &str, needle_upper: &[u8]) -> bool {
    let h = haystack.as_bytes();
    if needle_upper.is_empty() || h.len() < needle_upper.len() {
        return false;
    }
    h.windows(needle_upper.len())
        .any(|w| w.eq_ignore_ascii_case(needle_upper))
}

fn absolutize(base: Option<&url::Url>, target: &str) -> Option<String> {
    let resolved = if target.starts_with("http://") || target.starts_with("https://") {
        url::Url::parse(target).ok()?
    } else {
        base?.join(target).ok()?
    };
    matches!(resolved.scheme(), "http" | "https").then(|| resolved.into())
}

fn extract_quoted_uri(line: &str) -> Option<&str> {
    let bytes = line.as_bytes();
    if !bytes.contains(&b'"') || bytes.len() < 6 {
        return None;
    }
    let pos = bytes
        .windows(5)
        .position(|w| w.eq_ignore_ascii_case(b"URI=\""))?;
    let rest = &line[pos + 5..];
    let end = rest.find('"')?;
    let uri = rest[..end].trim();
    (!uri.is_empty()).then_some(uri)
}

fn parse_playlist(base_url: &str, text: &str) -> ParsedPlaylist {
    let parsed_base = url::Url::parse(base_url).ok();
    let mut is_master = false;
    let mut after_stream_inf = false;
    let mut master_children = Vec::new();
    let mut init_urls = Vec::new();
    let mut segments = Vec::new();
    let mut byterange_urls: Vec<Arc<str>> = Vec::new();
    let mut got_key = false;
    let mut got_map = false;
    let mut next_is_byterange = false;

    for raw in text.trim_start_matches('\u{feff}').lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-STREAM-INF:") {
            is_master = true;
            after_stream_inf = true;
            continue;
        }
        if line.starts_with("#EXT-X-MEDIA:") {
            is_master = true;
            if let Some(uri) = extract_quoted_uri(line).and_then(|u| absolutize(parsed_base.as_ref(), u)) {
                if !master_children.contains(&uri) {
                    master_children.push(uri);
                }
            }
            continue;
        }
        if line.starts_with("#EXT-X-BYTERANGE:") {
            next_is_byterange = true;
            continue;
        }
        if line.starts_with("#EXT-X-KEY:") {
            if !is_master && !got_key && !contains_ascii_icase(line, b"METHOD=NONE") {
                if let Some(uri) = extract_quoted_uri(line).and_then(|u| absolutize(parsed_base.as_ref(), u)) {
                    if !init_urls.contains(&uri) {
                        init_urls.push(uri);
                    }
                    got_key = true;
                }
            }
            continue;
        }
        if line.starts_with("#EXT-X-MAP:") {
            if !is_master && !got_map {
                if let Some(uri) = extract_quoted_uri(line).and_then(|u| absolutize(parsed_base.as_ref(), u)) {
                    if contains_ascii_icase(line, b"BYTERANGE=") {
                        if !byterange_urls.iter().any(|u| u.as_ref() == uri.as_str()) {
                            byterange_urls.push(Arc::from(uri.as_str()));
                        }
                    } else if !init_urls.contains(&uri) {
                        init_urls.push(uri);
                    }
                    got_map = true;
                }
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if is_master || after_stream_inf {
            after_stream_inf = false;
            if let Some(url) = absolutize(parsed_base.as_ref(), line) {
                if !master_children.contains(&url) {
                    master_children.push(url);
                }
            }
            continue;
        }
        if next_is_byterange {
            next_is_byterange = false;
            if let Some(url) = absolutize(parsed_base.as_ref(), line) {
                if !byterange_urls.iter().any(|u| u.as_ref() == url.as_str()) {
                    byterange_urls.push(Arc::from(url.as_str()));
                }
            }
            continue;
        }
        if segments.len() >= MAX_SEGMENTS_PER_PLAYLIST {
            break;
        }
        if let Some(url) = absolutize(parsed_base.as_ref(), line) {
            segments.push(Arc::from(url.as_str()));
        }
    }
    ParsedPlaylist {
        is_master,
        master_children,
        init_urls,
        segments,
        byterange_urls,
    }
}

/// Abort every in-flight prefetch task belonging to a different stream group,
/// deferring any task currently shared with an active player waiter.
fn abort_other_groups(active_group_id: u64) {
    let mut to_abort = Vec::new();
    {
        let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        let InFlightTasks {
            by_url,
            player_waiters,
            ..
        } = &mut *g;
        by_url.retain(|url, entry| {
            if entry.abort.is_finished() {
                return false;
            }
            if entry.group_id == active_group_id {
                return true;
            }
            if player_waiters.contains_key(url) {
                entry.deferred_abort = true;
                return true;
            }
            to_abort.push(entry.abort.clone());
            false
        });
    }
    for handle in to_abort {
        handle.abort();
    }
}

/// Abort out-of-window in-flight tasks belonging strictly to `playlist_epoch` (preserving
/// sibling tracks, group init/key tasks, and any task currently shared with a player waiter)
/// and bump surviving overlapping tasks' expected epoch.
fn abort_playlist_except(playlist_epoch: &Arc<AtomicU64>, keep_urls: &[&str], new_epoch: u64) {
    let mut to_abort = Vec::new();
    {
        let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        let InFlightTasks {
            by_url,
            player_waiters,
            ..
        } = &mut *g;
        by_url.retain(|url, entry| {
            if entry.abort.is_finished() {
                return false;
            }
            let same_playlist = entry
                .playlist_epoch
                .as_ref()
                .is_some_and(|ep| Arc::ptr_eq(ep, playlist_epoch));
            if !same_playlist {
                return true;
            }
            if keep_urls.contains(&url.as_str()) {
                entry.expected_epoch.store(new_epoch, Ordering::Release);
                entry.deferred_abort = false;
                return true;
            }
            if player_waiters.contains_key(url) {
                entry.deferred_abort = true;
                return true;
            }
            to_abort.push(entry.abort.clone());
            false
        });
    }
    for handle in to_abort {
        handle.abort();
    }
}

/// Abort every in-flight prefetch task belonging to `target_group_id`,
/// deferring any task currently shared with an active player waiter.
fn abort_group_in_flight(target_group_id: u64) {
    let mut to_abort = Vec::new();
    {
        let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        let InFlightTasks {
            by_url,
            player_waiters,
            ..
        } = &mut *g;
        by_url.retain(|url, entry| {
            if entry.abort.is_finished() {
                return false;
            }
            if entry.group_id != target_group_id {
                return true;
            }
            if player_waiters.contains_key(url) {
                entry.deferred_abort = true;
                return true;
            }
            to_abort.push(entry.abort.clone());
            false
        });
    }
    for handle in to_abort {
        handle.abort();
    }
}

/// Abort all in-flight background prefetch tasks across every group (used on cache clear),
/// deferring any task currently shared with an active player waiter.
fn abort_all_in_flight() {
    let mut to_abort = Vec::new();
    {
        let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        let InFlightTasks {
            by_url,
            player_waiters,
            ..
        } = &mut *g;
        by_url.retain(|url, entry| {
            if entry.abort.is_finished() {
                return false;
            }
            if player_waiters.contains_key(url) {
                entry.deferred_abort = true;
                return true;
            }
            to_abort.push(entry.abort.clone());
            false
        });
    }
    for handle in to_abort {
        handle.abort();
    }
}

fn schedule_urls(
    urls: Vec<String>,
    clear_epoch: u64,
    group_id: u64,
    playlist_guard: Option<(Arc<AtomicU64>, u64)>,
) {
    let limit = crate::cache::max_segment_item_bytes();
    if urls.is_empty() || limit == 0 {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let scope = crate::net::request_scope();
    for url in urls {
        if crate::media::is_cached_segment(&url) || is_url_uncacheable(&url, limit) {
            continue;
        }
        let task_id = {
            let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
            if g.player_waiters.contains_key(&url) {
                continue;
            }
            let already_active = g.by_url.get(&url).is_some_and(|e| {
                !e.abort.is_finished()
                    && e.group_id == group_id
                    && match (&e.playlist_epoch, &playlist_guard) {
                        (Some(existing), Some((target, _))) => Arc::ptr_eq(existing, target),
                        (None, None) => true,
                        _ => false,
                    }
            });
            if already_active {
                continue;
            }
            g.next_id = g.next_id.wrapping_add(1);
            g.next_id
        };
        let sem = Arc::clone(&SEM);
        let task_url = url.clone();
        let playlist_epoch = playlist_guard.as_ref().map(|(ep, _)| Arc::clone(ep));
        let playlist_epoch_run = playlist_epoch.as_ref().map(Arc::clone);
        let expected_epoch = Arc::new(AtomicU64::new(
            playlist_guard.as_ref().map_or(0, |(_, val)| *val),
        ));
        let expected_epoch_run = Arc::clone(&expected_epoch);
        let done = Arc::new(AtomicBool::new(false));
        let done_run = Arc::clone(&done);
        let join = handle.spawn(async move {
            let _guard = InFlightGuard {
                url: task_url.clone(),
                id: task_id,
                done: done_run,
            };
            let Ok(_permit) = sem.acquire_owned().await else {
                return;
            };
            if CLEAR_EPOCH.load(Ordering::Acquire) != clear_epoch
                || ACTIVE_GROUP.load(Ordering::Acquire) != group_id
                || crate::net::request_scope() != scope
            {
                return;
            }
            if let Some(ref ep) = playlist_epoch_run {
                if ep.load(Ordering::Acquire) != expected_epoch_run.load(Ordering::Acquire) {
                    return;
                }
            }
            let cur_limit = crate::cache::max_segment_item_bytes();
            if cur_limit == 0
                || is_url_uncacheable(&task_url, cur_limit)
                || crate::media::is_cached_segment(&task_url)
            {
                return;
            }
            let _ = crate::media::load_segment_raw(&task_url).await;
        });
        let abort = join.abort_handle();
        let mut stale_to_abort: Option<AbortHandle> = None;
        {
            let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
            let superseded = CLEAR_EPOCH.load(Ordering::Acquire) != clear_epoch
                || ACTIVE_GROUP.load(Ordering::Acquire) != group_id
                || playlist_epoch.as_ref().is_some_and(|ep| {
                    ep.load(Ordering::Acquire) != expected_epoch.load(Ordering::Acquire)
                });
            if done.load(Ordering::Acquire) {
                // Already finished and cleaned up before registration.
            } else if superseded
                || (g.player_waiters.contains_key(&url)
                    && g.by_url
                        .get(&url)
                        .is_some_and(|prev| !prev.abort.is_finished()))
            {
                stale_to_abort = Some(abort);
            } else if let Some(prev) = g.by_url.insert(
                url,
                InFlightEntry {
                    id: task_id,
                    group_id,
                    playlist_epoch,
                    expected_epoch,
                    deferred_abort: false,
                    abort,
                },
            ) {
                if !prev.abort.is_finished() {
                    stale_to_abort = Some(prev.abort);
                }
            }
        }
        if let Some(h) = stale_to_abort {
            h.abort();
        }
    }
}

fn is_url_uncacheable(url: &str, current_limit: usize) -> bool {
    INDEX
        .lock()
        .map(|idx| idx.is_uncacheable(url, current_limit))
        .unwrap_or(false)
}

pub(crate) fn is_group_active(clear_epoch: u64, group_id: u64) -> bool {
    CLEAR_EPOCH.load(Ordering::Acquire) == clear_epoch
        && ACTIVE_GROUP.load(Ordering::Acquire) == group_id
}

fn schedule_single_master_child(
    child_url: String,
    prefix: String,
    clear_epoch: u64,
    group_id: u64,
    skip_init: bool,
) {
    let limit = crate::cache::max_segment_item_bytes();
    if limit == 0 || is_url_uncacheable(&child_url, limit) {
        return;
    }
    if crate::media_range::is_cached_playlist(&prefix, &child_url) {
        warm_indexed_playlist(&child_url, clear_epoch, Some(group_id), Some(skip_init));
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let scope = crate::net::request_scope();
    let task_id = {
        let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        if g.player_waiters.contains_key(&child_url) {
            return;
        }
        let already_active = g.by_url.get(&child_url).is_some_and(|e| {
            !e.abort.is_finished() && e.group_id == group_id && e.playlist_epoch.is_none()
        });
        if already_active {
            return;
        }
        g.next_id = g.next_id.wrapping_add(1);
        g.next_id
    };
    let sem = Arc::clone(&SEM);
    let task_url = child_url.clone();
    let expected_epoch = Arc::new(AtomicU64::new(0));
    let done = Arc::new(AtomicBool::new(false));
    let done_run = Arc::clone(&done);
    let join = handle.spawn(async move {
        let _guard = InFlightGuard {
            url: task_url.clone(),
            id: task_id,
            done: done_run,
        };
        let Ok(_permit) = sem.acquire_owned().await else {
            return;
        };
        if !is_group_active(clear_epoch, group_id) || crate::net::request_scope() != scope {
            return;
        }
        let cur_limit = crate::cache::max_segment_item_bytes();
        if cur_limit == 0 || is_url_uncacheable(&task_url, cur_limit) {
            return;
        }
        crate::media_range::prefetch_variant_playlist(&task_url, &prefix, clear_epoch, group_id, skip_init).await;
    });
    let abort = join.abort_handle();
    let mut stale_to_abort: Option<AbortHandle> = None;
    {
        let mut g = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        let superseded = !is_group_active(clear_epoch, group_id);
        if done.load(Ordering::Acquire) {
            // Already finished and cleaned up before registration.
        } else if superseded
            || (g.player_waiters.contains_key(&child_url)
                && g.by_url
                    .get(&child_url)
                    .is_some_and(|prev| !prev.abort.is_finished()))
        {
            stale_to_abort = Some(abort);
        } else if let Some(prev) = g.by_url.insert(
            child_url,
            InFlightEntry {
                id: task_id,
                group_id,
                playlist_epoch: None,
                expected_epoch,
                deferred_abort: false,
                abort,
            },
        ) {
            if !prev.abort.is_finished() {
                stale_to_abort = Some(prev.abort);
            }
        }
    }
    if let Some(h) = stale_to_abort {
        h.abort();
    }
}

fn warm_indexed_playlist(
    url: &str,
    clear_epoch: u64,
    require_group: Option<u64>,
    explicit_skip_init: Option<bool>,
) -> bool {
    let cur_limit = crate::cache::max_segment_item_bytes();
    let plan = {
        let Ok(mut idx) = INDEX.lock() else {
            return false;
        };
        let Some(&entry_id) = idx.by_playlist_url.get(url) else {
            return false;
        };
        let Some(entry_group_id) = idx.playlists.get(&entry_id).map(|e| e.group_id) else {
            return false;
        };
        if let Some(req_gid) = require_group {
            if entry_group_id != req_gid || !is_group_active(clear_epoch, req_gid) {
                return true;
            }
        }
        let effective_skip_init = match explicit_skip_init {
            Some(v) => {
                idx.set_group_skip_init(entry_group_id, v);
                v
            }
            None => idx.skip_init_groups.contains(&entry_group_id),
        };
        let Some(entry) = idx.playlists.get(&entry_id) else {
            return false;
        };
        let paused = cur_limit == 0 || entry.oversized_at_limit.is_some_and(|lim| cur_limit <= lim);
        let init_urls: Vec<String> = entry.init_urls.iter().map(|s| s.to_string()).collect();
        let initial_segs: Vec<String> = if paused || effective_skip_init {
            Vec::new()
        } else {
            entry
                .segments
                .iter()
                .take(INITIAL_SEGMENTS)
                .filter(|s| !idx.is_uncacheable(s.as_ref(), cur_limit))
                .map(|s| s.to_string())
                .collect()
        };
        ACTIVE_GROUP.store(entry.group_id, Ordering::Release);
        let ep = entry.epoch.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        (entry.group_id, Arc::clone(&entry.epoch), ep, init_urls, initial_segs)
    };
    let (group_id, epoch_arc, ep, init_urls, initial_segs) = plan;
    abort_other_groups(group_id);
    let keep_refs: Vec<&str> = initial_segs.iter().map(String::as_str).collect();
    abort_playlist_except(&epoch_arc, &keep_refs, ep);
    if !init_urls.is_empty() {
        schedule_urls(init_urls, clear_epoch, group_id, None);
    }
    if !initial_segs.is_empty() {
        schedule_urls(initial_segs, clear_epoch, group_id, Some((epoch_arc, ep)));
    }
    true
}

/// Index a pre-parsed playlist (from single-pass HLS rewrite) and, for active playback
/// (`!preheat`), schedule init/first-segment warmups scoped to the playlist's stream group.
pub(crate) fn on_parsed_playlist(
    request_url: &str,
    base_url: &str,
    parsed: ParsedPlaylist,
    preheat: bool,
) {
    on_parsed_playlist_with_context(request_url, base_url, None, parsed, preheat, None, None);
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn on_parsed_playlist_with_context(
    request_url: &str,
    base_url: &str,
    prefetch_prefix: Option<&str>,
    parsed: ParsedPlaylist,
    preheat: bool,
    expected_active: Option<(u64, u64)>,
    explicit_skip_init: Option<bool>,
) {
    if let Some((exp_clear, exp_group)) = expected_active {
        if !is_group_active(exp_clear, exp_group) {
            return;
        }
    }
    let clear_epoch = CLEAR_EPOCH.load(Ordering::Acquire);
    let mut evicted = Vec::new();
    let (group_id, playlist_guard, init_urls, initial_segs) = {
        let mut idx = INDEX.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((exp_clear, exp_group)) = expected_active {
            if !is_group_active(exp_clear, exp_group) {
                return;
            }
        }
        for br in &parsed.byterange_urls {
            idx.record_uncacheable(Arc::clone(br), usize::MAX);
            idx.by_segment.remove(br.as_ref());
        }
        if parsed.is_master {
            let group_id = idx.alloc_group_id();
            idx.record_variant_group(request_url, group_id);
            if base_url != request_url {
                idx.record_variant_group(base_url, group_id);
            }
            for child in &parsed.master_children {
                idx.record_variant_group(child, group_id);
            }
            let mut single_child: Option<(String, String)> = None;
            if parsed.master_children.len() == 1 {
                if let Some(pfx) = prefetch_prefix {
                    let child = &parsed.master_children[0];
                    if child != request_url && child != base_url {
                        idx.record_single_master(request_url, group_id, child, pfx);
                        if base_url != request_url {
                            idx.record_single_master(base_url, group_id, child, pfx);
                        }
                        if !preheat {
                            single_child = Some((child.clone(), pfx.to_owned()));
                        }
                    }
                }
            }
            let master_skip_init = explicit_skip_init.unwrap_or(false);
            if !preheat {
                idx.set_group_skip_init(group_id, master_skip_init);
                ACTIVE_GROUP.store(group_id, Ordering::Release);
            }
            drop(idx);
            if !preheat {
                abort_other_groups(group_id);
                if let Some((child, pfx)) = single_child {
                    schedule_single_master_child(child, pfx, clear_epoch, group_id, master_skip_init);
                }
            }
            return;
        }

        let existing_id = idx
            .by_playlist_url
            .get(request_url)
            .or_else(|| idx.by_playlist_url.get(base_url))
            .copied();
        let existing_entry = existing_id.and_then(|id| idx.remove_entry(id));
        let group_id = idx
            .variant_groups
            .get(request_url)
            .or_else(|| idx.variant_groups.get(base_url))
            .copied()
            .or_else(|| existing_entry.as_ref().map(|e| e.group_id))
            .unwrap_or_else(|| idx.alloc_group_id());
        let epoch_arc = existing_entry
            .as_ref()
            .map(|e| Arc::clone(&e.epoch))
            .unwrap_or_else(|| Arc::new(AtomicU64::new(0)));
        let oversized_at_limit = existing_entry.as_ref().and_then(|e| e.oversized_at_limit);
        if let Some(old) = existing_entry {
            idx.order.retain(|&id| id != old.id);
            evicted.push(old);
        }

        if parsed.segments.is_empty() {
            idx.recompute_oversized_flag();
            if !preheat {
                ACTIVE_GROUP.store(group_id, Ordering::Release);
            }
            let init = if preheat { Vec::new() } else { parsed.init_urls };
            (group_id, None, init, Vec::new())
        } else {
            idx.next_id = idx.next_id.wrapping_add(1);
            let id = idx.next_id;
            for (pos, seg) in parsed.segments.iter().enumerate() {
                idx.by_segment.insert(Arc::clone(seg), (id, pos));
            }
            let init_arcs: Vec<Arc<str>> = parsed
                .init_urls
                .iter()
                .map(|u| Arc::from(u.as_str()))
                .collect();
            for init in &init_arcs {
                *idx.by_init.entry(Arc::clone(init)).or_insert(0) += 1;
            }
            let mut urls = Vec::with_capacity(2);
            let req_arc: Arc<str> = Arc::from(request_url);
            idx.by_playlist_url.insert(Arc::clone(&req_arc), id);
            urls.push(req_arc);
            if base_url != request_url {
                let base_arc: Arc<str> = Arc::from(base_url);
                idx.by_playlist_url.insert(Arc::clone(&base_arc), id);
                urls.push(base_arc);
            }
            let cur_limit = crate::cache::max_segment_item_bytes();
            let paused = oversized_at_limit.is_some_and(|lim| cur_limit <= lim);
            let effective_skip_init = if preheat {
                false
            } else {
                match explicit_skip_init {
                    Some(v) => {
                        idx.set_group_skip_init(group_id, v);
                        v
                    }
                    None => idx.skip_init_groups.contains(&group_id),
                }
            };
            let initial_segs = if preheat || paused || effective_skip_init {
                Vec::new()
            } else {
                parsed
                    .segments
                    .iter()
                    .take(INITIAL_SEGMENTS)
                    .filter(|s| !idx.is_uncacheable(s.as_ref(), cur_limit))
                    .map(|s| s.to_string())
                    .collect()
            };
            idx.playlists.insert(
                id,
                PlaylistEntry {
                    id,
                    group_id,
                    urls,
                    epoch: Arc::clone(&epoch_arc),
                    oversized_at_limit,
                    init_urls: init_arcs,
                    segments: parsed.segments,
                },
            );
            idx.order.push_back(id);
            while idx.order.len() > MAX_TRACKED_PLAYLISTS {
                if let Some(old_id) = idx.order.pop_front() {
                    if let Some(old) = idx.remove_entry(old_id) {
                        evicted.push(old);
                    }
                }
            }
            idx.recompute_oversized_flag();
            if preheat {
                (group_id, None, Vec::new(), Vec::new())
            } else {
                ACTIVE_GROUP.store(group_id, Ordering::Release);
                let ep = epoch_arc.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
                (group_id, Some((epoch_arc, ep)), parsed.init_urls, initial_segs)
            }
        }
    };
    drop(evicted);

    if !preheat {
        abort_other_groups(group_id);
        if let Some((ref ep_arc, ep_val)) = playlist_guard {
            let keep_refs: Vec<&str> = initial_segs.iter().map(String::as_str).collect();
            abort_playlist_except(ep_arc, &keep_refs, ep_val);
        }
    }

    if !init_urls.is_empty() {
        schedule_urls(init_urls, clear_epoch, group_id, None);
    }
    if !initial_segs.is_empty() {
        schedule_urls(initial_segs, clear_epoch, group_id, playlist_guard);
    }
}

/// Index a media playlist's segments and, for active playback (`!preheat`),
/// warm its key/map + first segments. Background preheat (`preheat == true`)
/// only indexes segments without cancelling active playback lookahead.
pub(crate) fn on_playlist(base_url: &str, text: &str, preheat: bool) {
    crate::media_referer::propagate_hls_headers(base_url, text);
    let parsed = parse_playlist(base_url, text);
    on_parsed_playlist(base_url, base_url, parsed, preheat);
}

/// Promote a previously preheated or cached playlist's stream group on a non-preheat
/// `PL_CACHE` hit, immediately warming any uncached init/key/first segments (or sole
/// single-variant master child playlist) without waiting for the player's next request.
pub(crate) fn activate_playlist(url: &str) {
    activate_playlist_with_skip(url, None);
}

pub(crate) fn activate_playlist_opts(url: &str, skip_init: bool) {
    activate_playlist_with_skip(url, Some(skip_init));
}

fn activate_playlist_with_skip(url: &str, explicit_skip_init: Option<bool>) {
    let clear_epoch = CLEAR_EPOCH.load(Ordering::Acquire);
    if warm_indexed_playlist(url, clear_epoch, None, explicit_skip_init) {
        return;
    }
    let (group_id, single_child, skip_init) = {
        let Ok(mut idx) = INDEX.lock() else {
            return;
        };
        let (gid_opt, child_opt) = if let Some(child) = idx.single_master_children.get(url) {
            (
                Some(child.group_id),
                Some((child.child_url.to_string(), child.prefix.to_string())),
            )
        } else {
            (idx.variant_groups.get(url).copied(), None)
        };
        let eff_skip = if let Some(gid) = gid_opt {
            match explicit_skip_init {
                Some(v) => {
                    idx.set_group_skip_init(gid, v);
                    v
                }
                None => idx.skip_init_groups.contains(&gid),
            }
        } else {
            explicit_skip_init.unwrap_or(false)
        };
        (gid_opt, child_opt, eff_skip)
    };
    if let Some(gid) = group_id {
        ACTIVE_GROUP.store(gid, Ordering::Release);
        abort_other_groups(gid);
        if let Some((child_url, prefix)) = single_child {
            schedule_single_master_child(child_url, prefix, clear_epoch, gid, skip_init);
        }
    }
}

/// Abort queued/in-flight background prefetch tasks when the frontend pauses
/// loading (`hls.stopLoad()`) or suspends playback, ignoring stale pause signals
/// for superseded playlists and never interrupting player-awaited downloads.
pub(crate) fn pause_playlist(url: &str) {
    let target_group = INDEX.lock().ok().and_then(|idx| {
        idx.by_playlist_url
            .get(url)
            .and_then(|id| idx.playlists.get(id))
            .map(|e| e.group_id)
            .or_else(|| idx.single_master_children.get(url).map(|c| c.group_id))
            .or_else(|| idx.variant_groups.get(url).copied())
    });
    let active = ACTIVE_GROUP.load(Ordering::Acquire);
    let Some(gid) = target_group.filter(|&g| g == active && g != 0) else {
        return;
    };
    abort_group_in_flight(gid);
}

/// Record that `url` exceeded `limit` (`max_segment_item_bytes()`) so lookahead
/// skips it and pauses prefetch for its playlist while `max_segment_item_bytes() <= limit`.
pub(crate) fn mark_oversized(url: &str, limit: usize) {
    let paused_epoch = {
        let mut idx = INDEX.lock().unwrap_or_else(|e| e.into_inner());
        idx.record_uncacheable(Arc::from(url), limit);
        if let Some(&(playlist_id, _)) = idx.by_segment.get(url) {
            if let Some(entry) = idx.playlists.get_mut(&playlist_id) {
                entry.oversized_at_limit = Some(
                    entry
                        .oversized_at_limit
                        .map_or(limit, |prev| prev.max(limit)),
                );
                // Cancel queued and in-flight lookahead tasks for this oversized playlist immediately.
                entry.epoch.fetch_add(1, Ordering::AcqRel);
                HAS_OVERSIZED_PLAYLIST.store(true, Ordering::Release);
                Some(Arc::clone(&entry.epoch))
            } else {
                None
            }
        } else {
            None
        }
    };
    if let Some(ep_arc) = paused_epoch {
        abort_playlist_except(&ep_arc, &[], 0);
    }
}

/// Re-enable lookahead for a playlist once a tracked segment fits in cache again.
pub(crate) fn mark_cached(url: &str) {
    if !HAS_OVERSIZED_PLAYLIST.load(Ordering::Acquire) {
        return;
    }
    let mut idx = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    if idx.uncacheable.get(url).is_some_and(|&lim| lim != usize::MAX) {
        idx.uncacheable.remove(url);
    }
    if let Some(&(playlist_id, _)) = idx.by_segment.get(url) {
        if let Some(entry) = idx.playlists.get_mut(&playlist_id) {
            if entry.oversized_at_limit.take().is_some() {
                idx.recompute_oversized_flag();
            }
        }
    }
}

/// When the player requests segment N, abort stale out-of-window tasks on this
/// playlist and prefetch segments N+1..=N+2 concurrently using only this
/// playlist's epoch so sibling audio/video tracks are never cancelled.
pub(crate) fn on_segment_access(url: &str) {
    let cur_limit = crate::cache::max_segment_item_bytes();
    if cur_limit == 0 {
        return;
    }
    let clear_epoch = CLEAR_EPOCH.load(Ordering::Acquire);
    let (group_id, epoch_arc, paused, next_urls) = {
        let Ok(mut idx) = INDEX.lock() else {
            return;
        };
        let Some(&(playlist_id, pos)) = idx.by_segment.get(url) else {
            return;
        };
        let Some(entry_group_id) = idx.playlists.get(&playlist_id).map(|e| e.group_id) else {
            return;
        };
        idx.skip_init_groups.remove(&entry_group_id);
        let Some(entry) = idx.playlists.get(&playlist_id) else {
            return;
        };
        ACTIVE_GROUP.store(entry.group_id, Ordering::Release);
        let paused = entry.oversized_at_limit.is_some_and(|lim| cur_limit <= lim);
        let next_urls: Vec<String> = if paused {
            Vec::new()
        } else {
            entry
                .segments
                .get(pos + 1..)
                .map(|tail| {
                    tail.iter()
                        .take(LOOKAHEAD_SEGMENTS)
                        .filter(|s| !idx.is_uncacheable(s.as_ref(), cur_limit))
                        .map(|s| s.to_string())
                        .collect()
                })
                .unwrap_or_default()
        };
        (entry.group_id, Arc::clone(&entry.epoch), paused, next_urls)
    };
    abort_other_groups(group_id);
    if paused {
        return;
    }
    let ep = epoch_arc.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
    let mut keep_refs: Vec<&str> = next_urls.iter().map(String::as_str).collect();
    keep_refs.push(url);
    abort_playlist_except(&epoch_arc, &keep_refs, ep);
    if next_urls.is_empty() {
        return;
    }
    schedule_urls(next_urls, clear_epoch, group_id, Some((epoch_arc, ep)));
}

/// Return whether `url` belongs to an active HLS playlist (segment, key/init map, or
/// nested variant playlist) indexed by lookahead prefetch. Tracked HLS assets stay on the
/// cached/coalesced path instead of direct streaming/range passthrough.
pub(crate) fn is_tracked_segment(url: &str) -> bool {
    INDEX
        .lock()
        .map(|idx| {
            idx.by_segment.contains_key(url)
                || idx.by_init.contains_key(url)
                || idx.variant_groups.contains_key(url)
        })
        .unwrap_or(false)
}

/// Discard tracked playlists and abort all in-flight background prefetches on cache clear.
pub(crate) fn clear() {
    CLEAR_EPOCH.fetch_add(1, Ordering::AcqRel);
    ACTIVE_GROUP.store(0, Ordering::Release);
    HAS_OVERSIZED_PLAYLIST.store(false, Ordering::Release);
    abort_all_in_flight();
    let dropped = INDEX
        .lock()
        .ok()
        .map(|mut idx| std::mem::take(&mut *idx));
    drop(dropped);
}
