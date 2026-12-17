use crate::api::Api;
use serde_json::{json, Value};
use tauri::State;

/// Runtime video categories via the active source plugin (`categories`).
/// Unimplemented plugins get `{ items: [], supported: false }` instead of an error,
/// mirroring `api_popular_authors` in `authors.rs`.
#[tauri::command]
pub async fn api_categories(state: State<'_, Api>) -> Result<Value, String> {
    match state.source_call("categories", json!({})).await {
        Ok(v) => Ok(v),
        Err(e) if e == "SRC_UNSUPPORTED:categories" => Ok(json!({
            "items": [],
            "supported": false
        })),
        Err(e) => Err(e),
    }
}
