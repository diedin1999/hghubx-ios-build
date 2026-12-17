//! Desktop (Windows WebView2 / macOS WKWebView / Linux WebKitGTK) zero-IPC thin WebView driver
//! for `source::browser_fetch`.
//!
//! Supports two presentation modes transparently behind `DesktopWebview`:
//! - **Embedded child WebView** (`Window::add_child` on Windows/macOS): attached directly inside
//!   the `"main"` window and positioned/resized to match the React `<BrowserVerifyOverlay>` slot
//!   via `set_embedded_bounds(x, y, width, height)`, with zero separate OS window chrome.
//! - **Safe fallback decorated child window** (`WebviewWindowBuilder::decorations(true)`):
//!   used automatically if `add_child` fails on any desktop environment, and on Linux GTK where
//!   `tauri-runtime-wry` / `wry` packs `add_child` into the main window's vertical `GtkBox`
//!   rather than a floating container (ignoring `set_position`/`set_size`).
//!
//! All challenge detection, manual capture confirmation, polling, warmup, and `window.fetch()`
//! orchestration live in `source::browser_fetch`.

use super::browser_fetch::{
    app_handle, app_theme_dark, build_challenge_presentation_script, is_browser_fetch_label,
    is_challenge_retry_url, safe_origin_display, url_allowed_for_navigation_ext, DriverEvalResult,
    DriverNavResult, BROWSER_FETCH_PREFIX,
};
use once_cell::sync::Lazy;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

const VERIFY_WIN_WIDTH: f64 = 460.0;
const VERIFY_WIN_HEIGHT: f64 = 360.0;
const MANUAL_WIN_WIDTH: f64 = 640.0;
const MANUAL_WIN_HEIGHT: f64 = 500.0;
const VERIFY_WIN_MIN_WIDTH: f64 = 340.0;
const VERIFY_WIN_MIN_HEIGHT: f64 = 240.0;
const MAX_DESKTOP_SESSIONS: usize = 2;
#[cfg(any(target_os = "windows", target_os = "macos"))]
const EMBEDDED_FALLBACK_SHOW_DELAY: Duration = Duration::from_millis(140);
#[cfg(target_os = "windows")]
const WINDOWS_IDLE_SUSPEND_DELAY: Duration = Duration::from_secs(10);

#[derive(Clone)]
enum DesktopWebview {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    Embedded(tauri::Webview),
    Window(tauri::WebviewWindow),
}

impl DesktopWebview {
    fn is_embedded(&self) -> bool {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(_) => true,
            Self::Window(_) => false,
        }
    }

    fn navigate(&self, url: url::Url) -> tauri::Result<()> {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(wv) => wv.navigate(url),
            Self::Window(win) => win.navigate(url),
        }
    }

    fn reload(&self) -> tauri::Result<()> {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(wv) => wv.reload(),
            Self::Window(win) => win.reload(),
        }
    }

    fn eval(&self, js: &str) -> tauri::Result<()> {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(wv) => wv.eval(js),
            Self::Window(win) => win.eval(js),
        }
    }

    fn url(&self) -> tauri::Result<url::Url> {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(wv) => wv.url(),
            Self::Window(win) => win.url(),
        }
    }

    fn set_cookie(&self, cookie: tauri::webview::cookie::Cookie<'static>) -> tauri::Result<()> {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(wv) => wv.set_cookie(cookie),
            Self::Window(win) => win.set_cookie(cookie),
        }
    }

    #[cfg(target_os = "macos")]
    fn cookies(&self) -> tauri::Result<Vec<tauri::webview::cookie::Cookie<'static>>> {
        match self {
            Self::Embedded(wv) => wv.cookies(),
            Self::Window(win) => win.cookies(),
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn cookies_for_url(
        &self,
        url: url::Url,
    ) -> tauri::Result<Vec<tauri::webview::cookie::Cookie<'static>>> {
        match self {
            #[cfg(target_os = "windows")]
            Self::Embedded(wv) => wv.cookies_for_url(url),
            Self::Window(win) => win.cookies_for_url(url),
        }
    }

    fn with_webview<F: FnOnce(tauri::webview::PlatformWebview) + Send + 'static>(
        &self,
        f: F,
    ) -> tauri::Result<()> {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(wv) => wv.with_webview(f),
            Self::Window(win) => win.with_webview(f),
        }
    }

    fn apply_theme(&self, dark: bool) {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(wv) => {
                let _ = wv.set_background_color(Some(theme_bg_color(dark)));
            }
            Self::Window(win) => {
                let _ = win.set_theme(Some(theme_variant(dark)));
                let _ = win.set_background_color(Some(theme_bg_color(dark)));
            }
        }
    }

    fn hide_interactive(&self, app: Option<&tauri::AppHandle>) {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(wv) => {
                let _ = wv.hide();
                let _ = wv.set_bounds(tauri::Rect {
                    position: tauri::Position::Logical(tauri::LogicalPosition::new(
                        -10000.0, -10000.0,
                    )),
                    size: tauri::Size::Logical(tauri::LogicalSize::new(1.0, 1.0)),
                });
                #[cfg(target_os = "windows")]
                windows_set_controller_visible(self, false);
                if let Some(app_h) = app {
                    if let Some(main_wv) = app_h.get_webview("main") {
                        let _ = main_wv.set_focus();
                    }
                }
            }
            Self::Window(win) => {
                let _ = app;
                let _ = win.set_always_on_top(false);
                let _ = win.hide();
                let _ = win.set_skip_taskbar(true);
                #[cfg(target_os = "windows")]
                windows_set_controller_visible(self, false);
            }
        }
    }

    fn close_or_destroy(&self) {
        match self {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Self::Embedded(wv) => {
                let _ = wv.hide();
                let _ = wv.close();
            }
            Self::Window(win) => {
                let _ = win.destroy();
            }
        }
    }
}

fn emit_verify_ui_state(
    app: &tauri::AppHandle,
    open: bool,
    title: &str,
    manual: bool,
    origin_url: &str,
    embedded: bool,
) {
    let mode = if manual { "manual" } else { "auto" };
    let mut payload = serde_json::json!({
        "open": open,
        "title": title,
        "mode": mode,
        "embedded": embedded,
    });
    if open && !origin_url.is_empty() {
        payload["url"] = serde_json::Value::String(origin_url.to_string());
    }
    let _ = app.emit("hg:browser-verify-state", payload);
}

fn theme_bg_color(dark: bool) -> tauri::window::Color {
    if dark {
        // Matches HGhubX dark `--p-bg` (#191919).
        tauri::window::Color(25, 25, 25, 255)
    } else {
        // Matches HGhubX light `--p-bg` (#eeece7).
        tauri::window::Color(238, 236, 231, 255)
    }
}

fn theme_variant(dark: bool) -> tauri::Theme {
    if dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    }
}

