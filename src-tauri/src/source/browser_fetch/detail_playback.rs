//! Share overlapping anonymous detail/playback page reads, never completed responses.

use super::{session_for_source, BrowserFetchRequest, BrowserFetchResponse, GLOBAL_CLEAR_EPOCH};
use crate::source::fetch_trace::{self, Stage};
use crate::source::runtime::{DetailPlaybackReadKind, DetailPlaybackReadScope};
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::OnceCell;

#[derive(Clone, PartialEq, Eq, Hash)]
struct FlightKey {
    call: DetailPlaybackReadScope,
    request_digest: [u8; 32],
    transport_generation: u64,
    strict_security: bool,
    clear_epoch: u64,
    global_epoch: u64,
}

type Flight = OnceCell<(
    Result<Arc<BrowserFetchResponse>, String>,
    Option<fetch_trace::Read>,
)>;

struct Pending {
    flight: Weak<Flight>,
    leader: DetailPlaybackReadKind,
    paired: bool,
}

static FLIGHTS: Lazy<Mutex<HashMap<FlightKey, Pending>>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn join_or_start(key: &FlightKey, kind: DetailPlaybackReadKind) -> Option<(Arc<Flight>, bool)> {
    let mut flights = FLIGHTS.lock().unwrap_or_else(|e| e.into_inner());
    flights.retain(|_, pending| pending.flight.strong_count() > 0);
    if let Some(pending) = flights.get_mut(key) {
        if let Some(flight) = pending
            .flight
            .upgrade()
            .filter(|flight| flight.get().is_none())
        {
            if pending.leader == kind || pending.paired {
                return None;
            }
            pending.paired = true;
            return Some((flight, true));
        }
    }
    let flight = Arc::new(Flight::new());
    flights.insert(
        key.clone(),
        Pending {
            flight: Arc::downgrade(&flight),
            leader: kind,
            paired: false,
        },
    );
    Some((flight, false))
}

fn request_digest(req: &BrowserFetchRequest) -> Option<[u8; 32]> {
    if req.render
        || req.manual_capture
        || req.allow_any_https_nav
        || req.wait_for_selector.is_some()
        || req.wait_ms != 0
        || !req.request_cookies.is_empty()
        || req.headers.keys().any(|name| {
            !["referer", "accept"]
                .iter()
                .any(|allowed| name.eq_ignore_ascii_case(allowed))
        })
    {
        return None;
    }
    // Equality covers the full URL and allowed origins. Never retain or log raw URL/seed
    // cookies in the in-flight registry. Responses still go through normal browser validation.
    let mut normalized_headers: Vec<(String, &str)> = req
        .headers
        .iter()
        .map(|(k, v)| (k.to_ascii_lowercase(), v.as_str()))
        .collect();
    normalized_headers.sort_unstable();
    let fields = serde_json::to_vec(&(
        &req.source_id,
        &req.source_name,
        &req.url,
        normalized_headers,
        &req.seed_cookies,
        &req.allowed_origins,
        &req.navigation_origins,
        &req.cookie_origins,
        req.timeout_ms,
        &req.browser_ready_html,
    ))
    .ok()?;
    ring::digest::digest(&ring::digest::SHA256, &fields)
        .as_ref()
        .try_into()
        .ok()
}

pub(in crate::source) async fn execute(
    call: DetailPlaybackReadScope,
    kind: DetailPlaybackReadKind,
    req: BrowserFetchRequest,
) -> Result<BrowserFetchResponse, String> {
    let Some(request_digest) = request_digest(&req) else {
        return super::execute(req).await;
    };
    let session = session_for_source(&req.source_id);
    let transport = crate::net::request_scope();
    let clear_epoch = session.clear_epoch.load(Ordering::Acquire);
    let global_epoch = GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire);
    let scope_is_current = || {
        call.is_current()
            && crate::net::request_scope() == transport
            && session.clear_epoch.load(Ordering::Acquire) == clear_epoch
            && GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire) == global_epoch
    };
    let cancel_flag = Arc::clone(&req.cancel_flag);
    let cancel_notify = Arc::clone(&req.cancel_notify);
    let cancelled = cancel_notify.notified();
    tokio::pin!(cancelled);
    cancelled.as_mut().enable();
    if cancel_flag.load(Ordering::Acquire) || !scope_is_current() {
        return Err("SRC_CANCELLED".into());
    }
    let key = FlightKey {
        call: call.clone(),
        request_digest,
        transport_generation: transport.generation,
        strict_security: transport.strict,
        clear_epoch,
        global_epoch,
    };
    // Only a detail/playback pair may share. Different episodes can make the same
    // page request, but two playback invocations must keep independent lifetimes.
    let Some((flight, joined)) = join_or_start(&key, kind) else {
        let result = super::execute(req).await;
        return if scope_is_current() {
            result
        } else {
            Err("SRC_CANCELLED".into())
        };
    };
    if joined {
        fetch_trace::record(req.trace, Stage::CoalesceJoin, || serde_json::json!({}));
    }
    // Share only a silent page read. The detail caller must not inherit permission
    // to open a prompt or wait for one initiated by the playback caller.
    let interactive_request = (kind == DetailPlaybackReadKind::Playback && req.allow_interactive
        && !req.interactive_budget.as_ref().is_some_and(|budget| budget.load(Ordering::Acquire)))
        .then(|| req.clone());
    let trace = req.trace;
    let mut silent_request = req;
    silent_request.allow_interactive = false;
    silent_request.interactive_budget = None;
    // No detached fetch: if the caller running it is cancelled, an active waiter can
    // take over initialization. A waiter that is cancelled drops its own wait only.
    let (result, issuer) = tokio::select! {
        biased;
        _ = &mut cancelled => return Err("SRC_CANCELLED".into()),
        result = flight.get_or_try_init(|| async {
            if cancel_flag.load(Ordering::Acquire) || !scope_is_current() {
                return Err("SRC_CANCELLED".to_string());
            }
            let result = super::execute(silent_request).await.map(Arc::new);
            if cancel_flag.load(Ordering::Acquire) || !scope_is_current() {
                return Err("SRC_CANCELLED".to_string());
            }
            Ok((result, trace))
        }) => result?,
    };
    {
        let mut flights = FLIGHTS.lock().unwrap_or_else(|e| e.into_inner());
        if flights
            .get(&key)
            .and_then(|pending| pending.flight.upgrade())
            .is_some_and(|existing| Arc::ptr_eq(&flight, &existing))
        {
            flights.remove(&key);
        }
    }
    if cancel_flag.load(Ordering::Acquire) || !scope_is_current() {
        return Err("SRC_CANCELLED".into());
    }
    if let (Some(trace), Some(issuer)) = (trace, issuer) {
        if trace.id() != issuer.id() {
            fetch_trace::record(
                Some(trace),
                Stage::CoalesceShared,
                || serde_json::json!({ "shared_read_id": issuer.id() }),
            );
        }
    }
    if let Some(interactive_request) = interactive_request {
        if result.as_ref().is_err_and(|error| {
            *error == crate::i18n_err::key("error.sourceBrowserFetchNeedsVerification")
        }) {
            let result = super::execute(interactive_request).await;
            return if !cancel_flag.load(Ordering::Acquire) && scope_is_current() {
                result
            } else {
                Err("SRC_CANCELLED".into())
            };
        }
    }
    result
        .as_ref()
        .map(|response| response.as_ref().clone())
        .map_err(Clone::clone)
}
