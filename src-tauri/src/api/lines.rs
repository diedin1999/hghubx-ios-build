//! Line (data source) commands.

use super::Api;
use crate::net::base;
use serde_json::{json, Value};
use tauri::State;

/* ───────────────────────── 线路（数据源） ───────────────────────── */
// Network probes run without holding this lock. Manual selection/cancellation
// invalidates older probes; applying a result is serialized asynchronously via
// `LINE_WRITE_LOCK` so `LINE_SELECTION` is never held across blocking disk I/O.
static LINE_SELECTION: std::sync::Mutex<u64> = std::sync::Mutex::new(0);
static LINE_WRITE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn begin_line_selection() -> Result<u64, String> {
    let mut generation = LINE_SELECTION.lock().map_err(|_| "error.lineSelectionLockFailed")?;
    *generation = generation.wrapping_add(1);
    Ok(*generation)
}

fn is_line_selection_cancelled(selection: u64) -> Result<bool, String> {
    Ok(*LINE_SELECTION.lock().map_err(|_| "error.lineSelectionLockFailed")? != selection)
}

async fn apply_line_base(url: String, custom: bool) -> Result<String, String> {
    tokio::task::spawn_blocking(move || if custom { crate::net::set_custom_base(&url) } else { crate::net::set_base(&url) })
        .await
        .map_err(|_| "error.lineSaveFailed".to_string())?
}

#[tauri::command]
pub async fn line_cancel() -> Result<(), String> {
    begin_line_selection().map(|_| ())
}

/// 当前线路 + 固定线路清单（镜像线路另外按需拉取）。
#[tauri::command]
pub async fn line_state() -> Result<Value, String> {
    Ok(json!({
        "base": base(),
        "default": crate::source::active_default_origin(),
        "custom": crate::net::is_custom_line(),
        "fixed": crate::lines::fixed(),
    }))
}

/// 手动切换线路：只允许固定线路或刚从可信发布页读取的镜像。
/// 可信↔可信切换保留会话（同一账号体系）；任一端不可信则清空。
#[tauri::command]
pub async fn line_set(state: State<'_, Api>, url: String) -> Result<String, String> {
    let _write = LINE_WRITE_LOCK.lock().await;
    begin_line_selection()?;
    let previous = base();
    let applied = apply_line_base(url, false).await?;
    crate::net::refresh_client();
    if previous != applied { state.session.rebase_or_clear(&crate::source::active_source_id(), &applied, crate::session::rebase_trust); }
    Ok(applied)
}

#[tauri::command]
pub async fn line_custom_set(state: State<'_, Api>, url: String) -> Result<Value, String> {
    let _write = LINE_WRITE_LOCK.lock().await;
    begin_line_selection()?;
    let applied = apply_line_base(url, true).await?;
    crate::net::refresh_client();
    // Custom lines never join the trusted rebase: even a trusted old origin
    // must not hand its token to a user-specified site.
    state.session.clear_source(&crate::source::active_source_id());
    Ok(json!({ "base": applied, "custom": crate::net::is_custom_line() }))
}

#[tauri::command]
pub async fn line_reset(state: State<'_, Api>) -> Result<Value, String> {
    let default_origin = crate::source::active_default_origin();
    if default_origin.is_empty() {
        return Err("error.lineResetNoSource".into());
    }
    let base = line_set(state, default_origin).await?;
    Ok(json!({ "base": base, "custom": false }))
}

#[tauri::command]
pub async fn proxy_state() -> Result<Value, String> {
    tokio::task::spawn_blocking(crate::net::proxy_state)
        .await
        .map_err(|_| "error.proxyStateTaskFailed".to_string())
}

#[tauri::command]
pub async fn proxy_set(mode: String, url: String) -> Result<Value, String> {
    // Serialize with line application: probes using the previous proxy must
    // never switch the line after the new proxy has been saved.
    {
        let _write = LINE_WRITE_LOCK.lock().await;
        tokio::task::spawn_blocking(move || crate::proxy::set(&mode, &url))
            .await
            .map_err(|_| "error.proxySaveFailedKeptPrevious".to_string())??;
        begin_line_selection()?;
    }
    crate::net::refresh_client();
    crate::source::browser_fetch::clear_all(None);
    let _ = tokio::task::spawn_blocking(crate::source::clearance::clear_cf_clearance_all).await;
    let state = tokio::task::spawn_blocking(crate::net::proxy_state)
        .await
        .map_err(|_| "error.proxyStateTaskFailed".to_string())?;
    if crate::playback_log::enabled() {
        crate::playback_log::record("proxy.changed", json!({
            "mode": state.get("mode"), "proxy": state.get("effective"),
        }));
    }
    Ok(state)
}

