//! HarmonyOS 原生媒体会话与后台音频保活桥接：经 `@ohos-rs/ability` 的
//! `MediaBridgePlugin`（`hghubx.media`）驱动 `@kit.AVSessionKit` 播控中心卡片与
//! `@kit.BackgroundTasksKit` 音频长时任务，并通过主线程同步事件回传 `hg:media-action`。

use std::sync::RwLock;

use napi_derive_ohos::napi;
use napi_ohos::{bindgen_prelude::Unknown, Error, Result as NapiResult};
use openharmony_ability::{
    impl_bridge_napi_type, AsyncBridge, BridgeCallOptions, BridgeContextRequirement,
    BridgeMainThreadEvent, BridgePlugin, OpenHarmonyApp,
};
use serde::Serialize;
use tauri::Emitter;

use crate::NativeMediaSessionPayload;

const MAX_ARTWORK_BASE64_CHARS: usize = 180_000;
const MAX_TITLE_CHARS: usize = 200;
const MAX_META_CHARS: usize = 120;
const MAX_KEY_CHARS: usize = 64;

static APP_HANDLE: RwLock<Option<tauri::AppHandle>> = RwLock::new(None);

pub struct MediaBridgePlugin;

impl BridgePlugin for MediaBridgePlugin {
    type Mode = AsyncBridge;

    const ID: &'static str = "hghubx.media";
    const REQUIRED_CONTEXTS: &'static [BridgeContextRequirement] =
        &[BridgeContextRequirement::Ability];

    fn on_main_thread_event<'env>(
        &self,
        event: BridgeMainThreadEvent<'env>,
    ) -> NapiResult<Unknown<'env>> {
        if event.name() == "media-action" {
            let payload: MediaActionEvent = event.decode()?;
            emit_media_action(payload);
            return event.respond(MediaAckResponse { ok: true });
        }
        Err(Error::from_reason(format!(
            "Unsupported hghubx.media event '{}'",
            event.name()
        )))
    }
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct MediaSyncRequest {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub playing: bool,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub playback_rate: f64,
    pub can_prev: bool,
    pub can_next: bool,
    pub background_play: bool,
    pub artwork_key: String,
    pub artwork_base64: Option<String>,
}

impl_bridge_napi_type!(MediaSyncRequest, "hghubx.media.SyncRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct MediaClearRequest {
    pub reason: String,
}

impl_bridge_napi_type!(MediaClearRequest, "hghubx.media.ClearRequest");

#[napi(object)]
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct MediaAckResponse {
    pub ok: bool,
}

impl_bridge_napi_type!(MediaAckResponse, "hghubx.media.AckResponse");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct MediaActionEvent {
    pub action: String,
    pub position_ms: Option<f64>,
    pub delta_ms: Option<f64>,
}

impl_bridge_napi_type!(MediaActionEvent, "hghubx.media.ActionEvent");

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FrontendMediaAction {
    action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    position_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delta_ms: Option<f64>,
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    raw.chars().take(max_chars).collect()
}

fn is_allowed_action(action: &str) -> bool {
    matches!(
        action,
        "play"
            | "pause"
            | "toggle"
            | "next"
            | "prev"
            | "seekTo"
            | "seekBy"
            | "stop"
            | "duck"
            | "unduck"
    )
}

fn emit_media_action(payload: MediaActionEvent) {
    if !is_allowed_action(&payload.action) {
        return;
    }
    let app = APP_HANDLE.read().ok().and_then(|guard| guard.clone());
    let Some(app) = app else {
        return;
    };
    let detail = FrontendMediaAction {
        action: payload.action,
        position_ms: payload.position_ms.filter(|v| v.is_finite() && *v >= 0.0),
        delta_ms: payload.delta_ms.filter(|v| v.is_finite()),
    };
    let _ = app.emit("hg:media-action", &detail);
}

/// 在 OpenHarmony Ability `module.init()` 返回前登记插件声明并绑定 `AppHandle`，
/// 供 ArkTS `BridgeHost` 激活 `MediaBridgePlugin` 并将控制中心事件回传前端。
pub fn register(ohos_app: &OpenHarmonyApp, app_handle: tauri::AppHandle) {
    if let Ok(mut guard) = APP_HANDLE.write() {
        *guard = Some(app_handle);
    }
    if matches!(ohos_app.registered_plugin::<MediaBridgePlugin>(), Ok(None)) {
        if let Err(e) = ohos_app.register_plugin(MediaBridgePlugin) {
            eprintln!("[ohos] failed to register hghubx.media: {e}");
        }
    }
}

pub async fn sync_media_session(state: NativeMediaSessionPayload) -> Result<(), String> {
    let ohos_app = tauri::ohos::APP
        .lock()
        .map_err(|_| "ohos app lock failed".to_string())?
        .clone()
        .ok_or_else(|| "ohos app not initialized".to_string())?;
    let bridge = ohos_app.bridge().map_err(|e| e.to_string())?;

    let playback_rate = if state.playback_rate.is_finite() && state.playback_rate > 0.0 {
        state.playback_rate.clamp(0.0625, 16.0)
    } else {
        1.0
    };
    let duration_ms = state.duration_ms as f64;
    let position_ms = if state.duration_ms > 0 {
        state.position_ms.min(state.duration_ms) as f64
    } else {
        state.position_ms as f64
    };
    let artwork_base64 = state
        .artwork_base64
        .filter(|b64| !b64.is_empty() && b64.len() <= MAX_ARTWORK_BASE64_CHARS);

    let req = MediaSyncRequest {
        title: truncate_chars(&state.title, MAX_TITLE_CHARS),
        artist: truncate_chars(&state.artist, MAX_META_CHARS),
        album: truncate_chars(&state.album, MAX_META_CHARS),
        playing: state.playing,
        position_ms,
        duration_ms,
        playback_rate,
        can_prev: state.can_prev,
        can_next: state.can_next,
        background_play: state.background_play,
        artwork_key: truncate_chars(&state.artwork_key, MAX_KEY_CHARS),
        artwork_base64,
    };

    let resp = bridge
        .call_async::<MediaBridgePlugin, MediaSyncRequest, MediaAckResponse>(
            "sync",
            req,
            BridgeCallOptions::default().with_timeout_ms(5_000),
        )
        .await
        .map_err(|e| e.to_string())?;
    let _ = resp.ok;
    Ok(())
}

pub async fn clear_media_session() -> Result<(), String> {
    let ohos_app = tauri::ohos::APP
        .lock()
        .map_err(|_| "ohos app lock failed".to_string())?
        .clone()
        .ok_or_else(|| "ohos app not initialized".to_string())?;
    let bridge = ohos_app.bridge().map_err(|e| e.to_string())?;

    let resp = bridge
        .call_async::<MediaBridgePlugin, MediaClearRequest, MediaAckResponse>(
            "clear",
            MediaClearRequest {
                reason: "release".to_string(),
            },
            BridgeCallOptions::default().with_timeout_ms(5_000),
        )
        .await
        .map_err(|e| e.to_string())?;
    let _ = resp.ok;
    Ok(())
}
