//! Isolated in-app WebView page fetcher for source plugins (`host.browserFetch` and
//! `manifest.network.mode = "browser"`).
//!
//! v2 unified thin-driver + same-origin `window.fetch()` fast-path architecture:
//! - All challenge detection, polling, `waitMs`, warmup, same-origin `window.fetch()` fast path,
//!   and retries live in this Rust state machine; platform modules implement only thin primitives
//!   (`navigate`, `eval_js`, `set_visible`, `get_cookies`, `clear_for_source`, `clear_all`).
//! - Security & isolation invariants:
//!   - Strictly enforces `network_policy::parse_target`, HTTPS-only (in strict mode), and the
//!     source's `allowed_origins` / `navigation_origins` allowlist on initial request, every
//!     navigation hop, and every `window.fetch()` final URL.
//!   - Zero Tauri IPC on external pages (`source-bfetch-*` is outside `capabilities/default.json`;
//!     mobile platforms attach zero JS bridges / message handlers to external content).
//!   - Rejects `window.open` popups and private/loopback targets.
//!   - Never auto-clicks or attempts to bypass interactive human verification; when a page remains
//!     on an interactive verification screen and `allow_interactive` is true, surfaces the isolated
//!     WebView so the user can complete verification directly in-app.
//!   - Caps returned body to `MAX_RESPONSE_BYTES` (2 MiB exact UTF-8 bytes) and returns cookies
//!     only for authorized same-origin business domains (`cookie_origins`).

use super::fetch_trace::{self, Stage as ReadStage};
use super::manifest::origin_entry_matches;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

#[cfg(all(desktop, not(target_env = "ohos")))]
use super::browser_fetch_desktop;

pub(super) mod detail_playback;

pub(crate) const BROWSER_FETCH_PREFIX: &str = "source-bfetch-";
pub(crate) const DEFAULT_BROWSER_FETCH_TIMEOUT_MS: u64 = 15_000;
pub(crate) const MIN_BROWSER_FETCH_TIMEOUT_MS: u64 = 5_000;
pub(crate) const MAX_BROWSER_FETCH_TIMEOUT_MS: u64 = 30_000;
pub(crate) const MANUAL_CAPTURE_DEFAULT_TIMEOUT_MS: u64 = 300_000;
pub(crate) const MANUAL_CAPTURE_MAX_TIMEOUT_MS: u64 = 300_000;
pub(crate) const MAX_BROWSER_FETCH_WAIT_MS: u64 = 5_000;
pub(crate) const MAX_BROWSER_FETCH_SELECTOR_BYTES: usize = 256;
pub(crate) const MAX_BROWSER_READY_HTML_PATTERNS: usize = 4;
pub(crate) const MAX_BROWSER_READY_HTML_PATTERN_BYTES: usize = 256;
pub(crate) const INTERACTIVE_VERIFY_MAX_WAIT_MS: u64 = 90_000;
pub(crate) const AUTO_SETTLE_GRACE_MS: u64 = 6_000;
const RECURRENT_CHALLENGE_GRACE_MS: u64 = 800;
const INTERACTIVE_SHOW_HEADROOM_MS: u64 = 1_500;
pub(crate) const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const FAST_FETCH_MAX_CONCURRENCY: usize = 2;
const FAST_FETCH_COOLDOWN_SECS: u64 = 120;
const CHALLENGE_CLEAR_STABLE_POLLS: u8 = 2;
const CHALLENGE_MIN_SETTLED_HTML_BYTES: usize = 256;
const MAX_COOKIES_RETURNED: usize = 64;
const MAX_COOKIE_NAME_BYTES: usize = 128;
const MAX_COOKIE_VALUE_BYTES: usize = 4096;
const MAX_COOKIE_HEADER_BYTES: usize = 8192;
const MAX_HEADER_NAME_BYTES: usize = 128;
const MAX_HEADER_VALUE_BYTES: usize = 4096;
const LOAD_ERROR_FAIL_FAST_GRACE_MS: u64 = 600;
const LATE_INTERACTIVE_SETTLE_MS: u64 = 6_000;
const SCRUB_MARKER_ATTR: &str = "data-hg-bf-scrub=\"1\"";

#[derive(Debug, Clone, Default)]
pub(crate) struct CaptureUiLabels {
    pub save: String,
    pub reload: String,
    pub cancel: String,
}

static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
static APP_THEME_DARK: AtomicBool = AtomicBool::new(true);
static APP_VERIFY_TITLE: Lazy<Mutex<String>> = Lazy::new(|| Mutex::new(String::new()));
static APP_CAPTURE_LABELS: Lazy<Mutex<CaptureUiLabels>> =
    Lazy::new(|| Mutex::new(CaptureUiLabels::default()));
static GLOBAL_CLEAR_EPOCH: AtomicU64 = AtomicU64::new(0);
static FAST_FETCH_TICKET_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn app_theme_dark() -> bool {
    APP_THEME_DARK.load(Ordering::Acquire)
}

pub(crate) fn set_app_theme_dark(dark: bool) {
    APP_THEME_DARK.store(dark, Ordering::Release);
    #[cfg(all(desktop, not(target_env = "ohos")))]
    browser_fetch_desktop::apply_theme_to_open_windows(dark);
}

pub(crate) fn set_app_verify_title(title: Option<String>) {
    let Some(raw) = title else {
        return;
    };
    let clean = raw.trim();
    if clean.is_empty() {
        return;
    }
    let bounded: String = clean.chars().take(48).collect();
    let mut guard = APP_VERIFY_TITLE.lock().unwrap_or_else(|e| e.into_inner());
    *guard = bounded;
}

#[allow(dead_code)]
pub(crate) fn set_app_capture_labels(
    save: Option<String>,
    reload: Option<String>,
    cancel: Option<String>,
) {
    let mut guard = APP_CAPTURE_LABELS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(raw) = save {
        let clean = raw.trim();
        if !clean.is_empty() {
            guard.save = clean.chars().take(48).collect();
        }
    }
    if let Some(raw) = reload {
        let clean = raw.trim();
        if !clean.is_empty() {
            guard.reload = clean.chars().take(32).collect();
        }
    }
    if let Some(raw) = cancel {
        let clean = raw.trim();
        if !clean.is_empty() {
            guard.cancel = clean.chars().take(32).collect();
        }
    }
}

#[allow(dead_code)]
pub(crate) fn app_capture_labels() -> CaptureUiLabels {
    APP_CAPTURE_LABELS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// Extracts an origin-only display string (`https://host[:port]`) for UI headers,
/// never exposing paths, query strings, fragments, or credentials (Invariant 10).
#[allow(dead_code)]
pub(crate) fn safe_origin_display(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed == "about:blank" {
        return String::new();
    }
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return String::new();
    };
    if !matches!(parsed.scheme(), "https" | "http") {
        return String::new();
    }
    parsed.origin().ascii_serialization()
}

pub(crate) fn format_verify_dialog_title(source_title: &str) -> String {
    let prefix = APP_VERIFY_TITLE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let src = source_title.trim();
    match (prefix.is_empty(), src.is_empty()) {
        (false, false) => format!("{prefix} · {src}"),
        (false, true) => prefix,
        (true, false) => src.to_string(),
        (true, true) => String::new(),
    }
}

#[derive(Debug, Default)]
struct WarmState {
    warmed_origin: Option<String>,
    warmed_epoch: u64,
    captured_clear_epoch: u64,
    captured_global_epoch: u64,
    injected_cookies: BTreeMap<String, String>,
    seeded_origins: HashSet<String>,
    webview_touched: bool,
    last_interactive_abort: Option<InteractiveAbort>,
    fast_cooldown_until: Option<Instant>,
}

#[derive(Debug)]
struct InteractiveAbort {
    at: Instant,
    origin: String,
    error: String,
}

impl WarmState {
    fn record_interactive_abort(&mut self, origin: &str, error: String) {
        self.last_interactive_abort = Some(InteractiveAbort {
            at: Instant::now(),
            origin: origin.into(),
            error,
        });
    }

    fn is_warm_for(&self, origin: &str, session_clear: u64, global_clear: u64) -> bool {
        self.captured_clear_epoch == session_clear
            && self.captured_global_epoch == global_clear
            && self
                .warmed_origin
                .as_deref()
                .is_some_and(|w| w.eq_ignore_ascii_case(origin))
    }

    fn fast_path_available(
        &self,
        origin: &str,
        session_clear: u64,
        global_clear: u64,
        now: Instant,
    ) -> bool {
        self.is_warm_for(origin, session_clear, global_clear)
            && self.fast_cooldown_until.is_none_or(|until| now >= until)
    }

    fn cookies_compatible(&self, requested: &BTreeMap<String, String>) -> bool {
        requested.is_empty() || &self.injected_cookies == requested
    }
}

struct SourceSession {
    clear_epoch: AtomicU64,
    interactive_open: AtomicBool,
    interactive_gen: AtomicU64,
    interactive_round: tokio::sync::watch::Sender<Option<Arc<InteractiveRound>>>,
    fast_challenge_streak: AtomicU64,
    in_flight: AtomicU64,
    fast_sem: Arc<tokio::sync::Semaphore>,
    rw: tokio::sync::RwLock<WarmState>,
}

impl SourceSession {
    fn new() -> Self {
        Self {
            clear_epoch: AtomicU64::new(0),
            interactive_open: AtomicBool::new(false),
            interactive_gen: AtomicU64::new(0),
            interactive_round: tokio::sync::watch::Sender::new(None),
            fast_challenge_streak: AtomicU64::new(0),
            in_flight: AtomicU64::new(0),
            fast_sem: Arc::new(tokio::sync::Semaphore::new(FAST_FETCH_MAX_CONCURRENCY)),
            rw: tokio::sync::RwLock::new(WarmState::default()),
        }
    }
}

struct InteractiveRound {
    origin: String,
    clear_epoch: u64,
    global_epoch: u64,
    wait_until: tokio::time::Instant,
}

impl InteractiveRound {
    fn is_current(&self, session: &SourceSession) -> bool {
        self.clear_epoch == session.clear_epoch.load(Ordering::Acquire)
            && self.global_epoch == GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire)
    }
}

/// Owned by the writer until its lock is released, even if the native window hides first.
struct InteractiveRoundGuard<'a> {
    session: &'a SourceSession,
    round: Option<Arc<InteractiveRound>>,
}

impl<'a> InteractiveRoundGuard<'a> {
    fn new(session: &'a SourceSession) -> Self {
        Self {
            session,
            round: None,
        }
    }

    fn start(&mut self, origin: &str, clear_epoch: u64, global_epoch: u64, wait_ms: u64) {
        let round = Arc::new(InteractiveRound {
            origin: origin.into(),
            clear_epoch,
            global_epoch,
            wait_until: tokio::time::Instant::now() + Duration::from_millis(wait_ms),
        });
        self.session
            .interactive_round
            .send_replace(Some(Arc::clone(&round)));
        self.round = Some(round);
    }
}

impl Drop for InteractiveRoundGuard<'_> {
    fn drop(&mut self) {
        if let Some(owned) = &self.round {
            self.session.interactive_round.send_if_modified(|active| {
                if active
                    .as_ref()
                    .is_some_and(|round| Arc::ptr_eq(round, owned))
                {
                    *active = None;
                    return true;
                }
                false
            });
        }
    }
}

/// Weak index of active per-source sessions (pruned automatically so removed/test sources never leak).
static SOURCE_SESSIONS: Lazy<Mutex<HashMap<String, Weak<SourceSession>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Strong references retained ONLY while a source has a live warmed WebView session;
/// cleared immediately on `clear_for_source` / `clear_all`.
static WARMED_SESSIONS: Lazy<Mutex<HashMap<String, Arc<SourceSession>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Upper bound on concurrent live hidden browser_fetch sessions across sources.
/// Evicts the least-recently-used non-active, non-interactive source when exceeded so
/// testing/switching sources cannot accumulate idle hidden WebView processes.
const MAX_LIVE_BROWSER_SESSIONS: usize = 2;

/// Tracks every `source_id` that has touched the browser_fetch driver since its last clear,
/// paired with its last-used timestamp for LRU eviction.
static LIVE_SESSIONS_LRU: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[cfg(any(target_os = "android", test))]
struct AndroidPendingFetch {
    token: String,
    tx: tokio::sync::oneshot::Sender<AndroidBridgeResult>,
}

#[cfg(any(target_os = "android", test))]
static PENDING_ANDROID: Lazy<Mutex<HashMap<String, AndroidPendingFetch>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[cfg(any(target_os = "android", test))]
static ANDROID_BRIDGE_READY: AtomicBool = AtomicBool::new(false);

#[cfg(any(target_os = "android", test))]
static ANDROID_BRIDGE_READY_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();

#[cfg(target_os = "android")]
static NEXT_ANDROID_REQ_ID: AtomicU64 = AtomicU64::new(1);

pub(crate) fn bind_app(app: tauri::AppHandle) {
    let _ = APP_HANDLE.set(app);
}

#[cfg(any(all(desktop, not(target_env = "ohos")), target_os = "android"))]
pub(crate) fn app_handle() -> Option<tauri::AppHandle> {
    APP_HANDLE.get().cloned()
}

pub(crate) fn is_browser_fetch_label(label: &str) -> bool {
    label.starts_with(BROWSER_FETCH_PREFIX)
}

/// The round includes the hidden transition and fetch cleanup after the user verifies.
pub(crate) fn is_interactive_round_active(source_id: &str) -> bool {
    interactive_round_matches(source_id, None)
}

pub(crate) fn is_interactive_round_active_for_origin(source_id: &str, url: &str) -> bool {
    url::Url::parse(url).ok().is_some_and(|url| {
        interactive_round_matches(source_id, Some(&url.origin().ascii_serialization()))
    })
}

fn interactive_round_matches(source_id: &str, origin: Option<&str>) -> bool {
    let session = {
        let guard = SOURCE_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(source_id).and_then(Weak::upgrade)
    };
    session.is_some_and(|session| {
        session
            .interactive_round
            .borrow()
            .as_ref()
            .is_some_and(|round| {
                round.is_current(&session)
                    && origin.is_none_or(|origin| round.origin.eq_ignore_ascii_case(origin))
            })
    })
}

/// Returns `true` when a main-frame navigation targets an obvious challenge-platform reload or
/// retry (rather than a post-clearance target redirect such as `__cf_chl_tk=`), so platform
/// drivers keep the verification window open instead of flashing it closed mid-challenge.
#[cfg_attr(not(all(desktop, not(target_env = "ohos"))), allow(dead_code))]
pub(crate) fn is_challenge_retry_url(url: &url::Url) -> bool {
    let path_lower = url.path().to_ascii_lowercase();
    if path_lower.starts_with("/cdn-cgi/challenge") {
        return true;
    }
    url.query_pairs().any(|(k, _)| {
        k.eq_ignore_ascii_case("__cf_chl_rt_tk") || k.eq_ignore_ascii_case("__cf_chl_f_tk")
    })
}

/// Shared evaluation result returned by all thin platform drivers.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DriverEvalResult {
    #[serde(default)]
    pub native_url: String,
    #[serde(default)]
    pub status: u16,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub load_seq: u64,
    #[serde(default)]
    pub user_cancelled: bool,
    #[serde(default)]
    pub user_confirmed: bool,
    #[serde(default)]
    pub hidden_on_nav: bool,
    #[serde(default)]
    pub load_error: Option<String>,
}

/// Shared navigation start result returned by all thin platform drivers.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) struct DriverNavResult {
    #[serde(default)]
    pub native_url: String,
    #[serde(default)]
    pub status: u16,
    #[serde(default)]
    pub load_seq: u64,
    #[serde(default)]
    pub load_error: Option<String>,
}

/// Android WebView-bridge completion payload passed to `source_browser_fetch_complete`.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidBridgeResult {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub status: u16,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub load_seq: u64,
    #[serde(default)]
    pub user_cancelled: bool,
    #[serde(default)]
    pub user_confirmed: bool,
    #[serde(default)]
    pub hidden_on_nav: bool,
    #[serde(default)]
    pub cookies: HashMap<String, String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct BrowserFetchRequest {
    pub(super) trace: Option<super::fetch_trace::Read>,
    pub source_id: String,
    pub source_name: String,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub request_cookies: BTreeMap<String, String>,
    /// Persisted cookies from `clearance` jar used only to seed a cold WebView;
    /// never invalidates `cookies_compatible` on an already-warmed same-origin WebView.
    pub seed_cookies: BTreeMap<String, String>,
    pub allowed_origins: Vec<String>,
    pub navigation_origins: Vec<String>,
    pub cookie_origins: Vec<String>,
    pub timeout_ms: u64,
    pub wait_for_selector: Option<String>,
    pub browser_ready_html: Vec<String>,
    pub wait_ms: u64,
    pub render: bool,
    pub allow_interactive: bool,
    /// Shared by requests from one foreground operation; manual capture has no such budget.
    pub interactive_budget: Option<Arc<AtomicBool>>,
    pub manual_capture: bool,
    pub allow_any_https_nav: bool,
    pub cancel_flag: Arc<AtomicBool>,
    pub cancel_notify: Arc<tokio::sync::Notify>,
}

