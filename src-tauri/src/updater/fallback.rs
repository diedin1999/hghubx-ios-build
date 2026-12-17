//! Rate-limit fallback for GitHub Releases when `api.github.com` returns HTTP 403/429
//! (e.g. shared proxy/VPN exit IPs exhausting the 60 req/hr unauthenticated API quota).
//!
//! Only contacts official `https://github.com/zxsos/HGhubX/...` endpoints and strictly
//! restricts CDN redirects to `release-assets.githubusercontent.com` and
//! `objects.githubusercontent.com` via the shared DNS-pinned client.

use super::{
    is_newer, parse_sha256_digest, release_version, safe_release_segment, stable_version,
    standard_version, MAX_APK_BYTES, REPO,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;
use url::Url;

const RELEASE_HOST: &str = "github.com";
const MAX_REDIRECTS: usize = 5;
const MAX_SHA256SUMS_BYTES: usize = 64 * 1024;
const MAX_ATOM_BYTES: usize = 512 * 1024;

#[derive(Clone, Debug)]
struct AtomEntry {
    tag: String,
    title: String,
    updated: String,
    body: String,
}

fn is_redirect(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308)
}

fn official_asset_redirect_ok(next: &Url) -> bool {
    next.scheme() == "https"
        && next.port().is_none()
        && next.fragment().is_none()
        && matches!(
            next.host_str(),
            Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
        )
}

async fn send_once(
    method: reqwest::Method,
    target: &Url,
    timeout: Duration,
    accept: &str,
    public_dns: bool,
) -> Result<reqwest::Response, String> {
    let (pinned, client) = crate::net::client_for_dns(target.as_str(), public_dns).await?;
    client
        .request(method, pinned)
        .timeout(timeout)
        .header("Accept", accept)
        .send()
        .await
        .map_err(|err| crate::net::err_text(&err))
}

async fn send_official(
    method: reqwest::Method,
    target: &Url,
    timeout: Duration,
    accept: &str,
) -> Result<reqwest::Response, String> {
    match send_once(method.clone(), target, timeout, accept, false).await {
        Err(error)
            if !crate::net::proxy_active(target) && crate::media_dns::eligible(target, &error) =>
        {
            send_once(method, target, timeout, accept, true).await
        }
        result => result,
    }
}

