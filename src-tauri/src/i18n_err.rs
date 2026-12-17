//! Shared wire helpers for Rust -> frontend i18n error and status messages.
//!
//! - Parameterless semantic key: `"error.xxx"`
//! - Parameterized JSON envelope: `@@i18n:["error.xxx","arg0",...]`
//! - Joined-list JSON envelope: `@@i18n_join:["item0","item1",...]`

#[allow(dead_code)]
pub(crate) fn key(k: &str) -> String {
    k.to_string()
}

#[allow(dead_code)]
pub(crate) fn fmt1(k: &str, a0: impl std::fmt::Display) -> String {
    format!("@@i18n:{}", serde_json::json!([k, a0.to_string()]))
}

#[allow(dead_code)]
pub(crate) fn fmt2(
    k: &str,
    a0: impl std::fmt::Display,
    a1: impl std::fmt::Display,
) -> String {
    format!(
        "@@i18n:{}",
        serde_json::json!([k, a0.to_string(), a1.to_string()])
    )
}

#[allow(dead_code)]
pub(crate) fn fmt3(
    k: &str,
    a0: impl std::fmt::Display,
    a1: impl std::fmt::Display,
    a2: impl std::fmt::Display,
) -> String {
    format!(
        "@@i18n:{}",
        serde_json::json!([k, a0.to_string(), a1.to_string(), a2.to_string()])
    )
}

#[allow(dead_code)]
pub(crate) fn join(items: &[String]) -> String {
    if items.is_empty() {
        return String::new();
    }
    if items.len() == 1 {
        return items[0].clone();
    }
    format!("@@i18n_join:{}", serde_json::json!(items))
}
