//! Five Tauri IPC commands for official downloadable i18n packs.
//! No arbitrary URL or local-file import command is exposed.

use super::{net, store, InstalledPackSummary, LoadedPack, RegistrySnapshot};

#[tauri::command]
pub async fn i18n_fetch_registry(
    app: tauri::AppHandle,
    force_refresh: Option<bool>,
) -> Result<RegistrySnapshot, String> {
    let root = store::resolve_root(&app)?;
    net::fetch_registry(&root, force_refresh.unwrap_or(false)).await
}

#[tauri::command]
pub async fn i18n_download_pack(
    app: tauri::AppHandle,
    locale: String,
) -> Result<InstalledPackSummary, String> {
    let root = store::resolve_root(&app)?;
    net::download_and_install_pack(&app, &root, &locale).await
}

#[tauri::command]
pub async fn i18n_list_installed(
    app: tauri::AppHandle,
) -> Result<Vec<InstalledPackSummary>, String> {
    let root = store::resolve_root(&app)?;
    tokio::task::spawn_blocking(move || store::list_installed(&root))
        .await
        .map_err(|_| crate::i18n_err::key("error.i18nReadInstalledFailed"))?
}

#[tauri::command]
pub async fn i18n_read_pack(
    app: tauri::AppHandle,
    locale: String,
) -> Result<LoadedPack, String> {
    let root = store::resolve_root(&app)?;
    tokio::task::spawn_blocking(move || store::read_pack(&root, &locale))
        .await
        .map_err(|_| crate::i18n_err::key("i18n.loadFailed"))?
}

#[tauri::command]
pub async fn i18n_remove_pack(
    app: tauri::AppHandle,
    locale: String,
) -> Result<Vec<InstalledPackSummary>, String> {
    let root = store::resolve_root(&app)?;
    tokio::task::spawn_blocking(move || store::remove_pack(&root, &locale))
        .await
        .map_err(|_| crate::i18n_err::key("error.i18nRemoveFailed"))?
}