async fn read_capped_text(mut resp: reqwest::Response, max_bytes: usize) -> Result<String, String> {
    let mut buf = Vec::new();
    loop {
        let chunk = tokio::time::timeout(Duration::from_secs(12), resp.chunk())
            .await
            .map_err(|_| crate::i18n_err::key("error.downloadReadTimeout"))?
            .map_err(|err| crate::net::err_text(&err))?;
        let Some(chunk) = chunk else {
            break;
        };
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(crate::i18n_err::key("error.updatePackageSizeExceeded"));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn send_release_asset(
    method: reqwest::Method,
    tag: &str,
    filename: &str,
    timeout: Duration,
    accept: &str,
) -> Result<reqwest::Response, String> {
    if !safe_release_segment(tag) || !safe_release_segment(filename) {
        return Err(crate::i18n_err::key("error.updateInvalidReleaseAssetUrl"));
    }
    let mut target = Url::parse(&format!(
        "https://{RELEASE_HOST}/{REPO}/releases/download/{tag}/{filename}"
    ))
    .map_err(|_| crate::i18n_err::key("error.updateInvalidAssetUrl"))?;
    for hop in 0..=MAX_REDIRECTS {
        let response = send_official(method.clone(), &target, timeout, accept).await?;
        if !is_redirect(response.status()) {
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
        if !official_asset_redirect_ok(&next) {
            return Err(crate::i18n_err::key("error.downloadOfficialRedirectOnly"));
        }
        target = next;
    }
    unreachable!("redirect loop returns after the final hop")
}

async fn fetch_sha256sums(tag: &str) -> Result<Vec<(String, String)>, String> {
    let resp = send_release_asset(
        reqwest::Method::GET,
        tag,
        "SHA256SUMS.txt",
        Duration::from_secs(12),
        "text/plain",
    )
    .await?;
    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(Vec::new());
    }
    if !status.is_success() {
        return Err(crate::i18n_err::fmt1("error.updateGithubHttp", status.as_u16()));
    }
    let text = read_capped_text(resp, MAX_SHA256SUMS_BYTES).await?;
    Ok(parse_sha256sums(&text))
}

async fn probe_asset_size(tag: &str, filename: &str) -> Option<u64> {
    let resp = send_release_asset(
        reqwest::Method::HEAD,
        tag,
        filename,
        Duration::from_secs(10),
        "application/octet-stream",
    )
    .await
    .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.content_length()
        .filter(|size| (1..=MAX_APK_BYTES).contains(size))
}

fn parse_sha256sums(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((raw_hash, rest)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        let Some(sha256) = parse_sha256_digest(raw_hash) else {
            continue;
        };
        let name = rest.trim().trim_start_matches('*').trim_start_matches("./");
        if !safe_release_segment(name) || !seen.insert(name.to_string()) {
            continue;
        }
        out.push((name.to_string(), sha256));
    }
    out
}

fn decode_xml_entities(raw: &str) -> String {
    raw.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

fn html_to_plain_text(html: &str) -> String {
    let decoded = decode_xml_entities(html);
    let mut out = String::with_capacity(decoded.len().min(4096));
    let mut rest = decoded.as_str();
    while let Some(lt) = rest.find('<') {
        out.push_str(&rest[..lt]);
        let after = &rest[lt + 1..];
        let starts_tag = after
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'/' || *b == b'!');
        let Some(gt) = starts_tag.then(|| after.find('>')).flatten() else {
            out.push('<');
            rest = after;
            continue;
        };
        let tag = after[..gt].trim();
        let is_closing = tag.starts_with('/');
        let name = tag
            .trim_start_matches('/')
            .split(|c: char| c.is_ascii_whitespace() || c == '/')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if !is_closing {
            match name.as_str() {
                "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                    let level = (name.as_bytes()[1] - b'0') as usize;
                    if !out.is_empty() && !out.ends_with('\n') {
                        out.push('\n');
                    }
                    if !out.is_empty() && !out.ends_with("\n\n") {
                        out.push('\n');
                    }
                    for _ in 0..level {
                        out.push('#');
                    }
                    out.push(' ');
                }
                "li" => {
                    if !out.is_empty() && !out.ends_with('\n') {
                        out.push('\n');
                    }
                    out.push_str("- ");
                }
                "br" => {
                    if !out.ends_with('\n') {
                        out.push('\n');
                    }
                }
                _ => {}
            }
        } else {
            match name.as_str() {
                "p" | "blockquote" | "pre" => {
                    if !out.ends_with('\n') {
                        out.push('\n');
                    }
                    if !out.ends_with("\n\n") {
                        out.push('\n');
                    }
                }
                "li" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "div" => {
                    if !out.ends_with('\n') {
                        out.push('\n');
                    }
                }
                _ => {}
            }
        }
        rest = &after[gt + 1..];
    }
    out.push_str(rest);
    let cleaned = decode_xml_entities(&out);
    let mut lines: Vec<&str> = Vec::new();
    let mut prev_blank = true;
    for line in cleaned.lines() {
        let t = line.trim();
        if t.is_empty() {
            if !prev_blank {
                lines.push("");
                prev_blank = true;
            }
        } else {
            lines.push(t);
            prev_blank = false;
        }
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

fn extract_tag_text<'a>(block: &'a str, tag: &str) -> Option<&'a str> {
    let open_prefix = format!("<{tag}");
    let mut search = block;
    while let Some(pos) = search.find(&open_prefix) {
        let after_open = &search[pos + open_prefix.len()..];
        let boundary_ok = after_open
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/');
        if !boundary_ok {
            search = after_open;
            continue;
        }
        let gt = after_open.find('>')?;
        if after_open[..gt].trim_end().ends_with('/') {
            return Some("");
        }
        let body = &after_open[gt + 1..];
        let close = format!("</{tag}>");
        let end = body.find(&close)?;
        return Some(&body[..end]);
    }
    None
}

fn extract_entry_release_tag(entry: &str) -> Option<String> {
    let head = entry.split("<content").next().unwrap_or(entry);
    let prefix = format!("https://{RELEASE_HOST}/{REPO}/releases/tag/");
    let idx = head.find(&prefix)?;
    let rest = &head[idx + prefix.len()..];
    let end = rest.find(['"', '\'', '<', ' ', '?'])?;
    let raw_tag = rest[..end].replace("%2B", "+").replace("%2b", "+");
    safe_release_segment(&raw_tag).then_some(raw_tag)
}

fn parse_atom_entries(xml: &str) -> Vec<AtomEntry> {
    let mut entries = Vec::new();
    let mut cursor = xml;
    while let Some(start) = cursor.find("<entry>") {
        let rest = &cursor[start + "<entry>".len()..];
        let Some(end) = rest.find("</entry>") else {
            break;
        };
        let block = &rest[..end];
        cursor = &rest[end + "</entry>".len()..];
        let Some(tag) = extract_entry_release_tag(block) else {
            continue;
        };
        let title = extract_tag_text(block, "title")
            .map(decode_xml_entities)
            .unwrap_or_else(|| tag.clone());
        let updated = extract_tag_text(block, "updated")
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let body = extract_tag_text(block, "content")
            .map(html_to_plain_text)
            .unwrap_or_default();
        entries.push(AtomEntry {
            tag,
            title,
            updated,
            body,
        });
    }
    entries
}

async fn fetch_atom_entries() -> Result<Vec<AtomEntry>, String> {
    let url = Url::parse(&format!("https://{RELEASE_HOST}/{REPO}/releases.atom"))
        .expect("official release Atom URL");
    let resp = send_official(
        reqwest::Method::GET,
        &url,
        Duration::from_secs(12),
        "application/atom+xml, application/xml, text/xml",
    )
    .await?;
    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(Vec::new());
    }
    if !status.is_success() {
        return Err(crate::i18n_err::fmt1("error.updateGithubHttp", status.as_u16()));
    }
    let xml = read_capped_text(resp, MAX_ATOM_BYTES).await?;
    Ok(parse_atom_entries(&xml))
}

