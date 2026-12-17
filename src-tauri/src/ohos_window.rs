//! HarmonyOS 原生窗口桥接：经 `@ohos-rs/ability` 的 `WindowBridgePlugin`
//! （`hghubx.window`）同步移动端屏幕方向、全屏沉浸式系统栏与系统栏/窗口深浅色主题，
//! 读取原生 `OpenHarmonyApp::config().color_mode`，并通过主线程同步事件回传 `deep-link`。

use std::collections::{BTreeMap, HashMap};
use std::sync::RwLock;

use napi_derive_ohos::napi;
use napi_ohos::{bindgen_prelude::Unknown, Error, Result as NapiResult};
use openharmony_ability::{
    impl_bridge_napi_type, AsyncBridge, BridgeCallOptions, BridgeContextRequirement,
    BridgeMainThreadEvent, BridgePlugin, ColorMode, OpenHarmonyApp,
};

use crate::source::browser_fetch::{DriverEvalResult, DriverNavResult};

const MAX_DEEP_LINK_BYTES: usize = 8192;

static APP_HANDLE: RwLock<Option<tauri::AppHandle>> = RwLock::new(None);

pub struct WindowBridgePlugin;

impl BridgePlugin for WindowBridgePlugin {
    type Mode = AsyncBridge;

    const ID: &'static str = "hghubx.window";
    const REQUIRED_CONTEXTS: &'static [BridgeContextRequirement] =
        &[BridgeContextRequirement::Ability];

    fn on_main_thread_event<'env>(
        &self,
        event: BridgeMainThreadEvent<'env>,
    ) -> NapiResult<Unknown<'env>> {
        if event.name() == "deep-link" {
            let payload: DeepLinkEvent = event.decode()?;
            handle_deep_link(payload);
            return event.respond(WindowAckResponse { ok: true });
        }
        Err(Error::from_reason(format!(
            "Unsupported hghubx.window event '{}'",
            event.name()
        )))
    }
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DeepLinkEvent {
    pub url: String,
}

impl_bridge_napi_type!(DeepLinkEvent, "hghubx.window.DeepLinkEvent");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct OrientationRequest {
    pub landscape: bool,
}

impl_bridge_napi_type!(OrientationRequest, "hghubx.window.OrientationRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ImmersiveRequest {
    pub enabled: bool,
}

impl_bridge_napi_type!(ImmersiveRequest, "hghubx.window.ImmersiveRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SystemBarThemeRequest {
    pub dark: bool,
}

impl_bridge_napi_type!(SystemBarThemeRequest, "hghubx.window.SystemBarThemeRequest");

#[napi(object)]
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct WindowAckResponse {
    pub ok: bool,
}

impl_bridge_napi_type!(WindowAckResponse, "hghubx.window.AckResponse");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BfNavigateRequest {
    pub source_id: String,
    pub url: String,
    pub allowed_origins: Vec<String>,
    pub cookies_json: String,
    pub title: String,
    pub allow_any_https_nav: bool,
}

impl_bridge_napi_type!(BfNavigateRequest, "hghubx.window.BfNavigateRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BfEvalRequest {
    pub source_id: String,
    pub script: String,
}

impl_bridge_napi_type!(BfEvalRequest, "hghubx.window.BfEvalRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BfSetVisibleRequest {
    pub source_id: String,
    pub visible: bool,
    pub title: String,
    pub dark: bool,
    pub manual_capture: bool,
    pub save_label: String,
    pub reload_label: String,
    pub cancel_label: String,
}

impl_bridge_napi_type!(BfSetVisibleRequest, "hghubx.window.BfSetVisibleRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BfCookiesRequest {
    pub source_id: String,
    pub url: String,
}

impl_bridge_napi_type!(BfCookiesRequest, "hghubx.window.BfCookiesRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BfJsonResponse {
    pub result_json: String,
}

impl_bridge_napi_type!(BfJsonResponse, "hghubx.window.BfJsonResponse");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BrowserFetchClearRequest {
    pub source_id: String,
}

impl_bridge_napi_type!(
    BrowserFetchClearRequest,
    "hghubx.window.BrowserFetchClearRequest"
);

fn handle_deep_link(payload: DeepLinkEvent) {
    let trimmed = payload.url.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_DEEP_LINK_BYTES
        || !trimmed
            .get(..9)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("hghubx://"))
    {
        return;
    }
    let app = APP_HANDLE.read().ok().and_then(|guard| guard.clone());
    let Some(app) = app else {
        return;
    };
    crate::deliver_deep_link(&app, trimmed);
}

/// 在 OpenHarmony Ability `module.init()` 返回前登记插件声明并绑定 `AppHandle`，
/// 供 ArkTS `BridgeHost` 激活 `WindowBridgePlugin` 并将深链主线程事件回传前端。
pub fn register(ohos_app: &OpenHarmonyApp, app_handle: tauri::AppHandle) {
    if let Ok(mut guard) = APP_HANDLE.write() {
        *guard = Some(app_handle);
    }
    if matches!(ohos_app.registered_plugin::<WindowBridgePlugin>(), Ok(None)) {
        if let Err(e) = ohos_app.register_plugin(WindowBridgePlugin) {
            eprintln!("[ohos] failed to register hghubx.window: {e}");
        }
    }
}

pub(crate) fn system_theme() -> Option<&'static str> {
    let ohos_app = tauri::ohos::APP
        .lock()
        .ok()
        .and_then(|guard| guard.clone())?;
    match ohos_app.config().color_mode {
        ColorMode::Dark => Some("dark"),
        ColorMode::Light => Some("light"),
        ColorMode::NoSet => None,
    }
}

