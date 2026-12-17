//! GitHub Releases update check, Android APK download, and SHA-256 verification.

use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

const REPO: &str = "zxsos/HGhubX";
const TV_APK_PREFIX: &str = "hghubx-tv-update";
const TV_APK_PART: &str = "hghubx-tv-update.apk.part";
const MAX_APK_BYTES: u64 = 200 * 1024 * 1024;

/// 内置精简 GitHub Release 下载加速前缀（仅保留 2 个高可用节点 + 官方直连兜底），
/// 供桌面端（Windows / macOS / Linux）、Android 标准版与 Android TV 版共用；
/// 仅用于下载已由官方 GitHub 元数据锁定大小与 SHA-256（桌面端另经内置公钥验签）的产物。
const RELEASE_MIRROR_PREFIXES: &[&str] = &[
    "https://gh-proxy.com/",
    "https://ghfast.top/",
];

#[cfg(target_os = "android")]
mod android;
#[cfg(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos"))))]
pub(crate) mod desktop;
mod fallback;
#[cfg(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos"))))]
mod github;

fn is_github_rate_limited(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 403 | 429)
}

struct DownloadControl {
    sequence: AtomicU64,
    signal: Notify,
}

impl DownloadControl {
    fn new() -> Self {
        Self { sequence: AtomicU64::new(0), signal: Notify::new() }
    }

    fn begin(&self) -> u64 {
        let seq = self.sequence.fetch_add(1, Ordering::AcqRel) + 1;
        self.signal.notify_waiters();
        seq
    }

    fn ensure_active(&self, seq: u64) -> Result<(), String> {
        if self.sequence.load(Ordering::Acquire) == seq {
            Ok(())
        } else {
            Err(crate::i18n_err::key("tv.downloadCanceled"))
        }
    }

    async fn cancelled(&self, seq: u64) {
        loop {
            let notice = self.signal.notified();
            tokio::pin!(notice);
            notice.as_mut().enable();
            if self.ensure_active(seq).is_err() {
                return;
            }
            notice.await;
        }
    }
}

static TV_DOWNLOAD: Lazy<DownloadControl> = Lazy::new(DownloadControl::new);

fn ver_parts(v: &str) -> Vec<u64> {
    v.trim()
        .trim_start_matches(['v', 'V'])
        .split(['.', '-', '+'])
        .map(|s| s.trim().parse::<u64>().unwrap_or(0))
        .collect()
}