async fn resolve_latest_standard_tag() -> Result<Option<String>, String> {
    let url = Url::parse(&format!("https://{RELEASE_HOST}/{REPO}/releases/latest"))
        .expect("official release latest URL");
    let resp = send_official(
        reqwest::Method::GET,
        &url,
        Duration::from_secs(12),
        "text/html",
    )
    .await?;
    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !is_redirect(status) {
        if status.is_success() {
            return Ok(None);
        }
        return Err(crate::i18n_err::fmt1("error.updateGithubHttp", status.as_u16()));
    }
    let location = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| crate::i18n_err::key("error.downloadRedirectMissingLocation"))?;
    let next = crate::network_policy::redirect_target(&url, location)?;
    if next.scheme() != "https"
        || next.host_str() != Some(RELEASE_HOST)
        || next.port().is_some()
        || next.fragment().is_some()
    {
        return Err(crate::i18n_err::key("error.downloadOfficialRedirectOnly"));
    }
    let segments: Vec<&str> = next
        .path_segments()
        .map(|parts| parts.collect())
        .unwrap_or_default();
    if segments == ["zxsos", "HGhubX", "releases"] {
        return Ok(None);
    }
    if segments.len() != 5
        || segments[0] != "zxsos"
        || segments[1] != "HGhubX"
        || segments[2] != "releases"
        || segments[3] != "tag"
    {
        return Err(crate::i18n_err::key("error.updateInvalidReleaseAssetUrl"));
    }
    let tag = segments[4].replace("%2B", "+").replace("%2b", "+");
    if !safe_release_segment(&tag) || !tag.strip_prefix('v').is_some_and(standard_version) {
        return Ok(None);
    }
    Ok(Some(tag))
}

async fn build_synthetic_release(
    tag: &str,
    atom: Option<&AtomEntry>,
    sums: Vec<(String, String)>,
    probe_names: &[String],
) -> Value {
    let mut sizes: HashMap<String, u64> = HashMap::new();
    for name in probe_names {
        if !sums.iter().any(|(candidate, _)| candidate == name) || sizes.contains_key(name) {
            continue;
        }
        if let Some(size) = probe_asset_size(tag, name).await {
            sizes.insert(name.clone(), size);
        }
    }
    let assets: Vec<Value> = sums
        .into_iter()
        .map(|(name, sha256)| {
            let mut item = json!({
                "name": name,
                "browser_download_url": format!("https://{RELEASE_HOST}/{REPO}/releases/download/{tag}/{name}"),
                "digest": format!("sha256:{sha256}"),
            });
            if let Some(&size) = sizes.get(&name) {
                item["size"] = json!(size);
            }
            item
        })
        .collect();
    json!({
        "tag_name": tag,
        "name": atom.map(|entry| entry.title.as_str()).unwrap_or(tag),
        "draft": false,
        "prerelease": false,
        "html_url": format!("https://{RELEASE_HOST}/{REPO}/releases/tag/{tag}"),
        "published_at": atom.map(|entry| entry.updated.as_str()).unwrap_or(""),
        "body": atom.map(|entry| entry.body.as_str()).unwrap_or(""),
        "assets": assets,
    })
}

