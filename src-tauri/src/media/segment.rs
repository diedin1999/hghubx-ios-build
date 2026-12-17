//! Segment/key cache, single-flight download and cache epochs.

use crate::net::fetch_bytes;
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex, Weak};

/// AES Key / 分片：拖进度条时同一 key、同一片会被反复拉，缓存住省一次往返。
type SegmentEntry = (String, Arc<Vec<u8>>);
static KEY_CACHE: Lazy<Mutex<crate::cache::LruCache<SegmentEntry>>> =
    Lazy::new(|| Mutex::new(crate::cache::LruCache::new(KEY_CACHE_MAX, KEY_CACHE_MAX_BYTES)));
static SEG_CACHE: Lazy<Mutex<crate::cache::LruCache<SegmentEntry>>> =
    Lazy::new(|| Mutex::new(crate::cache::LruCache::new(SEG_CACHE_MAX, SEG_CACHE_TOTAL_BYTES)));
static SEG_CACHE_GENERATION: AtomicU64 = AtomicU64::new(0);
pub(super) type FlightMap<T> = HashMap<String, Weak<tokio::sync::OnceCell<Result<T, String>>>>;
type SegmentResult = Result<(Option<String>, Arc<Vec<u8>>), String>;
type SegmentLoad = tokio::sync::OnceCell<SegmentResult>;
// hls.js can issue the same segment concurrently (ABR probes, seek re-entry).
// Share the in-progress download, but never across a proxy/security generation.
static SEG_LOADING: Lazy<Mutex<HashMap<String, Weak<SegmentLoad>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

const KEY_CACHE_MAX: usize = 120;
const KEY_CACHE_MAX_BYTES: usize = 4 * 1024 * 1024;
const SEG_CACHE_MAX: usize = 36;
const SEG_CACHE_TOTAL_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct SegmentScope {
    request: crate::net::RequestScope,
    cache_generation: u64,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
}

fn segment_scope_with(hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>) -> SegmentScope {
    SegmentScope {
        request: crate::net::request_scope(),
        cache_generation: SEG_CACHE_GENERATION.load(Ordering::Acquire),
        hls_unwrap,
    }
}

fn segment_scope() -> SegmentScope {
    segment_scope_with(crate::source::active_hls_unwrap())
}

fn segment_cache_key(scope: SegmentScope, url: &str) -> String {
    let unwrap_tag = crate::media_unwrap::scope_tag(scope.hls_unwrap);
    let dec_id = crate::media_referer::scoped_decrypt_plan_id(url);
    format!(
        "{}:{}:{}:{unwrap_tag}:{dec_id}:{url}",
        u8::from(scope.request.strict),
        scope.request.generation,
        scope.cache_generation
    )
}

fn cached_segment(scope: SegmentScope, url: &str) -> Option<(String, Arc<Vec<u8>>)> {
    let key = segment_cache_key(scope, url);
    if let Some(hit) = super::lock(&KEY_CACHE).get(&key) {
        return Some(hit);
    }
    super::lock(&SEG_CACHE).get(&key)
}

/// Discard a response that belongs to a superseded transport or cache epoch.
/// The epoch prevents an old in-flight request from repopulating a cache that
/// the user just cleared.
fn store_segment_for_scope(
    scope: SegmentScope,
    current: SegmentScope,
    url: &str,
    mime: String,
    bytes: Arc<Vec<u8>>,
    len: usize,
) -> bool {
    store_segment_for_scope_with(scope, current, url, mime, bytes, len, segment_scope)
}

fn store_segment_for_scope_with<F>(
    scope: SegmentScope,
    current: SegmentScope,
    url: &str,
    mime: String,
    bytes: Arc<Vec<u8>>,
    len: usize,
    current_scope: F,
) -> bool
where
    F: FnOnce() -> SegmentScope,
{
    if scope != current {
        return false;
    }
    let limit = crate::cache::max_segment_item_bytes();
    if len > limit {
        crate::media_prefetch::mark_oversized(url, limit);
        return true;
    }
    let key = segment_cache_key(scope, url);
    let cache = if len <= 65536 { &KEY_CACHE } else { &SEG_CACHE };
    {
        let mut cache = super::lock(cache);
        // clear_caches advances the epoch before clearing maps. Recheck while
        // holding the map lock so a late writer can never insert after that clear.
        if current_scope() != scope {
            return false;
        }
        cache.insert(key, (mime, bytes), len);
    }
    crate::media_prefetch::mark_cached(url);
    true
}