/// 只比较数字段：`v1.2.0` > `1.1.9`；解析不出的段按 0 处理。
fn is_newer(latest: &str, current: &str) -> bool {
    let (a, b) = (ver_parts(latest), ver_parts(current));
    for i in 0..a.len().max(b.len()) {
        let x = *a.get(i).unwrap_or(&0);
        let y = *b.get(i).unwrap_or(&0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// 从 tag / name 里取出 `x.y.z`。
///
/// 我们的 tag 是 `hgfix-1.2.1-r5`，上游是 `v1.2.0`，release name 是 `HGhubX 1.2.1+hg.1`。
/// 直接拿去比会从第一位就判负（`hgfix-1` 解析成 0），所以先抠出版本号。
fn version_in(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if !chars[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        let mut dots = 0;
        let mut j = i;
        while j < chars.len() && (chars[j].is_ascii_digit() || (chars[j] == '.' && dots < 2)) {
            if chars[j] == '.' {
                dots += 1;
            }
            j += 1;
        }
        if dots == 2 {
            return chars[start..j].iter().collect();
        }
        i = j.max(i + 1);
    }
    String::new()
}

fn release_version(tag: &str) -> String {
    let found = version_in(tag);
    if found.is_empty() {
        tag.trim_start_matches("tv-")
            .trim_start_matches(['v', 'V'])
            .to_string()
    } else {
        found
    }
}

fn stable_version(version: &str) -> bool {
    let mut parts = version.split('.');
    (0..3).all(|_| {
        parts.next().is_some_and(|part| {
            !part.is_empty()
                && (part == "0" || !part.starts_with('0'))
                && part.bytes().all(|b| b.is_ascii_digit())
                && part.parse::<u64>().is_ok()
        })
    }) && parts.next().is_none()
}

fn standard_version(version: &str) -> bool {
    match version.split_once("+hg.") {
        Some((base, build)) => {
            stable_version(base)
                && !build.is_empty()
                && build.bytes().all(|byte| byte.is_ascii_digit())
                && build.parse::<u64>().is_ok()
        }
        None => stable_version(version),
    }
}

fn standard_release_version(release: &Value) -> Option<&str> {
    if release.get("draft").and_then(Value::as_bool) != Some(false)
        || release.get("prerelease").and_then(Value::as_bool) != Some(false)
    {
        return None;
    }
    release.get("tag_name").and_then(Value::as_str)?.strip_prefix('v').filter(|part| standard_version(part))
}

fn no_standard_update(current: &str) -> Value {
    json!({ "current": current, "latest": "", "has_update": false,
        "url": format!("https://github.com/{REPO}/releases") })
}

fn official_release_asset<'a>(release: &'a Value, tag: &str, name: &str) -> Option<&'a Value> {
    let expected = format!("https://github.com/{REPO}/releases/download/{tag}/{name}");
    release.get("assets")?.as_array()?.iter().find(|asset|
        asset.get("name").and_then(Value::as_str) == Some(name)
            && asset.get("browser_download_url").and_then(Value::as_str) == Some(expected.as_str()))
}

fn parse_sha256_digest(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let hex = trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("SHA256:"))
        .unwrap_or(trimmed)
        .trim();
    if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

async fn get_with_doh_fallback(
    url: &str,
    timeout: Duration,
    accept: Option<&str>,
) -> Result<reqwest::Response, String> {
    match crate::net::get_with_dns(url, timeout, accept, None, false).await {
        Ok(resp) => Ok(resp),
        Err(first_err) => {
            let can_fallback = url::Url::parse(url).ok().is_some_and(|target| {
                !crate::net::proxy_active(&target) && crate::media_dns::eligible(&target, &first_err)
            });
            if can_fallback {
                crate::net::get_with_dns(url, timeout, accept, None, true).await
            } else {
                Err(first_err)
            }
        }
    }
}

const MAX_RELEASE_NOTES_CHARS: usize = 32_768;

fn build_release_payload<F>(v: &Value, current: &str, rank: F) -> Value
where
    F: Fn(&str) -> u8,
{
    let tag = v
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let html = v
        .get("html_url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("https://github.com/{REPO}/releases"));
    let notes = v.get("body").and_then(Value::as_str).unwrap_or("");
    let latest = release_version(&tag);
    let assets = v
        .get("assets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let asset = assets
        .iter()
        .filter_map(|a| {
            let name = a.get("name").and_then(Value::as_str)?;
            let url = a.get("browser_download_url").and_then(Value::as_str)?;
            let score = rank(name);
            if score == 0 {
                return None;
            }
            let size = a.get("size").and_then(Value::as_u64);
            let sha256 = a
                .get("digest")
                .and_then(Value::as_str)
                .and_then(parse_sha256_digest);
            Some((score, name.to_string(), url.to_string(), size, sha256))
        })
        .max_by_key(|(score, _, _, _, _)| *score);
    let cmp_target = if tag.contains("+hg.") { &tag } else { &latest };
    let mut payload = json!({
        "current": current,
        "latest": tag.strip_prefix('v').filter(|version| version.contains("+hg.")).unwrap_or(&latest),
        "tag": tag,
        "has_update": !latest.is_empty() && is_newer(cmp_target, current),
        "asset": asset.map(|(_, name, url, size, sha256)| json!({
            "name": name,
            "url": url,
            "size": size,
            "sha256": sha256,
        })),
        "url": html,
        "name": v.get("name").and_then(Value::as_str).unwrap_or(""),
        "published_at": v.get("published_at").and_then(Value::as_str).unwrap_or(""),
        "notes": notes.chars().take(MAX_RELEASE_NOTES_CHARS).collect::<String>(),
    });
    if standard_release_version(v).is_some_and(stable_version)
        && official_release_asset(v, &tag, "latest.json").is_some()
    {
        payload["desktop_update"] = Value::Bool(true);
    }
    payload
}

/// 对比 GitHub Release 的 tag 与当前版本（优先 REST API，遇 403/429 限流自动回退官方 `github.com` 静态路径）。
pub async fn check_for_edition(
    edition: Option<&str>,
    current_override: Option<&str>,
) -> Result<Value, String> {
    if edition == Some("tv") {
        return check_tv(current_override).await;
    }
    let current = env!("CARGO_PKG_VERSION").to_string();
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let resp = get_with_doh_fallback(
        &url,
        Duration::from_secs(12),
        Some("application/vnd.github+json"),
    )
    .await?;

    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(no_standard_update(&current));
    }
    let v: Value = if is_github_rate_limited(status) {
        let Some(fallback_release) = fallback::fetch_standard_release_for_check(asset_rank).await? else {
            return Ok(no_standard_update(&current));
        };
        fallback_release
    } else if !status.is_success() {
        return Err(crate::i18n_err::fmt1("error.updateGithubHttp", status.as_u16()));
    } else {
        resp.json().await.map_err(|e| crate::net::err_text(&e))?
    };

    if standard_release_version(&v).is_none() {
        return Ok(no_standard_update(&current));
    }
    Ok(build_release_payload(&v, &current, asset_rank))
}

fn is_tv_release(v: &Value) -> bool {
    if v.get("draft").and_then(Value::as_bool).unwrap_or(false)
        || v.get("prerelease").and_then(Value::as_bool).unwrap_or(false)
    {
        return false;
    }
    let tag = v.get("tag_name").and_then(Value::as_str).unwrap_or("");
    if tag.starts_with("tv-v") {
        return true;
    }
    v.get("assets")
        .and_then(Value::as_array)
        .is_some_and(|assets| {
            assets.iter().any(|a| {
                a.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|n| {
                        let lower = n.to_ascii_lowercase();
                        lower.starts_with("hghubx-tv_") && lower.ends_with(".apk")
                    })
            })
        })
}

async fn check_tv(current_override: Option<&str>) -> Result<Value, String> {
    let default_ver = option_env!("HGHUBX_APP_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"));
    let current = current_override
        .map(version_in)
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default_ver.to_string());
    let url = format!("https://api.github.com/repos/{REPO}/releases?per_page=30");
    let resp = get_with_doh_fallback(
        &url,
        Duration::from_secs(12),
        Some("application/vnd.github+json"),
    )
    .await?;

    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(json!({
            "current": current, "latest": "", "has_update": false,
            "url": format!("https://github.com/{REPO}/releases"),
        }));
    }
    if is_github_rate_limited(status) {
        let Some(chosen) = fallback::fetch_tv_release_for_check(tv_asset_rank).await? else {
            return Ok(json!({
                "current": current, "latest": "", "has_update": false,
                "url": format!("https://github.com/{REPO}/releases"),
            }));
        };
        return Ok(build_release_payload(&chosen, &current, tv_asset_rank));
    }
    if !status.is_success() {
        return Err(crate::i18n_err::fmt1("error.updateGithubHttp", status.as_u16()));
    }

    let list: Vec<Value> = resp.json().await.map_err(|e| crate::net::err_text(&e))?;
    let mut best: Option<(String, Value)> = None;
    for item in list {
        if !is_tv_release(&item) {
            continue;
        }
        let ver = release_version(item.get("tag_name").and_then(Value::as_str).unwrap_or(""));
        if ver.is_empty() {
            continue;
        }
        if best.as_ref().is_none_or(|(best_ver, _)| is_newer(&ver, best_ver)) {
            best = Some((ver, item));
        }
    }
    let Some((_, chosen)) = best else {
        return Ok(json!({
            "current": current, "latest": "", "has_update": false,
            "url": format!("https://github.com/{REPO}/releases"),
        }));
    };
    Ok(build_release_payload(&chosen, &current, tv_asset_rank))
}

