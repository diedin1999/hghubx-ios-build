//! Process commands: logging, diagnostics, orientation, boot, security, cache.

use super::Api;
use crate::net::base;
use serde_json::{json, Value};
use tauri::State;

/// API/运行错误与自检统一写入 debug.log，每行附 RFC 3339 UTC 时间和进程编号。
#[tauri::command]
pub async fn debug_log(app: tauri::AppHandle, msg: String) -> Result<(), String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || crate::logging::append_debug(&dir, &msg)).await.map_err(|e| e.to_string())?
}

/// 网络自检：系统代理 / DNS / 连通性快照，用于远程定位「打不开」。
#[tauri::command]
pub async fn net_diag() -> Result<Value, String> {
    Ok(crate::net::diagnose().await)
}

/// 切换移动端屏幕方向（iOS / HarmonyOS 原生旋转：横屏 Landscape / 竖屏 Portrait）。
#[tauri::command]
pub async fn set_orientation(app: tauri::AppHandle, landscape: bool) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    let _ = app.run_on_main_thread(move || crate::ios_layout::request_orientation(landscape));
    #[cfg(target_env = "ohos")]
    crate::ohos_window::set_orientation(landscape).await;
    #[cfg(not(target_os = "ios"))]
    let _ = &app;
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    let _ = landscape;
    Ok(())
}

/// iOS 专用：切换 WKWebView 文本交互。
/// 主界面默认关闭以消除长按快进时的系统放大镜；输入框聚焦时前端调用此命令重新打开，
/// 失焦后再关闭，避免影响搜索/评论/登录等文本输入。
#[tauri::command]
pub fn set_text_interaction(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("main") {
            crate::ios_layout::set_text_interaction_on_webview(window.as_ref(), enabled);
        }
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, enabled);
    }
    Ok(())
}

/* ───────────────────────── 会话 ───────────────────────── */

#[tauri::command]
pub async fn app_boot(state: State<'_, Api>) -> Result<Value, String> {
    let source_id = crate::source::active_source_id();
    let origin = base();
    let account_supported = crate::source::active_supports_account();
    if !source_id.is_empty() && account_supported {
        state.session.claim_legacy_for_source(&source_id, &crate::source::active_origins());
        if crate::network_policy::strict_security() {
            state.session.reconcile_on_boot(&source_id, &origin).await;
        }
    }
    let source_id = crate::source::active_source_id();
    let origin = base();
    let account_supported = crate::source::active_supports_account();
    let has_token = !source_id.is_empty() && state.session.token(&source_id, &origin).is_some();
    let credentials_allowed = account_supported
        && crate::session::boot_credentials_visible(
            crate::network_policy::strict_security(),
            crate::net::trusted_auth_origin(&origin),
            has_token,
        );
    Ok(json!({
        "user": if credentials_allowed { state.session.user(&source_id, &origin) } else { Value::Null },
        "logged_in": credentials_allowed && has_token,
        "base": origin,
        "strict_security": crate::network_policy::strict_security(),
        "cli_relaxed": crate::network_policy::cli_strict_override() == Some(false),
    }))
}

/// 切换严格安全模式（关闭后回退到兼容清洗与网络守卫模式，立即生效并落盘）。
#[tauri::command]
pub async fn security_set(strict: bool) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || crate::network_policy::set_strict_security(strict))
        .await
        .map_err(|_| "error.securitySettingsSaveFailed")??;
    crate::net::refresh_client();
    if crate::playback_log::enabled() {
        crate::playback_log::record("security.mode_changed", json!({"strict": crate::network_policy::strict_security()}));
    }
    Ok(crate::network_policy::strict_security())
}

/// 切换 VOD HLS 插播广告短块过滤。设置由前端持久化，本命令同步媒体层状态并
/// 递增 PL_CACHE 代次，使切换前的改写缓存立即失效。
#[tauri::command]
pub fn hls_ad_filter_set(enabled: bool) -> Result<bool, String> {
    crate::media_range::set_hls_ad_filter_enabled(enabled);
    Ok(crate::media_range::hls_ad_filter_enabled())
}

/* ───────────────────────── 本地缓存 ───────────────────────── */

#[tauri::command]
pub async fn cache_stats(app: tauri::AppHandle) -> Result<crate::cache::CacheStatsReport, String> {
    tokio::task::spawn_blocking(move || crate::cache::cache_stats(&app)).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cache_clear(webview: tauri::Webview) -> Result<crate::cache::CacheClearReport, String> {
    crate::cache::clear_all(&webview).await
}

#[tauri::command]
pub async fn cache_set_limit(app: tauri::AppHandle, limit_mb: u64) -> Result<crate::cache::CacheStatsReport, String> {
    tokio::task::spawn_blocking(move || crate::cache::set_limit_mb(&app, limit_mb)).await.map_err(|e| e.to_string())?
}