/// Run one in-progress request per key. Every waiter clones the same result,
/// including an error. Failed cells are removed immediately so a later request
/// can retry instead of inheriting a short-lived failed flight.
pub(super) async fn coalesce<T, F, Fut>(
    registry: &Mutex<FlightMap<T>>,
    key: String,
    fetch: F,
) -> Result<T, String>
where
    T: Clone,
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T, String>>,
{
    let load = {
        let mut requests = super::lock(registry);
        requests.retain(|_, request| request.strong_count() > 0);
        if let Some(load) = requests.get(&key).and_then(Weak::upgrade) {
            load
        } else {
            let load = Arc::new(tokio::sync::OnceCell::new());
            requests.insert(key.clone(), Arc::downgrade(&load));
            load
        }
    };
    let result = load.get_or_init(fetch).await.clone();
    if result.is_err() {
        let mut requests = super::lock(registry);
        if requests
            .get(&key)
            .and_then(Weak::upgrade)
            .is_some_and(|request| Arc::ptr_eq(&request, &load))
        {
            requests.remove(&key);
        }
    }
    result
}

pub(crate) fn get_cached_segment(url: &str, hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>) -> Option<(String, Arc<Vec<u8>>)> {
    cached_segment(segment_scope_with(hls_unwrap), url)
}
pub(crate) fn is_cached_segment(url: &str) -> bool {
    let key = segment_cache_key(segment_scope(), url);
    super::lock(&KEY_CACHE).contains(&key) || super::lock(&SEG_CACHE).contains(&key)
}

/// 分片 / AES Key 带内存缓存：拖动进度条时避免重复拉取同一片造成卡顿；同时触发滑窗并发预读。
pub async fn load_segment(url: &str, hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>) -> SegmentResult {
    let _player_wait = crate::media_prefetch::enter_player_wait(url);
    crate::media_prefetch::on_segment_access(url);
    load_segment_raw_with_unwrap(url, hls_unwrap).await
}

pub(crate) async fn load_segment_raw(url: &str) -> SegmentResult {
    load_segment_raw_with_unwrap(url, crate::source::active_hls_unwrap()).await
}

pub(crate) async fn load_segment_raw_with_unwrap(
    url: &str,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
) -> SegmentResult {
    let scope = segment_scope_with(hls_unwrap);
    if let Some((ctype, hit)) = cached_segment(scope, url) {
        return Ok((Some(ctype), hit));
    }
    let key = segment_cache_key(scope, url);
    coalesce(&SEG_LOADING, key, || download_segment(url, scope)).await
}

async fn download_segment(url: &str, scope: SegmentScope) -> SegmentResult {
    // Another request may have populated the completed cache while this one
    // was waiting for the single-flight lock.
    if let Some((ctype, hit)) = cached_segment(scope, url) {
        return Ok((Some(ctype), hit));
    }
    let dec = crate::media_referer::lookup_stream_decrypt_with_role(url);
    let (ctype, raw_bytes) = fetch_bytes(url).await?;
    let (bytes, mime) = crate::media_decrypt::decode_and_decrypt_segment_async(url, ctype, raw_bytes, scope.hls_unwrap, dec.as_ref()).await?;
    let (len, arc) = (bytes.len(), Arc::new(bytes));
    if dec.as_ref().map_or(0, |(p, _)| p.id) == crate::media_referer::scoped_decrypt_plan_id(url) {
        store_segment_for_scope(scope, segment_scope(), url, mime.clone(), arc.clone(), len);
    }
    Ok((Some(mime), arc))
}

pub(super) fn clear_cache() {
    SEG_CACHE_GENERATION.fetch_add(1, Ordering::AcqRel);
    super::lock(&KEY_CACHE).clear();
    super::lock(&SEG_CACHE).clear();
    super::lock(&SEG_LOADING).clear();
}

pub(super) fn stats() -> (usize, usize, usize) {
    let (kc, kb, kl) = super::lock(&KEY_CACHE).stats();
    let (sc, sb, sl) = super::lock(&SEG_CACHE).stats();
    (kc + sc, kb + sb, kl + sl)
}

