//! Candidate probing and automatic line selection via the active source plugin.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::mirror::{is_fixed, is_trusted_mirror, mirrors, MIRROR_MAX};

const AUTO_PROBE_TIMEOUT: Duration = Duration::from_secs(6);
const MAIN_AUTO_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const AUTO_MIRROR_MAX: usize = 10;
const AUTO_MIRROR_CONCURRENCY: usize = 5;
const AUTO_MIRROR_GRACE: Duration = Duration::from_millis(300);
const PROBE_CONCURRENCY: usize = 6;

/// Shared cancellation guard that flips `AtomicBool` on drop or explicit cancel,
/// immediately stopping queued probe tasks when a batch or `auto_pick` aborts.
struct CancelGuard {
    flag: Arc<AtomicBool>,
    sem: Option<Arc<tokio::sync::Semaphore>>,
}

impl CancelGuard {
    fn new(sem: Option<Arc<tokio::sync::Semaphore>>) -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(false)),
            sem,
        }
    }

    fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.flag)
    }

    fn cancel(&self) {
        self.flag.store(true, Ordering::Release);
        if let Some(ref sem) = self.sem {
            sem.close();
        }
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        self.cancel();
    }
}

/// Validate normalized feed/probe data returned by the active source plugin.
pub(crate) fn healthy_video_data(data: &Value) -> bool {
    if data.get("ok").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    let Some(items) = data.get("items").and_then(Value::as_array) else {
        return false;
    };
    let Some(pagination) = data.get("pagination").and_then(Value::as_object) else {
        return false;
    };
    let integer = |key: &str| pagination.get(key).and_then(Value::as_u64);
    if integer("page").is_none_or(|n| n == 0)
        || integer("size").is_none_or(|n| n == 0)
        || integer("pages").is_none()
        || integer("total").is_none()
    {
        return false;
    }
    items.iter().all(|item| {
        item.get("id")
            .and_then(Value::as_u64)
            .is_some_and(|id| id > 0)
            && item
                .get("title")
                .and_then(Value::as_str)
                .is_some_and(|title| !title.trim().is_empty())
    })
}

#[derive(Clone)]
pub struct Hit {
    pub tier: &'static str,
    pub url: String,
    pub ok: bool,
    pub reachable: bool,
    pub ms: u64,
    pub status: Option<u16>,
    pub(crate) error: Option<String>,
}

impl Hit {
    fn json(&self) -> Value {
        let mut value = json!({ "tier": self.tier, "url": self.url, "ok": self.ok,
            "reachable": self.reachable, "ms": self.ms, "status": self.status });
        if let Some(error) = &self.error {
            value["error"] = json!(error);
        }
        value
    }
}

async fn probe_hit(tier: &'static str, raw: &str) -> Hit {
    probe_hit_with_timeout(tier, raw, AUTO_PROBE_TIMEOUT).await
}

async fn probe_hit_with_timeout(tier: &'static str, raw: &str, timeout: Duration) -> Hit {
    let mut hit = Hit {
        tier,
        url: raw.to_owned(),
        ok: false,
        reachable: false,
        ms: 0,
        status: None,
        error: None,
    };
    let Some(origin) = crate::net::normalize_base(raw) else {
        hit.error = Some(crate::i18n_err::key("error.lineRequireSecureHttpsOrigin"));
        return hit;
    };
    hit.url = origin.clone();
    let started = Instant::now();
    let fut = crate::source::invoke_active_with_fallback(
        "probeLine",
        json!({ "baseUrl": origin }),
        "home",
        json!({ "page": 1, "size": 1 }),
        None,
        Some(origin.clone()),
        Some(timeout.as_secs().max(1)),
    );
    match tokio::time::timeout(timeout, fut).await {
        Ok(Ok(data)) => {
            hit.reachable = true;
            hit.status = Some(200);
            hit.ok = healthy_video_data(&data);
            if !hit.ok {
                hit.error = Some(crate::i18n_err::key("error.lineProbeInvalidVideoData"));
            }
        }
        Ok(Err(error)) => {
            hit.error = Some(error);
        }
        Err(_) => {
            hit.error = Some(crate::i18n_err::fmt1(
                "error.lineProbeTimeoutSeconds",
                timeout.as_secs(),
            ));
        }
    }
    hit.ms = started.elapsed().as_millis() as u64;
    hit
}

pub async fn probe(urls: Vec<String>) -> Value {
    let limit = urls.len().min(MIRROR_MAX);
    let sem = Arc::new(tokio::sync::Semaphore::new(PROBE_CONCURRENCY));
    let cancel_guard = CancelGuard::new(Some(Arc::clone(&sem)));
    let mut set = tokio::task::JoinSet::new();
    for (idx, origin) in urls.into_iter().take(limit).enumerate() {
        let permit_sem = Arc::clone(&sem);
        let cancelled = cancel_guard.flag();
        set.spawn(async move {
            if cancelled.load(Ordering::Acquire) {
                return None;
            }
            let Ok(_permit) = permit_sem.acquire_owned().await else {
                return None;
            };
            if cancelled.load(Ordering::Acquire) {
                return None;
            }
            Some((idx, probe_hit("mirror", &origin).await))
        });
    }
    let mut slots: Vec<Option<Value>> = vec![None; limit];
    while let Some(res) = set.join_next().await {
        if let Ok(Some((idx, hit))) = res {
            slots[idx] = Some(hit.json());
        }
    }
    let out: Vec<Value> = slots.into_iter().flatten().collect();
    json!(out)
}