fn center_over_main(app: &tauri::AppHandle, win: &tauri::WebviewWindow, manual: bool) {
    let target_logical_w = if manual {
        MANUAL_WIN_WIDTH
    } else {
        VERIFY_WIN_WIDTH
    };
    let target_logical_h = if manual {
        MANUAL_WIN_HEIGHT
    } else {
        VERIFY_WIN_HEIGHT
    };
    if let Some(main_win) = app.get_window("main") {
        if main_win.is_visible().unwrap_or(false) {
            if let (Ok(main_pos), Ok(main_size), Ok(scale)) = (
                main_win.outer_position(),
                main_win.outer_size(),
                main_win.scale_factor(),
            ) {
                let target_size = win
                    .outer_size()
                    .ok()
                    .filter(|s| s.width > 0 && s.height > 0)
                    .unwrap_or_else(|| {
                        tauri::PhysicalSize::new(
                            (target_logical_w * scale).round() as u32,
                            (target_logical_h * scale).round() as u32,
                        )
                    });
                let x = main_pos.x + (main_size.width as i32 - target_size.width as i32) / 2;
                let y_shift = if manual {
                    (28.0 * scale).round() as i32
                } else {
                    0
                };
                let y = main_pos.y + (main_size.height as i32 - target_size.height as i32) / 2
                    - y_shift;
                if win
                    .set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
                        x,
                        y.max(main_pos.y),
                    )))
                    .is_ok()
                {
                    return;
                }
            }
        }
    }
    let _ = win.center();
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn default_embedded_rect(app: &tauri::AppHandle, manual: bool) -> (f64, f64, f64, f64) {
    let want_w = if manual {
        MANUAL_WIN_WIDTH
    } else {
        VERIFY_WIN_WIDTH
    };
    let want_h = if manual {
        MANUAL_WIN_HEIGHT
    } else {
        VERIFY_WIN_HEIGHT
    };
    if let Some(main_win) = app.get_window("main") {
        if let (Ok(inner), Ok(scale)) = (main_win.inner_size(), main_win.scale_factor()) {
            let scale = if scale > 0.0 { scale } else { 1.0 };
            let mw = (inner.width as f64) / scale;
            let mh = (inner.height as f64) / scale;
            let w = want_w.min((mw - 48.0).max(280.0));
            let h = want_h.min((mh - 140.0).max(220.0));
            let x = ((mw - w) / 2.0).max(0.0);
            let y = ((mh - h) / 2.0).max(48.0);
            return (x, y, w, h);
        }
    }
    (40.0, 80.0, want_w, want_h)
}

fn resolved_custom_proxy_url() -> Option<url::Url> {
    let raw = crate::proxy::custom_url()?;
    let parsed = url::Url::parse(raw.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "socks5") {
        return None;
    }
    if parsed.host_str().is_none() || parsed.port().is_none() || !parsed.username().is_empty() {
        return None;
    }
    Some(parsed)
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
fn configure_linux_ephemeral_webview(win: &tauri::WebviewWindow) {
    use webkit2gtk::{
        CookieAcceptPolicy, CookieManagerExt, NetworkProxyMode, WebViewExt, WebsiteDataManagerExt,
    };
    let disable_proxy = crate::proxy::mode() == crate::proxy::Mode::Off;
    let _ = win.with_webview(move |platform| {
        let inner = platform.inner();
        if let Some(dm) = inner.website_data_manager() {
            // Allow challenge subframes (e.g. Cloudflare Turnstile) to use isolated ephemeral
            // third-party cookies within this single-source incognito WebContext (aligned with
            // Android's `setAcceptThirdPartyCookies(wv, true)`).
            dm.set_itp_enabled(false);
            if let Some(cm) = dm.cookie_manager() {
                cm.set_accept_policy(CookieAcceptPolicy::Always);
            }
            if disable_proxy {
                dm.set_network_proxy_settings(NetworkProxyMode::NoProxy, None);
            }
        }
    });
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
fn configure_linux_hidden_fetch_webview(win: &tauri::WebviewWindow) {
    configure_linux_ephemeral_webview(win);
    use webkit2gtk::{CacheModel, SettingsExt, WebContextExt, WebViewExt, WebsiteDataManagerExt};
    let _ = win.with_webview(move |platform| {
        let inner = platform.inner();
        if let Some(settings) = inner.settings() {
            settings.set_enable_page_cache(false);
            settings.set_enable_smooth_scrolling(false);
        }
        if inner
            .website_data_manager()
            .is_some_and(|dm| dm.is_ephemeral())
        {
            if let Some(ctx) = inner.context() {
                ctx.set_cache_model(CacheModel::DocumentViewer);
            }
        }
    });
}

#[cfg(target_os = "windows")]
fn configure_windows_hidden_fetch_webview(handle: &DesktopWebview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    };
    use windows_core::Interface;
    let _ = handle.with_webview(move |platform| {
        let controller = platform.controller();
        let _ = unsafe { controller.SetIsVisible(false) };
        if let Ok(wv) = unsafe { controller.CoreWebView2() } {
            if let Ok(wv19) = wv.cast::<ICoreWebView2_19>() {
                let _ = unsafe {
                    wv19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW)
                };
            }
        }
    });
}

#[cfg(target_os = "windows")]
fn windows_set_controller_visible(handle: &DesktopWebview, visible: bool) {
    let _ = handle.with_webview(move |platform| {
        let _ = unsafe { platform.controller().SetIsVisible(visible) };
    });
}

#[cfg(target_os = "windows")]
fn windows_mark_active(session: &DesktopSession, handle: &DesktopWebview, make_visible: bool) {
    session.activity_seq.fetch_add(1, Ordering::AcqRel);
    let need_resume = session.suspend_requested.swap(false, Ordering::AcqRel);
    if !need_resume && !make_visible {
        return;
    }
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use windows_core::Interface;
    let _ = handle.with_webview(move |platform| {
        let controller = platform.controller();
        if make_visible {
            let _ = unsafe { controller.SetIsVisible(true) };
        }
        if need_resume {
            if let Ok(wv) = unsafe { controller.CoreWebView2() } {
                if let Ok(wv3) = wv.cast::<ICoreWebView2_3>() {
                    let _ = unsafe { wv3.Resume() };
                }
            }
        }
    });
}