pub(super) fn set_limits(l: &crate::cache::CacheBucketLimits) {
    if let Ok(mut g) = KEY_CACHE.lock() { g.set_limits(l.key_items, l.key_bytes); }
    if let Ok(mut g) = SEG_CACHE.lock() { g.set_limits(l.seg_items, l.seg_bytes); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[tokio::test]
    async fn concurrent_segment_flights_share_one_download() {
        let registry: Mutex<FlightMap<u64>> = Mutex::new(HashMap::new());
        let calls = AtomicUsize::new(0);
        let (first, second) = tokio::join!(
            coalesce(&registry, "same-segment".into(), || async {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                Ok(42)
            }),
            coalesce(&registry, "same-segment".into(), || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(99)
            })
        );
        assert_eq!(first, Ok(42));
        assert_eq!(second, Ok(42));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn segment_flight_failure_reaches_every_waiter_and_allows_retry() {
        let registry: Mutex<FlightMap<u64>> = Mutex::new(HashMap::new());
        let (first, second) = tokio::join!(
            coalesce(&registry, "failed-segment".into(), || async {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                Err("upstream failed".to_string())
            }),
            coalesce(&registry, "failed-segment".into(), || async {
                Ok(1)
            })
        );
        assert_eq!(first, Err("upstream failed".to_string()));
        assert_eq!(second, Err("upstream failed".to_string()));

        let retry = coalesce(&registry, "failed-segment".into(), || async { Ok(7) }).await;
        assert_eq!(retry, Ok(7));
    }

    #[test]
    fn segment_keys_do_not_cross_security_proxy_or_cache_generations() {
        let base = SegmentScope {
            request: crate::net::RequestScope {
                strict: true,
                generation: 11,
            },
            cache_generation: 3,
            hls_unwrap: None,
        };
        let key = segment_cache_key(base, "https://cdn.example/seg.ts");
        assert_eq!(key, segment_cache_key(base, "https://cdn.example/seg.ts"));
        assert_ne!(
            key,
            segment_cache_key(
                SegmentScope {
                    request: crate::net::RequestScope {
                        strict: false,
                        ..base.request
                    },
                    ..base
                },
                "https://cdn.example/seg.ts"
            )
        );
        assert_ne!(
            key,
            segment_cache_key(
                SegmentScope {
                    request: crate::net::RequestScope {
                        generation: 12,
                        ..base.request
                    },
                    ..base
                },
                "https://cdn.example/seg.ts"
            )
        );
        assert_ne!(
            key,
            segment_cache_key(
                SegmentScope {
                    cache_generation: 4,
                    ..base
                },
                "https://cdn.example/seg.ts"
            )
        );
        assert_ne!(
            key,
            segment_cache_key(base, "https://cdn.example/other.ts")
        );
    }

    #[test]
    fn late_old_scope_segment_is_discarded_instead_of_polluting_new_cache() {
        let url = "https://cdn.example/late-scope-test.ts";
        let old = SegmentScope {
            request: crate::net::RequestScope {
                strict: true,
                generation: 20,
            },
            cache_generation: 8,
            hls_unwrap: None,
        };
        let new = SegmentScope {
            request: crate::net::RequestScope {
                strict: true,
                generation: 21,
            },
            cache_generation: 9,
            hls_unwrap: None,
        };
        let bytes = Arc::new(vec![0x5a; 70_000]);

        assert!(!store_segment_for_scope(
            old,
            new,
            url,
            "video/mp2t".into(),
            bytes.clone(),
            bytes.len(),
        ));
        assert!(cached_segment(new, url).is_none());
        assert!(cached_segment(old, url).is_none());

        assert!(store_segment_for_scope_with(
            old,
            old,
            url,
            "video/mp2t".into(),
            bytes.clone(),
            bytes.len(),
            || old,
        ));
        assert!(cached_segment(old, url).is_some());
        assert!(cached_segment(new, url).is_none());

        SEG_CACHE
            .lock()
            .unwrap()
            .remove(&segment_cache_key(old, url));

        // clear_caches can advance the epoch after the first scope check but
        // before the map lock is acquired. The second check must still reject.
        assert!(!store_segment_for_scope_with(
            old,
            old,
            url,
            "video/mp2t".into(),
            bytes.clone(),
            bytes.len(),
            || new,
        ));
        assert!(cached_segment(old, url).is_none());
        assert!(cached_segment(new, url).is_none());
    }
}