#[derive(Debug, Clone)]
pub(crate) struct BrowserFetchResponse {
    pub ok: bool,
    pub status: u16,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub cookies: BTreeMap<String, String>,
    pub cookies_by_origin: BTreeMap<String, BTreeMap<String, String>>,
    pub cookie_header: String,
    pub text: String,
    pub user_agent: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct RawFetchOutcome {
    pub ok: bool,
    pub status: u16,
    pub url: String,
    pub content_type: Option<String>,
    pub text: String,
    pub cookies: HashMap<String, String>,
    pub cookies_by_origin: BTreeMap<String, BTreeMap<String, String>>,
    pub user_agent: Option<String>,
    pub oversized: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DomSnapshot {
    #[serde(default)]
    title: String,
    #[serde(default)]
    ready_state: String,
    #[serde(default)]
    html: String,
    #[serde(default)]
    selector_found: bool,
    #[serde(default)]
    oversized: bool,
    #[serde(default)]
    scrubbed: bool,
    #[serde(default)]
    user_agent: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FastFetchPollPayload {
    #[serde(default)]
    done: bool,
    #[serde(default)]
    missing: bool,
    #[serde(default)]
    status: u16,
    #[serde(default)]
    url: String,
    #[serde(default)]
    ct: String,
    #[serde(default)]
    cf: String,
    #[serde(default)]
    ua: String,
    #[serde(default)]
    oversized: bool,
    #[serde(default)]
    body: String,
    #[serde(default)]
    net_error: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct ValidatedFetchPlan {
    pub target_url: url::Url,
    pub initial_origin: String,
    pub explicit_cookies: BTreeMap<String, String>,
    pub seed_cookies: BTreeMap<String, String>,
    pub safe_fetch_headers: BTreeMap<String, String>,
    pub navigation_origins: Vec<String>,
    pub timeout_ms: u64,
    pub wait_for_selector: Option<String>,
    browser_ready_html: Vec<regex::Regex>,
    pub wait_ms: u64,
    pub render: bool,
    pub manual_capture: bool,
    pub allow_any_https_nav: bool,
    pub clean_title: String,
}

pub(crate) fn origin_allowed(target: &url::Url, allowed: &[String]) -> bool {
    allowed
        .iter()
        .any(|entry| origin_entry_matches(target, entry))
}

fn is_allowed_about_url(url: &url::Url) -> bool {
    url.scheme().eq_ignore_ascii_case("about")
        && matches!(url.path().to_ascii_lowercase().as_str(), "blank" | "srcdoc")
}

fn is_challenge_subframe_url(checked: &url::Url) -> bool {
    if checked.scheme() != "https" {
        return false;
    }
    let Some(host) = checked.host_str().map(|h| h.trim_end_matches('.')) else {
        return false;
    };
    let port = checked.port_or_known_default().unwrap_or(443);
    if port != 443 {
        return false;
    }
    if host.eq_ignore_ascii_case("challenges.cloudflare.com")
        || host
            .to_ascii_lowercase()
            .ends_with(".challenges.cloudflare.com")
    {
        return true;
    }
    if host.eq_ignore_ascii_case("newassets.hcaptcha.com")
        || host.eq_ignore_ascii_case("assets.hcaptcha.com")
        || host.eq_ignore_ascii_case("js.hcaptcha.com")
        || host.eq_ignore_ascii_case("hcaptcha.com")
    {
        return true;
    }
    let path = checked.path();
    (host.eq_ignore_ascii_case("www.google.com")
        || host.eq_ignore_ascii_case("www.recaptcha.net")
        || host.eq_ignore_ascii_case("www.gstatic.com"))
        && (path == "/recaptcha" || path.starts_with("/recaptcha/"))
}

fn url_allowed_for_navigation_impl(
    url: &url::Url,
    allowed_origins: &[String],
    https_only: bool,
    allow_any_https_nav: bool,
) -> bool {
    if is_allowed_about_url(url) {
        return true;
    }
    if url.scheme().eq_ignore_ascii_case("blob") {
        let inner = url.path();
        if inner.starts_with("null/") {
            // Opaque sandboxed-iframe blobs cannot reach external origins, cookies, or IPC.
            return true;
        }
        let Ok(parsed_inner) = url::Url::parse(inner) else {
            return false;
        };
        if !matches!(parsed_inner.scheme(), "https" | "http") {
            return false;
        }
        return url_allowed_for_navigation_impl(
            &parsed_inner,
            allowed_origins,
            https_only || allow_any_https_nav,
            allow_any_https_nav,
        );
    }
    if allow_any_https_nav {
        // Manual login / OAuth capture mode: allow any public HTTPS destination,
        // while strictly forbidding HTTP downgrade, credentials, private/LAN/loopback IPs,
        // local/internal host suffixes, and internal webview hosts (Invariant 6).
        if url.scheme() != "https" {
            return false;
        }
        return crate::network_policy::parse_target_with_mode(url.as_str(), true).is_ok();
    }
    if url.scheme() != "https" && https_only {
        return false;
    }
    if !matches!(url.scheme(), "https" | "http") {
        return false;
    }
    let Ok(checked) = crate::network_policy::parse_target(url.as_str()) else {
        return false;
    };
    if is_challenge_subframe_url(&checked) {
        return true;
    }
    origin_allowed(&checked, allowed_origins)
}

pub(crate) fn url_allowed_for_navigation(url: &url::Url, allowed_origins: &[String]) -> bool {
    url_allowed_for_navigation_impl(
        url,
        allowed_origins,
        crate::network_policy::strict_security(),
        false,
    )
}

#[allow(dead_code)]
pub(crate) fn url_allowed_for_navigation_ext(
    url: &url::Url,
    allowed_origins: &[String],
    allow_any_https_nav: bool,
) -> bool {
    url_allowed_for_navigation_impl(
        url,
        allowed_origins,
        crate::network_policy::strict_security(),
        allow_any_https_nav,
    )
}

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    let mut boundary = s.len().min(max_bytes);
    while boundary > 0 && !s.is_char_boundary(boundary) {
        boundary -= 1;
    }
    boundary
}

fn sanitize_single_line(raw: &str, fallback: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() {
        return fallback.to_string();
    }
    cleaned.chars().take(max_chars).collect()
}

fn is_valid_http_token(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_HEADER_NAME_BYTES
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

fn is_valid_header_value(val: &str) -> bool {
    val.len() <= MAX_HEADER_VALUE_BYTES
        && val
            .bytes()
            .all(|b| b == b'\t' || (b >= 0x20 && b != 0x7f))
}

fn is_valid_cookie_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= MAX_COOKIE_NAME_BYTES && is_valid_http_token(name)
}

fn is_valid_cookie_value(val: &str) -> bool {
    val.len() <= MAX_COOKIE_VALUE_BYTES
        && val.bytes().all(|b| b >= 0x20 && b != 0x7f && b != b';')
}

fn format_cookie_header(cookies: &BTreeMap<String, String>) -> String {
    let mut out = String::new();
    for (name, val) in cookies {
        if val.is_empty() {
            continue;
        }
        let needed = if out.is_empty() {
            name.len() + 1 + val.len()
        } else {
            2 + name.len() + 1 + val.len()
        };
        if out.len() + needed > MAX_COOKIE_HEADER_BYTES {
            break;
        }
        if !out.is_empty() {
            out.push_str("; ");
        }
        out.push_str(name);
        out.push('=');
        out.push_str(val);
    }
    out
}

/// Filters caller-provided headers down to those safe to forward into same-origin `window.fetch()`.
pub(crate) fn filter_safe_fetch_headers(
    headers: &HashMap<String, String>,
    target_url: &url::Url,
    allow_auth: bool,
) -> BTreeMap<String, String> {
    let target_origin = target_url.origin().ascii_serialization();
    let mut out = BTreeMap::new();
    for (raw_name, raw_val) in headers {
        let name = raw_name.trim();
        let val = raw_val.trim();
        if val.is_empty() || !is_valid_http_token(name) || !is_valid_header_value(val) {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("sec-") || lower.starts_with("proxy-") {
            continue;
        }
        if matches!(
            lower.as_str(),
            "cookie"
                | "cookie2"
                | "set-cookie"
                | "host"
                | "origin"
                | "user-agent"
                | "connection"
                | "keep-alive"
                | "transfer-encoding"
                | "upgrade"
                | "te"
                | "trailer"
                | "content-length"
                | "accept-encoding"
                | "dnt"
                | "date"
                | "expect"
                | "via"
                | "access-control-request-headers"
                | "access-control-request-method"
        ) {
            continue;
        }
        if lower == "authorization" {
            if allow_auth {
                out.insert(lower, val.to_string());
            }
            continue;
        }
        if lower == "referer" {
            if let Ok(parsed) = url::Url::parse(val) {
                if parsed
                    .origin()
                    .ascii_serialization()
                    .eq_ignore_ascii_case(&target_origin)
                {
                    out.insert(lower, val.to_string());
                }
            }
            continue;
        }
        let allowed_safe = matches!(
            lower.as_str(),
            "accept"
                | "accept-language"
                | "cache-control"
                | "pragma"
                | "if-none-match"
                | "if-modified-since"
                | "range"
                | "x-requested-with"
        ) || (lower.starts_with("x-") && lower.len() > 2);
        if allowed_safe {
            out.insert(lower, val.to_string());
        }
    }
    out
}

pub(crate) fn validate_request(req: &BrowserFetchRequest) -> Result<ValidatedFetchPlan, String> {
    let target_url = crate::network_policy::parse_target(&req.url)?;
    if target_url.scheme() != "https" && crate::network_policy::strict_security() {
        return Err("SEC_POLICY_HTTPS_ONLY".into());
    }
    if !origin_allowed(&target_url, &req.allowed_origins) {
        return Err(format!(
            "SEC_POLICY_ALLOWLIST:{}",
            target_url.host_str().unwrap_or("")
        ));
    }

    let wait_for_selector = match req.wait_for_selector.as_deref() {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.len() > MAX_BROWSER_FETCH_SELECTOR_BYTES
                || trimmed.chars().any(char::is_control)
            {
                return Err("SRC_RUNTIME: invalid waitForSelector".into());
            } else {
                Some(trimmed.to_string())
            }
        }
    };

    let initial_origin = target_url.origin().ascii_serialization();
    let cookies_allowed_initial =
        !req.cookie_origins.is_empty() && origin_allowed(&target_url, &req.cookie_origins);
    let explicit_cookies = if cookies_allowed_initial {
        req.request_cookies.clone()
    } else {
        BTreeMap::new()
    };
    let seed_cookies = if cookies_allowed_initial {
        req.seed_cookies.clone()
    } else {
        BTreeMap::new()
    };
    let safe_fetch_headers =
        filter_safe_fetch_headers(&req.headers, &target_url, cookies_allowed_initial);

    let mut seen = HashSet::new();
    let mut nav_origins = Vec::new();
    for raw in req
        .navigation_origins
        .iter()
        .chain(req.allowed_origins.iter())
    {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_ascii_lowercase()) {
            nav_origins.push(trimmed.to_string());
        }
    }

    let timeout_ms = if req.manual_capture {
        if req.timeout_ms == 0 {
            MANUAL_CAPTURE_DEFAULT_TIMEOUT_MS
        } else {
            req.timeout_ms
                .clamp(MIN_BROWSER_FETCH_TIMEOUT_MS, MANUAL_CAPTURE_MAX_TIMEOUT_MS)
        }
    } else if req.timeout_ms == 0 {
        DEFAULT_BROWSER_FETCH_TIMEOUT_MS
    } else {
        req.timeout_ms
            .clamp(MIN_BROWSER_FETCH_TIMEOUT_MS, MAX_BROWSER_FETCH_TIMEOUT_MS)
    };
    let wait_ms = req.wait_ms.min(MAX_BROWSER_FETCH_WAIT_MS);
    let render = req.manual_capture || req.render || wait_for_selector.is_some() || wait_ms > 0;
    let browser_ready_html = if render {
        Vec::new()
    } else {
        compile_browser_ready_html(&req.browser_ready_html)
    };
    let clean_title = sanitize_single_line(&req.source_name, &req.source_id, 64);

    Ok(ValidatedFetchPlan {
        target_url,
        initial_origin,
        explicit_cookies,
        seed_cookies,
        safe_fetch_headers,
        navigation_origins: nav_origins,
        timeout_ms,
        wait_for_selector,
        browser_ready_html,
        wait_ms,
        render,
        manual_capture: req.manual_capture,
        allow_any_https_nav: req.allow_any_https_nav,
        clean_title,
    })
}

fn extract_html_title_lower(html_lower: &str) -> &str {
    let Some(start_tag) = html_lower.find("<title") else {
        return "";
    };
    let rest = &html_lower[start_tag..];
    let Some(gt) = rest.find('>') else {
        return "";
    };
    let content = &rest[gt + 1..];
    let Some(end_tag) = content.find("</title") else {
        return "";
    };
    content[..end_tag].trim()
}

/// Detects whether a loaded WebView document or raw fetch body is still on an interactive
/// bot/human verification interstitial (e.g., Cloudflare Managed Challenge / Turnstile).
/// Used purely to decide whether to pause and show the visible WebView to the user so they can
/// complete verification manually.
pub(crate) fn looks_like_challenge_page(status: u16, title: &str, html: &str) -> bool {
    let boundary = floor_char_boundary(html, 32 * 1024);
    let html_lower = html[..boundary].to_ascii_lowercase();
    let owned_title = title.trim().to_ascii_lowercase();
    let title_lower = if owned_title.is_empty() {
        extract_html_title_lower(&html_lower)
    } else {
        owned_title.as_str()
    };

    if title_lower.contains("just a moment")
        || title_lower.contains("attention required")
        || title_lower.contains("checking your browser")
        || title_lower.contains("verifying you are human")
        || title_lower.contains("one more step")
        || title_lower.contains("please wait")
        || title_lower.contains("un instant")
        || title_lower.contains("einen moment")
        || title_lower.contains("请稍候")
        || title_lower.contains("請稍候")
        || title_lower.contains("安全检查")
        || title_lower.contains("安全檢查")
        || title_lower.contains("しばらくお待ちください")
        || title_lower.contains("잠시만 기다리")
        || title_lower.contains("ddos-guard")
    {
        return true;
    }

    let has_cf_orchestrate = html_lower.contains("cdn-cgi/challenge-platform/")
        && (html_lower.contains("/orchestrate/chl_")
            || html_lower.contains("cdn-cgi/challenge-platform/orchestrate/"));
    let has_cf_interstitial = html_lower.contains("__cf_chl_opt")
        || html_lower.contains("cf-browser-verification")
        || html_lower.contains("cf_chl_prog")
        || has_cf_orchestrate
        || html_lower.contains("id=\"challenge-running\"")
        || html_lower.contains("id=\"challenge-stage\"")
        || html_lower.contains("id=\"cf-challenge-running\"")
        || html_lower.contains("id=\"challenge-form\"");
    if has_cf_interstitial {
        return true;
    }

    // Passive Cloudflare Bot Management beacons (`cdn-cgi/challenge-platform/(h/<branch>/)?scripts/jsd/...`)
    // appear inside normal `200 OK` pages; only treat generic challenge-platform / turnstile
    // references as a full-page block on challenge HTTP statuses or small driver-status-0 shells.
    let is_challenge_status = matches!(status, 403 | 429 | 503);
    let has_non_jsd_cf_platform = html_lower.contains("cdn-cgi/challenge-platform")
        && !html_lower.contains("/scripts/jsd");
    if has_non_jsd_cf_platform && (is_challenge_status || (status == 0 && html.len() < 32 * 1024)) {
        return true;
    }

    if html_lower.contains("challenges.cloudflare.com/turnstile")
        && (is_challenge_status || (status == 0 && html.len() < 32 * 1024))
    {
        return true;
    }

    if (is_challenge_status || (status == 0 && html.len() < 24 * 1024))
        && (html_lower.contains("verify you are human")
            || html_lower.contains("enable javascript and cookies to continue")
            || html_lower.contains("cf-turnstile")
            || html_lower.contains("h-captcha")
            || html_lower.contains("g-recaptcha"))
    {
        return true;
    }

    false
}

/// Detects whether a native HTTP response was intercepted by an anti-bot or Cloudflare
/// challenge interstitial (avoiding false positives on JSON API 403s and passive `200 OK`
/// telemetry scripts).
pub(crate) fn is_http_challenge_response(
    status: u16,
    headers: &HashMap<String, String>,
    body: &str,
) -> bool {
    if headers
        .get("cf-mitigated")
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("challenge"))
    {
        return true;
    }
    if looks_like_challenge_page(status, "", body) {
        return true;
    }
    if matches!(status, 403 | 503) {
        let is_cf_server = headers
            .get("server")
            .is_some_and(|v| v.to_ascii_lowercase().contains("cloudflare"));
        let is_json = headers
            .get("content-type")
            .is_some_and(|v| v.to_ascii_lowercase().contains("json"))
            || matches!(body.trim_start().as_bytes().first(), Some(b'{' | b'['));
        if is_cf_server && !is_json && body.len() < 64 * 1024 {
            let boundary = floor_char_boundary(body, 16 * 1024);
            let head = body[..boundary].to_ascii_lowercase();
            let looks_html = head.contains("<html") || head.contains("<!doctype");
            if looks_html
                && (headers.contains_key("cf-ray")
                    || head.contains("cloudflare")
                    || head.contains("ray id")
                    || head.contains("challenge")
                    || head.contains("enable javascript"))
            {
                return true;
            }
        }
    }
    false
}

/// Harmonizes the outer challenge shell with HGhubX's active theme without aggressively
/// hiding the challenge status text, Turnstile/widget host, or painting a stuck opaque veil
/// across reloads.
pub(crate) fn build_challenge_presentation_script(dark: bool) -> String {
    let (scheme, bg, fg, muted) = if dark {
        ("dark", "#191919", "#f4f1eb", "#9e9990")
    } else {
        ("light", "#eeece7", "#25241f", "#6e6a62")
    };
    format!(
        r#"(function(){{try{{var bg='{bg}',fg='{fg}',mut='{muted}',scheme='{scheme}';window.__hg_bf_bg=bg;var oldVeil=document.getElementById('__hg_bf_veil');if(oldVeil&&oldVeil.parentNode){{oldVeil.parentNode.removeChild(oldVeil);}}if(document.documentElement){{document.documentElement.removeAttribute('data-hg-bf-isolate');}}var id='__hg_bf_theme_style';var st=document.getElementById(id);if(!st){{st=document.createElement('style');st.id=id;(document.head||document.documentElement).appendChild(st);}}st.textContent=':root{{color-scheme:'+scheme+'!important;}}html,body{{background:'+bg+'!important;color:'+fg+'!important;margin:0!important;padding:0!important;min-height:100vh!important;width:100%!important;overflow-x:hidden!important;}}.footer,.footer *,.ray-id,.diagnostic-wrapper{{display:none!important;}}.main-wrapper{{min-height:100vh!important;display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:center!important;padding:16px!important;box-sizing:border-box!important;background:transparent!important;}}.main-content{{margin:0 auto!important;padding:0!important;width:100%!important;max-width:400px!important;display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:center!important;box-sizing:border-box!important;color:'+fg+'!important;background:transparent!important;}}.text-gray-600{{color:'+mut+'!important;}}';try{{window.dispatchEvent(new Event('resize'));}}catch(_){{}}return 'ok';}}catch(_){{return 'no';}}}})()"#,
        scheme = scheme,
        bg = bg,
        fg = fg,
        muted = muted,
    )
}

fn looks_like_pre_wrapped_text(html: &str) -> bool {
    let boundary = floor_char_boundary(html, 4096);
    let head = html[..boundary].to_ascii_lowercase();
    let Some(body_idx) = head.find("<body") else {
        return false;
    };
    let Some(gt) = head[body_idx..].find('>') else {
        return false;
    };
    head[body_idx + gt + 1..].trim_start().starts_with("<pre")
}

fn needs_custom_header_refetch(safe_headers: &BTreeMap<String, String>) -> bool {
    safe_headers.iter().any(|(k, v)| {
        k == "authorization"
            || k.starts_with("x-")
            || (k == "accept" && v.to_ascii_lowercase().contains("json"))
    })
}

/// Builds the read-only JavaScript snippet that captures the rendered DOM state with exact UTF-8
/// byte-length verification (`TextEncoder`) without mutating the page or simulating interaction.
pub(crate) fn build_dom_snapshot_script(wait_for_selector: Option<&str>) -> String {
    let sel_json = serde_json::to_string(&wait_for_selector).unwrap_or_else(|_| "null".into());
    format!(
        r#"(function(sel){{try{{var d=document.documentElement;var scrubbed=Boolean(d&&d.getAttribute('data-hg-bf-scrub')==='1');var h=d?d.outerHTML:'';var max={max};var oversized=false;if(h.length>max){{oversized=true;}}else if(h.length>{fast_safe}){{var bytes=typeof TextEncoder==='function'?new TextEncoder().encode(h).length:unescape(encodeURIComponent(h)).length;oversized=bytes>max;}}var found=!sel;if(sel){{try{{found=Boolean(document.querySelector(sel));}}catch(_){{found=false;}}}}return JSON.stringify({{title:String(document.title||''),readyState:String(document.readyState||''),html:oversized?'':h,selectorFound:found,oversized:oversized,scrubbed:scrubbed,userAgent:String(navigator.userAgent||'')}});}}catch(e){{return JSON.stringify({{title:'',readyState:'',html:'',selectorFound:false,oversized:false,scrubbed:false,userAgent:''}});}}}})({sel_json})"#,
        max = MAX_RESPONSE_BYTES,
        fast_safe = MAX_RESPONSE_BYTES / 3,
    )
}

fn build_fast_fetch_start_script(
    tid: &str,
    target_url: &str,
    safe_headers: &BTreeMap<String, String>,
    timeout_ms: u64,
) -> String {
    let tid_json = serde_json::to_string(tid).unwrap_or_else(|_| "\"t\"".into());
    let url_json = serde_json::to_string(target_url).unwrap_or_else(|_| "\"\"".into());
    let hdrs_json = serde_json::to_string(safe_headers).unwrap_or_else(|_| "{}".into());
    format!(
        r#"(function(tid,targetUrl,hdrs,timeoutMs,maxBytes){{try{{var sym=Symbol.for('__hg_bf_t');var map=window[sym];if(!map){{map=Object.create(null);window[sym]=map;}}var entry={{done:false}};map[tid]=entry;var ua=String(navigator.userAgent||'');var opts={{method:'GET',credentials:'include',redirect:'follow'}};var h=Object.create(null);var hasH=false;var hasAccept=false;var isXhr=false;for(var k in hdrs){{if(!Object.prototype.hasOwnProperty.call(hdrs,k))continue;if(k==='referer'){{opts.referrer=hdrs[k];continue;}}if(k==='accept')hasAccept=true;if(k==='x-requested-with')isXhr=true;h[k]=hdrs[k];hasH=true;}}if(!hasAccept){{h['accept']=isXhr?'text/html, */*; q=0.01':'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';hasH=true;}}if(hasH)opts.headers=h;var ctrl=typeof AbortController==='function'?new AbortController():null;var timer=null;if(ctrl){{opts.signal=ctrl.signal;timer=setTimeout(function(){{try{{ctrl.abort();}}catch(_){{}}}},timeoutMs);}}var sweep=setTimeout(function(){{try{{delete map[tid];}}catch(_){{}}}},timeoutMs+5000);var finish=function(res){{if(timer!==null){{clearTimeout(timer);timer=null;}}if(!entry.done){{entry.done=true;res.done=true;res.ua=ua;map[tid]=res;}}}};var decodeBytes=function(u8){{if(!u8||u8.byteLength===0)return '';if(typeof TextDecoder==='function'){{return new TextDecoder('utf-8',{{fatal:false}}).decode(u8);}}var parts=[];for(var i=0;i<u8.length;i+=8192){{parts.push(String.fromCharCode.apply(null,u8.subarray(i,i+8192)));}}return decodeURIComponent(escape(parts.join('')));}};fetch(targetUrl,opts).then(function(resp){{var status=Number(resp.status)||0;var url=String(resp.url||'');var ct='';var cf='';var cl=0;try{{ct=String(resp.headers.get('content-type')||'');}}catch(_){{}}try{{cf=String(resp.headers.get('cf-mitigated')||'');}}catch(_){{}}try{{cl=Number(resp.headers.get('content-length')||0)||0;}}catch(_){{}}if(cl>maxBytes){{if(ctrl){{try{{ctrl.abort();}}catch(_){{}}}}finish({{status:status,url:url,ct:ct,cf:cf,oversized:true,body:''}});return;}}if(resp.body&&typeof resp.body.getReader==='function'){{var reader=resp.body.getReader();var chunks=[];var total=0;var pump=function(){{return reader.read().then(function(step){{if(step.done){{var merged=new Uint8Array(total);var off=0;for(var i=0;i<chunks.length;i++){{merged.set(chunks[i],off);off+=chunks[i].byteLength;}}finish({{status:status,url:url,ct:ct,cf:cf,oversized:false,body:decodeBytes(merged)}});return;}}var chunk=step.value;if(chunk&&chunk.byteLength){{total+=chunk.byteLength;if(total>maxBytes){{try{{reader.cancel();}}catch(_){{}}if(ctrl){{try{{ctrl.abort();}}catch(_){{}}}}finish({{status:status,url:url,ct:ct,cf:cf,oversized:true,body:''}});return;}}chunks.push(chunk);}}return pump();}});}};return pump();}}return resp.arrayBuffer().then(function(buf){{if(buf.byteLength>maxBytes){{finish({{status:status,url:url,ct:ct,cf:cf,oversized:true,body:''}});return;}}finish({{status:status,url:url,ct:ct,cf:cf,oversized:false,body:decodeBytes(new Uint8Array(buf))}});}});}}).catch(function(e){{finish({{netError:String((e&&(e.name||e.message))||'fetch_error')}});}});void sweep;return 'started';}}catch(e){{return 'err:'+String((e&&e.message)||e);}}}})({tid_json},{url_json},{hdrs_json},{timeout_ms},{MAX_RESPONSE_BYTES})"#,
    )
}

fn build_fast_fetch_poll_script(tid: &str) -> String {
    let tid_json = serde_json::to_string(tid).unwrap_or_else(|_| "\"t\"".into());
    format!(
        r#"(function(tid){{try{{var map=window[Symbol.for('__hg_bf_t')];if(!map||!map[tid])return '{{"missing":true}}';var e=map[tid];if(!e.done)return '{{"done":false}}';delete map[tid];return JSON.stringify(e);}}catch(_){{return '{{"missing":true}}';}}}})({tid_json})"#,
    )
}

const DOM_SCRUB_SCRIPT: &str = r#"(function(){try{window.stop();}catch(_){}try{var maxId=setTimeout(function(){},0);var start=Math.max(0,maxId-2000);for(var i=start;i<=maxId;i++){try{clearTimeout(i);}catch(_){}try{clearInterval(i);}catch(_){}}}catch(_){}try{if(typeof requestAnimationFrame==='function'&&typeof cancelAnimationFrame==='function'){var maxRaf=requestAnimationFrame(function(){});var rStart=Math.max(0,maxRaf-500);for(var r=rStart;r<=maxRaf;r++){try{cancelAnimationFrame(r);}catch(_){}}}}catch(_){}try{var media=document.querySelectorAll('video,audio,iframe');for(var j=0;j<media.length;j++){var el=media[j];try{if(el.pause)el.pause();}catch(_){}try{el.removeAttribute('src');if(el.load)el.load();}catch(_){}try{if(el.parentNode)el.parentNode.removeChild(el);}catch(_){}}}catch(_){}var wrote=false;try{document.open();document.write('<!doctype html><html data-hg-bf-scrub="1"><head><meta charset="utf-8"><title></title></head><body></body></html>');document.close();wrote=Boolean(document.documentElement&&document.documentElement.getAttribute('data-hg-bf-scrub')==='1');}catch(_){try{if(document.documentElement){document.documentElement.setAttribute('data-hg-bf-scrub','1');}}catch(__){}}return wrote?'ok':'no';})()"#;

fn map_driver_error(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return crate::i18n_err::key("error.sourceBrowserFetchFailed");
    }
    if trimmed.starts_with("@@i18n:") {
        return trimmed.to_string();
    }
    if trimmed.starts_with("error.") {
        return crate::i18n_err::key(trimmed);
    }
    trimmed.to_string()
}

