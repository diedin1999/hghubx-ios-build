//! HarmonyOS 原生触觉反馈桥接（通过 `@ohos-rs/ability` 调用 ArkTS `HapticBridgePlugin`）。
use napi_derive_ohos::napi;
use openharmony_ability::{
    impl_bridge_napi_type, AsyncBridge, BridgeCallOptions, BridgeContextRequirement, BridgePlugin,
    OpenHarmonyApp,
};

pub struct HapticBridgePlugin;

impl BridgePlugin for HapticBridgePlugin {
    type Mode = AsyncBridge;

    const ID: &'static str = "hghubx.haptic";
    const REQUIRED_CONTEXTS: &'static [BridgeContextRequirement] =
        &[BridgeContextRequirement::Ability];
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct HapticRequest {
    pub kind: String,
    pub level: String,
    pub duration_ms: u32,
    pub amplitude: u32,
}

impl_bridge_napi_type!(HapticRequest, "hghubx.haptic.Request");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct HapticResponse {
    pub ok: bool,
}

impl_bridge_napi_type!(HapticResponse, "hghubx.haptic.Response");

/// 在 OpenHarmony Ability `module.init()` 返回前登记插件声明，供 ArkTS `BridgeHost` 激活对应的 `LazyPlugin`。
pub fn register(ohos_app: &OpenHarmonyApp) {
    if matches!(ohos_app.registered_plugin::<HapticBridgePlugin>(), Ok(None)) {
        if let Err(e) = ohos_app.register_plugin(HapticBridgePlugin) {
            eprintln!("[ohos] failed to register hghubx.haptic: {e}");
        }
    }
}

pub async fn trigger_haptic(
    kind: &str,
    level: &str,
    duration_ms: u32,
    amplitude: u8,
) -> Result<(), String> {
    let ohos_app = tauri::ohos::APP
        .lock()
        .map_err(|_| "ohos app lock failed".to_string())?
        .clone()
        .ok_or_else(|| "ohos app not initialized".to_string())?;
    let bridge = ohos_app.bridge().map_err(|e| e.to_string())?;
    let resp = bridge
        .call_async::<HapticBridgePlugin, HapticRequest, HapticResponse>(
            "vibrate",
            HapticRequest {
                kind: kind.to_string(),
                level: level.to_string(),
                duration_ms,
                amplitude: u32::from(amplitude),
            },
            BridgeCallOptions::default().with_timeout_ms(2_000),
        )
        .await
        .map_err(|e| e.to_string())?;
    let _ = resp.ok;
    Ok(())
}
