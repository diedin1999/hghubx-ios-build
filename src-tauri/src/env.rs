//! HGhubX 环境变量：新名称优先，旧前缀仅作为升级兼容入口。

use once_cell::sync::Lazy;
use std::sync::RwLock;

#[derive(Clone, Debug)]
pub(crate) struct ProxyEnvSnapshot {
    pub(crate) proxy_override: Option<String>,
    pub(crate) env_proxy_set: bool,
}

static PROXY_ENV_CACHE: Lazy<RwLock<Option<ProxyEnvSnapshot>>> = Lazy::new(|| RwLock::new(None));

pub fn var(suffix: &str) -> Option<String> {
    read_with(suffix, |key| std::env::var(key).ok())
}

fn read_with(suffix: &str, mut read: impl FnMut(&str) -> Option<String>) -> Option<String> {
    read(&format!("HGHUBX_{suffix}")).or_else(|| read(&format!("HGHUB_{suffix}")))
}

fn read_proxy_env_snapshot() -> ProxyEnvSnapshot {
    let proxy_override = var("PROXY")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let env_proxy_set = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ]
    .iter()
    .any(|key| std::env::var(key).ok().is_some_and(|v| !v.trim().is_empty()));
    ProxyEnvSnapshot {
        proxy_override,
        env_proxy_set,
    }
}

/// Cached process proxy environment snapshot (`HGHUBX_PROXY`/`HGHUB_PROXY` + `HTTP(S)/ALL_PROXY`).
/// Invalidated via [`clear_proxy_env_snapshot`] on transport refresh / proxy healing so hot HTTP
/// paths avoid repeated `std::env::var()` syscalls and `format!` allocations per request.
pub(crate) fn proxy_env_snapshot() -> ProxyEnvSnapshot {
    if let Ok(guard) = PROXY_ENV_CACHE.read() {
        if let Some(ref snap) = *guard {
            return snap.clone();
        }
    }
    let fresh = read_proxy_env_snapshot();
    if let Ok(mut guard) = PROXY_ENV_CACHE.write() {
        *guard = Some(fresh.clone());
    }
    fresh
}

pub(crate) fn clear_proxy_env_snapshot() {
    if let Ok(mut guard) = PROXY_ENV_CACHE.write() {
        *guard = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_names_take_precedence_and_legacy_names_remain_supported() {
        for suffix in [
            "PROXY",
            "STRICT",
            "TEST_COVER_URL",
            "TEST_MEDIA_URL",
            "TEST_MEDIA_OUTPUT",
        ] {
            let current = format!("HGHUBX_{suffix}");
            let legacy = format!("HGHUB_{suffix}");
            let resolve = |new: Option<&str>, old: Option<&str>| {
                read_with(suffix, |key| {
                    if key == current {
                        new.map(str::to_owned)
                    } else if key == legacy {
                        old.map(str::to_owned)
                    } else {
                        panic!("unexpected environment variable: {key}")
                    }
                })
            };
            assert_eq!(resolve(None, None), None);
            assert_eq!(resolve(None, Some("old")), Some("old".to_owned()));
            assert_eq!(resolve(Some("new"), None), Some("new".to_owned()));
            assert_eq!(resolve(Some("new"), Some("old")), Some("new".to_owned()));
            // 显式设置的新变量（包括空值）不能被旧配置覆盖。
            assert_eq!(resolve(Some(""), Some("old")), Some(String::new()));
        }
    }
}