fn validate_final_url(raw_url: &str, plan: &ValidatedFetchPlan) -> Result<url::Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed == "about:blank" {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchFailed"));
    }
    let final_url = crate::network_policy::parse_target(trimmed)?;
    if final_url.scheme() != "https" && crate::network_policy::strict_security() {
        return Err("SEC_POLICY_HTTPS_ONLY".into());
    }
    if !origin_allowed(&final_url, &plan.navigation_origins) {
        return Err(format!(
            "SEC_POLICY_ALLOWLIST:{}",
            final_url.host_str().unwrap_or("")
        ));
    }
    Ok(final_url)
}

fn merge_seed_and_explicit_cookies(
    seed: &BTreeMap<String, String>,
    explicit: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    if seed.is_empty() {
        return explicit.clone();
    }
    let mut merged = seed.clone();
    for (k, v) in explicit {
        if merged.len() < MAX_COOKIES_RETURNED || merged.contains_key(k) {
            merged.insert(k.clone(), v.clone());
        }
    }
    merged
}

fn cookies_allowed_for_url(
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
    final_url: &url::Url,
) -> bool {
    let same_origin = final_url
        .origin()
        .ascii_serialization()
        .eq_ignore_ascii_case(&plan.initial_origin);
    same_origin && !req.cookie_origins.is_empty() && origin_allowed(final_url, &req.cookie_origins)
}

fn native_url_matches_origin(native_url: &str, expected_origin: &str) -> bool {
    let trimmed = native_url.trim();
    if trimmed.is_empty() || trimmed == "about:blank" {
        return false;
    }
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return false;
    };
    parsed
        .origin()
        .ascii_serialization()
        .eq_ignore_ascii_case(expected_origin)
}

fn sanitize_cookie_map<I>(raw_iter: I) -> BTreeMap<String, String>
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut filtered = BTreeMap::new();
    for (raw_name, raw_val) in raw_iter {
        let name = raw_name.trim();
        let val = raw_val.trim();
        if name.is_empty()
            || val.is_empty()
            || super::clearance::is_ephemeral_challenge_cookie(name)
        {
            continue;
        }
        if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
            continue;
        }
        if !filtered.contains_key(name) && filtered.len() >= MAX_COOKIES_RETURNED {
            break;
        }
        filtered.insert(name.to_string(), val.to_string());
    }
    filtered
}

fn collect_authorized_cookie_origins(
    req: &BrowserFetchRequest,
    final_url: Option<&url::Url>,
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in &req.cookie_origins {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() || trimmed.contains('*') {
            continue;
        }
        let Ok(parsed) = crate::network_policy::parse_target_with_mode(trimmed, true) else {
            continue;
        };
        if parsed.scheme() != "https" {
            continue;
        }
        let origin = parsed.origin().ascii_serialization();
        if seen.insert(origin.to_ascii_lowercase()) {
            out.push(origin);
        }
    }
    if let Some(fu) = final_url {
        if fu.scheme() == "https"
            && crate::network_policy::parse_target_with_mode(fu.as_str(), true).is_ok()
            && !req.cookie_origins.is_empty()
            && origin_allowed(fu, &req.cookie_origins)
        {
            let origin = fu.origin().ascii_serialization();
            if seen.insert(origin.to_ascii_lowercase()) {
                out.push(origin);
            }
        }
    }
    out
}

pub(crate) fn finalize_response(
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
    raw: RawFetchOutcome,
) -> Result<BrowserFetchResponse, String> {
    if let Some(err) = raw.error.filter(|s| !s.trim().is_empty()) {
        return Err(map_driver_error(&err));
    }
    if raw.oversized || raw.text.len() > MAX_RESPONSE_BYTES {
        return Err(format!(
            "SRC_PARSE_BODY_LIMIT:{}",
            MAX_RESPONSE_BYTES / 1024
        ));
    }

    let final_url_str = if raw.url.trim().is_empty() {
        plan.target_url.as_str()
    } else {
        raw.url.trim()
    };
    let final_url = match validate_final_url(final_url_str, plan) {
        Ok(u) => u,
        Err(_) if plan.manual_capture && plan.allow_any_https_nav => plan.target_url.clone(),
        Err(e) => return Err(e),
    };

    let mut cookies_by_origin: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    if !req.cookie_origins.is_empty() {
        for (raw_origin, map) in raw.cookies_by_origin {
            let Ok(parsed_origin) =
                crate::network_policy::parse_target_with_mode(raw_origin.trim(), true)
            else {
                continue;
            };
            if parsed_origin.scheme() != "https"
                || !origin_allowed(&parsed_origin, &req.cookie_origins)
            {
                continue;
            }
            let sanitized = sanitize_cookie_map(map);
            if !sanitized.is_empty() {
                cookies_by_origin
                    .insert(parsed_origin.origin().ascii_serialization(), sanitized);
            }
        }
    }

    let cookies_allowed = cookies_allowed_for_url(req, plan, &final_url);
    let mut filtered_cookies = if cookies_allowed {
        sanitize_cookie_map(raw.cookies)
    } else {
        BTreeMap::new()
    };

    if filtered_cookies.is_empty() && !cookies_by_origin.is_empty() {
        let final_origin = final_url.origin().ascii_serialization();
        if let Some(found) = cookies_by_origin
            .get(&final_origin)
            .or_else(|| cookies_by_origin.get(&plan.initial_origin))
            .or_else(|| cookies_by_origin.values().next())
        {
            filtered_cookies = found.clone();
        }
    } else if !filtered_cookies.is_empty() {
        let final_origin = final_url.origin().ascii_serialization();
        cookies_by_origin
            .entry(final_origin)
            .or_insert_with(|| filtered_cookies.clone());
    }

    let status = if raw.status > 0 {
        raw.status
    } else if raw.ok {
        200
    } else {
        500
    };
    let cookie_header = format_cookie_header(&filtered_cookies);
    let content_type = raw
        .content_type
        .as_deref()
        .map(str::trim)
        .filter(|ct| !ct.is_empty() && is_valid_header_value(ct))
        .unwrap_or("text/html; charset=utf-8")
        .to_string();
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), content_type);

    let user_agent = raw
        .user_agent
        .as_deref()
        .and_then(super::clearance::sanitize_user_agent);

    Ok(BrowserFetchResponse {
        ok: (200..300).contains(&status),
        status,
        url: final_url.into(),
        headers,
        cookies: filtered_cookies,
        cookies_by_origin,
        cookie_header,
        text: raw.text,
        user_agent,
    })
}

fn session_for_source(source_id: &str) -> Arc<SourceSession> {
    let mut guard = SOURCE_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = guard.get(source_id).and_then(Weak::upgrade) {
        return existing;
    }
    let fresh = Arc::new(SourceSession::new());
    guard.insert(source_id.to_string(), Arc::downgrade(&fresh));
    fresh
}

fn invalidate_session_state(source_id: &str) {
    {
        let mut lru = LIVE_SESSIONS_LRU.lock().unwrap_or_else(|e| e.into_inner());
        lru.remove(source_id);
    }
    let warmed = {
        let mut w = WARMED_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        w.remove(source_id)
    };
    let live = warmed.or_else(|| {
        let mut guard = SOURCE_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, weak| weak.strong_count() > 0);
        guard.get(source_id).and_then(Weak::upgrade)
    });
    if let Some(session) = live {
        let new_clear = session.clear_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        session.interactive_open.store(false, Ordering::Release);
        session.interactive_gen.fetch_add(1, Ordering::AcqRel);
        session.interactive_round.send_replace(None);
        session.fast_challenge_streak.store(0, Ordering::Release);
        if let Ok(mut st) = session.rw.try_write() {
            st.warmed_origin = None;
            st.warmed_epoch = st.warmed_epoch.saturating_add(1);
            st.captured_clear_epoch = new_clear;
            st.injected_cookies.clear();
            st.seeded_origins.clear();
            st.webview_touched = false;
            st.last_interactive_abort = None;
            st.fast_cooldown_until = None;
        }
    }
    let mut guard = SOURCE_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|_, weak| weak.strong_count() > 0);
}

fn invalidate_all_session_states() {
    let new_global = GLOBAL_CLEAR_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
    {
        let mut lru = LIVE_SESSIONS_LRU.lock().unwrap_or_else(|e| e.into_inner());
        lru.clear();
    }
    let drained: Vec<Arc<SourceSession>> = {
        let mut w = WARMED_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        w.drain().map(|(_, s)| s).collect()
    };
    for session in drained {
        let new_clear = session.clear_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        session.interactive_open.store(false, Ordering::Release);
        session.interactive_gen.fetch_add(1, Ordering::AcqRel);
        session.interactive_round.send_replace(None);
        session.fast_challenge_streak.store(0, Ordering::Release);
        if let Ok(mut st) = session.rw.try_write() {
            st.warmed_origin = None;
            st.warmed_epoch = st.warmed_epoch.saturating_add(1);
            st.captured_clear_epoch = new_clear;
            st.captured_global_epoch = new_global;
            st.injected_cookies.clear();
            st.seeded_origins.clear();
            st.webview_touched = false;
            st.last_interactive_abort = None;
            st.fast_cooldown_until = None;
        }
    }
    let mut guard = SOURCE_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|_, weak| weak.strong_count() > 0);
}

pub(crate) fn allow_webview_navigation(label: &str, url: &url::Url) -> bool {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::allow_webview_navigation(label, url)
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = (label, url);
        false
    }
}

#[cfg(all(desktop, not(target_env = "ohos")))]
pub(crate) fn on_page_load_started(label: &str, url: &url::Url) {
    browser_fetch_desktop::on_page_load_started(label, url);
}

#[cfg(all(desktop, not(target_env = "ohos")))]
pub(crate) fn on_page_load_finished(label: &str, url: &url::Url) {
    browser_fetch_desktop::on_page_load_finished(label, url);
}

pub(crate) fn focus_active_verify_window() {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    browser_fetch_desktop::focus_active_window();
}

pub(crate) fn cancel_active_verify_window() {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    browser_fetch_desktop::cancel_active_window();
}

#[allow(dead_code)]
pub(crate) fn confirm_active_capture() -> bool {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::confirm_active_capture()
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        false
    }
}

#[allow(dead_code)]
pub(crate) fn reload_active_capture() -> bool {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::reload_active_capture()
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        false
    }
}