/// 标准版安装包优先级，数字越大越优先。
///
/// 安卓的 release 里同时有 arm64 / arm(v7) / x86_64 三个 apk，光看「是不是 apk」
/// 会先撞上 armv7 那个，64 位机器就降到 32 位跑了。所以按架构给分，取最高。
#[cfg(target_os = "android")]
use android::asset_rank;

#[cfg(not(target_os = "android"))]
fn asset_rank(name: &str) -> u8 {
    let n = name.to_ascii_lowercase();
    if cfg!(target_os = "windows") {
        if n.ends_with(".exe") { 3 } else { 0 }
    } else if cfg!(target_os = "macos") {
        if n.ends_with(".dmg") { 3 } else { 0 }
    } else if cfg!(target_os = "ios") {
        if n.ends_with(".ipa") { 3 } else { 0 }
    } else if cfg!(target_env = "ohos") {
        if n.ends_with(".hap") { 3 } else { 0 }
    } else if cfg!(all(target_os = "linux", not(target_env = "ohos"))) {
        let prefer_rpm = linux_prefers_rpm();
        if n.ends_with(".rpm") {
            if prefer_rpm { 4 } else { 2 }
        } else if n.ends_with(".deb") {
            if prefer_rpm { 3 } else { 4 }
        } else if n.ends_with(".appimage") {
            2
        } else {
            0
        }
    } else {
        0
    }
}

