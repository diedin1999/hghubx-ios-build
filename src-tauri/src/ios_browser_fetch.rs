//! iOS thin 5-primitive WKWebView driver (`WKWebsiteDataStore.nonPersistentDataStore`, zero IPC).

use crate::source::browser_fetch::{DriverEvalResult, DriverNavResult};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::time::Duration;

const FFI_CALL_TIMEOUT: Duration = Duration::from_secs(15);

type IosBfCallback = extern "C" fn(*mut c_void, *const c_char);

extern "C" {
    fn hghubx_ios_bf_navigate(
        payload_json: *const c_char,
        ctx: *mut c_void,
        cb: IosBfCallback,
    ) -> c_int;
    fn hghubx_ios_bf_eval(
        source_id: *const c_char,
        script_utf8: *const c_char,
        ctx: *mut c_void,
        cb: IosBfCallback,
    ) -> c_int;
    fn hghubx_ios_bf_set_visible(
        payload_json: *const c_char,
        ctx: *mut c_void,
        cb: IosBfCallback,
    ) -> c_int;
    fn hghubx_ios_bf_get_cookies(
        source_id: *const c_char,
        target_url_utf8: *const c_char,
        ctx: *mut c_void,
        cb: IosBfCallback,
    ) -> c_int;
    fn hghubx_ios_bf_clear(source_id: *const c_char);
}

#[derive(Deserialize)]
struct IosAckResult {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    error: Option<String>,
}

fn to_cstring_lossy(raw: &str) -> CString {
    let cleaned: Vec<u8> = raw.bytes().filter(|&b| b != 0).collect();
    CString::new(cleaned).unwrap_or_default()
}

extern "C" fn ios_bf_trampoline(ctx: *mut c_void, result_json: *const c_char) {
    if ctx.is_null() {
        return;
    }
    let tx = unsafe { Box::from_raw(ctx as *mut tokio::sync::oneshot::Sender<Option<String>>) };
    let value = if result_json.is_null() {
        None
    } else {
        unsafe { CStr::from_ptr(result_json) }
            .to_str()
            .ok()
            .map(str::to_owned)
    };
    let _ = tx.send(value);
}

/// Cancellation guard for in-flight driver calls: if a Rust `navigate`, `eval_js`, or
/// `set_visible(..., true, ...)` future is dropped early before completion, immediately
/// dispatch a fire-and-forget hide on the main queue so an interactive modal or chained
/// presentation can never remain stuck on screen.
struct HideOnDrop {
    source_id: String,
    armed: bool,
}

impl HideOnDrop {
    fn new(source_id: &str) -> Self {
        Self {
            source_id: source_id.to_string(),
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for HideOnDrop {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let payload = serde_json::json!({
            "sourceId": self.source_id,
            "visible": false,
        });
        let Ok(payload_str) = serde_json::to_string(&payload) else {
            return;
        };
        let c_payload = to_cstring_lossy(&payload_str);
        // `ctx` is null so `ios_bf_trampoline` returns immediately without reclaiming any Box;
        // Obj-C treats `visible == false` as a no-op when no modal is shown or pending.
        unsafe {
            let _ = hghubx_ios_bf_set_visible(
                c_payload.as_ptr(),
                std::ptr::null_mut(),
                ios_bf_trampoline,
            );
        }
    }
}

fn start_ffi_json<F>(start: F) -> Result<tokio::sync::oneshot::Receiver<Option<String>>, String>
where
    F: FnOnce(*mut c_void, IosBfCallback) -> c_int,
{
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let ctx_ptr = Box::into_raw(Box::new(tx)) as *mut c_void;
    let started = start(ctx_ptr, ios_bf_trampoline);
    if started == 0 {
        // Reclaim ctx_ptr ONLY when Obj-C did not take ownership.
        let _ =
            unsafe { Box::from_raw(ctx_ptr as *mut tokio::sync::oneshot::Sender<Option<String>>) };
        return Err(crate::i18n_err::key("error.sourceBrowserFetchFailed"));
    }
    Ok(rx)
}

async fn recv_ffi_json(
    rx: tokio::sync::oneshot::Receiver<Option<String>>,
) -> Result<String, String> {
    match tokio::time::timeout(FFI_CALL_TIMEOUT, rx).await {
        Ok(Ok(Some(json_str))) => Ok(json_str),
        Ok(Ok(None)) | Ok(Err(_)) => Err(crate::i18n_err::key("error.sourceBrowserFetchFailed")),
        Err(_) => Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout")),
    }
}

pub(crate) async fn navigate(
    source_id: &str,
    url: &str,
    allowed_origins: &[String],
    cookies: &BTreeMap<String, String>,
    title: &str,
    allow_any_https_nav: bool,
) -> Result<DriverNavResult, String> {
    let payload = serde_json::json!({
        "sourceId": source_id,
        "url": url,
        "allowedOrigins": allowed_origins,
        "cookies": cookies,
        "title": title,
        "allowAnyHttpsNav": allow_any_https_nav,
    });
    let payload_str = serde_json::to_string(&payload)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?;
    let rx = {
        let c_payload = to_cstring_lossy(&payload_str);
        start_ffi_json(|ctx, cb| unsafe { hghubx_ios_bf_navigate(c_payload.as_ptr(), ctx, cb) })?
    };

    let mut hide_guard = HideOnDrop::new(source_id);
    let raw_json = recv_ffi_json(rx).await?;
    hide_guard.disarm();

    serde_json::from_str::<DriverNavResult>(&raw_json)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))
}