#[cfg(target_os = "windows")]
pub(crate) fn schedule_idle_suspend(source_id: &str) {
    let session = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .by_source
            .get(source_id)
            .and_then(|lbl| guard.by_label.get(lbl).cloned())
    };
    let Some(session) = session else {
        return;
    };
    if session.interactive_active.load(Ordering::Acquire) {
        return;
    }
    let seq = session.activity_seq.fetch_add(1, Ordering::AcqRel) + 1;
    let label = session.label.clone();
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            tokio::time::sleep(WINDOWS_IDLE_SUSPEND_DELAY).await;
            if session.activity_seq.load(Ordering::Acquire) != seq
                || session.interactive_active.load(Ordering::Acquire)
            {
                return;
            }
            let still_current = {
                let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
                guard.by_label.contains_key(&label)
            };
            if !still_current {
                return;
            }
            let Some(app) = app_handle() else {
                return;
            };
            let Some(wv) = resolve_webview(&app, &session) else {
                return;
            };
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
            use webview2_com::TrySuspendCompletedHandler;
            use windows_core::Interface;
            let activity_seq = Arc::clone(&session.activity_seq);
            let interactive_active = Arc::clone(&session.interactive_active);
            let suspend_requested = Arc::clone(&session.suspend_requested);
            let _ = wv.with_webview(move |platform| {
                if activity_seq.load(Ordering::Acquire) != seq
                    || interactive_active.load(Ordering::Acquire)
                {
                    return;
                }
                let controller = platform.controller();
                let _ = unsafe { controller.SetIsVisible(false) };
                if let Ok(wv) = unsafe { controller.CoreWebView2() } {
                    if let Ok(wv3) = wv.cast::<ICoreWebView2_3>() {
                        suspend_requested.store(true, Ordering::Release);
                        let sr_cb = Arc::clone(&suspend_requested);
                        let handler = TrySuspendCompletedHandler::create(Box::new(
                            move |err, is_successful| {
                                if err.is_err() || !is_successful {
                                    sr_cb.store(false, Ordering::Release);
                                }
                                Ok(())
                            },
                        ));
                        if unsafe { wv3.TrySuspend(&handler) }.is_err() {
                            suspend_requested.store(false, Ordering::Release);
                        }
                    }
                }
            });
        });
    }
}

pub(crate) fn apply_theme_to_open_windows(dark: bool) {
    let Some(app) = app_handle() else {
        return;
    };
    let sessions: Vec<DesktopSession> = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_label.values().cloned().collect()
    };
    let style_script = build_challenge_presentation_script(dark);
    for session in sessions {
        let active = session.interactive_active.load(Ordering::Acquire);
        let manual = session.manual_capture.load(Ordering::Acquire);
        if let Some(handle) = resolve_webview(&app, &session) {
            handle.apply_theme(dark);
            if active && !manual {
                let _ = handle.eval(&style_script);
            }
        }
    }
}

static NEXT_WINDOW_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Clone)]
struct DesktopSession {
    label: String,
    source_id: String,
    embedded: bool,
    navigation_origins: Arc<Mutex<Vec<String>>>,
    allow_any_https_nav: Arc<AtomicBool>,
    manual_capture: Arc<AtomicBool>,
    load_seq: Arc<AtomicU64>,
    load_notify: Arc<tokio::sync::Notify>,
    interactive_active: Arc<AtomicBool>,
    auto_hidden_on_nav: Arc<AtomicBool>,
    user_cancelled: Arc<AtomicBool>,
    user_confirmed: Arc<AtomicBool>,
    cancel_notify: Arc<tokio::sync::Notify>,
    confirm_notify: Arc<tokio::sync::Notify>,
    active_title: Arc<Mutex<String>>,
    last_origin: Arc<Mutex<String>>,
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    shown_with_bounds: Arc<AtomicBool>,
    last_used: Arc<Mutex<Instant>>,
    #[cfg(target_os = "windows")]
    activity_seq: Arc<AtomicU64>,
    #[cfg(target_os = "windows")]
    suspend_requested: Arc<AtomicBool>,
    #[cfg(target_os = "windows")]
    data_dir: Option<std::path::PathBuf>,
}

struct DesktopRegistry {
    by_label: HashMap<String, DesktopSession>,
    by_source: HashMap<String, String>,
}

static REGISTRY: Lazy<Mutex<DesktopRegistry>> = Lazy::new(|| {
    Mutex::new(DesktopRegistry {
        by_label: HashMap::new(),
        by_source: HashMap::new(),
    })
});

fn resolve_webview(app: &tauri::AppHandle, session: &DesktopSession) -> Option<DesktopWebview> {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    if session.embedded {
        return app.get_webview(&session.label).map(DesktopWebview::Embedded);
    }
    app.get_webview_window(&session.label)
        .map(DesktopWebview::Window)
}

#[cfg(target_os = "windows")]
fn windows_source_data_dir(
    app: &tauri::AppHandle,
    source_id: &str,
    seq: u64,
) -> Option<std::path::PathBuf> {
    let base = app.path().app_cache_dir().ok()?;
    let digest = ring::digest::digest(&ring::digest::SHA256, source_id.as_bytes());
    let mut prefix = String::with_capacity(16);
    for b in &digest.as_ref()[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut prefix, "{b:02x}");
    }
    Some(base.join("browser-fetch").join(format!("{prefix}-{seq}")))
}

#[cfg(target_os = "windows")]
fn remove_dir_best_effort(dir: std::path::PathBuf) {
    let _ = std::thread::Builder::new()
        .name("bfetch-dir-clean".into())
        .spawn(move || {
            if std::fs::remove_dir_all(&dir).is_err() {
                std::thread::sleep(Duration::from_millis(600));
                let _ = std::fs::remove_dir_all(&dir);
            }
        });
}

pub(crate) fn allow_webview_navigation(label: &str, url: &url::Url) -> bool {
    if !is_browser_fetch_label(label) {
        return false;
    }
    let check = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_label.get(label).and_then(|s| {
            let origins = s.navigation_origins.lock().ok()?.clone();
            let allow_any = s.allow_any_https_nav.load(Ordering::Acquire);
            Some((origins, allow_any))
        })
    };
    let Some((allowed, allow_any_https_nav)) = check else {
        return false;
    };
    url_allowed_for_navigation_ext(url, &allowed, allow_any_https_nav)
}

fn notify_origin_update_if_changed(app: &tauri::AppHandle, s: &DesktopSession, url: &url::Url) {
    if !s.interactive_active.load(Ordering::Acquire) {
        return;
    }
    let origin = safe_origin_display(url.as_str());
    if origin.is_empty() {
        return;
    }
    let changed = {
        let mut guard = s.last_origin.lock().unwrap_or_else(|e| e.into_inner());
        if *guard != origin {
            *guard = origin.clone();
            true
        } else {
            false
        }
    };
    if changed {
        let title = s
            .active_title
            .lock()
            .map(|t| t.clone())
            .unwrap_or_default();
        let manual = s.manual_capture.load(Ordering::Acquire);
        emit_verify_ui_state(app, true, &title, manual, &origin, s.embedded);
    }
}

pub(crate) fn on_page_load_started(label: &str, url: &url::Url) {
    if !is_browser_fetch_label(label) || url.as_str() == "about:blank" {
        return;
    }
    let session = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_label.get(label).cloned()
    };
    let Some(s) = session else {
        return;
    };
    if s.manual_capture.load(Ordering::Acquire) {
        if let Some(app) = app_handle() {
            notify_origin_update_if_changed(&app, &s, url);
        }
        return;
    }
    if is_challenge_retry_url(url) {
        return;
    }
    // Main-frame navigation committed while auto interactive verification is open (e.g. Cloudflare
    // Turnstile accepted and is redirecting to the real target URL): immediately hide the view
    // BEFORE a single pixel of the target page renders, while keeping the hidden WebView loading.
    if s.interactive_active.swap(false, Ordering::AcqRel) {
        s.auto_hidden_on_nav.store(true, Ordering::Release);
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        s.shown_with_bounds.store(false, Ordering::Release);
        if let Some(app) = app_handle() {
            if let Some(handle) = resolve_webview(&app, &s) {
                handle.hide_interactive(Some(&app));
            }
            emit_verify_ui_state(&app, false, "", false, "", s.embedded);
        }
        s.load_notify.notify_waiters();
    }
}