#[cfg(not(target_os = "android"))]
fn linux_prefers_rpm() -> bool {
    if !cfg!(all(target_os = "linux", not(target_env = "ohos"))) {
        return false;
    }
    if let Ok(content) = std::fs::read_to_string("/etc/os-release") {
        for line in content.lines() {
            let trimmed = line.trim();
            let value = trimmed
                .strip_prefix("ID=")
                .or_else(|| trimmed.strip_prefix("ID_LIKE="));
            if let Some(raw) = value {
                let lower = raw.trim_matches('"').to_ascii_lowercase();
                if lower.split_whitespace().any(|tok| {
                    matches!(
                        tok,
                        "fedora" | "rhel" | "centos" | "rocky" | "almalinux" | "suse" | "opensuse"
                    )
                }) {
                    return true;
                }
            }
        }
    }
    std::path::Path::new("/usr/bin/rpm").exists()
        && !std::path::Path::new("/usr/bin/dpkg").exists()
}

fn tv_asset_rank(name: &str) -> u8 {
    tv_asset_rank_for_arch(name, std::env::consts::ARCH)
}

fn tv_asset_rank_for_arch(name: &str, arch: &str) -> u8 {
    let n = name.to_ascii_lowercase();
    if !n.starts_with("hghubx-tv_") || !n.ends_with(".apk") {
        return 0;
    }
    let is_arm64 = n.contains("arm64") || n.contains("aarch64");
    let is_x86_64 = n.contains("x86_64");
    let is_x86 = !is_x86_64 && n.contains("x86");
    let is_universal = n.contains("universal");
    let is_arm32 = !is_arm64
        && !is_x86_64
        && !is_x86
        && !is_universal
        && (n.contains("_arm") || n.contains("armv7") || n.contains("armeabi"));
    match arch {
        "aarch64" => {
            if is_arm64 { 4 } else if is_universal { 3 } else if is_arm32 { 2 } else { 0 }
        }
        "arm" => {
            if is_arm32 { 4 } else if is_universal { 3 } else { 0 }
        }
        "x86_64" => {
            if is_x86_64 { 4 } else if is_universal { 3 } else { 0 }
        }
        _ => if is_universal { 3 } else { 1 },
    }
}

fn safe_release_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
}

fn validate_tv_apk_url(raw: &str) -> Result<url::Url, String> {
    let target = crate::network_policy::parse_target(raw)?;
    if target.scheme() != "https"
        || target.host_str() != Some("github.com")
        || target.port().is_some()
        || target.query().is_some()
        || target.fragment().is_some()
    {
        return Err(crate::i18n_err::key("error.updateTvOfficialUrlOnly"));
    }
    let segments: Vec<&str> = target
        .path_segments()
        .map(|s| s.collect())
        .unwrap_or_default();
    if segments.len() != 6
        || segments[0] != "zxsos"
        || segments[1] != "HGhubX"
        || segments[2] != "releases"
        || segments[3] != "download"
    {
        return Err(crate::i18n_err::key("error.updateInvalidReleaseAssetUrl"));
    }
    let (tag, filename) = (segments[4], segments[5]);
    let lower_file = filename.to_ascii_lowercase();
    if !safe_release_segment(tag)
        || !(tag.starts_with("tv-v") || tag.starts_with('v'))
        || !safe_release_segment(filename)
        || !lower_file.starts_with("hghubx-tv_")
        || !lower_file.ends_with(".apk")
    {
        return Err(crate::i18n_err::key("error.updateUntrustedAssetName"));
    }
    Ok(target)
}

