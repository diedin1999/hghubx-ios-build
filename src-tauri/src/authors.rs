use crate::api::Api;
use serde_json::{json, Value};
use tauri::State;

/// Author directory via active source plugin (`popularAuthors`).
#[tauri::command]
pub async fn api_popular_authors(
    state: State<'_, Api>,
    page: u32,
    size: u32,
    sort: Option<String>,
) -> Result<Value, String> {
    let page = page.max(1);
    let size = size.clamp(1, 100);
    let mut payload = json!({ "page": page, "size": size });
    if let Some(sort) = sort.filter(|v| !v.is_empty()) {
        payload["sort"] = json!(sort);
    }
    match state.source_call("popularAuthors", payload).await {
        Ok(v) => Ok(v),
        Err(e) if e == "SRC_UNSUPPORTED:popularAuthors" => Ok(json!({
            "items": [],
            "pagination": { "page": page, "pages": 0, "size": size, "total": 0 },
            "supported": false
        })),
        Err(e) => Err(e),
    }
}