pub(crate) fn on_page_load_finished(label: &str, url: &url::Url) {
    if !is_browser_fetch_label(label) || url.as_str() == "about:blank" {
        return;
    }
    let session = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_label.get(label).cloned()
    };
    if let Some(s) = session {
        s.load_seq.fetch_add(1, Ordering::AcqRel);
        if let Some(app) = app_handle() {
            notify_origin_update_if_changed(&app, &s, url);
        }
        s.load_notify.notify_waiters();
    }
}

/// Returns `true` when the close event was intercepted (window hidden and pending interactive
/// wait cancelled instead of tearing down mid-callback).
pub(crate) fn on_window_close_requested(label: &str) -> bool {
    if !is_browser_fetch_label(label) {
        return false;
    }
    let session = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_label.get(label).cloned()
    };
    let Some(s) = session else {
        return false;
    };
    if s.interactive_active.swap(false, Ordering::AcqRel) {
        s.user_cancelled.store(true, Ordering::Release);
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        s.shown_with_bounds.store(false, Ordering::Release);
        s.cancel_notify.notify_waiters();
        if let Some(app) = app_handle() {
            if let Some(handle) = resolve_webview(&app, &s) {
                handle.hide_interactive(Some(&app));
            }
            emit_verify_ui_state(&app, false, "", false, "", s.embedded);
        }
        return true;
    }
    false
}

pub(crate) fn on_window_destroyed(label: &str) {
    if !is_browser_fetch_label(label) {
        return;
    }
    let removed = {
        let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        let session = guard.by_label.remove(label);
        if let Some(ref s) = session {
            if guard.by_source.get(&s.source_id).map(String::as_str) == Some(label) {
                guard.by_source.remove(&s.source_id);
            }
        }
        session
    };
    if let Some(s) = removed {
        let was_active = s.interactive_active.swap(false, Ordering::AcqRel);
        s.user_cancelled.store(true, Ordering::Release);
        s.cancel_notify.notify_waiters();
        if was_active {
            if let Some(app) = app_handle() {
                emit_verify_ui_state(&app, false, "", false, "", s.embedded);
            }
        }
        #[cfg(target_os = "windows")]
        if let Some(dir) = s.data_dir {
            remove_dir_best_effort(dir);
        }
    }
}

pub(crate) fn session_notifiers(
    source_id: &str,
) -> Option<(
    Arc<tokio::sync::Notify>,
    Arc<tokio::sync::Notify>,
    Arc<tokio::sync::Notify>,
)> {
    let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    let label = guard.by_source.get(source_id)?;
    let s = guard.by_label.get(label)?;
    Some((
        Arc::clone(&s.load_notify),
        Arc::clone(&s.cancel_notify),
        Arc::clone(&s.confirm_notify),
    ))
}

fn find_active_session() -> Option<DesktopSession> {
    let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .by_label
        .values()
        .find(|s| s.interactive_active.load(Ordering::Acquire))
        .cloned()
}