pub(crate) async fn eval_js(source_id: &str, script: &str) -> Result<DriverEvalResult, String> {
    let rx = {
        let c_sid = to_cstring_lossy(source_id);
        let c_script = to_cstring_lossy(script);
        start_ffi_json(|ctx, cb| unsafe {
            hghubx_ios_bf_eval(c_sid.as_ptr(), c_script.as_ptr(), ctx, cb)
        })?
    };

    let mut hide_guard = HideOnDrop::new(source_id);
    let raw_json = recv_ffi_json(rx).await?;
    hide_guard.disarm();

    serde_json::from_str::<DriverEvalResult>(&raw_json)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_visible(
    source_id: &str,
    visible: bool,
    title: &str,
    dark: bool,
    manual_capture: bool,
    save_label: &str,
    reload_label: &str,
    cancel_label: &str,
) -> Result<(), String> {
    let payload = serde_json::json!({
        "sourceId": source_id,
        "visible": visible,
        "title": title,
        "dark": dark,
        "manualCapture": manual_capture,
        "saveLabel": save_label,
        "reloadLabel": reload_label,
        "cancelLabel": cancel_label,
    });
    let payload_str = serde_json::to_string(&payload)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?;
    let rx = {
        let c_payload = to_cstring_lossy(&payload_str);
        start_ffi_json(|ctx, cb| unsafe {
            hghubx_ios_bf_set_visible(c_payload.as_ptr(), ctx, cb)
        })?
    };

    let mut hide_guard = if visible {
        Some(HideOnDrop::new(source_id))
    } else {
        None
    };
    let raw_json = recv_ffi_json(rx).await?;
    let ack = serde_json::from_str::<IosAckResult>(&raw_json)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?;
    if !ack.ok {
        let key = match ack.error.as_deref() {
            Some("error.sourceBrowserFetchUnavailable") => "error.sourceBrowserFetchUnavailable",
            Some("error.sourceBrowserFetchCancelled") => "error.sourceBrowserFetchCancelled",
            Some("error.sourceBrowserFetchTimeout") => "error.sourceBrowserFetchTimeout",
            _ => "error.sourceBrowserFetchFailed",
        };
        return Err(crate::i18n_err::key(key));
    }
    if let Some(guard) = hide_guard.as_mut() {
        guard.disarm();
    }
    Ok(())
}

pub(crate) async fn get_cookies(
    source_id: &str,
    target_url: &str,
) -> Result<HashMap<String, String>, String> {
    let rx = {
        let c_sid = to_cstring_lossy(source_id);
        let c_url = to_cstring_lossy(target_url);
        start_ffi_json(|ctx, cb| unsafe {
            hghubx_ios_bf_get_cookies(c_sid.as_ptr(), c_url.as_ptr(), ctx, cb)
        })?
    };

    let raw_json = recv_ffi_json(rx).await?;
    serde_json::from_str::<HashMap<String, String>>(&raw_json)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))
}

pub(crate) fn clear_for_source(source_id: &str) {
    let c_sid = to_cstring_lossy(source_id);
    unsafe { hghubx_ios_bf_clear(c_sid.as_ptr()) };
}

pub(crate) fn clear_all() {
    unsafe { hghubx_ios_bf_clear(std::ptr::null()) };
}