async fn get_official_once(
    target: &url::Url,
    timeout: Duration,
    accept: &str,
    public_dns: bool,
) -> Result<reqwest::Response, String> {
    // The shared client resolves/pins each host and never follows redirects implicitly.
    let (pinned, client) = crate::net::client_for_dns(target.as_str(), public_dns).await?;
    client
        .get(pinned)
        .timeout(timeout)
        .header("Accept", accept)
        .send()
        .await
        .map_err(|err| crate::net::err_text(&err))
}

async fn get_official_with_doh(
    target: &url::Url,
    timeout: Duration,
    accept: &str,
) -> Result<reqwest::Response, String> {
    match get_official_once(target, timeout, accept, false).await {
        Err(error)
            if !crate::net::proxy_active(target) && crate::media_dns::eligible(target, &error) =>
        {
            get_official_once(target, timeout, accept, true).await
        }
        result => result,
    }
}

/// 官方 GitHub Release 产物直连下载：逐跳校验重定向主机白名单（仅放行官方 CDN）并固定 DNS。
async fn fetch_official_asset(
    url: &url::Url,
    timeout: Duration,
) -> Result<reqwest::Response, String> {
    const MAX_REDIRECTS: usize = 5;
    let mut target = url.clone();
    for hop in 0..=MAX_REDIRECTS {
        let response =
            get_official_with_doh(&target, timeout, "application/octet-stream").await?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(response);
        }
        if hop == MAX_REDIRECTS {
            return Err(crate::i18n_err::key("error.downloadRedirectLimit"));
        }
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| crate::i18n_err::key("error.downloadRedirectMissingLocation"))?;
        let next = crate::network_policy::redirect_target(&target, location)?;
        if next.scheme() != "https"
            || next.port().is_some()
            || next.fragment().is_some()
            || !matches!(
                next.host_str(),
                Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
            )
        {
            return Err(crate::i18n_err::key("error.downloadOfficialRedirectOnly"));
        }
        target = next;
    }
    unreachable!("redirect loop returns after the final hop")
}

enum DownloadCandidate {
    Direct(url::Url),
    Mirror { label: String, url: String },
}

impl DownloadCandidate {
    fn label(&self) -> &str {
        match self {
            Self::Direct(_) => "github.com",
            Self::Mirror { label, .. } => label.as_str(),
        }
    }

    async fn send(&self, timeout: Duration) -> Result<reqwest::Response, String> {
        match self {
            Self::Direct(url) => fetch_official_asset(url, timeout).await,
            Self::Mirror { url, .. } => {
                get_with_doh_fallback(url, timeout, Some("application/octet-stream")).await
            }
        }
    }
}

fn download_candidates(canonical: &url::Url) -> Vec<DownloadCandidate> {
    let direct = DownloadCandidate::Direct(canonical.clone());
    let mirrors: Vec<DownloadCandidate> = RELEASE_MIRROR_PREFIXES
        .iter()
        .filter_map(|prefix| {
            let host = url::Url::parse(prefix).ok()?.host_str()?.to_string();
            Some(DownloadCandidate::Mirror {
                label: host,
                url: format!("{prefix}{}", canonical.as_str()),
            })
        })
        .collect();
    let mut out = Vec::with_capacity(mirrors.len() + 1);
    if crate::net::proxy_active(canonical) {
        out.push(direct);
        out.extend(mirrors);
    } else {
        out.extend(mirrors);
        out.push(direct);
    }
    out
}

pub fn cancel_tv_update() {
    TV_DOWNLOAD.begin();
}

/// 生成带版本号与短 SHA-256 的缓存安装包名，避免国产 ROM（如 HyperOS/MIUI）
/// 的系统安装器对固定同名 `content://` URI 复用旧包缓存或 staging 文件。
fn apk_cache_filename(prefix: &str, version: &str, sha256: &str) -> String {
    let ver: String = version
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let ver = ver.trim_matches(|c| c == '.' || c == '-' || c == '_');
    let ver = if ver.is_empty() { "latest" } else { ver };
    let short_sha: String = sha256
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .take(8)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if short_sha.is_empty() {
        format!("{prefix}-{ver}.apk")
    } else {
        format!("{prefix}-{ver}-{short_sha}.apk")
    }
}