#[allow(dead_code)]
pub(crate) fn set_embedded_bounds(x: f64, y: f64, width: f64, height: f64) {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::set_embedded_bounds(x, y, width, height);
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = (x, y, width, height);
    }
}

pub(crate) fn on_window_close_requested(label: &str) -> bool {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::on_window_close_requested(label)
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = label;
        false
    }
}

pub(crate) fn on_window_destroyed(label: &str) {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::on_window_destroyed(label);
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = label;
    }
}

fn is_live_session(source_id: &str) -> bool {
    let lru = LIVE_SESSIONS_LRU.lock().unwrap_or_else(|e| e.into_inner());
    lru.contains_key(source_id)
}

fn touch_live_session_and_evict(source_id: &str) {
    let evict_ids: Vec<String> = {
        let mut lru = LIVE_SESSIONS_LRU.lock().unwrap_or_else(|e| e.into_inner());
        lru.insert(source_id.to_string(), Instant::now());
        if lru.len() <= MAX_LIVE_BROWSER_SESSIONS {
            Vec::new()
        } else {
            let active_id = super::commands::active_source_id_opt();
            let sessions_guard = SOURCE_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            let mut candidates: Vec<(Instant, String)> = lru
                .iter()
                .filter(|(id, _)| {
                    id.as_str() != source_id
                        && active_id.as_deref() != Some(id.as_str())
                        && !sessions_guard
                            .get(id.as_str())
                            .and_then(Weak::upgrade)
                            .is_some_and(|s| {
                                s.interactive_open.load(Ordering::Acquire)
                                    || s.in_flight.load(Ordering::Acquire) > 0
                            })
                })
                .map(|(id, ts)| (*ts, id.clone()))
                .collect();
            drop(sessions_guard);
            candidates.sort_by_key(|(ts, _)| *ts);
            let excess = lru.len().saturating_sub(MAX_LIVE_BROWSER_SESSIONS);
            let picked: Vec<String> = candidates
                .into_iter()
                .take(excess)
                .map(|(_, id)| id)
                .collect();
            for id in &picked {
                lru.remove(id);
            }
            picked
        }
    };
    for id in evict_ids {
        clear_for_source(None, &id);
    }
}

pub(crate) fn clear_if_touched(app: Option<&tauri::AppHandle>, source_id: &str) {
    let touched = is_live_session(source_id)
        || WARMED_SESSIONS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(source_id);
    if touched {
        clear_for_source(app, source_id);
    }
}

pub(crate) fn clear_for_source(app: Option<&tauri::AppHandle>, source_id: &str) {
    invalidate_session_state(source_id);
    #[cfg(any(all(desktop, not(target_env = "ohos")), target_os = "android"))]
    let handle = app.cloned().or_else(app_handle);
    #[cfg(not(any(all(desktop, not(target_env = "ohos")), target_os = "android")))]
    let _ = app;
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        if let Some(h) = handle.as_ref() {
            browser_fetch_desktop::clear_for_source(h, source_id);
        }
    }
    #[cfg(target_os = "ios")]
    {
        crate::ios_browser_fetch::clear_for_source(source_id);
    }
    #[cfg(target_env = "ohos")]
    {
        let sid = source_id.to_string();
        tauri::async_runtime::spawn(async move {
            crate::ohos_window::clear_browser_fetch(Some(sid)).await;
        });
    }
    #[cfg(target_os = "android")]
    {
        if let Some(h) = handle.as_ref() {
            use tauri::Emitter;
            let _ = h.emit(
                "hg:android-browser-fetch-clear",
                serde_json::json!({ "sourceId": source_id }),
            );
        }
    }
}

pub(crate) fn clear_all(app: Option<&tauri::AppHandle>) {
    invalidate_all_session_states();
    #[cfg(any(all(desktop, not(target_env = "ohos")), target_os = "android"))]
    let handle = app.cloned().or_else(app_handle);
    #[cfg(not(any(all(desktop, not(target_env = "ohos")), target_os = "android")))]
    let _ = app;
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        if let Some(h) = handle.as_ref() {
            browser_fetch_desktop::clear_all(h);
        }
    }
    #[cfg(target_os = "ios")]
    {
        crate::ios_browser_fetch::clear_all();
    }
    #[cfg(target_env = "ohos")]
    {
        tauri::async_runtime::spawn(async move {
            crate::ohos_window::clear_browser_fetch(None).await;
        });
    }
    #[cfg(target_os = "android")]
    {
        if let Some(h) = handle.as_ref() {
            use tauri::Emitter;
            let _ = h.emit(
                "hg:android-browser-fetch-clear",
                serde_json::json!({ "sourceId": serde_json::Value::Null }),
            );
        }
    }
}

#[cfg(any(target_os = "android", test))]
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn complete_android_fetch_internal(
    request_id: &str,
    token: &str,
    result: AndroidBridgeResult,
) -> bool {
    if request_id == "__ready__" && token == "__ready__" {
        ANDROID_BRIDGE_READY.store(true, Ordering::Release);
        ANDROID_BRIDGE_READY_NOTIFY.notify_waiters();
        return true;
    }
    let entry = {
        let mut guard = PENDING_ANDROID.lock().unwrap_or_else(|e| e.into_inner());
        let matches = guard
            .get(request_id)
            .is_some_and(|pending| constant_time_eq(pending.token.as_bytes(), token.as_bytes()));
        if !matches {
            return false;
        }
        guard.remove(request_id)
    };
    if let Some(pending) = entry {
        let _ = pending.tx.send(result);
        return true;
    }
    false
}

#[tauri::command]
pub fn source_browser_fetch_complete(
    request_id: String,
    token: String,
    result: AndroidBridgeResult,
) -> Result<(), String> {
    #[cfg(any(target_os = "android", test))]
    {
        let _ = complete_android_fetch_internal(&request_id, &token, result);
        Ok(())
    }
    #[cfg(not(any(target_os = "android", test)))]
    {
        let _ = (request_id, token, result);
        Ok(())
    }
}

#[cfg(any(target_os = "android", test))]
fn random_hex_128() -> Result<String, String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?;
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

#[cfg(target_os = "android")]
async fn wait_android_bridge_ready(
    cancel_flag: &AtomicBool,
    cancel_notify: &tokio::sync::Notify,
) -> Result<(), String> {
    if ANDROID_BRIDGE_READY.load(Ordering::Acquire) {
        return Ok(());
    }
    let ready = ANDROID_BRIDGE_READY_NOTIFY.notified();
    let cancelled = cancel_notify.notified();
    tokio::pin!(ready, cancelled);
    ready.as_mut().enable();
    cancelled.as_mut().enable();
    if ANDROID_BRIDGE_READY.load(Ordering::Acquire) {
        return Ok(());
    }
    if cancel_flag.load(Ordering::Acquire) {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
    }
    tokio::select! {
        biased;
        _ = &mut cancelled => Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
        _ = &mut ready => Ok(()),
        _ = tokio::time::sleep(Duration::from_secs(3)) => Ok(()),
    }
}

#[cfg(target_os = "android")]
async fn android_rpc(
    mut payload: serde_json::Map<String, serde_json::Value>,
    timeout: Duration,
    cancel_flag: Option<&AtomicBool>,
    cancel_notify: Option<&tokio::sync::Notify>,
) -> Result<AndroidBridgeResult, String> {
    use tauri::Emitter;
    if let (Some(cf), Some(cn)) = (cancel_flag, cancel_notify) {
        wait_android_bridge_ready(cf, cn).await?;
    }
    let Some(app) = app_handle() else {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"));
    };
    let seq = NEXT_ANDROID_REQ_ID.fetch_add(1, Ordering::Relaxed);
    let request_id = format!("abf-{seq}-{}", random_hex_128()?);
    let token = random_hex_128()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let mut guard = PENDING_ANDROID.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            request_id.clone(),
            AndroidPendingFetch {
                token: token.clone(),
                tx,
            },
        );
    }

    struct CleanupGuard(String);
    impl Drop for CleanupGuard {
        fn drop(&mut self) {
            if let Ok(mut guard) = PENDING_ANDROID.lock() {
                guard.remove(&self.0);
            }
        }
    }
    let _cleanup = CleanupGuard(request_id.clone());

    payload.insert(
        "requestId".into(),
        serde_json::Value::String(request_id.clone()),
    );
    payload.insert("token".into(), serde_json::Value::String(token));

    app.emit("hg:android-browser-fetch", serde_json::Value::Object(payload))
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchUnavailable"))?;

    if let (Some(cf), Some(cn)) = (cancel_flag, cancel_notify) {
        let notified = cn.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if cf.load(Ordering::Acquire) {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        tokio::select! {
            biased;
            _ = &mut notified => Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
            res = tokio::time::timeout(timeout, rx) => match res {
                Ok(Ok(raw)) => Ok(raw),
                Ok(Err(_)) => Err(crate::i18n_err::key("error.sourceBrowserFetchFailed")),
                Err(_) => Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout")),
            }
        }
    } else {
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(raw)) => Ok(raw),
            Ok(Err(_)) => Err(crate::i18n_err::key("error.sourceBrowserFetchFailed")),
            Err(_) => Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout")),
        }
    }
}

#[cfg(not(target_os = "android"))]
async fn run_cancellable<T, F>(
    fut: F,
    timeout: Duration,
    cancel_flag: &AtomicBool,
    cancel_notify: &tokio::sync::Notify,
) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    if timeout.is_zero() {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
    }
    let notified = cancel_notify.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if cancel_flag.load(Ordering::Acquire) {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
    }
    tokio::select! {
        biased;
        _ = &mut notified => Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
        res = tokio::time::timeout(timeout, fut) => match res {
            Ok(inner) => inner,
            Err(_) => Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout")),
        }
    }
}

async fn sleep_cancellable(
    dur: Duration,
    cancel_flag: &AtomicBool,
    cancel_notify: &tokio::sync::Notify,
) -> Result<(), String> {
    if dur.is_zero() {
        return Ok(());
    }
    let notified = cancel_notify.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if cancel_flag.load(Ordering::Acquire) {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
    }
    tokio::select! {
        biased;
        _ = &mut notified => Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
        _ = tokio::time::sleep(dur) => Ok(()),
    }
}

async fn driver_navigate(
    source_id: &str,
    url: &str,
    allowed_origins: &[String],
    cookies: &BTreeMap<String, String>,
    title: &str,
    allow_any_https_nav: bool,
    timeout: Duration,
    cancel_flag: &AtomicBool,
    cancel_notify: &tokio::sync::Notify,
) -> Result<DriverNavResult, String> {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        run_cancellable(
            browser_fetch_desktop::navigate(
                source_id,
                url,
                allowed_origins,
                cookies,
                title,
                allow_any_https_nav,
            ),
            timeout,
            cancel_flag,
            cancel_notify,
        )
        .await
    }
    #[cfg(target_os = "ios")]
    {
        run_cancellable(
            crate::ios_browser_fetch::navigate(
                source_id,
                url,
                allowed_origins,
                cookies,
                title,
                allow_any_https_nav,
            ),
            timeout,
            cancel_flag,
            cancel_notify,
        )
        .await
    }
    #[cfg(target_env = "ohos")]
    {
        run_cancellable(
            crate::ohos_window::bf_navigate(
                source_id,
                url,
                allowed_origins,
                cookies,
                title,
                allow_any_https_nav,
            ),
            timeout,
            cancel_flag,
            cancel_notify,
        )
        .await
    }
    #[cfg(target_os = "android")]
    {
        let cookies_map: serde_json::Map<String, serde_json::Value> = cookies
            .iter()
            .map(|(k, v)| (k.clone(), serde_json::Value::String(v.clone())))
            .collect();
        let mut payload = serde_json::Map::new();
        payload.insert("op".into(), serde_json::Value::String("navigate".into()));
        payload.insert("sourceId".into(), serde_json::Value::String(source_id.into()));
        payload.insert("url".into(), serde_json::Value::String(url.into()));
        payload.insert(
            "allowedOrigins".into(),
            serde_json::Value::Array(
                allowed_origins
                    .iter()
                    .cloned()
                    .map(serde_json::Value::String)
                    .collect(),
            ),
        );
        payload.insert("cookies".into(), serde_json::Value::Object(cookies_map));
        payload.insert("title".into(), serde_json::Value::String(title.into()));
        payload.insert(
            "allowAnyHttpsNav".into(),
            serde_json::Value::Bool(allow_any_https_nav),
        );
        let res = android_rpc(
            payload,
            timeout.min(Duration::from_secs(12)),
            Some(cancel_flag),
            Some(cancel_notify),
        )
        .await?;
        if !res.ok {
            return Err(map_driver_error(
                res.error
                    .as_deref()
                    .unwrap_or("error.sourceBrowserFetchFailed"),
            ));
        }
        Ok(DriverNavResult {
            native_url: res.url,
            status: res.status,
            load_seq: res.load_seq,
            load_error: res.error.filter(|s| !s.trim().is_empty()),
        })
    }
}

async fn driver_eval_js(
    source_id: &str,
    script: &str,
    timeout: Duration,
    cancel_flag: &AtomicBool,
    cancel_notify: &tokio::sync::Notify,
) -> Result<DriverEvalResult, String> {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        run_cancellable(
            browser_fetch_desktop::eval_js(source_id, script),
            timeout,
            cancel_flag,
            cancel_notify,
        )
        .await
    }
    #[cfg(target_os = "ios")]
    {
        run_cancellable(
            crate::ios_browser_fetch::eval_js(source_id, script),
            timeout,
            cancel_flag,
            cancel_notify,
        )
        .await
    }
    #[cfg(target_env = "ohos")]
    {
        run_cancellable(
            crate::ohos_window::bf_eval_js(source_id, script),
            timeout,
            cancel_flag,
            cancel_notify,
        )
        .await
    }
    #[cfg(target_os = "android")]
    {
        let mut payload = serde_json::Map::new();
        payload.insert("op".into(), serde_json::Value::String("eval".into()));
        payload.insert("sourceId".into(), serde_json::Value::String(source_id.into()));
        payload.insert("script".into(), serde_json::Value::String(script.into()));
        let res = android_rpc(
            payload,
            timeout.min(Duration::from_secs(10)),
            Some(cancel_flag),
            Some(cancel_notify),
        )
        .await?;
        if !res.ok && !res.user_cancelled && !res.user_confirmed {
            let err_str = res.error.as_deref().unwrap_or("");
            if matches!(
                err_str,
                "error.sourceBrowserFetchUnavailable"
                    | "error.sourceBrowserFetchInteractiveUnsupportedTv"
                    | "error.sourceBrowserFetchCancelled"
            ) || (res.load_seq == 0 && res.url.is_empty())
            {
                return Err(map_driver_error(if err_str.is_empty() {
                    "error.sourceBrowserFetchFailed"
                } else {
                    err_str
                }));
            }
        }
        Ok(DriverEvalResult {
            native_url: res.url,
            status: res.status,
            value: res.value,
            load_seq: res.load_seq,
            user_cancelled: res.user_cancelled,
            user_confirmed: res.user_confirmed,
            hidden_on_nav: res.hidden_on_nav,
            load_error: res.error.filter(|s| !s.trim().is_empty()),
        })
    }
}

async fn driver_set_visible(
    source_id: &str,
    visible: bool,
    title: &str,
    dark: bool,
    manual_capture: bool,
    cancel_flag: Option<&AtomicBool>,
    cancel_notify: Option<&tokio::sync::Notify>,
) -> Result<(), String> {
    let op_timeout = Duration::from_secs(8);
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    let labels = app_capture_labels();
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        let fut =
            browser_fetch_desktop::set_visible(source_id, visible, title, dark, manual_capture);
        if let (Some(cf), Some(cn)) = (cancel_flag, cancel_notify) {
            run_cancellable(fut, op_timeout, cf, cn).await
        } else {
            tokio::time::timeout(op_timeout, fut)
                .await
                .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchTimeout"))?
        }
    }
    #[cfg(target_os = "ios")]
    {
        let fut = crate::ios_browser_fetch::set_visible(
            source_id,
            visible,
            title,
            dark,
            manual_capture,
            &labels.save,
            &labels.reload,
            &labels.cancel,
        );
        if let (Some(cf), Some(cn)) = (cancel_flag, cancel_notify) {
            run_cancellable(fut, op_timeout, cf, cn).await
        } else {
            tokio::time::timeout(op_timeout, fut)
                .await
                .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchTimeout"))?
        }
    }
    #[cfg(target_env = "ohos")]
    {
        let fut = crate::ohos_window::bf_set_visible(
            source_id,
            visible,
            title,
            dark,
            manual_capture,
            &labels.save,
            &labels.reload,
            &labels.cancel,
        );
        if let (Some(cf), Some(cn)) = (cancel_flag, cancel_notify) {
            run_cancellable(fut, op_timeout, cf, cn).await
        } else {
            tokio::time::timeout(op_timeout, fut)
                .await
                .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchTimeout"))?
        }
    }
    #[cfg(target_os = "android")]
    {
        let mut payload = serde_json::Map::new();
        payload.insert("op".into(), serde_json::Value::String("setVisible".into()));
        payload.insert("sourceId".into(), serde_json::Value::String(source_id.into()));
        payload.insert("visible".into(), serde_json::Value::Bool(visible));
        payload.insert("title".into(), serde_json::Value::String(title.into()));
        payload.insert("dark".into(), serde_json::Value::Bool(dark));
        payload.insert(
            "manualCapture".into(),
            serde_json::Value::Bool(manual_capture),
        );
        if visible {
            payload.insert("saveLabel".into(), serde_json::Value::String(labels.save));
            payload.insert(
                "reloadLabel".into(),
                serde_json::Value::String(labels.reload),
            );
            payload.insert(
                "cancelLabel".into(),
                serde_json::Value::String(labels.cancel),
            );
        }
        let res = android_rpc(payload, op_timeout, cancel_flag, cancel_notify).await?;
        if !res.ok {
            return Err(map_driver_error(
                res.error
                    .as_deref()
                    .unwrap_or("error.sourceBrowserFetchFailed"),
            ));
        }
        Ok(())
    }
}