/// 标准版检查更新回退：`releases/latest` 302 定位 tag，并行读取 `SHA256SUMS.txt` 与 `releases.atom`，
/// 仅对当前平台命中的单个主产物发一次 `HEAD` 获取体积。
pub(super) async fn fetch_standard_release_for_check<F>(rank: F) -> Result<Option<Value>, String>
where
    F: Fn(&str) -> u8,
{
    let Some(tag) = resolve_latest_standard_tag().await? else {
        return Ok(None);
    };
    let (sums_res, atom_res) = tokio::join!(fetch_sha256sums(&tag), fetch_atom_entries());
    let sums = sums_res.unwrap_or_default();
    let atom = atom_res
        .ok()
        .and_then(|entries| entries.into_iter().find(|entry| entry.tag == tag));
    let mut probe_names = Vec::new();
    if let Some((best_name, _)) = sums
        .iter()
        .filter_map(|(name, _)| {
            let score = rank(name);
            (score > 0).then_some((name, score))
        })
        .max_by_key(|(_, score)| *score)
    {
        probe_names.push(best_name.clone());
    }
    Ok(Some(
        build_synthetic_release(&tag, atom.as_ref(), sums, &probe_names).await,
    ))
}

/// 桌面与 Android 标准版应用内更新回退：不拉取 `releases.atom`，仅按 `SHA256SUMS.txt` 与目标资产 `HEAD`
/// 提供完整摘要与字节大小，保持既有签名与完整性校验边界不变。
#[cfg(any(
    target_os = "android",
    target_os = "windows",
    target_os = "macos",
    all(target_os = "linux", not(target_env = "ohos"))
))]
pub(super) async fn fetch_standard_release_for_download<F>(
    probe_for_version: F,
) -> Result<Option<Value>, String>
where
    F: FnOnce(&str) -> Vec<String>,
{
    let Some(tag) = resolve_latest_standard_tag().await? else {
        return Ok(None);
    };
    let Some(version) = tag.strip_prefix('v') else {
        return Ok(None);
    };
    let sums = fetch_sha256sums(&tag).await?;
    let probe_names = probe_for_version(version);
    Ok(Some(
        build_synthetic_release(&tag, None, sums, &probe_names).await,
    ))
}

/// TV 独立版检查更新回退：解析 `releases.atom` 中最新的正式 `tv-vX.Y.Z` tag，再读 `SHA256SUMS.txt`
/// 并对当前架构命中的单个 APK 发 `HEAD` 获取体积。
pub(super) async fn fetch_tv_release_for_check<F>(rank: F) -> Result<Option<Value>, String>
where
    F: Fn(&str) -> u8,
{
    let entries = fetch_atom_entries().await?;
    let mut best: Option<(String, AtomEntry)> = None;
    for entry in entries {
        let Some(ver_part) = entry.tag.strip_prefix("tv-v") else {
            continue;
        };
        if !stable_version(ver_part) {
            continue;
        }
        let ver = release_version(&entry.tag);
        if ver.is_empty() {
            continue;
        }
        if best
            .as_ref()
            .is_none_or(|(best_ver, _)| is_newer(&ver, best_ver))
        {
            best = Some((ver, entry));
        }
    }
    let Some((_, chosen)) = best else {
        return Ok(None);
    };
    let sums = fetch_sha256sums(&chosen.tag).await.unwrap_or_default();
    let mut probe_names = Vec::new();
    if let Some((best_name, _)) = sums
        .iter()
        .filter_map(|(name, _)| {
            let score = rank(name);
            (score > 0).then_some((name, score))
        })
        .max_by_key(|(_, score)| *score)
    {
        probe_names.push(best_name.clone());
    }
    Ok(Some(
        build_synthetic_release(&chosen.tag, Some(&chosen), sums, &probe_names).await,
    ))
}