fn remove_stale_apks(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_apk = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(".apk"));
        if is_apk && path.is_file() {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub fn cleanup_tv_updates(cache_dir: &Path) {
    // Both editions use the same directory in their respective app caches.
    #[cfg(target_os = "android")]
    android::cleanup(cache_dir);
    #[cfg(not(target_os = "android"))]
    let _ = std::fs::remove_dir_all(cache_dir.join("updates"));
}

#[tauri::command]
pub async fn download_android_update(
    app: tauri::AppHandle,
    expected_tag: String,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        android::download(&app, &expected_tag, on_progress).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, expected_tag, on_progress);
        Err(crate::i18n_err::key("error.updateAndroidStandardOnly"))
    }
}

#[tauri::command]
pub fn cancel_android_update() {
    #[cfg(target_os = "android")]
    android::cancel();
}

#[tauri::command]
pub async fn desktop_update_capability(app: tauri::AppHandle) -> Option<Value> {
    #[cfg(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos"))))]
    { desktop::capability(app).await }
    #[cfg(not(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos")))))]
    { let _ = app; None }
}

#[tauri::command]
pub fn reserve_desktop_update(app: tauri::AppHandle) -> Result<Value, String> {
    #[cfg(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos"))))]
    { desktop::reserve(&app) }
    #[cfg(not(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos")))))]
    {
        let _ = app;
        Err(crate::i18n_err::key("error.updateInstallMethodUnsupported"))
    }
}

#[tauri::command]
pub async fn install_desktop_update(
    app: tauri::AppHandle,
    expected_tag: String,
    attempt_id: u32,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    #[cfg(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos"))))]
    { desktop::install(app, expected_tag, attempt_id, on_progress).await }
    #[cfg(not(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos")))))]
    {
        let _ = (app, expected_tag, attempt_id, on_progress);
        Err(crate::i18n_err::key("error.updateInstallMethodUnsupported"))
    }
}

#[tauri::command]
pub fn cancel_desktop_update(attempt_id: u32) -> bool {
    #[cfg(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos"))))]
    { desktop::cancel(attempt_id) }
    #[cfg(not(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos")))))]
    { let _ = attempt_id; false }
}

struct ApkTransfer<'a> {
    control: &'a DownloadControl,
    seq: u64,
    source: &'a str,
    attempt: usize,
    total_attempts: usize,
    expected_size: Option<u64>,
    expected_sha256: Option<&'a str>,
    on_progress: &'a tauri::ipc::Channel<Value>,
}

impl ApkTransfer<'_> {
    fn progress(&self, phase: &str, downloaded: u64, total: Option<u64>, percent: Option<u8>) {
        let _ = self.on_progress.send(json!({
            "phase": phase,
            "source": self.source,
            "attempt": self.attempt,
            "totalAttempts": self.total_attempts,
            "downloaded": downloaded,
            "total": total,
            "percent": percent,
        }));
    }

    async fn connect<F>(&self, request: F) -> Result<reqwest::Response, String>
    where
        F: std::future::Future<Output = Result<reqwest::Response, String>>,
    {
        self.control.ensure_active(self.seq)?;
        self.progress("connecting", 0, self.expected_size, Some(0));
        tokio::select! {
            _ = self.control.cancelled(self.seq) => Err(crate::i18n_err::key("tv.downloadCanceled")),
            res = tokio::time::timeout(Duration::from_secs(12), request) => {
                res.map_err(|_| crate::i18n_err::key("error.downloadConnectTimeout"))?
            }
        }
    }
}