async fn driver_get_cookies(
    source_id: &str,
    target_url: &str,
    timeout: Duration,
    cancel_flag: &AtomicBool,
    cancel_notify: &tokio::sync::Notify,
) -> Result<HashMap<String, String>, String> {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        run_cancellable(
            browser_fetch_desktop::get_cookies(source_id, target_url),
            timeout,
            cancel_flag,
            cancel_notify,
        )
        .await
    }
    #[cfg(target_os = "ios")]
    {
        run_cancellable(
            crate::ios_browser_fetch::get_cookies(source_id, target_url),
            timeout,
            cancel_flag,
            cancel_notify,
        )
        .await
    }
    #[cfg(target_env = "ohos")]
    {
        run_cancellable(
            crate::ohos_window::bf_get_cookies(source_id, target_url),
            timeout,
            cancel_flag,
            cancel_notify,
        )
        .await
    }
    #[cfg(target_os = "android")]
    {
        let mut payload = serde_json::Map::new();
        payload.insert("op".into(), serde_json::Value::String("cookies".into()));
        payload.insert("sourceId".into(), serde_json::Value::String(source_id.into()));
        payload.insert("url".into(), serde_json::Value::String(target_url.into()));
        let res = android_rpc(
            payload,
            timeout.min(Duration::from_secs(8)),
            Some(cancel_flag),
            Some(cancel_notify),
        )
        .await?;
        if !res.ok {
            return Err(map_driver_error(
                res.error
                    .as_deref()
                    .unwrap_or("error.sourceBrowserFetchFailed"),
            ));
        }
        Ok(res.cookies)
    }
}

fn is_fatal_fast_driver_error(err: &str) -> bool {
    err == crate::i18n_err::key("error.sourceBrowserFetchCancelled")
        || err == crate::i18n_err::key("error.sourceBrowserFetchUnavailable")
        || err == crate::i18n_err::key("error.sourceBrowserFetchInteractiveUnsupportedTv")
}

#[derive(Clone, Copy)]
enum FastUpgradeReason {
    StartEvalErr,
    OriginMismatch,
    StartNotStarted,
    PollEvalErr,
    PollInvalid,
    TicketMissing,
    NetError,
    CfHeader(u16),
    ChallengeBody(u16),
}

impl FastUpgradeReason {
    fn is_challenge(self) -> bool {
        matches!(self, Self::CfHeader(_) | Self::ChallengeBody(_))
    }

    fn tag(self) -> &'static str {
        match self {
            Self::StartEvalErr => "start_eval_err",
            Self::OriginMismatch => "origin_mismatch",
            Self::StartNotStarted => "start_not_started",
            Self::PollEvalErr => "poll_eval_err",
            Self::PollInvalid => "poll_invalid",
            Self::TicketMissing => "ticket_missing",
            Self::NetError => "net_error",
            Self::CfHeader(_) => "cf_header",
            Self::ChallengeBody(_) => "challenge_body",
        }
    }

    fn status(self) -> u16 {
        match self {
            Self::CfHeader(s) | Self::ChallengeBody(s) => s,
            _ => 0,
        }
    }
}

enum FastFetchOutcome {
    Done(RawFetchOutcome),
    UpgradeToFullPage(FastUpgradeReason),
}

fn trace_fast_result(
    trace: Option<fetch_trace::Read>,
    phase: &'static str,
    started: Instant,
    result: &Result<FastFetchOutcome, String>,
) {
    fetch_trace::record(trace, ReadStage::Fast, || {
        let (outcome, status, reason) = match result {
            Ok(FastFetchOutcome::Done(outcome)) => ("ok", outcome.status, None),
            Ok(FastFetchOutcome::UpgradeToFullPage(reason)) => {
                ("fallback", reason.status(), Some(reason.tag()))
            }
            Err(error) => (fetch_trace::error_outcome(error), 0, None),
        };
        serde_json::json!({
            "phase": phase,
            "outcome": outcome,
            "status": status,
            "fallback_cause": reason,
            "elapsed_ms": started.elapsed().as_millis() as u64,
        })
    });
}

async fn acquire_fast_permit<'a>(
    session: &'a SourceSession,
    deadline: Instant,
    cancel_flag: &AtomicBool,
    cancel_notify: &tokio::sync::Notify,
) -> Result<tokio::sync::SemaphorePermit<'a>, String> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
    }
    let notified = cancel_notify.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if cancel_flag.load(Ordering::Acquire) {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
    }
    tokio::select! {
        biased;
        _ = &mut notified => Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
        res = tokio::time::timeout(remaining, session.fast_sem.acquire()) => match res {
            Ok(Ok(permit)) => Ok(permit),
            Ok(Err(_)) => Err(crate::i18n_err::key("error.sourceBrowserFetchFailed")),
            Err(_) => Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout")),
        }
    }
}