pub(crate) fn focus_active_window() {
    let Some(app) = app_handle() else {
        return;
    };
    let Some(session) = find_active_session() else {
        return;
    };
    let Some(handle) = resolve_webview(&app, &session) else {
        return;
    };
    match handle {
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        DesktopWebview::Embedded(wv) => {
            let _ = wv.show();
            let _ = wv.set_focus();
        }
        DesktopWebview::Window(win) => {
            let _ = win.set_focusable(true);
            let _ = win.set_always_on_top(true);
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

pub(crate) fn cancel_active_window() {
    if let Some(session) = find_active_session() {
        let _ = on_window_close_requested(&session.label);
    } else if let Some(app) = app_handle() {
        emit_verify_ui_state(&app, false, "", false, "", false);
    }
}

pub(crate) fn confirm_active_capture() -> bool {
    let Some(session) = find_active_session() else {
        return false;
    };
    if !session.interactive_active.swap(false, Ordering::AcqRel) {
        return false;
    }
    session.user_confirmed.store(true, Ordering::Release);
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    session.shown_with_bounds.store(false, Ordering::Release);
    if let Some(app) = app_handle() {
        if let Some(handle) = resolve_webview(&app, &session) {
            handle.hide_interactive(Some(&app));
        }
        emit_verify_ui_state(&app, false, "", false, "", session.embedded);
    }
    session.confirm_notify.notify_waiters();
    true
}

pub(crate) fn reload_active_capture() -> bool {
    let Some(app) = app_handle() else {
        return false;
    };
    let Some(session) = find_active_session() else {
        return false;
    };
    let Some(handle) = resolve_webview(&app, &session) else {
        return false;
    };
    if handle.reload().is_ok() {
        return true;
    }
    handle.eval("location.reload()").is_ok()
}

pub(crate) fn set_embedded_bounds(x: f64, y: f64, width: f64, height: f64) {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return;
    }
    if width < 60.0 || height < 60.0 {
        return;
    }
    let cx = x.clamp(0.0, 16_384.0);
    let cy = y.clamp(0.0, 16_384.0);
    let cw = width.clamp(60.0, 8_192.0);
    let ch = height.clamp(60.0, 8_192.0);

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let Some(app) = app_handle() else {
            return;
        };
        let Some(session) = find_active_session() else {
            return;
        };
        if !session.embedded {
            return;
        }
        let Some(handle) = resolve_webview(&app, &session) else {
            return;
        };
        if let DesktopWebview::Embedded(ref wv) = handle {
            let _ = wv.set_bounds(tauri::Rect {
                position: tauri::Position::Logical(tauri::LogicalPosition::new(cx, cy)),
                size: tauri::Size::Logical(tauri::LogicalSize::new(cw, ch)),
            });
            if !session.shown_with_bounds.swap(true, Ordering::AcqRel) {
                #[cfg(target_os = "windows")]
                windows_mark_active(&session, &handle, true);
                let _ = wv.show();
                let _ = wv.set_focus();
            }
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let _ = (cx, cy, cw, ch);
}

pub(crate) fn clear_for_source(app: &tauri::AppHandle, source_id: &str) {
    let removed = {
        let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        let label = guard.by_source.remove(source_id);
        label.and_then(|lbl| guard.by_label.remove(&lbl))
    };
    if let Some(s) = removed {
        let was_active = s.interactive_active.swap(false, Ordering::AcqRel);
        s.user_cancelled.store(true, Ordering::Release);
        s.cancel_notify.notify_waiters();
        if let Some(handle) = resolve_webview(app, &s) {
            handle.close_or_destroy();
        }
        if was_active {
            emit_verify_ui_state(app, false, "", false, "", s.embedded);
        }
        #[cfg(target_os = "windows")]
        if let Some(dir) = s.data_dir {
            remove_dir_best_effort(dir);
        }
    }
}

pub(crate) fn clear_all(app: &tauri::AppHandle) {
    let all: Vec<DesktopSession> = {
        let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_source.clear();
        guard.by_label.drain().map(|(_, s)| s).collect()
    };
    let mut any_active = false;
    for s in all {
        if s.interactive_active.swap(false, Ordering::AcqRel) {
            any_active = true;
        }
        s.user_cancelled.store(true, Ordering::Release);
        s.cancel_notify.notify_waiters();
        if let Some(handle) = resolve_webview(app, &s) {
            handle.close_or_destroy();
        }
        #[cfg(target_os = "windows")]
        if let Some(dir) = s.data_dir {
            remove_dir_best_effort(dir);
        }
    }
    if any_active {
        emit_verify_ui_state(app, false, "", false, "", false);
    }
    #[cfg(target_os = "windows")]
    if let Ok(cache_dir) = app.path().app_cache_dir() {
        let root = cache_dir.join("browser-fetch");
        if root.exists() {
            remove_dir_best_effort(root);
        }
    }
}

fn lookup_session_webview(
    app: &tauri::AppHandle,
    source_id: &str,
) -> Option<(DesktopSession, DesktopWebview)> {
    let existing = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .by_source
            .get(source_id)
            .and_then(|lbl| guard.by_label.get(lbl).cloned())
    };
    let session = existing?;
    if let Some(handle) = resolve_webview(app, &session) {
        if let Ok(mut ts) = session.last_used.lock() {
            *ts = Instant::now();
        }
        return Some((session, handle));
    }
    on_window_destroyed(&session.label);
    None
}

pub(crate) fn park_blank(source_id: &str) -> bool {
    let Some(app) = app_handle() else {
        return true;
    };
    let Some((session, handle)) = lookup_session_webview(&app, source_id) else {
        return true;
    };
    #[cfg(target_os = "windows")]
    windows_mark_active(&session, &handle, false);
    #[cfg(not(target_os = "windows"))]
    let _ = &session;
    let blank = url::Url::parse("about:blank").expect("valid about:blank");
    handle.navigate(blank).is_ok()
}

fn build_fallback_window(
    app: &tauri::AppHandle,
    label: &str,
    title: &str,
    dark: bool,
    #[cfg(target_os = "windows")] data_dir: Option<std::path::PathBuf>,
) -> Result<DesktopWebview, String> {
    let blank = url::Url::parse("about:blank").expect("valid about:blank");
    let win_title = format!("{title} — HGhubX");
    let mut builder =
        tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::External(blank))
            .title(win_title)
            .inner_size(VERIFY_WIN_WIDTH, VERIFY_WIN_HEIGHT)
            .min_inner_size(VERIFY_WIN_MIN_WIDTH, VERIFY_WIN_MIN_HEIGHT)
            .decorations(true)
            .resizable(true)
            .minimizable(false)
            .maximizable(false)
            .theme(Some(theme_variant(dark)))
            .background_color(theme_bg_color(dark))
            .center()
            .visible(false)
            .focused(false)
            .skip_taskbar(true)
            .incognito(true)
            .disable_drag_drop_handler()
            .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
            .on_download(|_webview, _event| false);

    if let Some(proxy_url) = resolved_custom_proxy_url() {
        builder = builder.proxy_url(proxy_url);
    }

    // Attach to the main window on Linux (GTK `transient_for` -> Wayland `xdg_toplevel_set_parent`)
    // and Windows (Win32 owned window) so the undecorated fallback stays stacked above main
    // without auto-showing while hidden.
    #[cfg(any(target_os = "windows", all(target_os = "linux", not(target_env = "ohos"))))]
    if let Some(main_win) = app.get_webview_window("main") {
        if let Ok(parented) = builder.parent(&main_win) {
            builder = parented;
        } else {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchFailed"));
        }
    }

    #[cfg(target_os = "windows")]
    if let Some(dir) = data_dir {
        let _ = std::fs::create_dir_all(&dir);
        builder = builder.data_directory(dir);
    }

    let win = builder
        .build()
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?;
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    configure_linux_hidden_fetch_webview(&win);
    let handle = DesktopWebview::Window(win);
    #[cfg(target_os = "windows")]
    configure_windows_hidden_fetch_webview(&handle);
    Ok(handle)
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn try_build_embedded_child(
    app: &tauri::AppHandle,
    label: &str,
    dark: bool,
    #[cfg(target_os = "windows")] data_dir: Option<std::path::PathBuf>,
) -> Option<DesktopWebview> {
    let main_win = app.get_window("main")?;
    let blank = url::Url::parse("about:blank").expect("valid about:blank");
    let nav_label = label.to_string();
    let mut builder = tauri::WebviewBuilder::new(label, tauri::WebviewUrl::External(blank))
        .incognito(true)
        .focused(false)
        .background_color(theme_bg_color(dark))
        .disable_drag_drop_handler()
        .on_navigation(move |url| allow_webview_navigation(&nav_label, url))
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
        .on_download(|_webview, _event| false);

    if let Some(proxy_url) = resolved_custom_proxy_url() {
        builder = builder.proxy_url(proxy_url);
    }

    #[cfg(target_os = "windows")]
    if let Some(dir) = data_dir {
        let _ = std::fs::create_dir_all(&dir);
        builder = builder.data_directory(dir);
    }

    // Create 1x1 offscreen first so no blank rectangle flashes over main before `hide()`.
    let wv = main_win
        .add_child(
            builder,
            tauri::Position::Logical(tauri::LogicalPosition::new(-10000.0, -10000.0)),
            tauri::Size::Logical(tauri::LogicalSize::new(1.0, 1.0)),
        )
        .ok()?;
    let _ = wv.hide();
    let handle = DesktopWebview::Embedded(wv);
    #[cfg(target_os = "windows")]
    configure_windows_hidden_fetch_webview(&handle);
    Some(handle)
}

fn ensure_session_webview(
    app: &tauri::AppHandle,
    source_id: &str,
    navigation_origins: &[String],
    title: &str,
    allow_any_https_nav: bool,
) -> Result<(DesktopSession, DesktopWebview), String> {
    if let Some((session, handle)) = lookup_session_webview(app, source_id) {
        if let Ok(mut nav) = session.navigation_origins.lock() {
            *nav = navigation_origins.to_vec();
        }
        session
            .allow_any_https_nav
            .store(allow_any_https_nav, Ordering::Release);
        return Ok((session, handle));
    }

    let evict_sources: Vec<String> = {
        let active_id = super::commands::active_source_id_opt();
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        if guard.by_source.len() >= MAX_DESKTOP_SESSIONS {
            let mut candidates: Vec<(Instant, String)> = guard
                .by_label
                .values()
                .filter(|s| {
                    s.source_id != source_id
                        && active_id.as_deref() != Some(s.source_id.as_str())
                        && !s.interactive_active.load(Ordering::Acquire)
                })
                .map(|s| {
                    let ts = s
                        .last_used
                        .lock()
                        .map(|t| *t)
                        .unwrap_or_else(|_| Instant::now());
                    (ts, s.source_id.clone())
                })
                .collect();
            candidates.sort_by_key(|(ts, _)| *ts);
            let need = guard.by_source.len() + 1 - MAX_DESKTOP_SESSIONS;
            candidates
                .into_iter()
                .take(need)
                .map(|(_, id)| id)
                .collect()
        } else {
            Vec::new()
        }
    };
    for evict_id in evict_sources {
        super::browser_fetch::clear_for_source(Some(app), &evict_id);
    }

    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("{BROWSER_FETCH_PREFIX}{seq}");
    #[cfg(target_os = "windows")]
    let data_dir = windows_source_data_dir(app, source_id, seq);

    let mut session = DesktopSession {
        label: label.clone(),
        source_id: source_id.to_string(),
        embedded: false,
        navigation_origins: Arc::new(Mutex::new(navigation_origins.to_vec())),
        allow_any_https_nav: Arc::new(AtomicBool::new(allow_any_https_nav)),
        manual_capture: Arc::new(AtomicBool::new(false)),
        load_seq: Arc::new(AtomicU64::new(0)),
        load_notify: Arc::new(tokio::sync::Notify::new()),
        interactive_active: Arc::new(AtomicBool::new(false)),
        auto_hidden_on_nav: Arc::new(AtomicBool::new(false)),
        user_cancelled: Arc::new(AtomicBool::new(false)),
        user_confirmed: Arc::new(AtomicBool::new(false)),
        cancel_notify: Arc::new(tokio::sync::Notify::new()),
        confirm_notify: Arc::new(tokio::sync::Notify::new()),
        active_title: Arc::new(Mutex::new(title.to_string())),
        last_origin: Arc::new(Mutex::new(String::new())),
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        shown_with_bounds: Arc::new(AtomicBool::new(false)),
        last_used: Arc::new(Mutex::new(Instant::now())),
        #[cfg(target_os = "windows")]
        activity_seq: Arc::new(AtomicU64::new(0)),
        #[cfg(target_os = "windows")]
        suspend_requested: Arc::new(AtomicBool::new(false)),
        #[cfg(target_os = "windows")]
        data_dir: data_dir.clone(),
    };
    {
        let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_source.insert(source_id.to_string(), label.clone());
        guard.by_label.insert(label.clone(), session.clone());
    }

    let dark = app_theme_dark();

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let built = {
        #[cfg(target_os = "windows")]
        let embedded_res = try_build_embedded_child(app, &label, dark, data_dir.clone());
        #[cfg(target_os = "macos")]
        let embedded_res = try_build_embedded_child(app, &label, dark);

        if let Some(handle) = embedded_res {
            Ok(handle)
        } else {
            #[cfg(target_os = "windows")]
            {
                build_fallback_window(app, &label, title, dark, data_dir)
            }
            #[cfg(target_os = "macos")]
            {
                build_fallback_window(app, &label, title, dark)
            }
        }
    };

    // On Linux GTK, `tauri-runtime-wry` / `wry` packs `Window::add_child` into `default_vbox()`
    // (`GtkBox`), which splits the main window vertically instead of floating at `(x, y, w, h)`
    // and ignores `set_position`/`set_size`. Use the undecorated transient child window fallback.
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    let built = build_fallback_window(app, &label, title, dark);

    match built {
        Ok(handle) => {
            session.embedded = handle.is_embedded();
            {
                let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = guard.by_label.get_mut(&label) {
                    entry.embedded = session.embedded;
                }
            }
            Ok((session, handle))
        }
        Err(err) => {
            on_window_destroyed(&label);
            Err(err)
        }
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    fn hghubx_macos_eval_js(
        wk_webview: *mut std::ffi::c_void,
        script_utf8: *const std::ffi::c_char,
        ctx: *mut std::ffi::c_void,
        cb: extern "C" fn(*mut std::ffi::c_void, *const std::ffi::c_char),
    );
}

#[cfg(target_os = "macos")]
struct MacOsEvalCtx {
    tx: tokio::sync::oneshot::Sender<(u16, Option<String>, String)>,
    wk: Option<objc2::rc::Retained<objc2::runtime::AnyObject>>,
}

#[cfg(target_os = "macos")]
extern "C" fn macos_eval_trampoline(
    ctx: *mut std::ffi::c_void,
    result_utf8: *const std::ffi::c_char,
) {
    if ctx.is_null() {
        return;
    }
    let eval_ctx = unsafe { Box::from_raw(ctx as *mut MacOsEvalCtx) };
    let value = if result_utf8.is_null() {
        None
    } else {
        unsafe { std::ffi::CStr::from_ptr(result_utf8) }
            .to_str()
            .ok()
            .map(str::to_owned)
    };
    let inline_url = if let Some(ref wk) = eval_ctx.wk {
        unsafe {
            use objc2::rc::Retained;
            use objc2::runtime::AnyObject;
            let ns_url: Option<Retained<AnyObject>> = objc2::msg_send![&**wk, URL];
            ns_url
                .and_then(|u| {
                    let abs: Option<Retained<AnyObject>> = objc2::msg_send![&*u, absoluteString];
                    abs.and_then(|s| {
                        let ptr: *const std::ffi::c_char = objc2::msg_send![&*s, UTF8String];
                        if ptr.is_null() {
                            None
                        } else {
                            std::ffi::CStr::from_ptr(ptr)
                                .to_str()
                                .ok()
                                .map(str::to_owned)
                        }
                    })
                })
                .unwrap_or_default()
        }
    } else {
        String::new()
    };
    let _ = eval_ctx.tx.send((0, value, inline_url));
}

#[cfg(any(target_os = "macos", test))]
fn cookie_domain_matches_host(cookie_domain: &str, request_host: &str) -> bool {
    let dom = cookie_domain
        .trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let host = request_host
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

#[cfg(any(target_os = "macos", test))]
fn cookie_path_matches(cookie_path: &str, request_path: &str) -> bool {
    let c_path = if cookie_path.is_empty() {
        "/"
    } else {
        cookie_path
    };
    let req_path = if request_path.is_empty() {
        "/"
    } else {
        request_path
    };
    if c_path == "/" || req_path == c_path {
        return true;
    }
    if let Some(rest) = req_path.strip_prefix(c_path) {
        c_path.ends_with('/') || rest.starts_with('/')
    } else {
        false
    }
}

/// RFC 6265 cookie matcher for macOS `WKWebView` (`wry`'s `cookies_for_url` uses exact domain
/// equality and drops `.example.com` parent-domain cookies for `www.example.com`).
#[cfg(any(target_os = "macos", test))]
pub(crate) fn filter_cookies_rfc6265(
    cookies: Vec<tauri::webview::cookie::Cookie<'static>>,
    target_url: &url::Url,
) -> HashMap<String, String> {
    let Some(req_host) = target_url.host_str() else {
        return HashMap::new();
    };
    let is_https = target_url.scheme().eq_ignore_ascii_case("https");
    let req_path = target_url.path();
    let now = tauri::webview::cookie::time::OffsetDateTime::now_utc();

    let mut matched: Vec<(usize, usize, String, String)> = Vec::new();
    for c in cookies {
        if c.secure() == Some(true) && !is_https {
            continue;
        }
        if let Some(exp) = c.expires_datetime() {
            if exp <= now {
                continue;
            }
        }
        let Some(dom) = c.domain() else {
            continue;
        };
        if !cookie_domain_matches_host(dom, req_host) {
            continue;
        }
        let c_path = c.path().unwrap_or("/");
        if !cookie_path_matches(c_path, req_path) {
            continue;
        }
        matched.push((
            c_path.len(),
            dom.trim_start_matches('.').len(),
            c.name().to_string(),
            c.value().to_string(),
        ));
    }
    matched.sort_by_key(|(path_len, dom_len, _, _)| (*path_len, *dom_len));
    let mut map = HashMap::with_capacity(matched.len());
    for (_, _, name, value) in matched {
        map.insert(name, value);
    }
    map
}

pub(crate) async fn navigate(
    source_id: &str,
    url: &str,
    allowed_origins: &[String],
    cookies: &BTreeMap<String, String>,
    title: &str,
    allow_any_https_nav: bool,
) -> Result<DriverNavResult, String> {
    let Some(app) = app_handle() else {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"));
    };
    let parsed_url =
        url::Url::parse(url).map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?;

    let (session, handle) =
        ensure_session_webview(&app, source_id, allowed_origins, title, allow_any_https_nav)?;
    #[cfg(target_os = "windows")]
    windows_mark_active(&session, &handle, false);
    session.user_cancelled.store(false, Ordering::Release);
    session.user_confirmed.store(false, Ordering::Release);
    session.interactive_active.store(false, Ordering::Release);
    session.auto_hidden_on_nav.store(false, Ordering::Release);
    session.manual_capture.store(false, Ordering::Release);

    if !cookies.is_empty() {
        let valid_host = parsed_url
            .host_str()
            .filter(|h| !h.is_empty() && !h.contains(':') && !h.chars().any(char::is_control))
            .map(str::to_owned);
        if let Some(host) = valid_host {
            let is_https = parsed_url.scheme() == "https";
            let cookies_owned = cookies.clone();
            let handle_clone = handle.clone();
            let _ = tokio::task::spawn_blocking(move || {
                use tauri::webview::cookie::Cookie;
                for (name, val) in cookies_owned {
                    let mut c = Cookie::new(name, val);
                    c.set_domain(host.clone());
                    c.set_path("/");
                    c.set_secure(is_https);
                    let _ = handle_clone.set_cookie(c);
                }
            })
            .await;
        }
    }

    let before_seq = session.load_seq.load(Ordering::Acquire);
    handle
        .navigate(parsed_url)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?;

    let native_url = {
        let handle_url = handle.clone();
        tokio::task::spawn_blocking(move || {
            handle_url.url().map(|u| u.to_string()).unwrap_or_default()
        })
        .await
        .unwrap_or_default()
    };

    Ok(DriverNavResult {
        native_url,
        status: 0,
        load_seq: before_seq,
        load_error: None,
    })
}

pub(crate) async fn eval_js(source_id: &str, script: &str) -> Result<DriverEvalResult, String> {
    let Some(app) = app_handle() else {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"));
    };
    let Some((session, handle)) = lookup_session_webview(&app, source_id) else {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchFailed"));
    };

    if session.user_cancelled.load(Ordering::Acquire) {
        return Ok(DriverEvalResult {
            user_cancelled: true,
            load_seq: session.load_seq.load(Ordering::Acquire),
            ..Default::default()
        });
    }

    if session.user_confirmed.load(Ordering::Acquire) {
        let handle_url = handle.clone();
        let native_url = tokio::task::spawn_blocking(move || {
            handle_url.url().map(|u| u.to_string()).unwrap_or_default()
        })
        .await
        .unwrap_or_default();
        return Ok(DriverEvalResult {
            native_url,
            user_confirmed: true,
            load_seq: session.load_seq.load(Ordering::Acquire),
            ..Default::default()
        });
    }

    let script_owned = script.to_string();
    let (tx, rx) = tokio::sync::oneshot::channel::<(u16, Option<String>, String)>();
    #[cfg(target_os = "windows")]
    let win_need_resume = {
        session.activity_seq.fetch_add(1, Ordering::AcqRel);
        session.suspend_requested.swap(false, Ordering::AcqRel)
    };

    let dispatch_res = handle.with_webview(move |platform| {
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::{URIResponseExt, WebResourceExt, WebViewExt};
            let inner = platform.inner();
            let status = inner
                .main_resource()
                .and_then(|res| res.response())
                .map(|resp| resp.status_code().min(u16::MAX as u32) as u16)
                .unwrap_or(0);
            let inner_for_uri = inner.clone();
            inner.evaluate_javascript(
                &script_owned,
                None,
                None,
                None::<&webkit2gtk::gio::Cancellable>,
                move |res| {
                    let out = res.ok().map(|v| v.to_string());
                    let uri = inner_for_uri
                        .uri()
                        .map(|u| u.to_string())
                        .unwrap_or_default();
                    let _ = tx.send((status, out, uri));
                },
            );
        }

        #[cfg(target_os = "windows")]
        {
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
            use webview2_com::{take_pwstr, ExecuteScriptCompletedHandler};
            use windows_core::{Interface, HSTRING, PWSTR};
            let controller = platform.controller();
            let webview = unsafe { controller.CoreWebView2() };
            if let Ok(wv) = webview {
                if win_need_resume {
                    if let Ok(wv3) = wv.cast::<ICoreWebView2_3>() {
                        let _ = unsafe { wv3.Resume() };
                    }
                }
                let wv_for_url = wv.clone();
                let js = HSTRING::from(script_owned.as_str());
                let handler = ExecuteScriptCompletedHandler::create(Box::new(move |err, res| {
                    let unwrapped = if err.is_ok() {
                        serde_json::from_str::<String>(&res).ok()
                    } else {
                        None
                    };
                    let mut uri = PWSTR::null();
                    let inline_url = if unsafe { wv_for_url.Source(&mut uri) }.is_ok() {
                        take_pwstr(uri)
                    } else {
                        String::new()
                    };
                    let _ = tx.send((0, unwrapped, inline_url));
                    Ok(())
                }));
                if unsafe { wv.ExecuteScript(&js, &handler) }.is_err() {
                    // Handler wasn't invoked; channel drops cleanly.
                }
            } else {
                let _ = tx.send((0, None, String::new()));
            }
        }

        #[cfg(target_os = "macos")]
        {
            let wk = platform.inner();
            let cleaned: Vec<u8> = script_owned.bytes().filter(|&b| b != 0).collect();
            if let Ok(c_script) = std::ffi::CString::new(cleaned) {
                let wk_retained =
                    unsafe { objc2::rc::Retained::retain(wk as *mut objc2::runtime::AnyObject) };
                let boxed = Box::new(MacOsEvalCtx {
                    tx,
                    wk: wk_retained,
                });
                let ctx_ptr = Box::into_raw(boxed) as *mut std::ffi::c_void;
                unsafe {
                    hghubx_macos_eval_js(wk, c_script.as_ptr(), ctx_ptr, macos_eval_trampoline);
                }
            } else {
                let _ = tx.send((0, None, String::new()));
            }
        }
    });

    if dispatch_res.is_err() {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchFailed"));
    }

    let (status, value, inline_url) = match tokio::time::timeout(Duration::from_secs(4), rx).await {
        Ok(Ok(triple)) => triple,
        Ok(Err(_)) => return Err(crate::i18n_err::key("error.sourceBrowserFetchFailed")),
        Err(_) => return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout")),
    };

    let native_url = if !inline_url.is_empty() {
        inline_url
    } else {
        let handle_url = handle.clone();
        tokio::task::spawn_blocking(move || {
            handle_url.url().map(|u| u.to_string()).unwrap_or_default()
        })
        .await
        .unwrap_or_default()
    };

    Ok(DriverEvalResult {
        native_url,
        status,
        value,
        load_seq: session.load_seq.load(Ordering::Acquire),
        user_cancelled: session.user_cancelled.load(Ordering::Acquire),
        user_confirmed: session.user_confirmed.load(Ordering::Acquire),
        hidden_on_nav: session.auto_hidden_on_nav.load(Ordering::Acquire),
        load_error: None,
    })
}

pub(crate) async fn set_visible(
    source_id: &str,
    visible: bool,
    title: &str,
    dark: bool,
    manual_capture: bool,
) -> Result<(), String> {
    let Some(app) = app_handle() else {
        return if visible {
            Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"))
        } else {
            Ok(())
        };
    };
    let Some((session, handle)) = lookup_session_webview(&app, source_id) else {
        return if visible {
            Err(crate::i18n_err::key("error.sourceBrowserFetchFailed"))
        } else {
            Ok(())
        };
    };

    if visible {
        session.manual_capture.store(manual_capture, Ordering::Release);
        session.auto_hidden_on_nav.store(false, Ordering::Release);
        session.user_cancelled.store(false, Ordering::Release);
        session.user_confirmed.store(false, Ordering::Release);
        if let Ok(mut t) = session.active_title.lock() {
            *t = title.to_string();
        }
        let current_origin = {
            let handle_url = handle.clone();
            let raw = tokio::task::spawn_blocking(move || {
                handle_url.url().map(|u| u.to_string()).unwrap_or_default()
            })
            .await
            .unwrap_or_default();
            safe_origin_display(&raw)
        };
        if let Ok(mut orig) = session.last_origin.lock() {
            *orig = current_origin.clone();
        }

        handle.apply_theme(dark);
        let was_active = session.interactive_active.swap(true, Ordering::AcqRel);

        match handle {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            DesktopWebview::Embedded(ref wv) => {
                if !was_active {
                    session.shown_with_bounds.store(false, Ordering::Release);
                }
                // Emit state FIRST so `<BrowserVerifyOverlay>` mounts its slot and reports exact
                // `browser_verify_bounds(x, y, width, height)` for zero-jump placement.
                emit_verify_ui_state(&app, true, title, manual_capture, &current_origin, true);

                // Safety fallback: if frontend bounds do not arrive quickly, reveal centered.
                let deferred_session = session.clone();
                let deferred_wv = wv.clone();
                let deferred_handle = handle.clone();
                let deferred_app = app.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(EMBEDDED_FALLBACK_SHOW_DELAY).await;
                    if deferred_session.interactive_active.load(Ordering::Acquire)
                        && !deferred_session
                            .shown_with_bounds
                            .swap(true, Ordering::AcqRel)
                    {
                        let (x, y, w, h) = default_embedded_rect(&deferred_app, manual_capture);
                        #[cfg(target_os = "windows")]
                        windows_mark_active(&deferred_session, &deferred_handle, true);
                        #[cfg(not(target_os = "windows"))]
                        let _ = &deferred_handle;
                        let _ = deferred_wv.set_bounds(tauri::Rect {
                            position: tauri::Position::Logical(tauri::LogicalPosition::new(x, y)),
                            size: tauri::Size::Logical(tauri::LogicalSize::new(w, h)),
                        });
                        let _ = deferred_wv.show();
                        let _ = deferred_wv.set_focus();
                    }
                });
            }
            DesktopWebview::Window(ref win) => {
                #[cfg(target_os = "windows")]
                windows_mark_active(&session, &handle, true);
                if !title.is_empty() {
                    let _ = win.set_title(title);
                }
                if !was_active {
                    let (w, h) = if manual_capture {
                        (MANUAL_WIN_WIDTH, MANUAL_WIN_HEIGHT)
                    } else {
                        (VERIFY_WIN_WIDTH, VERIFY_WIN_HEIGHT)
                    };
                    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(w, h)));
                    center_over_main(&app, win, manual_capture);
                }
                // Emit the main-window backdrop state BEFORE presenting/focusing the verification
                // window so mounting `<BrowserVerifyOverlay>` cannot pull focus back to `main`.
                emit_verify_ui_state(&app, true, title, manual_capture, &current_origin, false);
                let _ = win.set_focusable(true);
                let _ = win.set_always_on_top(true);
                let _ = win.set_skip_taskbar(false);
                let _ = win.show();
                let _ = win.set_focus();
                #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
                {
                    let deferred_session = session.clone();
                    let deferred_win = win.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        if deferred_session.interactive_active.load(Ordering::Acquire) {
                            let _ = deferred_win.set_focusable(true);
                            let _ = deferred_win.set_focus();
                        }
                    });
                }
            }
        }
    } else {
        session.interactive_active.store(false, Ordering::Release);
        session.auto_hidden_on_nav.store(false, Ordering::Release);
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        session.shown_with_bounds.store(false, Ordering::Release);
        handle.hide_interactive(Some(&app));
        emit_verify_ui_state(&app, false, "", false, "", session.embedded);
    }
    Ok(())
}

pub(crate) async fn get_cookies(
    source_id: &str,
    target_url: &str,
) -> Result<HashMap<String, String>, String> {
    let Some(app) = app_handle() else {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"));
    };
    let Some((session, handle)) = lookup_session_webview(&app, source_id) else {
        return Ok(HashMap::new());
    };
    #[cfg(target_os = "windows")]
    windows_mark_active(&session, &handle, false);
    #[cfg(not(target_os = "windows"))]
    let _ = &session;
    let Ok(parsed_url) = url::Url::parse(target_url) else {
        return Ok(HashMap::new());
    };

    let map = tokio::task::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            match handle.cookies() {
                Ok(list) => filter_cookies_rfc6265(list, &parsed_url),
                Err(_) => HashMap::new(),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut map = HashMap::new();
            if let Ok(list) = handle.cookies_for_url(parsed_url) {
                for c in list {
                    map.insert(c.name().to_string(), c.value().to_string());
                }
            }
            map
        }
    })
    .await
    .unwrap_or_default();

    Ok(map)
}