async fn stream_apk(
    transfer: &ApkTransfer<'_>,
    mut resp: reqwest::Response,
    part_path: &Path,
    write_error_key: &str,
) -> Result<(u64, String), String> {
    let ApkTransfer { control, seq, expected_size, expected_sha256, .. } = *transfer;
    control.ensure_active(seq)?;

    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let total = expected_size
        .filter(|&n| n > 0)
        .or_else(|| resp.content_length().filter(|&n| n > 0));
    if total.is_some_and(|n| n > MAX_APK_BYTES) {
        return Err(crate::i18n_err::key("error.updatePackageSizeExceeded"));
    }

    let file = std::fs::File::create(part_path)
        .map_err(|_| crate::i18n_err::key("error.updateCacheWriteFailed"))?;
    let mut writer = std::io::BufWriter::with_capacity(256 * 1024, file);
    let mut hasher = ring::digest::Context::new(&ring::digest::SHA256);
    let mut downloaded = 0_u64;
    let mut magic = [0_u8; 4];
    let mut magic_checked = false;
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    loop {
        control.ensure_active(seq)?;
        let next_chunk = tokio::select! {
            _ = control.cancelled(seq) => return Err(crate::i18n_err::key("tv.downloadCanceled")),
            res = tokio::time::timeout(Duration::from_secs(15), resp.chunk()) => {
                res.map_err(|_| crate::i18n_err::key("error.downloadReadTimeout"))?
                    .map_err(|e| crate::net::err_text(&e))?
            }
        };
        let Some(chunk) = next_chunk else {
            break;
        };
        if !magic_checked {
            let prev = (downloaded as usize).min(4);
            let need = 4 - prev;
            let copy_len = need.min(chunk.len());
            magic[prev..prev + copy_len].copy_from_slice(&chunk[..copy_len]);
            if prev + copy_len == 4 {
                if &magic != b"PK\x03\x04" {
                    return Err(crate::i18n_err::key("error.updateInvalidApk"));
                }
                magic_checked = true;
            }
        }
        downloaded = downloaded
            .checked_add(chunk.len() as u64)
            .ok_or_else(|| crate::i18n_err::key("error.updatePackageSizeExceeded"))?;
        if downloaded > MAX_APK_BYTES {
            return Err(crate::i18n_err::key("error.updatePackageSizeExceeded"));
        }
        if expected_size.is_some_and(|exp| exp > 0 && downloaded > exp) {
            return Err(crate::i18n_err::key("error.updateSizeMismatch"));
        }
        hasher.update(&chunk);
        writer
            .write_all(&chunk)
            .map_err(|_| crate::i18n_err::key(write_error_key))?;

        if last_emit.elapsed() >= Duration::from_millis(120) {
            last_emit = Instant::now();
            let percent = total
                .filter(|&t| t > 0)
                .map(|t| ((downloaded.saturating_mul(100)) / t).min(99) as u8);
            transfer.progress("downloading", downloaded, total, percent);
        }
    }

    control.ensure_active(seq)?;
    if !magic_checked || downloaded < 4 {
        return Err(crate::i18n_err::key("error.updatePackageIncomplete"));
    }
    if let Some(exp) = expected_size.filter(|&n| n > 0) {
        if downloaded != exp {
            return Err(crate::i18n_err::fmt2(
                "error.updateBytesIncomplete",
                downloaded,
                exp,
            ));
        }
    }

    transfer.progress("verifying", downloaded, Some(downloaded), Some(100));

    let digest = hasher.finish();
    let actual_sha256 = encode_hex(digest.as_ref());
    if let Some(exp_sha) = expected_sha256 {
        if actual_sha256 != exp_sha {
            return Err(crate::i18n_err::key("error.updateIntegrityVerifyFailed"));
        }
    }
    writer
        .flush()
        .map_err(|_| crate::i18n_err::key(write_error_key))?;
    writer
        .get_ref()
        .sync_all()
        .map_err(|_| crate::i18n_err::key("error.updateCacheWriteFailed"))?;
    Ok((downloaded, actual_sha256))
}