async fn attempt_fast_fetch(
    session: &SourceSession,
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
    deadline: Instant,
) -> Result<FastFetchOutcome, String> {
    let _permit = acquire_fast_permit(session, deadline, &req.cancel_flag, &req.cancel_notify).await?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
    }

    let tid = format!(
        "t{}",
        FAST_FETCH_TICKET_SEQ.fetch_add(1, Ordering::Relaxed) + 1
    );
    let fetch_timeout_ms = remaining.as_millis().clamp(1_000, MAX_BROWSER_FETCH_TIMEOUT_MS as u128) as u64;
    let start_script = build_fast_fetch_start_script(
        &tid,
        plan.target_url.as_str(),
        &plan.safe_fetch_headers,
        fetch_timeout_ms,
    );

    let start_eval = match driver_eval_js(
        &req.source_id,
        &start_script,
        remaining.min(Duration::from_secs(5)),
        &req.cancel_flag,
        &req.cancel_notify,
    )
    .await
    {
        Ok(ev) => ev,
        Err(e) if is_fatal_fast_driver_error(&e) => return Err(e),
        Err(_) => return Ok(FastFetchOutcome::UpgradeToFullPage(FastUpgradeReason::StartEvalErr)),
    };

    if start_eval.user_cancelled {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
    }
    if !native_url_matches_origin(&start_eval.native_url, &plan.initial_origin) {
        return Ok(FastFetchOutcome::UpgradeToFullPage(
            FastUpgradeReason::OriginMismatch,
        ));
    }
    if start_eval.value.as_deref() != Some("started") {
        return Ok(FastFetchOutcome::UpgradeToFullPage(
            FastUpgradeReason::StartNotStarted,
        ));
    }

    let poll_script = build_fast_fetch_poll_script(&tid);
    let mut poll_step_idx = 0usize;
    const POLL_BACKOFF_MS: [u64; 3] = [50, 100, 200];

    loop {
        let now = Instant::now();
        if req.cancel_flag.load(Ordering::Acquire) {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        let rem = deadline.saturating_duration_since(now);
        if rem.is_zero() {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
        }
        let wait_ms = POLL_BACKOFF_MS[poll_step_idx.min(POLL_BACKOFF_MS.len() - 1)];
        poll_step_idx = poll_step_idx.saturating_add(1);
        sleep_cancellable(
            rem.min(Duration::from_millis(wait_ms)),
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await?;

        let rem_after = deadline.saturating_duration_since(Instant::now());
        if rem_after.is_zero() {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
        }
        let poll_eval = match driver_eval_js(
            &req.source_id,
            &poll_script,
            rem_after.min(Duration::from_secs(5)),
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await
        {
            Ok(ev) => ev,
            Err(e) if is_fatal_fast_driver_error(&e) => return Err(e),
            Err(_) => {
                return Ok(FastFetchOutcome::UpgradeToFullPage(
                    FastUpgradeReason::PollEvalErr,
                ));
            }
        };

        if poll_eval.user_cancelled {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        if !native_url_matches_origin(&poll_eval.native_url, &plan.initial_origin) {
            return Ok(FastFetchOutcome::UpgradeToFullPage(
                FastUpgradeReason::OriginMismatch,
            ));
        }
        let Some(raw_json) = poll_eval.value.as_deref() else {
            return Ok(FastFetchOutcome::UpgradeToFullPage(
                FastUpgradeReason::PollInvalid,
            ));
        };
        let Ok(payload) = serde_json::from_str::<FastFetchPollPayload>(raw_json) else {
            return Ok(FastFetchOutcome::UpgradeToFullPage(
                FastUpgradeReason::PollInvalid,
            ));
        };

        if payload.missing {
            return Ok(FastFetchOutcome::UpgradeToFullPage(
                FastUpgradeReason::TicketMissing,
            ));
        }
        if !payload.done {
            continue;
        }
        if payload.net_error.is_some() {
            return Ok(FastFetchOutcome::UpgradeToFullPage(
                FastUpgradeReason::NetError,
            ));
        }
        if payload.oversized || payload.body.len() > MAX_RESPONSE_BYTES {
            return Err(format!(
                "SRC_PARSE_BODY_LIMIT:{}",
                MAX_RESPONSE_BYTES / 1024
            ));
        }

        let resolved_url_str = if payload.url.trim().is_empty() {
            plan.target_url.as_str()
        } else {
            payload.url.trim()
        };
        let final_url = validate_final_url(resolved_url_str, plan)?;

        if payload.cf.trim().eq_ignore_ascii_case("challenge") {
            return Ok(FastFetchOutcome::UpgradeToFullPage(
                FastUpgradeReason::CfHeader(payload.status),
            ));
        }
        if looks_like_challenge_page(payload.status, "", &payload.body) {
            return Ok(FastFetchOutcome::UpgradeToFullPage(
                FastUpgradeReason::ChallengeBody(payload.status),
            ));
        }

        let cookies = if cookies_allowed_for_url(req, plan, &final_url) {
            let cookie_rem = deadline
                .saturating_duration_since(Instant::now())
                .max(Duration::from_secs(2))
                .min(Duration::from_secs(5));
            driver_get_cookies(
                &req.source_id,
                final_url.as_str(),
                cookie_rem,
                &req.cancel_flag,
                &req.cancel_notify,
            )
            .await
            .unwrap_or_default()
        } else {
            HashMap::new()
        };

        let content_type = if payload.ct.trim().is_empty() {
            Some("text/plain; charset=utf-8".to_string())
        } else {
            Some(payload.ct.trim().to_string())
        };

        session.fast_challenge_streak.store(0, Ordering::Release);
        return Ok(FastFetchOutcome::Done(RawFetchOutcome {
            ok: (200..300).contains(&payload.status),
            status: payload.status,
            url: final_url.into(),
            content_type,
            text: payload.body,
            cookies,
            cookies_by_origin: BTreeMap::new(),
            user_agent: super::clearance::sanitize_user_agent(&payload.ua),
            oversized: false,
            error: None,
        }));
    }
}

async fn park_blank_or_clear(source_id: &str) {
    let parked = {
        #[cfg(all(desktop, not(target_env = "ohos")))]
        {
            browser_fetch_desktop::park_blank(source_id)
        }
        #[cfg(target_os = "ios")]
        {
            tokio::time::timeout(
                Duration::from_millis(1_500),
                crate::ios_browser_fetch::navigate(
                    source_id,
                    "about:blank",
                    &[],
                    &BTreeMap::new(),
                    "",
                    false,
                ),
            )
            .await
            .is_ok_and(|r| r.is_ok())
        }
        #[cfg(target_env = "ohos")]
        {
            tokio::time::timeout(
                Duration::from_millis(1_500),
                crate::ohos_window::bf_navigate(
                    source_id,
                    "about:blank",
                    &[],
                    &BTreeMap::new(),
                    "",
                    false,
                ),
            )
            .await
            .is_ok_and(|r| r.is_ok())
        }
        #[cfg(target_os = "android")]
        {
            let mut payload = serde_json::Map::new();
            payload.insert("op".into(), serde_json::Value::String("navigate".into()));
            payload.insert("sourceId".into(), serde_json::Value::String(source_id.into()));
            payload.insert("url".into(), serde_json::Value::String("about:blank".into()));
            payload.insert("allowedOrigins".into(), serde_json::Value::Array(Vec::new()));
            payload.insert("cookies".into(), serde_json::Value::Object(serde_json::Map::new()));
            payload.insert("title".into(), serde_json::Value::String(String::new()));
            payload.insert("allowAnyHttpsNav".into(), serde_json::Value::Bool(false));
            android_rpc(payload, Duration::from_millis(1_500), None, None)
                .await
                .is_ok_and(|r| r.ok)
        }
    };
    if !parked {
        clear_for_source(None, source_id);
    }
}

async fn best_effort_scrub(source_id: &str) {
    let timeout = Duration::from_millis(1_500);
    let scrubbed = {
        #[cfg(all(desktop, not(target_env = "ohos")))]
        {
            tokio::time::timeout(
                timeout,
                browser_fetch_desktop::eval_js(source_id, DOM_SCRUB_SCRIPT),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .is_some_and(|ev| ev.value.as_deref() == Some("ok"))
        }
        #[cfg(target_os = "ios")]
        {
            tokio::time::timeout(
                timeout,
                crate::ios_browser_fetch::eval_js(source_id, DOM_SCRUB_SCRIPT),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .is_some_and(|ev| ev.value.as_deref() == Some("ok"))
        }
        #[cfg(target_env = "ohos")]
        {
            tokio::time::timeout(
                timeout,
                crate::ohos_window::bf_eval_js(source_id, DOM_SCRUB_SCRIPT),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .is_some_and(|ev| ev.value.as_deref() == Some("ok"))
        }
        #[cfg(target_os = "android")]
        {
            let mut payload = serde_json::Map::new();
            payload.insert("op".into(), serde_json::Value::String("eval".into()));
            payload.insert("sourceId".into(), serde_json::Value::String(source_id.into()));
            payload.insert(
                "script".into(),
                serde_json::Value::String(DOM_SCRUB_SCRIPT.into()),
            );
            android_rpc(payload, timeout, None, None)
                .await
                .is_ok_and(|res| res.ok && res.value.as_deref() == Some("ok"))
        }
    };
    if !scrubbed && is_live_session(source_id) {
        park_blank_or_clear(source_id).await;
    }
}

struct VisibleGuard {
    source_id: String,
    session: Arc<SourceSession>,
    shown: bool,
    ever_shown: bool,
    shown_gen: u64,
    scrub_on_exit: bool,
}

impl VisibleGuard {
    fn new(source_id: &str, session: Arc<SourceSession>) -> Self {
        let cur_gen = session.interactive_gen.load(Ordering::Acquire);
        Self {
            source_id: source_id.to_string(),
            session,
            shown: false,
            ever_shown: false,
            shown_gen: cur_gen,
            scrub_on_exit: true,
        }
    }

    fn mark_shown(&mut self) {
        self.shown = true;
        self.ever_shown = true;
        self.shown_gen = self.session.interactive_gen.fetch_add(1, Ordering::AcqRel) + 1;
        self.session.interactive_open.store(true, Ordering::Release);
    }

    fn disarm_visible(&mut self) {
        self.shown = false;
        self.ever_shown = false;
        self.session
            .interactive_open
            .store(false, Ordering::Release);
    }

    fn mark_auto_hidden(&mut self) {
        if self.shown {
            self.shown = false;
            self.session
                .interactive_open
                .store(false, Ordering::Release);
        }
    }

    fn disarm_scrub(&mut self) {
        self.scrub_on_exit = false;
    }

    async fn hide_now(&mut self) {
        if self.shown {
            self.shown = false;
            self.session
                .interactive_open
                .store(false, Ordering::Release);
            let _ = driver_set_visible(
                &self.source_id,
                false,
                "",
                app_theme_dark(),
                false,
                None,
                None,
            )
            .await;
        }
    }

    async fn abort_cleanup(&mut self) {
        self.hide_now().await;
        if self.scrub_on_exit {
            self.scrub_on_exit = false;
            best_effort_scrub(&self.source_id).await;
        }
    }
}

impl Drop for VisibleGuard {
    fn drop(&mut self) {
        let was_shown = self.shown;
        let need_scrub = self.scrub_on_exit;
        let expected_gen = self.shown_gen;
        if was_shown {
            self.shown = false;
            self.session
                .interactive_open
                .store(false, Ordering::Release);
        }
        self.scrub_on_exit = false;
        if was_shown || need_scrub {
            let sid = self.source_id.clone();
            let session = Arc::clone(&self.session);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    if session.interactive_gen.load(Ordering::Acquire) != expected_gen
                        || session.interactive_open.load(Ordering::Acquire)
                    {
                        return;
                    }
                    if was_shown {
                        let _ = driver_set_visible(
                            &sid,
                            false,
                            "",
                            app_theme_dark(),
                            false,
                            None,
                            None,
                        )
                        .await;
                    }
                    if need_scrub
                        && session.interactive_gen.load(Ordering::Acquire) == expected_gen
                        && !session.interactive_open.load(Ordering::Acquire)
                    {
                        best_effort_scrub(&sid).await;
                    }
                });
            }
        }
    }
}

async fn sleep_full_page_poll(
    source_id: &str,
    step: Duration,
    wake_on_load: bool,
    cancel_flag: &AtomicBool,
    cancel_notify: &tokio::sync::Notify,
) -> Result<(), String> {
    if step.is_zero() {
        return Ok(());
    }
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        if let Some((load_notify, win_cancel_notify, confirm_notify)) =
            browser_fetch_desktop::session_notifiers(source_id)
        {
            let req_cancel = cancel_notify.notified();
            let win_cancel = win_cancel_notify.notified();
            let confirm_n = confirm_notify.notified();
            tokio::pin!(req_cancel, win_cancel, confirm_n);
            req_cancel.as_mut().enable();
            win_cancel.as_mut().enable();
            confirm_n.as_mut().enable();
            if cancel_flag.load(Ordering::Acquire) {
                return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
            }
            if wake_on_load {
                let load_n = load_notify.notified();
                tokio::pin!(load_n);
                load_n.as_mut().enable();
                tokio::select! {
                    biased;
                    _ = &mut req_cancel => return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
                    _ = &mut win_cancel => return Ok(()),
                    _ = &mut confirm_n => return Ok(()),
                    _ = &mut load_n => return Ok(()),
                    _ = tokio::time::sleep(step) => return Ok(()),
                }
            } else {
                tokio::select! {
                    biased;
                    _ = &mut req_cancel => return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
                    _ = &mut win_cancel => return Ok(()),
                    _ = &mut confirm_n => return Ok(()),
                    _ = tokio::time::sleep(step) => return Ok(()),
                }
            }
        }
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    let _ = (source_id, wake_on_load);
    sleep_cancellable(step, cancel_flag, cancel_notify).await
}

fn interactive_challenge_due(
    now: Instant,
    first_seen: Instant,
    deadline: Instant,
    grace_ms: u64,
    ever_shown: bool,
) -> bool {
    if now.saturating_duration_since(first_seen) >= Duration::from_millis(grace_ms) {
        return true;
    }
    !ever_shown
        && deadline.saturating_duration_since(now)
            <= Duration::from_millis(INTERACTIVE_SHOW_HEADROOM_MS)
}

fn trace_full_page_abort(
    trace: Option<fetch_trace::Read>,
    cause: &'static str,
    shown: bool,
    status: u16,
    elapsed_ms: u64,
) {
    fetch_trace::record(trace, ReadStage::FullPage, || {
        serde_json::json!({
            "outcome": cause,
            "shown": shown,
            "status": status,
            "elapsed_ms": elapsed_ms,
        })
    });
}

async fn run_full_page_warmup(
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
    session: &Arc<SourceSession>,
    state: &mut WarmState,
    round: &mut InteractiveRoundGuard<'_>,
    upgraded_from_fast_challenge: bool,
) -> Result<RawFetchOutcome, String> {
    let start_clear_epoch = session.clear_epoch.load(Ordering::Acquire);
    let start_global_epoch = GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire);

    let had_live_webview = state.webview_touched
        && state.captured_clear_epoch == start_clear_epoch
        && state.captured_global_epoch == start_global_epoch;
    if !had_live_webview {
        state.seeded_origins.clear();
    }
    let origin_key = plan.initial_origin.to_ascii_lowercase();
    let origin_already_seeded = had_live_webview && state.seeded_origins.contains(&origin_key);

    // Invalidate warm state upfront so failed/aborted warmups never leave stale `warmed_origin`
    // or stale `injected_cookies` behind.
    state.warmed_origin = None;
    state.injected_cookies.clear();
    state.captured_clear_epoch = start_clear_epoch;
    state.captured_global_epoch = start_global_epoch;
    {
        let mut warmed = WARMED_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        warmed.remove(&req.source_id);
    }

    // Best-effort scrub any previous page on a reused WebView before navigating so a slow
    // upcoming navigation can never mistakenly capture the previous page after 1.5s.
    if had_live_webview {
        if req.cancel_flag.load(Ordering::Acquire) {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        let _ = driver_eval_js(
            &req.source_id,
            DOM_SCRUB_SCRIPT,
            Duration::from_millis(1_500),
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await;
        if req.cancel_flag.load(Ordering::Acquire) {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
    }

    state.webview_touched = true;

    let nav_cookies = if origin_already_seeded {
        plan.explicit_cookies.clone()
    } else {
        merge_seed_and_explicit_cookies(&plan.seed_cookies, &plan.explicit_cookies)
    };
    let nav_timeout = Duration::from_millis(plan.timeout_ms).min(Duration::from_secs(12));
    let trace = req.trace.is_some() && crate::playback_log::enabled();
    let navigation_started = trace.then(Instant::now);
    let nav_res = driver_navigate(
        &req.source_id,
        plan.target_url.as_str(),
        &plan.navigation_origins,
        &nav_cookies,
        &plan.clean_title,
        plan.allow_any_https_nav,
        nav_timeout,
        &req.cancel_flag,
        &req.cancel_notify,
    )
    .await;
    let navigation_ms = navigation_started.map(|at| at.elapsed().as_millis() as u64);
    if let Some(elapsed_ms) = navigation_ms {
        fetch_trace::record(req.trace, ReadStage::Navigation, || {
            serde_json::json!({
                "elapsed_ms": elapsed_ms,
                "outcome": fetch_trace::outcome(&nav_res),
                "reused_webview": had_live_webview,
            })
        });
    }
    let nav_res = nav_res?;
    state.seeded_origins.insert(origin_key);
    let before_seq = nav_res.load_seq;

    let mut visible_guard = VisibleGuard::new(&req.source_id, Arc::clone(session));
    let snapshot_script = build_dom_snapshot_script(plan.wait_for_selector.as_deref());

    let start = Instant::now();
    let mut deadline = start + Duration::from_millis(plan.timeout_ms);
    let mut challenge_first_seen: Option<Instant> = None;
    let mut ever_saw_challenge = false;
    let mut challenge_cleared_polls: u8 = 0;
    let mut last_status: u16 = 0;
    let mut styled_load_seq: Option<u64> = None;
    let mut load_error_first_seen: Option<Instant> = nav_res
        .load_error
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|_| start);
    let mut poll_idx = 0usize;
    let mut first_readable_ms = None;
    let mut first_normal_document_ms = None;
    const FULL_POLL_MS: [u64; 3] = [150, 250, 400];

    let (final_eval, final_snap, ready_ms, ready_gate, accepted_snapshot) = loop {
        if req.cancel_flag.load(Ordering::Acquire)
            || session.clear_epoch.load(Ordering::Acquire) != start_clear_epoch
            || GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire) != start_global_epoch
        {
            let err = crate::i18n_err::key("error.sourceBrowserFetchCancelled");
            if visible_guard.ever_shown {
                state.record_interactive_abort(&plan.initial_origin, err.clone());
            }
            trace_full_page_abort(
                req.trace,
                "req_cancelled",
                visible_guard.ever_shown,
                last_status,
                start.elapsed().as_millis() as u64,
            );
            visible_guard.abort_cleanup().await;
            return Err(err);
        }
        let now = Instant::now();
        if now >= deadline {
            let err = crate::i18n_err::key("error.sourceBrowserFetchTimeout");
            if visible_guard.ever_shown {
                state.record_interactive_abort(&plan.initial_origin, err.clone());
            }
            trace_full_page_abort(
                req.trace,
                "timeout",
                visible_guard.ever_shown,
                last_status,
                start.elapsed().as_millis() as u64,
            );
            visible_guard.abort_cleanup().await;
            return Err(err);
        }

        let wait_ms = FULL_POLL_MS[poll_idx.min(FULL_POLL_MS.len() - 1)];
        poll_idx = poll_idx.saturating_add(1);
        let step = deadline
            .saturating_duration_since(now)
            .min(Duration::from_millis(wait_ms));
        if let Err(e) = sleep_full_page_poll(
            &req.source_id,
            step,
            true,
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await
        {
            if visible_guard.ever_shown {
                state.record_interactive_abort(&plan.initial_origin, e.clone());
            }
            visible_guard.abort_cleanup().await;
            return Err(e);
        }

        let now = Instant::now();
        if req.cancel_flag.load(Ordering::Acquire) {
            let err = crate::i18n_err::key("error.sourceBrowserFetchCancelled");
            if visible_guard.ever_shown {
                state.record_interactive_abort(&plan.initial_origin, err.clone());
            }
            visible_guard.abort_cleanup().await;
            return Err(err);
        }
        let rem = deadline.saturating_duration_since(now);
        if rem.is_zero() {
            let err = crate::i18n_err::key("error.sourceBrowserFetchTimeout");
            if visible_guard.ever_shown {
                state.record_interactive_abort(&plan.initial_origin, err.clone());
            }
            visible_guard.abort_cleanup().await;
            return Err(err);
        }

        let eval = match driver_eval_js(
            &req.source_id,
            &snapshot_script,
            rem.min(Duration::from_secs(5)),
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await
        {
            Ok(ev) => ev,
            Err(e) => {
                if visible_guard.ever_shown {
                    state.record_interactive_abort(&plan.initial_origin, e.clone());
                }
                trace_full_page_abort(
                    req.trace,
                    "eval_err",
                    visible_guard.ever_shown,
                    last_status,
                    start.elapsed().as_millis() as u64,
                );
                visible_guard.abort_cleanup().await;
                return Err(e);
            }
        };
        let now = Instant::now();
        if eval.status > 0 {
            last_status = eval.status;
        }
        if visible_guard.shown && eval.hidden_on_nav {
            visible_guard.mark_auto_hidden();
            challenge_first_seen = None;
        }

        if eval.user_cancelled {
            let err = crate::i18n_err::key("error.sourceBrowserFetchCancelled");
            if visible_guard.ever_shown {
                state.record_interactive_abort(&plan.initial_origin, err.clone());
            }
            trace_full_page_abort(
                req.trace,
                "user_cancelled",
                visible_guard.ever_shown,
                last_status,
                start.elapsed().as_millis() as u64,
            );
            visible_guard.abort_cleanup().await;
            return Err(err);
        }

        if let Some(load_err) = eval.load_error.as_deref().filter(|s| !s.trim().is_empty()) {
            let first_err = *load_error_first_seen.get_or_insert(now);
            if !visible_guard.shown
                && now.duration_since(first_err)
                    >= Duration::from_millis(LOAD_ERROR_FAIL_FAST_GRACE_MS)
            {
                visible_guard.abort_cleanup().await;
                return Err(map_driver_error(load_err));
            }
        } else {
            load_error_first_seen = None;
        }

        let Some(raw_json) = eval.value.as_deref() else {
            continue;
        };
        let Ok(snap) = serde_json::from_str::<DomSnapshot>(raw_json) else {
            continue;
        };

        if snap.oversized {
            visible_guard.abort_cleanup().await;
            return Err(format!(
                "SRC_PARSE_BODY_LIMIT:{}",
                MAX_RESPONSE_BYTES / 1024
            ));
        }

        let native_url = eval.native_url.trim();
        let settled_url = !native_url.is_empty() && native_url != "about:blank";
        let is_scrubbed = snap.scrubbed || snap.html.contains(SCRUB_MARKER_ATTR);
        let elapsed_ms = now.duration_since(start).as_millis() as u64;
        let load_committed = eval.load_seq > before_seq || elapsed_ms >= 1_500;
        let dom_readable = snap.ready_state == "complete" || snap.ready_state == "interactive";

        if !(settled_url && !is_scrubbed && load_committed && dom_readable) {
            continue;
        }
        if trace {
            first_readable_ms.get_or_insert(elapsed_ms);
        }

        if looks_like_challenge_page(eval.status, &snap.title, &snap.html) {
            ever_saw_challenge = true;
            challenge_cleared_polls = 0;
            let first = *challenge_first_seen.get_or_insert(now);
            let grace_ms = if visible_guard.ever_shown {
                RECURRENT_CHALLENGE_GRACE_MS
            } else {
                AUTO_SETTLE_GRACE_MS
            };
            if !visible_guard.shown
                && interactive_challenge_due(
                    now,
                    first,
                    deadline,
                    grace_ms,
                    visible_guard.ever_shown,
                )
            {
                let reopening = visible_guard.ever_shown;
                // Once this request has shown its window, a persistent second
                // challenge becomes a user-initiated action rather than another pop-up.
                if !req.allow_interactive || reopening {
                    let err = crate::i18n_err::key("error.sourceBrowserFetchNeedsVerification");
                    if reopening {
                        state.record_interactive_abort(&plan.initial_origin, err.clone());
                    }
                    trace_full_page_abort(
                        req.trace,
                        "site_access",
                        visible_guard.ever_shown,
                        eval.status,
                        elapsed_ms,
                    );
                    visible_guard.abort_cleanup().await;
                    return Err(err);
                }
                let dark = app_theme_dark();
                // Pre-style & isolate the challenge widget BEFORE presenting the dialog so the
                // first visible frame is already HGhubX-themed with zero raw-page flash.
                let present_script = build_challenge_presentation_script(dark);
                let _ = driver_eval_js(
                    &req.source_id,
                    &present_script,
                    Duration::from_millis(1_200),
                    &req.cancel_flag,
                    &req.cancel_notify,
                )
                .await;
                if req.cancel_flag.load(Ordering::Acquire)
                    || session.clear_epoch.load(Ordering::Acquire) != start_clear_epoch
                    || GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire) != start_global_epoch
                {
                    visible_guard.abort_cleanup().await;
                    return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
                }
                if req
                    .interactive_budget
                    .as_ref()
                    .is_some_and(|budget| budget.swap(true, Ordering::AcqRel))
                {
                    visible_guard.abort_cleanup().await;
                    return Err(crate::i18n_err::key(
                        "error.sourceBrowserFetchNeedsVerification",
                    ));
                }
                deadline = Instant::now() + Duration::from_millis(INTERACTIVE_VERIFY_MAX_WAIT_MS);
                round.start(
                    &plan.initial_origin,
                    start_clear_epoch,
                    start_global_epoch,
                    INTERACTIVE_VERIFY_MAX_WAIT_MS,
                );
                styled_load_seq = Some(eval.load_seq);
                // Arm guard BEFORE awaiting `set_visible(true)` so mid-flight cancellation or
                // timeout still hides any interactive UI that already began presenting.
                visible_guard.mark_shown();
                let dialog_title = format_verify_dialog_title(&plan.clean_title);
                let shown = tokio::time::timeout(
                    deadline.saturating_duration_since(Instant::now()),
                    driver_set_visible(
                        &req.source_id,
                        true,
                        &dialog_title,
                        dark,
                        false,
                        Some(&req.cancel_flag),
                        Some(&req.cancel_notify),
                    ),
                )
                .await
                .unwrap_or_else(|_| Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout")));
                if let Err(e) = shown {
                    if e == crate::i18n_err::key("error.sourceBrowserFetchInteractiveUnsupportedTv")
                    {
                        visible_guard.disarm_visible();
                    }
                    visible_guard.abort_cleanup().await;
                    return Err(e);
                }
                if crate::playback_log::enabled() {
                    fetch_trace::record(req.trace, ReadStage::VerificationShown, || {
                        serde_json::json!({
                            "status": eval.status,
                            "elapsed_ms": elapsed_ms,
                            "upgraded_from_fast": upgraded_from_fast_challenge,
                        })
                    });
                }
            } else if visible_guard.shown && styled_load_seq != Some(eval.load_seq) {
                let present_script = build_challenge_presentation_script(app_theme_dark());
                let _ = driver_eval_js(
                    &req.source_id,
                    &present_script,
                    Duration::from_millis(1_500),
                    &req.cancel_flag,
                    &req.cancel_notify,
                )
                .await;
                styled_load_seq = Some(eval.load_seq);
            }
            continue;
        }

        let is_blank_transition = blank_transition(&snap);
        let first_normal_matches = if trace
            && first_normal_document_ms.is_none()
            && !is_blank_transition
            && !matches!(eval.status, 403 | 429 | 503)
        {
            first_normal_document_ms = Some(elapsed_ms);
            let sample = readiness_snapshot(&snap, plan, is_blank_transition, None);
            fetch_trace::record(req.trace, ReadStage::FirstNormal, || {
                serde_json::json!({
                    "elapsed_ms": elapsed_ms,
                    "first_normal_snapshot": sample,
                })
            });
            sample.matched_hints
        } else {
            None
        };

        // Silently hide the verification UI once the page has genuinely left the challenge state
        // (never on 403/429/503 statuses, mid-reload blank frames, or partial `interactive` chunks),
        // BEFORE waiting for stability polls or `wait_ms`, so target HTML never flashes visibly.
        if visible_guard.shown
            && !matches!(eval.status, 403 | 429 | 503)
            && !is_blank_transition
            && snap.ready_state == "complete"
        {
            visible_guard.hide_now().await;
            // A returning challenge needs its own grace period, not the time
            // already spent on the previous challenge before the window closed.
            challenge_first_seen = None;
        }

        // Guard against closing the verification window on mid-reload blank frames or lingering
        // 403/429/503 challenge HTTP statuses while Cloudflare transitions between challenge steps.
        let ready_gate = if ever_saw_challenge || visible_guard.shown {
            if matches!(eval.status, 403 | 429 | 503) {
                challenge_cleared_polls = 0;
                continue;
            }
            if is_blank_transition {
                challenge_cleared_polls = 0;
                continue;
            }
            if snap.ready_state != "complete" || !snap.selector_found {
                challenge_cleared_polls = 0;
                continue;
            }
            challenge_cleared_polls = challenge_cleared_polls.saturating_add(1);
            if challenge_cleared_polls < CHALLENGE_CLEAR_STABLE_POLLS {
                continue;
            }
            "after_challenge"
        } else {
            let Some(gate) = normal_document_ready_gate(
                &snap,
                plan,
                eval.status,
                elapsed_ms,
                is_blank_transition,
                first_normal_matches,
            ) else {
                continue;
            };
            gate
        };
        challenge_first_seen = None;

        if plan.wait_ms > 0 {
            if let Err(e) = sleep_full_page_poll(
                &req.source_id,
                Duration::from_millis(plan.wait_ms),
                false,
                &req.cancel_flag,
                &req.cancel_notify,
            )
            .await
            {
                visible_guard.abort_cleanup().await;
                return Err(e);
            }
            let eval2 = match driver_eval_js(
                &req.source_id,
                &snapshot_script,
                Duration::from_secs(5),
                &req.cancel_flag,
                &req.cancel_notify,
            )
            .await
            {
                Ok(ev) => ev,
                Err(e) => {
                    visible_guard.abort_cleanup().await;
                    return Err(e);
                }
            };
            if eval2.user_cancelled {
                let err = crate::i18n_err::key("error.sourceBrowserFetchCancelled");
                if visible_guard.ever_shown {
                    state.record_interactive_abort(&plan.initial_origin, err.clone());
                }
                visible_guard.abort_cleanup().await;
                return Err(err);
            }
            let Some(json2) = eval2.value.as_deref() else {
                challenge_cleared_polls = 0;
                continue;
            };
            let Ok(snap2) = serde_json::from_str::<DomSnapshot>(json2) else {
                challenge_cleared_polls = 0;
                continue;
            };
            if snap2.oversized {
                visible_guard.abort_cleanup().await;
                return Err(format!(
                    "SRC_PARSE_BODY_LIMIT:{}",
                    MAX_RESPONSE_BYTES / 1024
                ));
            }
            let url2 = eval2.native_url.trim();
            if url2.is_empty()
                || url2 == "about:blank"
                || snap2.scrubbed
                || looks_like_challenge_page(eval2.status, &snap2.title, &snap2.html)
                || !snap2.selector_found
            {
                challenge_cleared_polls = 0;
                continue;
            }
            let merged_status = if eval2.status > 0 {
                eval2.status
            } else {
                eval.status
            };
            let mut merged_eval = eval2;
            merged_eval.status = merged_status;
            let accepted =
                trace.then(|| readiness_snapshot(&snap2, plan, blank_transition(&snap2), None));
            break (merged_eval, snap2, elapsed_ms, ready_gate, accepted);
        }

        let accepted = trace.then(|| {
            let matched = if ready_gate == "content_hint" {
                Some(plan.browser_ready_html.len())
            } else {
                first_normal_matches
            };
            readiness_snapshot(&snap, plan, is_blank_transition, matched)
        });
        break (eval, snap, elapsed_ms, ready_gate, accepted);
    };

    visible_guard.hide_now().await;

    let final_url = match validate_final_url(&final_eval.native_url, plan) {
        Ok(u) => u,
        Err(e) => {
            visible_guard.abort_cleanup().await;
            return Err(e);
        }
    };
    let final_origin = final_url.origin().ascii_serialization();
    let same_origin = final_origin.eq_ignore_ascii_case(&plan.initial_origin);

    // Post-warmup DOM scrub: stop active timers/media/iframes and replace DOM with a minimal
    // same-origin document so subsequent fast-path `window.fetch()` calls run with near-zero CPU/RAM.
    let scrub_ok = match driver_eval_js(
        &req.source_id,
        DOM_SCRUB_SCRIPT,
        Duration::from_secs(3),
        &req.cancel_flag,
        &req.cancel_notify,
    )
    .await
    {
        Ok(ev) => {
            visible_guard.disarm_scrub();
            ev.value.as_deref() == Some("ok")
                && native_url_matches_origin(&ev.native_url, &final_origin)
        }
        Err(_) => {
            visible_guard.disarm_scrub();
            false
        }
    };

    if scrub_ok
        && session.clear_epoch.load(Ordering::Acquire) == start_clear_epoch
        && GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire) == start_global_epoch
    {
        state.warmed_origin = Some(final_origin.clone());
        state.warmed_epoch = state.warmed_epoch.saturating_add(1);
        state.captured_clear_epoch = start_clear_epoch;
        state.captured_global_epoch = start_global_epoch;
        state.injected_cookies = plan.explicit_cookies.clone();
        state.last_interactive_abort = None;
        if visible_guard.ever_shown {
            // Fresh interactive verification succeeded; re-enable fast-path attempts.
            session.fast_challenge_streak.store(0, Ordering::Release);
            state.fast_cooldown_until = None;
        } else if upgraded_from_fast_challenge {
            // Document navigation passed silently without user verification while `window.fetch()`
            // was challenged; back off fast-path fetches briefly if this repeats so we stop
            // irritating origin WAF rules with doomed CORS/XHR fetches.
            let streak = session.fast_challenge_streak.fetch_add(1, Ordering::AcqRel) + 1;
            if streak >= 2 {
                state.fast_cooldown_until =
                    Some(Instant::now() + Duration::from_secs(FAST_FETCH_COOLDOWN_SECS));
            }
        }
        let mut warmed = WARMED_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        warmed.insert(req.source_id.clone(), Arc::clone(session));
    }

    if trace {
        fetch_trace::record(req.trace, ReadStage::FullPage, || {
            serde_json::json!({
                "outcome": "ok",
                "status": final_eval.status,
                "shown": visible_guard.ever_shown,
                "saw_challenge": ever_saw_challenge,
                "scrub": scrub_ok,
                "fast_streak": session.fast_challenge_streak.load(Ordering::Acquire),
                "fast_cd": state.fast_cooldown_until.is_some_and(|u| Instant::now() < u),
                "elapsed_ms": start.elapsed().as_millis() as u64,
                "navigation_ms": navigation_ms,
                "first_readable_ms": first_readable_ms,
                "first_normal_document_ms": first_normal_document_ms,
                "ready_ms": ready_ms,
                "ready_gate": ready_gate,
                "accepted_snapshot": accepted_snapshot,
                "reused_webview": had_live_webview,
            })
        });
    }

    // If a non-render request (e.g. JSON API or custom-header fetch) had to cold-warm via page
    // navigation, re-run one clean `window.fetch()` right away so callers receive unwrapped raw
    // response bytes, real Content-Type, and forwarded safe headers.
    let fast_cooling_down = state
        .fast_cooldown_until
        .is_some_and(|until| Instant::now() < until);
    if scrub_ok
        && !plan.render
        && same_origin
        && !fast_cooling_down
        && (looks_like_pre_wrapped_text(&final_snap.html)
            || needs_custom_header_refetch(&plan.safe_fetch_headers))
    {
        let refetch_started = Instant::now();
        let refetch_deadline = refetch_started
            + Duration::from_millis(plan.timeout_ms.min(DEFAULT_BROWSER_FETCH_TIMEOUT_MS));
        let result = attempt_fast_fetch(session, req, plan, refetch_deadline).await;
        trace_fast_result(req.trace, "post_navigation", refetch_started, &result);
        match result {
            Ok(FastFetchOutcome::Done(outcome)) => return Ok(outcome),
            Ok(FastFetchOutcome::UpgradeToFullPage(_)) => {}
            Err(e) if e.starts_with("SRC_PARSE_BODY_LIMIT:") || is_fatal_fast_driver_error(&e) => {
                return Err(e);
            }
            Err(_) => {}
        }
    }

    let cookies = if cookies_allowed_for_url(req, plan, &final_url) {
        driver_get_cookies(
            &req.source_id,
            final_url.as_str(),
            Duration::from_secs(5),
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await
        .unwrap_or_default()
    } else {
        HashMap::new()
    };

    // If post-warmup DOM scrub failed, never leave an un-scrubbed target page live inside the
    // hidden WebView (its JS timers/rAF/WebGL would burn CPU indefinitely). Park on `about:blank`
    // (preserving solved cookies) or tear down the session if parking fails.
    if !scrub_ok
        && session.clear_epoch.load(Ordering::Acquire) == start_clear_epoch
        && GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire) == start_global_epoch
    {
        state.warmed_origin = None;
        state.seeded_origins.clear();
        state.webview_touched = false;
        park_blank_or_clear(&req.source_id).await;
    }

    Ok(RawFetchOutcome {
        ok: true,
        status: final_eval.status,
        url: final_url.into(),
        content_type: Some("text/html; charset=utf-8".to_string()),
        text: final_snap.html,
        cookies,
        cookies_by_origin: BTreeMap::new(),
        user_agent: super::clearance::sanitize_user_agent(&final_snap.user_agent),
        oversized: final_snap.oversized,
        error: None,
    })
}

fn compile_browser_ready_html(patterns: &[String]) -> Vec<regex::Regex> {
    if patterns.len() > MAX_BROWSER_READY_HTML_PATTERNS {
        return Vec::new();
    }
    patterns.iter().map(|pattern| {
        if pattern.trim().is_empty() || pattern.len() > MAX_BROWSER_READY_HTML_PATTERN_BYTES
            || pattern.chars().any(char::is_control)
        {
            return None;
        }
        regex::RegexBuilder::new(pattern)
            .size_limit(64 * 1024)
            .dfa_size_limit(64 * 1024)
            .nest_limit(32)
            .build().ok().filter(|pattern| !pattern.is_match(""))
    }).collect::<Option<Vec<_>>>().unwrap_or_default()
}

fn blank_transition(snap: &DomSnapshot) -> bool {
    snap.html.len() < CHALLENGE_MIN_SETTLED_HTML_BYTES
        && snap.title.trim().is_empty()
        && !looks_like_pre_wrapped_text(&snap.html)
}

#[derive(Serialize)]
struct ReadinessSnapshot {
    ready_state: &'static str,
    selector_found: bool,
    blank: bool,
    hint_count: usize,
    matched_hints: Option<usize>,
}

fn readiness_snapshot(
    snap: &DomSnapshot,
    plan: &ValidatedFetchPlan,
    blank: bool,
    known_matches: Option<usize>,
) -> ReadinessSnapshot {
    let hint_count = plan.browser_ready_html.len();
    let matched_hints = (hint_count > 0).then(|| {
        known_matches.unwrap_or_else(|| {
            plan.browser_ready_html
                .iter()
                .filter(|pattern| pattern.is_match(&snap.html))
                .count()
        })
    });
    ReadinessSnapshot {
        ready_state: match snap.ready_state.as_str() {
            "loading" => "loading",
            "interactive" => "interactive",
            "complete" => "complete",
            _ => "other",
        },
        selector_found: snap.selector_found,
        blank,
        hint_count,
        matched_hints,
    }
}

/// Only called on an ordinary document after navigation and challenge checks.
fn normal_document_ready_gate(
    snap: &DomSnapshot,
    plan: &ValidatedFetchPlan,
    status: u16,
    elapsed_ms: u64,
    is_blank_transition: bool,
    known_hint_matches: Option<usize>,
) -> Option<&'static str> {
    if !snap.selector_found { return None; }
    match snap.ready_state.as_str() {
        "complete" => Some("complete"),
        "interactive" if plan.wait_for_selector.is_some() => Some("selector"),
        "interactive" if elapsed_ms >= LATE_INTERACTIVE_SETTLE_MS => Some("late_interactive"),
        "interactive"
            if !plan.render
                && !is_blank_transition
                && !snap.html.is_empty()
                && (status == 0 || (200..300).contains(&status))
                && !plan.browser_ready_html.is_empty()
                && known_hint_matches.map_or_else(
                    || {
                        plan.browser_ready_html
                            .iter()
                            .all(|pattern| pattern.is_match(&snap.html))
                    },
                    |matched| matched == plan.browser_ready_html.len(),
                ) =>
        {
            Some("content_hint")
        }
        _ => None,
    }
}

async fn run_manual_capture(
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
    session: &Arc<SourceSession>,
    state: &mut WarmState,
    round: &mut InteractiveRoundGuard<'_>,
) -> Result<RawFetchOutcome, String> {
    let start_clear_epoch = session.clear_epoch.load(Ordering::Acquire);
    let start_global_epoch = GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire);

    let had_live_webview = state.webview_touched
        && state.captured_clear_epoch == start_clear_epoch
        && state.captured_global_epoch == start_global_epoch;
    if !had_live_webview {
        state.seeded_origins.clear();
    }

    state.warmed_origin = None;
    state.injected_cookies.clear();
    state.captured_clear_epoch = start_clear_epoch;
    state.captured_global_epoch = start_global_epoch;
    {
        let mut warmed = WARMED_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        warmed.remove(&req.source_id);
    }

    if had_live_webview {
        if req.cancel_flag.load(Ordering::Acquire) {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        let _ = driver_eval_js(
            &req.source_id,
            DOM_SCRUB_SCRIPT,
            Duration::from_millis(1_500),
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await;
        if req.cancel_flag.load(Ordering::Acquire) {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
    }

    state.webview_touched = true;

    let nav_cookies = merge_seed_and_explicit_cookies(&plan.seed_cookies, &plan.explicit_cookies);
    let nav_timeout = Duration::from_secs(12);
    let _nav_res = driver_navigate(
        &req.source_id,
        plan.target_url.as_str(),
        &plan.navigation_origins,
        &nav_cookies,
        &plan.clean_title,
        plan.allow_any_https_nav,
        nav_timeout,
        &req.cancel_flag,
        &req.cancel_notify,
    )
    .await?;
    state
        .seeded_origins
        .insert(plan.initial_origin.to_ascii_lowercase());

    let mut visible_guard = VisibleGuard::new(&req.source_id, Arc::clone(session));
    let dark = app_theme_dark();
    round.start(
        &plan.initial_origin,
        start_clear_epoch,
        start_global_epoch,
        plan.timeout_ms.min(INTERACTIVE_VERIFY_MAX_WAIT_MS),
    );
    visible_guard.mark_shown();
    let dialog_title = format_verify_dialog_title(&plan.clean_title);
    if let Err(e) = driver_set_visible(
        &req.source_id,
        true,
        &dialog_title,
        dark,
        true,
        Some(&req.cancel_flag),
        Some(&req.cancel_notify),
    )
    .await
    {
        if e == crate::i18n_err::key("error.sourceBrowserFetchInteractiveUnsupportedTv") {
            visible_guard.disarm_visible();
        }
        visible_guard.abort_cleanup().await;
        return Err(e);
    }

    let start = Instant::now();
    let deadline = start + Duration::from_millis(plan.timeout_ms);
    let mut last_ua: Option<String> = None;
    let mut last_native_url = plan.target_url.as_str().to_string();
    const UA_PROBE_SCRIPT: &str = "String(navigator.userAgent||'')";

    let final_native_url = loop {
        if req.cancel_flag.load(Ordering::Acquire)
            || session.clear_epoch.load(Ordering::Acquire) != start_clear_epoch
            || GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire) != start_global_epoch
        {
            visible_guard.abort_cleanup().await;
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        let now = Instant::now();
        if now >= deadline {
            visible_guard.abort_cleanup().await;
            return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
        }
        let step = deadline
            .saturating_duration_since(now)
            .min(Duration::from_millis(250));
        if let Err(e) = sleep_full_page_poll(
            &req.source_id,
            step,
            false,
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await
        {
            visible_guard.abort_cleanup().await;
            return Err(e);
        }

        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            visible_guard.abort_cleanup().await;
            return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
        }

        let eval = match driver_eval_js(
            &req.source_id,
            UA_PROBE_SCRIPT,
            rem.min(Duration::from_secs(4)),
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await
        {
            Ok(ev) => ev,
            Err(e) if is_fatal_fast_driver_error(&e) => {
                visible_guard.abort_cleanup().await;
                return Err(e);
            }
            // Transient JS eval errors during OAuth / cross-origin redirects must not abort login.
            Err(_) => continue,
        };

        if let Some(raw_ua) = eval.value.as_deref() {
            if let Some(clean_ua) = super::clearance::sanitize_user_agent(raw_ua) {
                last_ua = Some(clean_ua);
            }
        }
        if !eval.native_url.trim().is_empty() && eval.native_url.trim() != "about:blank" {
            last_native_url = eval.native_url.trim().to_string();
        }
        if eval.user_cancelled {
            visible_guard.abort_cleanup().await;
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        if eval.user_confirmed {
            break last_native_url.clone();
        }
    };

    visible_guard.hide_now().await;

    let parsed_final = url::Url::parse(&final_native_url).ok();
    let authorized_origins = collect_authorized_cookie_origins(req, parsed_final.as_ref());

    let mut cookies_by_origin: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for origin in &authorized_origins {
        let query_url = format!("{origin}/");
        if let Ok(raw_map) = driver_get_cookies(
            &req.source_id,
            &query_url,
            Duration::from_secs(5),
            &req.cancel_flag,
            &req.cancel_notify,
        )
        .await
        {
            let clean = sanitize_cookie_map(raw_map);
            if !clean.is_empty() {
                cookies_by_origin.insert(origin.clone(), clean);
            }
        }
    }

    let response_url = parsed_final
        .as_ref()
        .filter(|u| {
            u.scheme() == "https"
                && crate::network_policy::parse_target_with_mode(u.as_str(), true).is_ok()
                && origin_allowed(u, &plan.navigation_origins)
        })
        .map(|u| u.as_str().to_string())
        .unwrap_or_else(|| plan.target_url.as_str().to_string());

    let response_origin = url::Url::parse(&response_url)
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_else(|_| plan.initial_origin.clone());

    let primary_cookies: HashMap<String, String> = cookies_by_origin
        .get(&response_origin)
        .or_else(|| cookies_by_origin.get(&plan.initial_origin))
        .or_else(|| cookies_by_origin.values().next())
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();

    // Park the isolated WebView on `about:blank` after extraction so no logged-in page keeps
    // running timers/media in the background, while keeping cookies intact if needed.
    visible_guard.disarm_scrub();
    if session.clear_epoch.load(Ordering::Acquire) == start_clear_epoch
        && GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire) == start_global_epoch
    {
        state.warmed_origin = None;
        state.seeded_origins.clear();
        state.webview_touched = false;
        state.last_interactive_abort = None;
        park_blank_or_clear(&req.source_id).await;
    }

    fetch_trace::record(req.trace, ReadStage::ManualCapture, || {
        serde_json::json!({
            "outcome": "ok",
            "elapsed_ms": start.elapsed().as_millis() as u64,
        })
    });

    Ok(RawFetchOutcome {
        ok: true,
        status: 200,
        url: response_url,
        content_type: Some("text/html; charset=utf-8".to_string()),
        text: String::new(),
        cookies: primary_cookies,
        cookies_by_origin,
        user_agent: last_ua,
        oversized: false,
        error: None,
    })
}

async fn acquire_browser_guard<G>(
    session: &SourceSession,
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
    acquire: impl std::future::Future<Output = G>,
) -> Result<G, String> {
    let timeout = Duration::from_millis(plan.timeout_ms);
    let mut deadline = tokio::time::Instant::now() + timeout;
    let mut extended_for_interactive = false;
    let mut active_round = session.interactive_round.subscribe();
    let can_wait_for_round = req.allow_interactive || plan.manual_capture;
    let notified = req.cancel_notify.notified();
    tokio::pin!(notified, acquire);
    notified.as_mut().enable();

    loop {
        if req.cancel_flag.load(Ordering::Acquire) {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        let round_end = active_round.borrow_and_update().as_ref().and_then(|round| {
            (round.origin.eq_ignore_ascii_case(&plan.initial_origin) && round.is_current(session))
                .then_some(round.wait_until)
        });
        if let Some(round_end) = round_end {
            if can_wait_for_round && !extended_for_interactive {
                // Keep the original lock budget for the hidden part: stability polls,
                // requested waitMs, response collection and WebView cleanup.
                deadline = deadline.max(round_end + timeout);
                extended_for_interactive = true;
            }
        }
        tokio::select! {
            biased;
            _ = &mut notified => return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
            // Prefer an available lock over a marker whose writer has just unlocked.
            guard = &mut acquire => return Ok(guard),
            _ = std::future::ready(()), if round_end.is_some() && !can_wait_for_round => {
                return Err(crate::i18n_err::key("error.sourceBrowserFetchNeedsVerification"));
            }
            _ = active_round.changed() => {},
            _ = tokio::time::sleep_until(deadline) => {
                return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
            }
        }
    }
}

async fn acquire_read_guard<'a>(
    session: &'a SourceSession,
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
) -> Result<tokio::sync::RwLockReadGuard<'a, WarmState>, String> {
    trace_browser_queue(
        req.trace,
        "read",
        acquire_browser_guard(session, req, plan, session.rw.read()),
    )
    .await
}

async fn acquire_write_guard<'a>(
    session: &'a SourceSession,
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
) -> Result<tokio::sync::RwLockWriteGuard<'a, WarmState>, String> {
    trace_browser_queue(
        req.trace,
        "write",
        acquire_browser_guard(session, req, plan, session.rw.write()),
    )
    .await
}

async fn trace_browser_queue<G>(
    trace: Option<super::fetch_trace::Read>,
    lock: &'static str,
    wait: impl std::future::Future<Output = Result<G, String>>,
) -> Result<G, String> {
    let started = trace.map(|_| Instant::now());
    let result = wait.await;
    if let Some(started) = started {
        let elapsed_ms = started.elapsed().as_millis() as u64;
        if elapsed_ms >= 100 || result.is_err() {
            fetch_trace::record(trace, ReadStage::Queue, || {
                serde_json::json!({
                    "lock": lock,
                    "elapsed_ms": elapsed_ms,
                    "outcome": fetch_trace::outcome(&result),
                })
            });
        }
    }
    result
}

struct InFlightGuard {
    source_id: String,
    session: Arc<SourceSession>,
}

impl InFlightGuard {
    fn new(source_id: &str, session: &Arc<SourceSession>) -> Self {
        session.in_flight.fetch_add(1, Ordering::AcqRel);
        Self {
            source_id: source_id.to_string(),
            session: Arc::clone(session),
        }
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let prev = self.session.in_flight.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 {
            #[cfg(target_os = "windows")]
            browser_fetch_desktop::schedule_idle_suspend(&self.source_id);
            #[cfg(not(target_os = "windows"))]
            let _ = &self.source_id;
        }
    }
}

/// Entry point called from the QuickJS host (`host.browserFetch` or `network.mode = "browser"`).
pub(crate) async fn execute(mut req: BrowserFetchRequest) -> Result<BrowserFetchResponse, String> {
    req.trace = fetch_trace::Read::begin_execution(req.trace);
    let trace = req.trace;
    let interactive_allowed = req.allow_interactive;
    let manual_capture = req.manual_capture;
    let started = trace.map(|_| Instant::now());
    let result = execute_inner(req).await;
    if let Some(started) = started {
        fetch_trace::record(trace, ReadStage::Finish, || {
            serde_json::json!({
                "elapsed_ms": started.elapsed().as_millis() as u64,
                "outcome": fetch_trace::outcome(&result),
                "status": result.as_ref().ok().map(|response| response.status),
                "upstream_ok": result.as_ref().ok().map(|response| response.ok),
                "interactive_allowed": interactive_allowed,
                "manual_capture": manual_capture,
            })
        });
    }
    result
}

async fn execute_inner(req: BrowserFetchRequest) -> Result<BrowserFetchResponse, String> {
    let plan = validate_request(&req)?;
    let session = session_for_source(&req.source_id);
    let _in_flight = InFlightGuard::new(&req.source_id, &session);
    touch_live_session_and_evict(&req.source_id);
    let req_started = Instant::now();

    if plan.manual_capture {
        // Declaration order holds the round marker until after the writer unlocks.
        let mut round = InteractiveRoundGuard::new(&session);
        let mut write_guard = acquire_write_guard(&session, &req, &plan).await?;
        let raw = run_manual_capture(&req, &plan, &session, &mut write_guard, &mut round).await?;
        return finalize_response(&req, &plan, raw);
    }

    let mut observed_epoch: u64 = 0;
    let mut fast_retries: u8 = 0;
    let mut last_fast_challenge = false;

    let raw = loop {
        if !plan.render {
            let read_guard = acquire_read_guard(&session, &req, &plan).await?;
            let cur_clear = session.clear_epoch.load(Ordering::Acquire);
            let cur_global = GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire);
            observed_epoch = read_guard.warmed_epoch;
            let can_fast = read_guard.fast_path_available(
                &plan.initial_origin,
                cur_clear,
                cur_global,
                Instant::now(),
            ) && read_guard.cookies_compatible(&plan.explicit_cookies);
            if can_fast {
                let fast_started = Instant::now();
                let fast_deadline = fast_started + Duration::from_millis(plan.timeout_ms);
                let result = attempt_fast_fetch(&session, &req, &plan, fast_deadline).await;
                trace_fast_result(req.trace, "warm", fast_started, &result);
                match result? {
                    FastFetchOutcome::Done(outcome) => {
                        break outcome;
                    }
                    FastFetchOutcome::UpgradeToFullPage(reason) => {
                        last_fast_challenge = reason.is_challenge();
                        drop(read_guard);
                    }
                }
            } else {
                drop(read_guard);
            }
        }

        let mut round = InteractiveRoundGuard::new(&session);
        let mut write_guard = acquire_write_guard(&session, &req, &plan).await?;
        let cur_clear = session.clear_epoch.load(Ordering::Acquire);
        let cur_global = GLOBAL_CLEAR_EPOCH.load(Ordering::Acquire);
        if !plan.render
            && write_guard.warmed_epoch > observed_epoch
            && write_guard.fast_path_available(
                &plan.initial_origin,
                cur_clear,
                cur_global,
                Instant::now(),
            )
            && write_guard.cookies_compatible(&plan.explicit_cookies)
            && (observed_epoch == 0 || fast_retries < 2)
        {
            if observed_epoch > 0 {
                fast_retries = fast_retries.saturating_add(1);
            }
            drop(write_guard);
            continue;
        }
        if req.allow_interactive
            && write_guard.captured_clear_epoch == cur_clear
            && write_guard.captured_global_epoch == cur_global
        {
            if let Some(abort) = &write_guard.last_interactive_abort {
                if req_started <= abort.at && abort.origin.eq_ignore_ascii_case(&plan.initial_origin) {
                    return Err(abort.error.clone());
                }
            }
        }

        break run_full_page_warmup(
            &req,
            &plan,
            &session,
            &mut write_guard,
            &mut round,
            last_fast_challenge,
        )
        .await?;
    };

    finalize_response(&req, &plan, raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_req(url: &str) -> BrowserFetchRequest {
        BrowserFetchRequest {
            trace: None,
            source_id: "com.test.browser".into(),
            source_name: "Test Browser Source".into(),
            url: url.into(),
            headers: HashMap::new(),
            request_cookies: BTreeMap::new(),
            seed_cookies: BTreeMap::new(),
            allowed_origins: vec!["https://example.com".into()],
            navigation_origins: vec![
                "https://example.com".into(),
                "https://*.cdn.example.com".into(),
            ],
            cookie_origins: vec!["https://example.com".into()],
            timeout_ms: 15_000,
            wait_for_selector: None,
            browser_ready_html: Vec::new(),
            wait_ms: 0,
            render: false,
            allow_interactive: true,
            interactive_budget: None,
            manual_capture: false,
            allow_any_https_nav: false,
            cancel_flag: Arc::new(AtomicBool::new(false)),
            cancel_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    #[test]
    fn validate_request_rejects_disallowed_origin_and_private_ip() {
        let err = validate_request(&sample_req("https://evil.example.org/page")).unwrap_err();
        assert!(err.starts_with("SEC_POLICY_ALLOWLIST:"), "got {err}");

        let err_ip = validate_request(&sample_req("https://127.0.0.1/admin")).unwrap_err();
        assert!(!err_ip.is_empty());

        let err_http = validate_request(&sample_req("http://example.com/page")).unwrap_err();
        assert_eq!(err_http, "SEC_POLICY_HTTPS_ONLY");
    }

    #[test]
    fn validate_request_clamps_timeouts_and_checks_selector() {
        let mut req = sample_req("https://example.com/list");
        req.headers.insert("Accept".into(), "application/json".into());
        req.headers.insert("X-Client-Ver".into(), "2".into());
        req.headers.insert("Authorization".into(), "Bearer tok".into());
        req.headers
            .insert("Referer".into(), "https://example.com/home".into());
        req.headers.insert("Host".into(), "evil.com".into());
        req.headers.insert("Cookie".into(), "a=1".into());
        req.headers.insert("Sec-Fetch-Mode".into(), "cors".into());
        req.headers.insert("Proxy-Authorization".into(), "Basic x".into());

        let fast_plan = validate_request(&req).unwrap();
        assert!(!fast_plan.render);
        assert_eq!(
            fast_plan.safe_fetch_headers.get("accept").map(String::as_str),
            Some("application/json")
        );
        assert_eq!(
            fast_plan
                .safe_fetch_headers
                .get("x-client-ver")
                .map(String::as_str),
            Some("2")
        );
        assert_eq!(
            fast_plan
                .safe_fetch_headers
                .get("authorization")
                .map(String::as_str),
            Some("Bearer tok")
        );
        assert_eq!(
            fast_plan
                .safe_fetch_headers
                .get("referer")
                .map(String::as_str),
            Some("https://example.com/home")
        );
        assert!(!fast_plan.safe_fetch_headers.contains_key("host"));
        assert!(!fast_plan.safe_fetch_headers.contains_key("cookie"));
        assert!(!fast_plan.safe_fetch_headers.contains_key("sec-fetch-mode"));
        assert!(!fast_plan
            .safe_fetch_headers
            .contains_key("proxy-authorization"));

        // Cross-origin referer and unauthorized cookie_origins drop referer & authorization.
        req.cookie_origins.clear();
        req.headers
            .insert("Referer".into(), "https://other.example.org/x".into());
        let stripped_plan = validate_request(&req).unwrap();
        assert!(!stripped_plan.safe_fetch_headers.contains_key("authorization"));
        assert!(!stripped_plan.safe_fetch_headers.contains_key("referer"));

        req.timeout_ms = 500;
        req.wait_ms = 99_999;
        req.wait_for_selector = Some("  .video-list  ".into());
        let plan = validate_request(&req).unwrap();
        assert_eq!(plan.timeout_ms, MIN_BROWSER_FETCH_TIMEOUT_MS);
        assert_eq!(plan.wait_ms, MAX_BROWSER_FETCH_WAIT_MS);
        assert_eq!(plan.wait_for_selector.as_deref(), Some(".video-list"));
        assert!(plan.render);

        req.wait_for_selector = Some("a".repeat(MAX_BROWSER_FETCH_SELECTOR_BYTES + 1));
        assert!(validate_request(&req).is_err());
    }

    #[test]
    fn navigation_allowlist_permits_declared_origins_and_cloudflare_subframe_only() {
        let origins = vec![
            "https://example.com".to_string(),
            "https://*.cdn.example.com".to_string(),
        ];
        assert!(url_allowed_for_navigation(
            &url::Url::parse("about:blank").unwrap(),
            &origins
        ));
        assert!(url_allowed_for_navigation(
            &url::Url::parse("https://example.com/watch/1").unwrap(),
            &origins
        ));
        assert!(url_allowed_for_navigation(
            &url::Url::parse("https://s1.cdn.example.com/a.js").unwrap(),
            &origins
        ));
        assert!(url_allowed_for_navigation(
            &url::Url::parse("https://challenges.cloudflare.com/turnstile/v0/api.js").unwrap(),
            &origins
        ));
        assert!(!url_allowed_for_navigation(
            &url::Url::parse("https://other.invalid/").unwrap(),
            &origins
        ));
        assert!(!url_allowed_for_navigation(
            &url::Url::parse("http://example.com/").unwrap(),
            &origins
        ));
        assert!(!url_allowed_for_navigation(
            &url::Url::parse("https://192.168.1.1/").unwrap(),
            &origins
        ));
    }

    #[test]
    fn challenge_page_detection_distinguishes_interstitial_from_normal_html() {
        assert!(looks_like_challenge_page(
            403,
            "Just a moment...",
            "<html><body>Checking...</body></html>"
        ));
        // Fast-path raw HTML passes empty title and extracts `<title>` inline.
        assert!(looks_like_challenge_page(
            403,
            "",
            "<html><head><title>Just a moment...</title></head><body></body></html>"
        ));
        assert!(looks_like_challenge_page(
            200,
            "Loading",
            "<html><script>window.__cf_chl_opt = {};</script></html>"
        ));
        assert!(looks_like_challenge_page(
            503,
            "Security",
            "<html><div>Verify you are human</div></html>"
        ));
        assert!(looks_like_challenge_page(
            403,
            "Security",
            "<html><script src=\"/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1?ray=abc\"></script></html>"
        ));
        assert!(!looks_like_challenge_page(
            200,
            "Example Video Catalog",
            "<html><body><main><div class=\"card\">Episode 1</div></main><script src=\"/cdn-cgi/challenge-platform/h/g/scripts/jsd/main.js\"></script></body></html>"
        ));
        assert!(looks_like_pre_wrapped_text(
            "<html><head></head><body><pre>{\"ok\":true}</pre></body></html>"
        ));
        assert!(!looks_like_pre_wrapped_text(
            "<html><body><div class=\"app\">hi</div></body></html>"
        ));
    }

    #[test]
    fn finalize_response_enforces_size_limit_and_cookie_origin_isolation() {
        let req = sample_req("https://example.com/page");
        let plan = validate_request(&req).unwrap();

        // Driver shared types serialize/deserialize with camelCase keys and defaults.
        let nav: DriverNavResult =
            serde_json::from_str(r#"{"nativeUrl":"https://example.com/","loadSeq":2}"#).unwrap();
        assert_eq!(nav.native_url, "https://example.com/");
        assert_eq!(nav.load_seq, 2);
        assert_eq!(nav.status, 0);
        let ev: DriverEvalResult = serde_json::from_str(
            r#"{"nativeUrl":"https://example.com/","status":200,"value":"ok","userCancelled":true}"#,
        )
        .unwrap();
        assert_eq!(ev.status, 200);
        assert_eq!(ev.value.as_deref(), Some("ok"));
        assert!(ev.user_cancelled);

        let oversized = RawFetchOutcome {
            ok: true,
            status: 200,
            url: "https://example.com/page".into(),
            content_type: None,
            text: "x".repeat(MAX_RESPONSE_BYTES + 1),
            cookies: HashMap::new(),
            cookies_by_origin: BTreeMap::new(),
            user_agent: None,
            oversized: false,
            error: None,
        };
        assert_eq!(
            finalize_response(&req, &plan, oversized).unwrap_err(),
            format!("SRC_PARSE_BODY_LIMIT:{}", MAX_RESPONSE_BYTES / 1024)
        );

        // Cross-origin redirect within navigation_origins drops cookies.
        let mut cookies = HashMap::new();
        cookies.insert("cf_clearance".into(), "abc123".into());
        let cross = RawFetchOutcome {
            ok: true,
            status: 200,
            url: "https://s1.cdn.example.com/landing".into(),
            content_type: Some("application/json; charset=utf-8".into()),
            text: "{\"ok\":true}".into(),
            cookies: cookies.clone(),
            cookies_by_origin: BTreeMap::new(),
            user_agent: None,
            oversized: false,
            error: None,
        };
        let cross_res = finalize_response(&req, &plan, cross).unwrap();
        assert!(cross_res.cookies.is_empty());
        assert!(cross_res.cookie_header.is_empty());
        assert_eq!(
            cross_res.headers.get("content-type").map(String::as_str),
            Some("application/json; charset=utf-8")
        );

        // Same-origin authorized business domain returns sanitized cookies.
        let same = RawFetchOutcome {
            ok: true,
            status: 200,
            url: "https://example.com/page".into(),
            content_type: None,
            text: "<html>ok</html>".into(),
            cookies,
            cookies_by_origin: BTreeMap::new(),
            user_agent: None,
            oversized: false,
            error: None,
        };
        let same_res = finalize_response(&req, &plan, same).unwrap();
        assert_eq!(
            same_res.cookies.get("cf_clearance").map(String::as_str),
            Some("abc123")
        );
        assert_eq!(same_res.cookie_header, "cf_clearance=abc123");
        assert_eq!(
            same_res.headers.get("content-type").map(String::as_str),
            Some("text/html; charset=utf-8")
        );

        // Unauthorized cookie_origins (e.g. source_test) returns no cookies even on same origin.
        let mut test_req = sample_req("https://example.com/page");
        test_req.cookie_origins.clear();
        let test_plan = validate_request(&test_req).unwrap();
        let mut cookies2 = HashMap::new();
        cookies2.insert("sid".into(), "secret".into());
        let no_cookie_res = finalize_response(
            &test_req,
            &test_plan,
            RawFetchOutcome {
                ok: true,
                status: 200,
                url: "https://example.com/page".into(),
                content_type: None,
                text: "<html>ok</html>".into(),
                cookies: cookies2,
                cookies_by_origin: BTreeMap::new(),
                user_agent: None,
                oversized: false,
                error: None,
            },
        )
        .unwrap();
        assert!(no_cookie_res.cookies.is_empty());

        // Verify macOS RFC 6265 parent-domain, path, secure, and expiry cookie filtering.
        #[cfg(all(desktop, not(target_env = "ohos")))]
        {
            use tauri::webview::cookie::{time::OffsetDateTime, Cookie};
            let target = url::Url::parse("https://www.example.com/api/v1/list").unwrap();
            let mut parent = Cookie::new("cf_clearance", "ok1");
            parent.set_domain(".example.com");
            parent.set_path("/");
            parent.set_secure(true);

            let mut exact = Cookie::new("sid", "sub1");
            exact.set_domain("www.example.com");
            exact.set_path("/api");

            let mut wrong_path = Cookie::new("other_path", "skip");
            wrong_path.set_domain(".example.com");
            wrong_path.set_path("/api2");

            let mut wrong_dom = Cookie::new("evil", "skip");
            wrong_dom.set_domain("notexample.com");
            wrong_dom.set_path("/");

            let mut expired = Cookie::new("old", "skip");
            expired.set_domain(".example.com");
            expired.set_path("/");
            expired.set_expires(OffsetDateTime::from_unix_timestamp(1_000).unwrap());

            let filtered = browser_fetch_desktop::filter_cookies_rfc6265(
                vec![parent, exact, wrong_path, wrong_dom, expired],
                &target,
            );
            assert_eq!(filtered.get("cf_clearance").map(String::as_str), Some("ok1"));
            assert_eq!(filtered.get("sid").map(String::as_str), Some("sub1"));
            assert!(!filtered.contains_key("other_path"));
            assert!(!filtered.contains_key("evil"));
            assert!(!filtered.contains_key("old"));

            // Secure cookies must not be returned for non-HTTPS URLs.
            let http_target = url::Url::parse("http://www.example.com/api/v1/list").unwrap();
            let mut sec = Cookie::new("sec_only", "secret");
            sec.set_domain(".example.com");
            sec.set_path("/");
            sec.set_secure(true);
            let http_filtered =
                browser_fetch_desktop::filter_cookies_rfc6265(vec![sec], &http_target);
            assert!(http_filtered.is_empty());
        }
    }

    #[test]
    fn android_callback_requires_matching_token() {
        assert_eq!(random_hex_128().unwrap().len(), 32);

        // Bridge readiness handshake resolves without a pending entry.
        assert!(complete_android_fetch_internal(
            "__ready__",
            "__ready__",
            AndroidBridgeResult {
                ok: true,
                ..Default::default()
            }
        ));
        assert!(ANDROID_BRIDGE_READY.load(Ordering::Acquire));

        let (tx, mut rx) = tokio::sync::oneshot::channel();
        {
            let mut guard = PENDING_ANDROID.lock().unwrap();
            guard.insert(
                "req-test-1".into(),
                AndroidPendingFetch {
                    token: "secret-tok-1".into(),
                    tx,
                },
            );
        }
        let sample = AndroidBridgeResult {
            ok: true,
            status: 200,
            url: "https://example.com/".into(),
            value: Some("<html>ok</html>".into()),
            load_seq: 1,
            user_cancelled: false,
            user_confirmed: false,
            hidden_on_nav: false,
            cookies: HashMap::new(),
            error: None,
        };
        assert!(!complete_android_fetch_internal(
            "req-test-1",
            "wrong-token",
            sample.clone()
        ));
        assert!(rx.try_recv().is_err());

        assert!(complete_android_fetch_internal(
            "req-test-1",
            "secret-tok-1",
            sample
        ));
        let received = rx.try_recv().unwrap();
        assert_eq!(received.status, 200);
        assert_eq!(received.load_seq, 1);
    }
}