#[tauri::command]
pub async fn proxy_test(mode: String, url: String) -> Result<Value, String> {
    Ok(crate::net::test_proxy(&mode, &url).await)
}

/// 从地址发布页抓镜像线路（只在用户点开「线路」时调用）。
#[tauri::command]
pub async fn line_mirrors() -> Result<Value, String> {
    // 仅在代理或安全模式指纹实际变化时清空连接池，避免刷新镜像打断在播视频 CDN 池
    crate::net::refresh_client_if_transport_changed().await;
    crate::lines::mirrors().await
}

/// 可达性探测：只报结果，不做自动检查 / 自动切换。
#[tauri::command]
pub async fn line_probe(urls: Vec<String>) -> Result<Value, String> {
    crate::net::refresh_client_if_transport_changed().await;
    Ok(crate::lines::probe(urls).await)
}

/// 自动选线：探测主站与可信发布页镜像，全部失败时保持当前线路。
///
/// 切换两端都可信（固定线路或本进程发布页确认的镜像）时保留会话并 rebase origin；
/// 旧 origin 不可信（如自定义线路）时清空会话，绝不把 token 带给新站点。
#[tauri::command]
pub async fn line_auto(state: State<'_, Api>) -> Result<Value, String> {
    let selection = begin_line_selection()?;
    crate::net::refresh_client_if_transport_changed().await;
    let pick = crate::lines::auto_pick().await;
    let chosen = pick.get("base").and_then(Value::as_str).unwrap_or_default().to_string();
    let mut switched = false;
    let _write = LINE_WRITE_LOCK.lock().await;
    let previous = base();
    let cancelled = is_line_selection_cancelled(selection)?;
    if !cancelled
        && pick.get("reason").and_then(Value::as_str) != Some("all-down")
        && !chosen.is_empty() && chosen != previous {
        let next = apply_line_base(chosen, false).await?;
        crate::net::refresh_client();
        switched = next != previous;
        if switched { state.session.rebase_or_clear(&crate::source::active_source_id(), &next, crate::session::rebase_trust); }
    }
    Ok(json!({ "previous": previous, "base": crate::net::base(), "switched": switched, "cancelled": cancelled, "pick": pick }))
}

/// 当前走的是镜像时，敲一次主站：通了就切回（可信会话保留并 rebase 到主站）。
///
/// 和 [`line_auto`] 的分工：[`line_auto`] 是「整体比一次」，要抓发布页；
/// 这个只问一句「主站现在通不通」，代价一个请求，可以频繁调用。
#[tauri::command]
pub async fn line_try_main(state: State<'_, Api>) -> Result<Value, String> {
    let selection = begin_line_selection()?;
    crate::net::refresh_client_if_transport_changed().await;
    let probe = crate::lines::try_main().await;
    let mut switched = false;
    let _write = LINE_WRITE_LOCK.lock().await;
    let previous = base();
    let cancelled = is_line_selection_cancelled(selection)?;
    if !cancelled && probe.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let chosen = probe.get("base").and_then(Value::as_str).unwrap_or_default().to_string();
        if !chosen.is_empty() && chosen != previous {
            let next = apply_line_base(chosen, false).await?;
            crate::net::refresh_client();
            switched = next != previous;
            if switched { state.session.rebase_or_clear(&crate::source::active_source_id(), &next, crate::session::rebase_trust); }
        }
    }
    Ok(json!({ "previous": previous, "base": crate::net::base(), "switched": switched, "probe": probe, "cancelled": cancelled }))
}

/// 线路体检：调用活动源 `probeLine`（或回退 `home`）探测当前线路，和自动选线用同一个判据。
#[tauri::command]
pub async fn line_health() -> Result<Value, String> {
    Ok(crate::lines::health().await)
}