pub async fn download_tv_update(
    app: &tauri::AppHandle,
    url: &str,
    expected_size: Option<u64>,
    expected_sha256: Option<&str>,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    use tauri::Manager;
    let canonical = validate_tv_apk_url(url)?;
    if expected_size.is_some_and(|n| n > MAX_APK_BYTES) {
        return Err(crate::i18n_err::key("error.updatePackageSizeExceeded"));
    }
    let normalized_sha = match expected_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(
            parse_sha256_digest(raw)
                .ok_or_else(|| crate::i18n_err::key("error.updateInvalidDigest"))?,
        ),
        None => None,
    };

    let seq = TV_DOWNLOAD.begin();

    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|_| crate::i18n_err::key("error.updateCacheDirUnavailable"))?;
    let updates_dir = cache_dir.join("updates");
    std::fs::create_dir_all(&updates_dir)
        .map_err(|_| crate::i18n_err::key("error.updateCacheDirUnavailable"))?;
    let tv_version = canonical
        .path_segments()
        .and_then(|mut segments| segments.nth(4))
        .map(release_version)
        .unwrap_or_default();
    let part_path = updates_dir.join(TV_APK_PART);
    let _ = std::fs::remove_file(&part_path);
    remove_stale_apks(&updates_dir);

    let candidates = download_candidates(&canonical);
    let total_attempts = candidates.len();
    let mut failures = Vec::with_capacity(total_attempts);

    for (idx, candidate) in candidates.iter().enumerate() {
        let source_label = candidate.label();
        let transfer = ApkTransfer {
            control: &TV_DOWNLOAD, seq, source: source_label,
            attempt: idx + 1, total_attempts, expected_size,
            expected_sha256: normalized_sha.as_deref(), on_progress: &on_progress,
        };
        let result = async {
            let response = transfer
                .connect(candidate.send(Duration::from_secs(300)))
                .await?;
            stream_apk(&transfer, response, &part_path, "error.updateWriteTvStorageFailed").await
        }.await;
        match result {
            Ok((bytes, sha256)) => {
                if let Err(err) = TV_DOWNLOAD.ensure_active(seq) {
                    let _ = std::fs::remove_file(&part_path);
                    return Err(err);
                }
                let final_path =
                    updates_dir.join(apk_cache_filename(TV_APK_PREFIX, &tv_version, &sha256));
                remove_stale_apks(&updates_dir);
                std::fs::rename(&part_path, &final_path)
                    .map_err(|_| crate::i18n_err::key("error.updatePreparePackageFailed"))?;
                transfer.progress("ready", bytes, Some(bytes), Some(100));
                crate::playback_log::record(
                    "updater.tv_downloaded",
                    json!({
                        "source": source_label,
                        "bytes": bytes,
                        "sha256_verified": normalized_sha.is_some(),
                    }),
                );
                return Ok(json!({
                    "ok": true,
                    "size": bytes,
                    "sha256": sha256,
                    "source": source_label,
                }));
            }
            Err(err) => {
                let _ = std::fs::remove_file(&part_path);
                if TV_DOWNLOAD.ensure_active(seq).is_err() || err == "tv.downloadCanceled" {
                    return Err(crate::i18n_err::key("tv.downloadCanceled"));
                }
                failures.push(crate::i18n_err::fmt2(
                    "error.remoteSourceAttempt",
                    source_label,
                    &err,
                ));
            }
        }
    }

    Err(crate::i18n_err::fmt1(
        "error.updateDownloadFailed",
        crate::i18n_err::join(&failures),
    ))
}

#[cfg(test)]
mod tests {
    use super::{is_newer, version_in};

    #[test]
    fn compares_versions() {
        assert!(is_newer("v1.0.2", "1.0.1"));
        assert!(is_newer("v1.1", "1.0.9"));
        assert!(is_newer("1.0.10", "1.0.9"));
        assert!(!is_newer("v1.0.1", "1.0.1"));
        assert!(!is_newer("v0.9.9", "1.0.1"));
        assert!(!is_newer("", "1.0.1"));
    }
    /// tag 不是纯版本号：`hgfix-1.2.1-r5` 整串拿去比会从第一位判负（`hgfix-1` 解析成 0），
    /// 结果就是「永远没有新版本」。所以先抠出 `x.y.z` 再比。
    #[test]
    fn reads_version_out_of_tag() {
        assert_eq!(version_in("hgfix-1.2.1-r5"), "1.2.1");
        assert_eq!(version_in("v1.2.0"), "1.2.0");
        assert_eq!(version_in("HGhubX 1.2.1+hg.1"), "1.2.1");
        assert_eq!(version_in("release-notes"), "");
        assert!(is_newer(&version_in("hgfix-1.2.2-r6"), "1.2.1+hg.1"));
        assert!(is_newer(&version_in("hgfix-1.10.0-r9"), "1.9.9+hg.1"));
        assert!(!is_newer(&version_in("hgfix-1.2.1-r5"), "1.2.1+hg.1"));
    }
}
