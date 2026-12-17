//! Official updater catalogue transport (`api.github.com` metadata lookup).
//! Uses the common DNS-pinning/network policy and never follows redirects.

use super::{get_official_with_doh, REPO};
use std::time::Duration;
use url::Url;

pub(super) async fn latest() -> Result<reqwest::Response, String> {
    let url = Url::parse(&format!("https://api.github.com/repos/{REPO}/releases/latest"))
        .expect("official release API URL");
    // The catalogue endpoint is fixed and not allowed to redirect.
    get_official_with_doh(&url, Duration::from_secs(12), "application/vnd.github+json").await
}