pub(crate) fn auto_candidates(
    items: &[Value],
    current: &str,
    trusted: impl Fn(&str) -> bool,
) -> Vec<String> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();
    let current = crate::net::normalize_base(current);
    let published: Vec<_> = items
        .iter()
        .filter_map(|item| item.get("url").and_then(Value::as_str))
        .filter_map(crate::net::normalize_base)
        .filter(|origin| !is_fixed(origin) && trusted(origin))
        .collect();
    if let Some(origin) = current.filter(|origin| published.contains(origin)) {
        seen.insert(origin.clone());
        candidates.push(origin);
    }
    for origin in published {
        if candidates.len() >= AUTO_MIRROR_MAX {
            break;
        }
        if seen.insert(origin.clone()) {
            candidates.push(origin);
        }
    }
    candidates
}

pub(crate) fn pick_from_hits(hits: &[Hit]) -> Value {
    let winner = hits.iter().filter(|hit| hit.ok).min_by_key(|hit| hit.ms);
    let candidates: Vec<_> = hits.iter().map(Hit::json).collect();
    match winner {
        Some(hit) => json!({ "base": hit.url, "tier": hit.tier, "ms": hit.ms,
            "reason": if hit.tier == "main" { "main-ok" } else { "mirror-ok" }, "candidates": candidates }),
        None => json!({ "base": "", "tier": "none", "ms": 0, "reason": "all-down", "candidates": candidates }),
    }
}

pub async fn auto_pick() -> Value {
    let origins = crate::source::active_origins();
    if origins.is_empty() {
        return json!({ "base": "", "tier": "none", "ms": 0, "reason": "no-source", "candidates": [] });
    }
    let mut mirrors_set = tokio::task::JoinSet::new();
    mirrors_set.spawn(mirrors());
    let mut hits = vec![probe_hit_with_timeout("main", &origins[0], MAIN_AUTO_PROBE_TIMEOUT).await];
    if hits[0].ok {
        mirrors_set.abort_all();
        return pick_from_hits(&hits);
    }
    let listing = match mirrors_set.join_next().await {
        Some(Ok(res)) => res,
        _ => Err(crate::i18n_err::key("error.lineMirrorTaskAborted")),
    };
    if let Ok(listing) = &listing {
        let items = listing
            .get("items")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let sem = Arc::new(tokio::sync::Semaphore::new(AUTO_MIRROR_CONCURRENCY));
        let cancel_guard = CancelGuard::new(Some(Arc::clone(&sem)));
        let mut set = tokio::task::JoinSet::new();
        for origin in auto_candidates(items, &crate::net::base(), is_trusted_mirror) {
            let permit_sem = Arc::clone(&sem);
            let cancelled = cancel_guard.flag();
            set.spawn(async move {
                if cancelled.load(Ordering::Acquire) {
                    return None;
                }
                let Ok(_permit) = permit_sem.acquire_owned().await else {
                    return None;
                };
                if cancelled.load(Ordering::Acquire) {
                    return None;
                }
                Some(probe_hit("mirror", &origin).await)
            });
        }
        let mut grace_deadline: Option<Instant> = None;
        loop {
            let next = match grace_deadline {
                Some(deadline) => {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    if rem.is_zero() {
                        break;
                    }
                    match tokio::time::timeout(rem, set.join_next()).await {
                        Ok(item) => item,
                        Err(_) => break,
                    }
                }
                None => set.join_next().await,
            };
            match next {
                Some(Ok(Some(hit))) => {
                    if hit.ok && grace_deadline.is_none() {
                        grace_deadline = Some(Instant::now() + AUTO_MIRROR_GRACE);
                    }
                    hits.push(hit);
                }
                Some(Ok(None)) | Some(Err(_)) => {}
                None => break,
            }
        }
        cancel_guard.cancel();
        set.abort_all();
    }
    let mut result = pick_from_hits(&hits);
    if let Err(error) = listing {
        result["mirror_error"] = json!(error);
    }
    result
}

pub async fn try_main() -> Value {
    let main_origin = crate::source::active_default_origin();
    if main_origin.is_empty() {
        return json!({ "ok": false, "base": "", "tier": "none", "ms": 0, "status": null, "error": "error.sourceNotImported" });
    }
    let hit = probe_hit("main", &main_origin).await;
    let mut result = hit.json();
    result["base"] = json!(hit.url);
    result
}

pub async fn health() -> Value {
    crate::net::refresh_client_if_transport_changed().await;
    let cur = crate::net::base();
    if cur.is_empty() {
        return json!({ "ok": false, "base": "", "tier": "none", "ms": 0, "status": null, "error": "error.sourceNotImported" });
    }
    let hit = probe_hit("current", &cur).await;
    let mut result = hit.json();
    result["base"] = json!(hit.url);
    result
}