pub(crate) async fn set_orientation(landscape: bool) {
    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return;
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return;
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return;
    };
    let _ = bridge
        .call_async::<WindowBridgePlugin, OrientationRequest, WindowAckResponse>(
            "set-orientation",
            OrientationRequest { landscape },
            BridgeCallOptions::default(),
        )
        .await;
}

pub(crate) async fn set_immersive(enabled: bool) {
    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return;
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return;
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return;
    };
    let _ = bridge
        .call_async::<WindowBridgePlugin, ImmersiveRequest, WindowAckResponse>(
            "set-immersive",
            ImmersiveRequest { enabled },
            BridgeCallOptions::default(),
        )
        .await;
}

pub(crate) async fn set_system_bar_theme(dark: bool) {
    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return;
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return;
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return;
    };
    let _ = bridge
        .call_async::<WindowBridgePlugin, SystemBarThemeRequest, WindowAckResponse>(
            "set-system-bar-theme",
            SystemBarThemeRequest { dark },
            BridgeCallOptions::default(),
        )
        .await;
}

fn ohos_app() -> Result<OpenHarmonyApp, String> {
    tauri::ohos::APP
        .lock()
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchUnavailable"))?
        .clone()
        .ok_or_else(|| crate::i18n_err::key("error.sourceBrowserFetchUnavailable"))
}

fn map_bf_bridge_error<E: std::fmt::Display>(err: E) -> String {
    if err.to_string().to_ascii_lowercase().contains("timeout") {
        crate::i18n_err::key("error.sourceBrowserFetchTimeout")
    } else {
        crate::i18n_err::key("error.sourceBrowserFetchFailed")
    }
}

pub(crate) async fn bf_navigate(
    source_id: &str,
    url: &str,
    allowed_origins: &[String],
    cookies: &BTreeMap<String, String>,
    title: &str,
    allow_any_https_nav: bool,
) -> Result<DriverNavResult, String> {
    let app = ohos_app()?;
    let bridge = app
        .bridge()
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchUnavailable"))?;
    let cookies_json = serde_json::to_string(cookies).unwrap_or_else(|_| "{}".to_string());
    let resp = bridge
        .call_async::<WindowBridgePlugin, BfNavigateRequest, BfJsonResponse>(
            "bf-navigate",
            BfNavigateRequest {
                source_id: source_id.to_string(),
                url: url.to_string(),
                allowed_origins: allowed_origins.to_vec(),
                cookies_json,
                title: title.to_string(),
                allow_any_https_nav,
            },
            BridgeCallOptions::default().with_timeout_ms(15_000),
        )
        .await
        .map_err(map_bf_bridge_error)?;
    serde_json::from_str::<DriverNavResult>(&resp.result_json)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))
}

pub(crate) async fn bf_eval_js(source_id: &str, script: &str) -> Result<DriverEvalResult, String> {
    let app = ohos_app()?;
    let bridge = app
        .bridge()
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchUnavailable"))?;
    let resp = bridge
        .call_async::<WindowBridgePlugin, BfEvalRequest, BfJsonResponse>(
            "bf-eval",
            BfEvalRequest {
                source_id: source_id.to_string(),
                script: script.to_string(),
            },
            BridgeCallOptions::default().with_timeout_ms(15_000),
        )
        .await
        .map_err(map_bf_bridge_error)?;
    serde_json::from_str::<DriverEvalResult>(&resp.result_json)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn bf_set_visible(
    source_id: &str,
    visible: bool,
    title: &str,
    dark: bool,
    manual_capture: bool,
    save_label: &str,
    reload_label: &str,
    cancel_label: &str,
) -> Result<(), String> {
    let app = ohos_app()?;
    let bridge = app
        .bridge()
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchUnavailable"))?;
    let ack = bridge
        .call_async::<WindowBridgePlugin, BfSetVisibleRequest, WindowAckResponse>(
            "bf-set-visible",
            BfSetVisibleRequest {
                source_id: source_id.to_string(),
                visible,
                title: title.to_string(),
                dark,
                manual_capture,
                save_label: save_label.to_string(),
                reload_label: reload_label.to_string(),
                cancel_label: cancel_label.to_string(),
            },
            BridgeCallOptions::default().with_timeout_ms(15_000),
        )
        .await
        .map_err(map_bf_bridge_error)?;
    if ack.ok {
        Ok(())
    } else {
        Err(crate::i18n_err::key("error.sourceBrowserFetchFailed"))
    }
}

pub(crate) async fn bf_get_cookies(
    source_id: &str,
    target_url: &str,
) -> Result<HashMap<String, String>, String> {
    let app = ohos_app()?;
    let bridge = app
        .bridge()
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchUnavailable"))?;
    let resp = bridge
        .call_async::<WindowBridgePlugin, BfCookiesRequest, BfJsonResponse>(
            "bf-cookies",
            BfCookiesRequest {
                source_id: source_id.to_string(),
                url: target_url.to_string(),
            },
            BridgeCallOptions::default().with_timeout_ms(15_000),
        )
        .await
        .map_err(map_bf_bridge_error)?;
    serde_json::from_str::<HashMap<String, String>>(&resp.result_json)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))
}

pub(crate) async fn clear_browser_fetch(source_id: Option<String>) {
    let Ok(app) = ohos_app() else {
        return;
    };
    let Ok(bridge) = app.bridge() else {
        return;
    };
    let _ = bridge
        .call_async::<WindowBridgePlugin, BrowserFetchClearRequest, WindowAckResponse>(
            "clear-browser-fetch",
            BrowserFetchClearRequest {
                source_id: source_id.unwrap_or_default(),
            },
            BridgeCallOptions::default().with_timeout_ms(15_000),
        )
        .await;
}
