//! HPP 1.0 插件桥接层。
//!
//! 把旧 HGhub / FVideoHub 的 HPP 1.0 单文件数据源（`export const meta` + `export default hg => plugin`）
//! 接入 HGhubX 的 v1 视频源协议：导入时把 HPP 插件清单 / 插件文件转换为 `runtime.kind = "hpp"`
//! 的 `SourcePackage`，运行时由 `hghub-hpp`（QuickJS 沙箱）执行插件方法，并把
//! `MediaItem` / `MediaDetail` / `PlaybackInfo` 映射为 HGhubX 的 `VideoCard` / `Detail` / `PlayInfo`。
//!
//! HGhubX 的影片 ID 与集号必须是正整数，HPP 的 ID 是字符串，这里用稳定哈希 + 本地映射表互换。

use hghub_hpp::capabilities::{Codec, MediaCapabilities, MediaFormat};
use hghub_hpp::PluginManager;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

#[path = "hpp_plugins.rs"]
mod hpp_plugins;

const ID_MASK: i64 = 0x000F_FFFF_FFFF_FFFF;
const MAX_HPP_PLUGINS: usize = 64;
const MAX_PLUGIN_BYTES: usize = 2 * 1024 * 1024;
const HPP_CALL_TIMEOUT_SECS: u64 = 20;

static BRIDGE: OnceLock<Bridge> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct RegEntry {
    hpp_id: String,
    code_hash: u64,
    #[serde(default)]
    methods: Vec<String>,
    #[serde(default)]
    default_headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredEpisode {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    duration: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredPlaylist {
    id: String,
    episodes: Vec<StoredEpisode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredItem {
    sid: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    playlist: Option<StoredPlaylist>,
    /// 最近一次卡片转换时的字段快照，详情缺字段时兜底（统计、封面、简介等）。
    #[serde(default)]
    meta: Value,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct StoreData {
    #[serde(default)]
    items: HashMap<String, StoredItem>,
}

struct StoreHandle {
    data: Mutex<StoreData>,
    path: PathBuf,
}

#[derive(Default)]
struct PageChain {
    /// nexts[i] = 第 i+1 页返回的下一页游标；len() 即已连续取过的页数。
    nexts: Vec<Option<String>>,
    cache: HashMap<u32, (Vec<Value>, bool)>,
}

struct Bridge {
    root: PathBuf,
    manager: tokio::sync::OnceCell<Arc<PluginManager>>,
    registry: Mutex<HashMap<String, RegEntry>>,
    stores: Mutex<HashMap<String, Arc<StoreHandle>>>,
    chains: Mutex<HashMap<String, Arc<tokio::sync::Mutex<PageChain>>>>,
    seq: AtomicU64,
}

/// 在 app setup 阶段调用，绑定 HPP 持久化目录。
pub fn bind(app_data_dir: &Path) {
    let root = app_data_dir.join("hpp_bridge");
    let _ = std::fs::create_dir_all(root.join("stores"));
    let mut registry = HashMap::new();
    if let Ok(text) = std::fs::read_to_string(root.join("registry.json")) {
        if let Ok(map) = serde_json::from_str::<HashMap<String, RegEntry>>(&text) {
            registry = map;
        }
    }
    let _ = BRIDGE.set(Bridge {
        root,
        manager: tokio::sync::OnceCell::new(),
        registry: Mutex::new(registry),
        stores: Mutex::new(HashMap::new()),
        chains: Mutex::new(HashMap::new()),
        seq: AtomicU64::new(1),
    });
}

fn bridge() -> Result<&'static Bridge, String> {
    BRIDGE
        .get()
        .ok_or_else(|| "SRC_HPP: HPP 运行时尚未初始化".to_string())
}

fn code_hash(code: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in code.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn numeric_raw(hgx_id: &str, sid: &str) -> i64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in hgx_id.as_bytes().iter().chain(b"\x1f").chain(sid.as_bytes()) {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let n = (h & ID_MASK as u64) as i64;
    if n <= 0 {
        1
    } else {
        n
    }
}

/// 在 store 中为 HPP 字符串 ID 分配（或找回）稳定正整数 ID。
fn slot_for(store: &mut StoreData, hgx_id: &str, sid: &str) -> (i64, bool) {
    let mut n = numeric_raw(hgx_id, sid);
    let mut changed = false;
    loop {
        let key = n.to_string();
        match store.items.get(&key) {
            Some(existing) if existing.sid == sid => return (n, changed),
            Some(_) => {
                n = if n >= ID_MASK { 1 } else { n + 1 };
            }
            None => {
                store.items.insert(
                    key,
                    StoredItem {
                        sid: sid.to_string(),
                        title: String::new(),
                        playlist: None,
                        meta: Value::Null,
                    },
                );
                changed = true;
                return (n, changed);
            }
        }
    }
}

fn hpp_err(e: hghub_hpp::PluginError) -> String {
    match e.code.as_str() {
        "CANCELLED" => "SRC_CANCELLED".to_string(),
        "TIMEOUT" => "SRC_TIMEOUT".to_string(),
        "UNSUPPORTED" => format!("SRC_UNSUPPORTED:{}", e.message),
        "NOT_FOUND" => format!("SRC_NOT_FOUND: {}", e.message),
        "AUTH_REQUIRED" | "AUTH_EXPIRED" | "AUTH_INVALID" => {
            format!("需要登录该插件上游账号（{}）", e.message)
        }
        "CONTENT_LOCKED" => format!("内容受限：{}", e.message),
        _ => {
            if e.message.trim().is_empty() {
                format!("插件调用失败（{}）", e.code)
            } else {
                e.message
            }
        }
    }
}

fn image_url(v: &Value) -> Option<String> {
    let s = match v {
        Value::String(s) => s.trim().to_string(),
        Value::Object(m) => m
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        _ => String::new(),
    };
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn as_i64(v: &Value) -> i64 {
    match v {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .unwrap_or(0),
        Value::String(s) => s.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

fn str_list(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn extract_playlist(detail: &Value) -> Option<StoredPlaylist> {
    let playlists = detail.get("playlists")?.as_array()?;
    let mut best: Option<StoredPlaylist> = None;
    for pl in playlists {
        let eps = pl.get("episodes").and_then(Value::as_array);
        let Some(eps) = eps else { continue };
        if eps.is_empty() {
            continue;
        }
        let stored = StoredPlaylist {
            id: pl
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            episodes: eps
                .iter()
                .filter_map(|ep| {
                    let id = ep.get("id").and_then(Value::as_str)?.trim().to_string();
                    if id.is_empty() {
                        return None;
                    }
                    let label = ep
                        .get("label")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| {
                            ep.get("title")
                                .and_then(Value::as_str)
                                .filter(|s| !s.trim().is_empty())
                        })
                        .unwrap_or("");
                    let duration = ep
                        .get("durationSec")
                        .map(as_i64)
                        .filter(|d| *d > 0)
                        .unwrap_or(0)
                        .min(i64::from(u32::MAX)) as u32;
                    Some(StoredEpisode {
                        id,
                        title: label.trim().to_string(),
                        duration,
                    })
                })
                .collect(),
        };
        if stored.episodes.is_empty() {
            continue;
        }
        let better = match &best {
            None => true,
            Some(cur) => stored.episodes.len() > cur.episodes.len(),
        };
        if better {
            best = Some(stored);
        }
    }
    best
}

fn card_from_item(hgx_id: &str, item: &Value, store: &mut StoreData) -> Option<Value> {
    let sid = item.get("id").and_then(Value::as_str)?.trim().to_string();
    if sid.is_empty() {
        return None;
    }
    let title = item
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let (id, _) = slot_for(store, hgx_id, &sid);
    let stats = item.get("stats").cloned().unwrap_or(Value::Null);
    let hot = as_i64(stats.get("hot").unwrap_or(&Value::Null))
        .max(as_i64(stats.get("plays").unwrap_or(&Value::Null)));
    let like_count = as_i64(stats.get("likes").unwrap_or(&Value::Null));
    let collect_count = as_i64(stats.get("favorites").unwrap_or(&Value::Null));
    let comment_count = as_i64(stats.get("comments").unwrap_or(&Value::Null));
    let episode_count = as_i64(item.get("episodeCount").unwrap_or(&Value::Null)).max(0);
    let mut total_episodes = as_i64(item.get("totalEpisodes").unwrap_or(&Value::Null)).max(0);
    if total_episodes == 0 {
        total_episodes = episode_count;
    }
    let score = item
        .get("score")
        .and_then(Value::as_f64)
        .filter(|f| f.is_finite())
        .unwrap_or(0.0);
    let is_finished = item.get("status").and_then(Value::as_str) == Some("finished");
    let card = json!({
        "id": id,
        "title": title,
        "cover": image_url(item.get("cover").unwrap_or(&Value::Null)).unwrap_or_default(),
        "description": item.get("description").and_then(Value::as_str).unwrap_or(""),
        "tags": str_list(item.get("tags").unwrap_or(&Value::Null)),
        "score": score,
        "episode_count": episode_count,
        "total_episodes": total_episodes,
        "hot": hot,
        "like_count": like_count,
        "collect_count": collect_count,
        "comment_count": comment_count,
        "is_finished": is_finished,
        "is_original": 0,
    });
    let merged = merge_card_meta(rec_meta(store, id).as_ref(), &card);
    if let Some(rec) = store.items.get_mut(&id.to_string()) {
        if !title.is_empty() {
            rec.title = title;
        }
        rec.meta = merged;
    }
    Some(card)
}

fn rec_meta(store: &StoreData, id: i64) -> Option<Value> {
    store.items.get(&id.to_string()).map(|r| r.meta.clone()).filter(|v| !v.is_null())
}

/// 用新卡片补齐旧快照的字段；新卡片里缺失/为 0 的统计或空字符串不会覆盖旧值
/// （同一影片的列表项有的带 stats、有的不带，避免后到的简版项把详情兜底数据冲掉）。
fn merge_card_meta(old: Option<&Value>, new: &Value) -> Value {
    let Some(old) = old.filter(|v| v.is_object()) else {
        return new.clone();
    };
    let mut out = old.clone();
    let obj = out.as_object_mut().expect("object");
    for key in ["hot", "like_count", "collect_count", "comment_count"] {
        let nv = as_i64(new.get(key).unwrap_or(&Value::Null));
        let ov = as_i64(obj.get(key).unwrap_or(&Value::Null));
        if nv > ov {
            obj.insert(key.to_string(), json!(nv));
        }
    }
    if let Some(ns) = new.get("score").and_then(Value::as_f64).filter(|f| f.is_finite() && *f > 0.0) {
        let os = obj.get("score").and_then(Value::as_f64).unwrap_or(0.0);
        if ns > os {
            obj.insert("score".to_string(), json!(ns));
        }
    }
    for key in ["cover", "description"] {
        let empty = obj.get(key).and_then(Value::as_str).map(|s| s.trim().is_empty()).unwrap_or(true);
        if empty {
            if let Some(v) = new.get(key).and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                obj.insert(key.to_string(), json!(v));
            }
        }
    }
    let old_tags = str_list(obj.get("tags").unwrap_or(&Value::Null));
    if old_tags.is_empty() {
        let nt = str_list(new.get("tags").unwrap_or(&Value::Null));
        if !nt.is_empty() {
            obj.insert("tags".to_string(), json!(nt));
        }
    }
    if new.get("is_finished").and_then(Value::as_bool) == Some(true) {
        obj.insert("is_finished".to_string(), json!(true));
    }
    for key in ["episode_count", "total_episodes"] {
        let nv = as_i64(new.get(key).unwrap_or(&Value::Null));
        let ov = as_i64(obj.get(key).unwrap_or(&Value::Null));
        if nv > ov {
            obj.insert(key.to_string(), json!(nv));
        }
    }
    out
}

fn page_json(cards: Vec<Value>, page: u32, size: u32, has_next: bool) -> Value {
    let len = cards.len() as u64;
    let page = page.max(1);
    let pages = if has_next { page + 1 } else { page };
    json!({
        "items": cards,
        "pagination": {
            "page": page,
            "pages": pages.max(page),
            "size": size.max(1),
            "total": len,
        }
    })
}

fn sanitize_hgx_id(hpp_id: &str) -> String {
    let mut out = String::from("hpp.");
    for ch in hpp_id.trim().chars() {
        let c = ch.to_ascii_lowercase();
        if c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-' | '_') {
            out.push(c);
        } else {
            out.push('-');
        }
    }
    while out.ends_with(|c: char| !c.is_ascii_alphanumeric()) {
        out.pop();
    }
    if out.len() > 90 {
        out.truncate(90);
        while out.ends_with(|c: char| !c.is_ascii_alphanumeric()) {
            out.pop();
        }
    }
    if out.len() < 3 || out == "hpp" {
        out.push_str("-plugin");
    }
    out
}

fn normalize_version(raw: &str) -> String {
    let mut parts: Vec<u64> = Vec::new();
    for seg in raw.trim().split('.') {
        let digits: String = seg.chars().take_while(|c| c.is_ascii_digit()).collect();
        let n = digits.parse::<u64>().unwrap_or(0).min(9_999_999);
        parts.push(n);
        if parts.len() == 3 {
            break;
        }
    }
    while parts.len() < 3 {
        parts.push(0);
    }
    format!("{}.{}.{}", parts[0], parts[1], parts[2])
}

#[derive(Debug, Deserialize)]
struct HppManifestFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    plugins: Vec<HppManifestEntry>,
}

#[derive(Debug, Deserialize)]
struct HppManifestEntry {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    description: Option<String>,
    url: String,
}

/// 判断一段文本是否是 HPP 1.0 插件清单（`{ name?, plugins: [{ id, name, version, url }] }`）。
pub fn is_hpp_manifest(text: &str) -> bool {
    let trimmed = text.trim_start();
    if !trimmed.starts_with('{') {
        return false;
    }
    let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
        return false;
    };
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.contains_key("schemaVersion") || obj.contains_key("api_site") || obj.contains_key("sites") {
        return false;
    }
    let Some(plugins) = obj.get("plugins").and_then(Value::as_array) else {
        return false;
    };
    if plugins.is_empty() {
        return false;
    }
    plugins.iter().all(|p| {
        p.as_object().is_some_and(|m| {
            m.get("url")
                .and_then(Value::as_str)
                .is_some_and(|u| !u.trim().is_empty())
        })
    })
}

/// 按 HPP 清单的字段拼出 HGhubX 源包 JSON（与导入远程清单生成的格式一致）。
fn build_hpp_package_value(
    hgx_id: &str,
    name: &str,
    version: &str,
    description: &str,
    author: &str,
    code: String,
) -> Option<Value> {
    if code.trim().is_empty() || code.len() > MAX_PLUGIN_BYTES {
        return None;
    }
    Some(json!({
        "schemaVersion": crate::source::manifest::CURRENT_SCHEMA_VERSION,
        "manifest": {
            "schemaVersion": crate::source::manifest::CURRENT_SCHEMA_VERSION,
            "id": hgx_id,
            "name": name,
            "version": version,
            "apiVersion": crate::source::manifest::SUPPORTED_API_VERSION,
            "description": description,
            "author": author,
            "runtime": { "kind": "hpp", "entry": "inline" },
            "network": { "origins": [], "mediaOrigins": [], "publishOrigins": [] },
            "capabilities": {
                "home": true,
                "search": true,
                "catalog": { "categories": true, "topics": false, "tags": false, "rankings": false, "authors": false },
                "detail": { "episodes": true, "related": false, "comments": false },
                "playback": { "hls": true, "mp4": true, "subtitles": false, "qualities": false },
                "posts": false,
                "account": false,
                "lines": false
            },
            "media": { "coverAspect": "portrait" },
            "catalog": { "channels": [] }
        },
        "code": code,
        "updateUrls": []
    }))
}

fn normalize_site_host(url: &str) -> Option<String> {
    let raw = url.trim();
    if raw.is_empty() {
        return None;
    }
    let parsed = url::Url::parse(raw)
        .or_else(|_| url::Url::parse(&format!("https://{raw}")))
        .ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some(host.strip_prefix("www.").map(str::to_string).unwrap_or(host))
}

/// 在离线 HPP 插件库里按域名查找能适配该网站链接的插件。
/// 命中规则：域名相同优先于子域名；主站域名优先于代码里引用的 CDN/接口域名。
pub fn match_site_plugin(url: &str) -> Option<&'static hpp_plugins::BundledPlugin> {
    let host = normalize_site_host(url)?;
    let mut best: Option<(u32, &'static hpp_plugins::BundledPlugin)> = None;
    for plugin in hpp_plugins::PLUGINS.iter() {
        let mut plugin_best = 0u32;
        for (domain, weight) in plugin.domains {
            let bonus = if host == *domain {
                200u32
            } else if host.ends_with(&format!(".{domain}")) {
                100u32
            } else {
                continue;
            };
            let score = bonus + (*weight as u32) * 50 + domain.len() as u32;
            if score > plugin_best {
                plugin_best = score;
            }
        }
        if plugin_best == 0 {
            continue;
        }
        match best {
            Some((best_score, _)) if best_score >= plugin_best => {}
            _ => best = Some((plugin_best, plugin)),
        }
    }
    best.map(|(_, p)| p)
}

/// 若输入是网站链接且内置插件库里能找到适配插件，直接生成该插件对应的源包。
/// 返回 `None` 表示不是网站链接或没有适配插件，调用方继续走原有的导入解析流程。
pub async fn bundled_site_packages(
    url: &str,
) -> Option<Result<Vec<crate::source::manifest::SourcePackage>, String>> {
    let plugin = match_site_plugin(url)?;
    let hgx_id = sanitize_hgx_id(plugin.id);
    let name = format!("{} · HPP", plugin.name.trim());
    let version = normalize_version(plugin.version);
    let value = build_hpp_package_value(
        &hgx_id,
        &name,
        &version,
        plugin.description,
        "HGhub-Plugin 内置插件库",
        plugin.code.to_string(),
    )?;
    let mut values = vec![value];
    enrich_manifest_channels(&mut values).await;
    let mut pkgs = Vec::with_capacity(values.len());
    for value in values {
        match serde_json::from_value::<crate::source::manifest::SourcePackage>(value) {
            Ok(pkg) => pkgs.push(pkg),
            Err(e) => return Some(Err(format!("HPP 源包生成失败：{e}"))),
        }
    }
    Some(Ok(pkgs))
}

/// 把 HPP 清单转换成一组 HGhubX `SourcePackage`（每个插件一个源）。
pub async fn manifest_packages(manifest_url: &str, raw: &str) -> Result<Vec<Value>, String> {
    let manifest: HppManifestFile =
        serde_json::from_str(raw).map_err(|e| format!("HPP 清单解析失败：{e}"))?;
    let base = url::Url::parse(manifest_url).map_err(|e| format!("HPP 清单地址无效：{e}"))?;
    let manifest_name = manifest
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HPP 插件")
        .to_string();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for entry in manifest.plugins.iter().take(MAX_HPP_PLUGINS) {
        let resolved = base
            .join(entry.url.trim())
            .map_err(|e| format!("HPP 插件地址无效（{}）：{e}", entry.url))?;
        if !matches!(resolved.scheme(), "https" | "http") {
            return Err(format!("HPP 插件地址不是 http(s)：{}", resolved));
        }
        let hpp_id = entry
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                resolved
                    .path_segments()
                    .and_then(|mut s| s.next_back())
                    .map(|f| f.trim_end_matches(".js").to_string())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| format!("plugin{}", out.len() + 1));
        let hgx_id = sanitize_hgx_id(&hpp_id);
        if !seen.insert(hgx_id.clone()) {
            continue;
        }
        let display = entry
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(hpp_id.as_str());
        let display: String = display
            .chars()
            .filter(|c| *c != '<' && *c != '>')
            .take(60)
            .collect();
        let name = format!("{} · HPP", display.trim());
        let description = entry
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| manifest.description.clone().unwrap_or_default());
        let resp = crate::source::runtime::host_http_request(
            "GET",
            resolved.as_str(),
            &HashMap::new(),
            None,
            None,
            MAX_PLUGIN_BYTES,
            30,
        )
        .await
        .map_err(|e| format!("拉取插件 {display} 失败：{e}"))?;
        let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0);
        if !(200..300).contains(&status) {
            return Err(format!("拉取插件 {display} 失败：HTTP {status}"));
        }
        let code = resp
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if code.trim().is_empty() {
            return Err(format!("插件 {display} 内容为空"));
        }
        if code.len() > MAX_PLUGIN_BYTES {
            return Err(format!("插件 {display} 超过 2 MiB 限制"));
        }
        let version = normalize_version(entry.version.as_deref().unwrap_or("1.0.0"));
        if let Some(value) = build_hpp_package_value(
            &hgx_id,
            &name,
            &version,
            &description,
            &manifest_name,
            code,
        ) {
            out.push(value);
        }
    }
    if out.is_empty() {
        return Err("HPP 清单里没有可用插件".into());
    }
    Ok(out)
}

fn clip_text(s: &str, max: usize) -> String {
    let cleaned: String = s.chars().filter(|c| *c != '<' && *c != '>').collect();
    let trimmed = cleaned.trim();
    if trimmed.chars().count() <= max {
        trimmed.to_string()
    } else {
        trimmed
            .chars()
            .take(max)
            .collect::<String>()
            .trim_end()
            .to_string()
    }
}

/// 把 HPP `catalog.getCategories()` 的返回（`[{id,label,children?}]`）转成 HGhubX
/// manifest 的 `catalog.channels`：分组 → 频道，children → 频道内二级分类（sorts）。
fn channels_from_categories(cats: &Value) -> Vec<Value> {
    let list = match cats.as_array() {
        Some(a) if !a.is_empty() => a.clone(),
        _ => cats
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
    };
    let mut out = Vec::new();
    let mut seen_ch = HashSet::new();
    for g in list {
        if out.len() >= 24 {
            break;
        }
        let raw_id = g.get("id").and_then(Value::as_str).unwrap_or("").trim();
        if raw_id.is_empty()
            || raw_id.chars().count() > 64
            || raw_id == "__feed__"
            || !seen_ch.insert(raw_id.to_string())
        {
            continue;
        }
        let raw_label = g
            .get("label")
            .and_then(Value::as_str)
            .or_else(|| g.get("name").and_then(Value::as_str))
            .unwrap_or("");
        let label = {
            let l = clip_text(raw_label, 64);
            if l.is_empty() {
                clip_text(raw_id, 64)
            } else {
                l
            }
        };
        if label.is_empty() {
            continue;
        }
        let mut sorts = Vec::new();
        let mut seen_sort = HashSet::new();
        if let Some(children) = g.get("children").and_then(Value::as_array) {
            for c in children {
                if sorts.len() >= 16 {
                    break;
                }
                let cid = c.get("id").and_then(Value::as_str).unwrap_or("").trim();
                if cid.is_empty()
                    || cid.chars().count() > 32 // CatalogSort key 最长 32 字符
                    || cid == raw_id
                    || !seen_sort.insert(cid.to_string())
                {
                    continue;
                }
                let clabel = c
                    .get("label")
                    .and_then(Value::as_str)
                    .or_else(|| c.get("name").and_then(Value::as_str))
                    .unwrap_or("");
                let name = {
                    let l = clip_text(clabel, 32);
                    if l.is_empty() {
                        clip_text(cid, 32)
                    } else {
                        l
                    }
                };
                if name.is_empty() {
                    continue;
                }
                sorts.push(json!({ "key": cid, "name": name }));
            }
        }
        let mut ch = json!({ "id": raw_id, "label": label });
        if !sorts.is_empty() {
            ch["sorts"] = json!(sorts);
        }
        out.push(ch);
    }
    out
}

/// 导入 HPP 清单时，用一个临时 HPP 运行时试跑各插件的 `catalog.getCategories()`，
/// 把分组/二级分类写进源包 manifest 的 `catalog.channels`，让「分类」页直接显示频道。
/// 有总时间预算，失败的插件保持空频道（仍可通过运行时「全部分类」入口使用）。
pub async fn enrich_manifest_channels(packages: &mut [Value]) {
    use std::time::Duration;
    let Ok(b) = bridge() else { return };
    let root = b.root.join("probe");
    let _ = std::fs::remove_dir_all(&root);
    let probe_root = root.clone();
    let mgr = match tokio::task::spawn_blocking(move || PluginManager::open(probe_root)).await {
        Ok(Ok(m)) => Arc::new(m),
        _ => return,
    };
    let mut tasks: tokio::task::JoinSet<(usize, Option<Vec<Value>>)> = tokio::task::JoinSet::new();
    for (idx, pkg) in packages.iter().enumerate() {
        let Some(code) = pkg.get("code").and_then(Value::as_str).filter(|c| !c.is_empty()) else {
            continue;
        };
        let mgr = Arc::clone(&mgr);
        let code = code.to_string();
        tasks.spawn(async move {
            let channels = tokio::time::timeout(Duration::from_secs(4), async move {
                let info = mgr.import_code(code, None, true).await.ok()?;
                if !info.methods.iter().any(|m| m == "catalog.getCategories") {
                    return None;
                }
                let cats = mgr
                    .call(
                        &info.meta.id,
                        "catalog.getCategories",
                        json!({}),
                        format!("manifest-channels-{}", info.meta.id),
                    )
                    .await
                    .ok()?;
                let ch = channels_from_categories(&cats);
                if ch.is_empty() {
                    None
                } else {
                    Some(ch)
                }
            })
            .await
            .ok()
            .flatten();
            (idx, channels)
        });
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    while !tasks.is_empty() {
        match tokio::time::timeout_at(deadline, tasks.join_next()).await {
            Ok(Some(Ok((idx, Some(channels))))) => {
                packages[idx]["manifest"]["catalog"]["channels"] = json!(channels);
            }
            Ok(Some(Ok(_))) | Ok(Some(Err(_))) => {}
            Ok(None) => break,
            Err(_) => {
                tasks.abort_all();
                while tasks.join_next().await.is_some() {}
                break;
            }
        }
    }
    drop(mgr);
    let _ = std::fs::remove_dir_all(&root);
}

impl Bridge {
    async fn manager(&self) -> Result<Arc<PluginManager>, String> {
        let mgr = self
            .manager
            .get_or_try_init(|| async {
                let root = self.root.join("hpp");
                let opened = tokio::task::spawn_blocking(move || PluginManager::open(root))
                    .await
                    .map_err(|e| format!("SRC_HPP: HPP 运行时启动失败：{e}"))?
                    .map_err(|e| format!("SRC_HPP: HPP 运行时启动失败：{}", e.message))?;
                let mgr = Arc::new(opened);
                let _ = mgr
                    .configure_media(MediaCapabilities {
                        codecs: vec![Codec::H264, Codec::Hevc],
                        formats: vec![MediaFormat::Hls, MediaFormat::Progressive],
                    })
                    .await;
                Ok::<Arc<PluginManager>, String>(mgr)
            })
            .await?;
        Ok(Arc::clone(mgr))
    }

    fn store(&self, hgx_id: &str) -> Arc<StoreHandle> {
        let mut stores = self.stores.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = stores.get(hgx_id) {
            return Arc::clone(handle);
        }
        let safe: String = hgx_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let path = self.root.join("stores").join(format!("{safe}.json"));
        let data = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str::<StoreData>(&t).ok())
            .unwrap_or_default();
        let handle = Arc::new(StoreHandle {
            data: Mutex::new(data),
            path,
        });
        stores.insert(hgx_id.to_string(), Arc::clone(&handle));
        handle
    }

    fn chain(&self, key: &str) -> Arc<tokio::sync::Mutex<PageChain>> {
        let mut chains = self.chains.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(c) = chains.get(key) {
            return Arc::clone(c);
        }
        if chains.len() > 256 {
            chains.clear();
        }
        let c = Arc::new(tokio::sync::Mutex::new(PageChain::default()));
        chains.insert(key.to_string(), Arc::clone(&c));
        c
    }

    async fn ensure_plugin(&self, pkg: &crate::source::manifest::SourcePackage) -> Result<RegEntry, String> {
        let hgx_id = pkg.manifest.id.trim().to_string();
        let hash = code_hash(&pkg.code);
        if let Some(entry) = self
            .registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&hgx_id)
            .cloned()
        {
            if entry.code_hash == hash && !entry.methods.is_empty() {
                return Ok(entry);
            }
        }
        let mgr = self.manager().await?;
        let info = mgr
            .import_code(pkg.code.clone(), None, true)
            .await
            .map_err(hpp_err)?;
        let entry = RegEntry {
            hpp_id: info.meta.id.clone(),
            code_hash: hash,
            methods: info.methods.clone(),
            default_headers: info
                .meta
                .default_headers
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        };
        {
            let mut reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
            reg.insert(hgx_id, entry.clone());
            if let Ok(text) = serde_json::to_string(&*reg) {
                let _ = std::fs::write(self.root.join("registry.json"), text);
            }
        }
        Ok(entry)
    }

    async fn call_hpp(&self, hpp_id: &str, method: &str, params: Value) -> Result<Value, String> {
        let mgr = self.manager().await?;
        let request_id = format!("hgx-{}", self.seq.fetch_add(1, Ordering::Relaxed));
        match tokio::time::timeout(
            Duration::from_secs(HPP_CALL_TIMEOUT_SECS),
            mgr.call(hpp_id, method, params, request_id),
        )
        .await
        {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(hpp_err(e)),
            Err(_) => Err("SRC_TIMEOUT".into()),
        }
    }

    async fn fetch_hpp_page(
        &self,
        hpp_id: &str,
        method: &str,
        base: &Value,
        cursor: Option<&str>,
        size: u32,
    ) -> Result<(Vec<Value>, Option<String>), String> {
        let mut params = base.clone();
        if let Some(obj) = params.as_object_mut() {
            obj.insert("limit".into(), json!(size.clamp(1, 100)));
            if let Some(c) = cursor.filter(|c| !c.is_empty()) {
                obj.insert("cursor".into(), json!(c));
            } else {
                obj.remove("cursor");
            }
        }
        let page = self.call_hpp(hpp_id, method, params).await?;
        let items = page
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let next = page
            .get("next")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .filter(|n| Some(n.as_str()) != cursor);
        Ok((items, next))
    }

    #[allow(clippy::too_many_arguments)]
    async fn paged_call(
        &self,
        key: &str,
        hpp_id: &str,
        method: &str,
        base: &Value,
        page: u32,
        size: u32,
    ) -> Result<(Vec<Value>, bool, u32), String> {
        let page = page.max(1);
        let chain_mutex = self.chain(key);
        let mut chain = chain_mutex.lock().await;
        if let Some((items, has)) = chain.cache.get(&page) {
            return Ok((items.clone(), *has, page));
        }
        while chain.nexts.len() < (page - 1) as usize {
            let q = chain.nexts.len() as u32 + 1;
            let cursor: Option<String> = if q <= 1 {
                None
            } else {
                match &chain.nexts[(q - 2) as usize] {
                    Some(c) => Some(c.clone()),
                    None => return Ok((Vec::new(), false, page)),
                }
            };
            let (items, next) = self
                .fetch_hpp_page(hpp_id, method, base, cursor.as_deref(), size)
                .await?;
            chain.nexts.push(next.clone());
            chain.cache.insert(q, (items, next.is_some()));
            if next.is_none() && q < page {
                return Ok((Vec::new(), false, page));
            }
        }
        let cursor: Option<String> = if page == 1 {
            None
        } else {
            match &chain.nexts[(page - 2) as usize] {
                Some(c) => Some(c.clone()),
                None => return Ok((Vec::new(), false, page)),
            }
        };
        let (items, next) = self
            .fetch_hpp_page(hpp_id, method, base, cursor.as_deref(), size)
            .await?;
        if chain.nexts.len() == (page - 1) as usize {
            chain.nexts.push(next.clone());
        }
        chain.cache.insert(page, (items.clone(), next.is_some()));
        if chain.cache.len() > 300 {
            chain.cache.clear();
            chain.cache.insert(page, (items.clone(), next.is_some()));
        }
        Ok((items, next.is_some(), page))
    }

    fn convert_cards(&self, hgx_id: &str, items: &[Value]) -> Result<Vec<Value>, String> {
        let store = self.store(hgx_id);
        let mut data = store.data.lock().unwrap_or_else(|e| e.into_inner());
        let mut cards = Vec::with_capacity(items.len());
        for item in items {
            if let Some(card) = card_from_item(hgx_id, item, &mut data) {
                cards.push(card);
            }
        }
        let text = serde_json::to_string(&*data).ok();
        drop(data);
        if let Some(text) = text {
            let _ = std::fs::write(&store.path, text);
        }
        Ok(cards)
    }

    async fn handle_home(&self, pkg: &crate::source::manifest::SourcePackage, entry: &RegEntry, input: &Value) -> Result<Value, String> {
        let hgx_id = &pkg.manifest.id;
        let page = input.get("page").and_then(Value::as_u64).unwrap_or(1).max(1) as u32;
        let size = input.get("size").and_then(Value::as_u64).unwrap_or(20).clamp(1, 100) as u32;
        let has = |m: &str| entry.methods.iter().any(|x| x == m);
        if has("home.getSections") {
            let res = self
                .call_hpp(&entry.hpp_id, "home.getSections", json!({ "limit": 60 }))
                .await?;
            let sections = res
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut flat: Vec<Value> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            for sec in &sections {
                if let Some(items) = sec.get("items").and_then(Value::as_array) {
                    for item in items {
                        if let Some(sid) = item.get("id").and_then(Value::as_str) {
                            if !sid.is_empty() && seen.insert(sid.to_string()) {
                                flat.push(item.clone());
                            }
                        }
                    }
                }
            }
            let cards = self.convert_cards(hgx_id, &flat)?;
            let total = cards.len() as u64;
            return Ok(json!({
                "items": cards,
                "pagination": { "page": 1, "pages": 1, "size": size.max(1), "total": total }
            }));
        }
        if has("feed.list") {
            let key = format!("feed:{}", entry.hpp_id);
            let (items, has_next, p) = self
                .paged_call(&key, &entry.hpp_id, "feed.list", &json!({}), page, size)
                .await?;
            let cards = self.convert_cards(hgx_id, &items)?;
            return Ok(page_json(cards, p, size, has_next));
        }
        if has("catalog.getCategories") && has("catalog.list") {
            let cats = self.call_hpp(&entry.hpp_id, "catalog.getCategories", json!({})).await?;
            let first = cats
                .as_array()
                .and_then(|arr| arr.first())
                .and_then(|c| c.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if first.is_empty() {
                return Ok(page_json(Vec::new(), page, size, false));
            }
            let key = format!("home-cat:{}:{}", entry.hpp_id, first);
            let (items, has_next, p) = self
                .paged_call(
                    &key,
                    &entry.hpp_id,
                    "catalog.list",
                    &json!({ "categoryId": first }),
                    page,
                    size,
                )
                .await?;
            let cards = self.convert_cards(hgx_id, &items)?;
            return Ok(page_json(cards, p, size, has_next));
        }
        Err("SRC_UNSUPPORTED:home".into())
    }

    async fn handle_categories(&self, entry: &RegEntry) -> Result<Value, String> {
        if !entry.methods.iter().any(|m| m == "catalog.getCategories") {
            return Ok(json!({ "items": [], "supported": false }));
        }
        let cats = self
            .call_hpp(&entry.hpp_id, "catalog.getCategories", json!({}))
            .await?;
        let mut items = Vec::new();
        let mut seen = HashSet::new();
        for c in cats.as_array().cloned().unwrap_or_default() {
            let id = c.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let name = c.get("label").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if id.is_empty() || name.is_empty() || id == "__feed__" || !seen.insert(id.clone()) {
                continue;
            }
            items.push(json!({ "id": id, "name": name }));
        }
        Ok(json!({ "items": items }))
    }

    async fn handle_detail(
        &self,
        pkg: &crate::source::manifest::SourcePackage,
        entry: &RegEntry,
        input: &Value,
    ) -> Result<Value, String> {
        let hgx_id = &pkg.manifest.id;
        let id = input
            .get("id")
            .and_then(Value::as_i64)
            .ok_or_else(|| "SRC_INVALID_ARGUMENT: 缺少影片 ID".to_string())?;
        let store = self.store(hgx_id);
        let rec = store
            .data
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .items
            .get(&id.to_string())
            .cloned()
            .ok_or_else(|| "找不到这部影片，请返回列表重新打开".to_string())?;
        let detail = self
            .call_hpp(&entry.hpp_id, "media.getDetail", json!({ "id": rec.sid }))
            .await?;
        self.detail_to_json(&pkg.manifest.name, &store, id, &detail)
    }

    fn detail_to_json(
        &self,
        pkg_name: &str,
        store: &StoreHandle,
        id: i64,
        detail: &Value,
    ) -> Result<Value, String> {
        let title = detail
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let playlist = extract_playlist(detail);
        let episodes_json: Vec<Value> = playlist
            .as_ref()
            .map(|pl| {
                pl.episodes
                    .iter()
                    .enumerate()
                    .map(|(i, ep)| {
                        let label = if ep.title.trim().is_empty() {
                            format!("第 {} 集", i + 1)
                        } else {
                            ep.title.clone()
                        };
                        json!({
                            "ep_num": (i + 1) as u32,
                            "title": label,
                            "duration": ep.duration,
                            "status": 1,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let ep_count = episodes_json.len() as i64;
        // 详情没带的字段回退到列表卡片快照（部分插件的 getDetail 不重复给 stats/cover/description）
        let card = {
            let data = store.data.lock().unwrap_or_else(|e| e.into_inner());
            data.items
                .get(&id.to_string())
                .map(|r| r.meta.clone())
                .unwrap_or(Value::Null)
        };
        let stats = detail.get("stats").cloned().unwrap_or(Value::Null);
        let hot = as_i64(stats.get("hot").unwrap_or(&Value::Null))
            .max(as_i64(stats.get("plays").unwrap_or(&Value::Null)));
        let hot = if hot > 0 { hot } else { as_i64(card.get("hot").unwrap_or(&Value::Null)) };
        let like_count = {
            let v = as_i64(stats.get("likes").unwrap_or(&Value::Null));
            if v > 0 { v } else { as_i64(card.get("like_count").unwrap_or(&Value::Null)) }
        };
        let collect_count = {
            let v = as_i64(stats.get("favorites").unwrap_or(&Value::Null));
            if v > 0 { v } else { as_i64(card.get("collect_count").unwrap_or(&Value::Null)) }
        };
        let comment_count = {
            let v = as_i64(stats.get("comments").unwrap_or(&Value::Null));
            if v > 0 { v } else { as_i64(card.get("comment_count").unwrap_or(&Value::Null)) }
        };
        let score = detail
            .get("score")
            .and_then(Value::as_f64)
            .filter(|f| f.is_finite() && *f > 0.0)
            .or_else(|| card.get("score").and_then(Value::as_f64))
            .unwrap_or(0.0);
        let is_finished = match detail.get("status").and_then(Value::as_str) {
            Some(s) => s == "finished",
            None => card.get("is_finished").and_then(Value::as_bool).unwrap_or(false),
        };
        let author_obj = detail.get("author").cloned().unwrap_or(Value::Null);
        let author_name = author_obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(pkg_name)
            .to_string();
        let author_sid = author_obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("author:{author_name}"));
        let author_id = numeric_raw(&format!("{pkg_name}:author"), &author_sid);
        let author_avatar = image_url(author_obj.get("avatar").unwrap_or(&Value::Null)).unwrap_or_default();
        let duration = detail
            .get("durationSec")
            .map(as_i64)
            .filter(|d| *d > 0)
            .unwrap_or(0)
            .max(0);
        let cover = image_url(detail.get("cover").unwrap_or(&Value::Null))
            .or_else(|| card.get("cover").and_then(Value::as_str).map(str::to_string).filter(|s| !s.is_empty()))
            .unwrap_or_default();
        let mut tags = str_list(detail.get("tags").unwrap_or(&Value::Null));
        if tags.is_empty() {
            tags = str_list(card.get("tags").unwrap_or(&Value::Null));
        }
        let description = detail
            .get("description")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| card.get("description").and_then(Value::as_str))
            .unwrap_or("");

        // 更新本地记录（标题 + 分集映射）
        {
            let mut data = store.data.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rec) = data.items.get_mut(&id.to_string()) {
                if !title.is_empty() {
                    rec.title = title.clone();
                }
                rec.playlist = playlist;
            }
            if let Ok(text) = serde_json::to_string(&*data) {
                let _ = std::fs::write(&store.path, text);
            }
        }

        Ok(json!({
            "id": id,
            "title": title,
            "description": description,
            "cover": cover,
            "tags": tags,
            "score": score,
            "episode_count": ep_count,
            "total_episodes": ep_count,
            "episodes": episodes_json,
            "counts": {
                "collect": collect_count,
                "comment": comment_count,
                "hot": hot,
                "like": like_count,
            },
            "author": {
                "id": author_id,
                "name": author_name,
                "avatar": author_avatar,
            },
            "duration": duration,
            "is_finished": is_finished,
            "is_original": 0,
            "hot": hot,
            "like_count": like_count,
            "collect_count": collect_count,
            "comment_count": comment_count,
        }))
    }

    async fn handle_playback(
        &self,
        pkg: &crate::source::manifest::SourcePackage,
        entry: &RegEntry,
        input: &Value,
    ) -> Result<Value, String> {
        let hgx_id = &pkg.manifest.id;
        let id = input
            .get("id")
            .and_then(Value::as_i64)
            .ok_or_else(|| "SRC_INVALID_ARGUMENT: 缺少影片 ID".to_string())?;
        let ep_num = input.get("ep").and_then(Value::as_u64).unwrap_or(1).max(1) as usize;
        let store = self.store(hgx_id);
        let rec = store
            .data
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .items
            .get(&id.to_string())
            .cloned()
            .ok_or_else(|| "找不到这部影片，请返回列表重新打开".to_string())?;
        let mut st = rec;
        let mut episode = st
            .playlist
            .as_ref()
            .and_then(|p| p.episodes.get(ep_num - 1))
            .cloned();
        if episode.is_none() || st.playlist.is_none() {
            // 分集映射可能过期（上次详情后频道改版），重新拉详情刷新一次
            let detail = self
                .call_hpp(&entry.hpp_id, "media.getDetail", json!({ "id": st.sid }))
                .await?;
            let fresh = extract_playlist(&detail);
            {
                let mut data = store.data.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(r) = data.items.get_mut(&id.to_string()) {
                    if let Some(pl) = fresh.clone() {
                        r.playlist = Some(pl);
                    }
                    r.title = detail
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or(&r.title)
                        .to_string();
                    st = r.clone();
                }
                if let Ok(text) = serde_json::to_string(&*data) {
                    let _ = std::fs::write(&store.path, text);
                }
            }
            episode = st
                .playlist
                .as_ref()
                .and_then(|p| p.episodes.get(ep_num - 1))
                .cloned();
        }
        let episode = match episode {
            Some(e) if !e.id.trim().is_empty() => e,
            _ => return Err("这一集没有可用的播放地址".into()),
        };
        let mut params = json!({
            "mediaId": st.sid,
            "episodeId": episode.id,
            "reason": "play",
        });
        if let Some(pl) = &st.playlist {
            if !pl.id.trim().is_empty() {
                params["playlistId"] = json!(pl.id);
            }
        }
        let pb = self
            .call_hpp(&entry.hpp_id, "media.resolvePlayback", params)
            .await?;
        let streams = pb
            .get("streams")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut best: Option<(u8, u8, Value)> = None;
        for s in streams {
            let kind = s.get("kind").and_then(Value::as_str).unwrap_or("media");
            if kind == "page" || kind == "external" {
                continue;
            }
            let url = s.get("url").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if url.is_empty() {
                continue;
            }
            let format = s.get("format").and_then(Value::as_str).unwrap_or("");
            let fmt_rank: u8 = if format == "hls" || url.contains(".m3u8") {
                0
            } else if format == "progressive" || format.is_empty() {
                1
            } else {
                3 // dash 等暂不支持
            };
            if fmt_rank >= 3 {
                continue;
            }
            let has_transforms = s
                .get("transforms")
                .and_then(Value::as_object)
                .is_some_and(|m| !m.is_empty());
            let rank = u8::from(has_transforms);
            let replace = match &best {
                None => true,
                Some((cur_t, cur_f, _)) => (rank, fmt_rank) < (*cur_t, *cur_f),
            };
            if replace {
                best = Some((rank, fmt_rank, s));
            }
        }
        let Some((transform_rank, _, stream)) = best else {
            return Err("该插件没有返回可直接播放的线路".into());
        };
        if transform_rank > 0 {
            return Err("这条线路需要 HPP 加密转换，当前版本暂不支持".into());
        }
        let url = stream
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        // 合并插件 defaultHeaders 与流级 headers，只保留宿主允许的三种安全头
        let mut headers = serde_json::Map::new();
        let mut push_header = |k: &str, v: &Value| {
            let Some(val) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return;
            };
            let name = match k.to_ascii_lowercase().as_str() {
                "referer" => "Referer",
                "user-agent" => "User-Agent",
                "origin" => "Origin",
                _ => return,
            };
            if val.len() <= 1024 && !val.chars().any(|c| c.is_control()) {
                headers.insert(name.to_string(), json!(val));
            }
        };
        for (k, v) in &entry.default_headers {
            push_header(k, &json!(v));
        }
        if let Some(obj) = stream.get("headers").and_then(Value::as_object) {
            for (k, v) in obj {
                push_header(k, v);
            }
        }
        let ep_title = if episode.title.trim().is_empty() {
            format!("第 {} 集", ep_num)
        } else {
            episode.title.clone()
        };
        let full_title = if st.title.trim().is_empty() {
            ep_title
        } else {
            format!("{} {}", st.title.trim(), ep_title).trim().to_string()
        };
        let duration = pb
            .get("durationSec")
            .map(as_i64)
            .filter(|d| *d > 0)
            .unwrap_or(episode.duration as i64)
            .max(0) as u32;
        let mut out = json!({
            "id": id,
            "ep": ep_num,
            "title": full_title,
            "duration": duration,
            "video_url": url,
            "streams": { "main": url },
        });
        if !headers.is_empty() {
            out["headers"] = Value::Object(headers);
        }
        Ok(out)
    }

    async fn dispatch(
        &self,
        pkg: &crate::source::manifest::SourcePackage,
        method: &str,
        input: Value,
    ) -> Result<Value, String> {
        if method == "init" {
            self.ensure_plugin(pkg).await?;
            return Ok(json!({ "ok": true }));
        }
        let entry = self.ensure_plugin(pkg).await?;
        let hgx_id = pkg.manifest.id.clone();
        let has = |m: &str| entry.methods.iter().any(|x| x == m);
        match method {
            "home" => self.handle_home(pkg, &entry, &input).await,
            "categories" => self.handle_categories(&entry).await,
            "category" => {
                if !has("catalog.list") {
                    return Err("SRC_UNSUPPORTED:category".into());
                }
                let cate = input
                    .get("cate")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let page = input.get("page").and_then(Value::as_u64).unwrap_or(1).max(1) as u32;
                let size = input
                    .get("size")
                    .and_then(Value::as_u64)
                    .unwrap_or(20)
                    .clamp(1, 100) as u32;
                let sort = input
                    .get("sort")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                // HPP 的 catalog.list 只认 categoryId：频道里选中的二级分类（sorts 的 key）就是
                // 插件 getCategories 返回的叶子分类 id，直接作为 categoryId 传给插件。
                let cate_id = sort.clone().unwrap_or_else(|| cate.clone());
                let key = format!("cat:{}:{}", entry.hpp_id, cate_id);
                let base = json!({ "categoryId": cate_id });
                let (items, has_next, p) = self
                    .paged_call(&key, &entry.hpp_id, "catalog.list", &base, page, size)
                    .await?;
                let cards = self.convert_cards(&hgx_id, &items)?;
                Ok(page_json(cards, p, size, has_next))
            }
            "search" => {
                let q = input
                    .get("q")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let kind = input.get("kind").and_then(Value::as_str).unwrap_or("video");
                let page = input.get("page").and_then(Value::as_u64).unwrap_or(1).max(1) as u32;
                let size = input
                    .get("size")
                    .and_then(Value::as_u64)
                    .unwrap_or(20)
                    .clamp(1, 100) as u32;
                if kind == "post" || q.is_empty() {
                    let mut out = page_json(Vec::new(), page, size, false);
                    out["keyword"] = json!(q);
                    return Ok(out);
                }
                if !has("search.search") {
                    return Err("SRC_UNSUPPORTED:search".into());
                }
                let key = format!("search:{}:{}", entry.hpp_id, q);
                let (items, has_next, p) = self
                    .paged_call(
                        &key,
                        &entry.hpp_id,
                        "search.search",
                        &json!({ "query": q }),
                        page,
                        size,
                    )
                    .await?;
                let cards = self.convert_cards(&hgx_id, &items)?;
                let mut out = page_json(cards, p, size, has_next);
                out["keyword"] = json!(q);
                Ok(out)
            }
            "detail" => self.handle_detail(pkg, &entry, &input).await,
            "playback" => self.handle_playback(pkg, &entry, &input).await,
            "related" => Ok(json!({ "items": [] })),
            other => Err(format!("SRC_UNSUPPORTED:{other}")),
        }
    }
}

/// `invoke_source_in_scope` 对 `runtime.kind == "hpp"` 的源包走这里。
pub async fn invoke(
    pkg: Arc<crate::source::manifest::SourcePackage>,
    method: &str,
    input: Value,
    timeout_secs: Option<u64>,
) -> Result<Value, String> {
    let b = bridge()?;
    let secs = timeout_secs.unwrap_or(24).clamp(3, 28);
    match tokio::time::timeout(Duration::from_secs(secs), b.dispatch(&pkg, method, input)).await
    {
        Ok(res) => res,
        Err(_) => Err("SRC_TIMEOUT".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::manifest::SourcePackage;

    const FAKE_PLUGIN: &str = r#"
export const meta = { id: 'test.hq', name: '测试源', version: '1.2.3', protocol: 1, kind: 'source', defaultHeaders: { Referer: 'https://example.com/' } };
export default hg => ({
  home: { async getSections() { return { items: [ { id: 's1', title: '推荐', layout: 'row', items: [ { id: 'm1', title: '影片一', type: 'series', episodeCount: 2, status: 'finished', tags: ['剧情'], score: 8.5, stats: { hot: 100, likes: 3, favorites: 2, comments: 1 } }, { id: 'm2', title: '影片二' } ] } ], next: null }; } },
  catalog: {
    async getCategories() { return [ { id: 'c1', label: '电影' }, { id: 'c2', label: '剧集' } ]; },
    async list(params) { if (params.categoryId === 'c1') return { items: [ { id: 'm1', title: '影片一' } ], next: null }; return { items: [ { id: 'm2', title: '影片二' } ], next: null }; },
  },
  search: { async search(params) { return { items: params.query === 'kw' ? [ { id: 'm1', title: '影片一' } ] : [], next: null }; } },
  media: {
    async getDetail(params) { if (params.id !== 'm1') throw new hg.PluginError('NOT_FOUND', '没有'); return { id: 'm1', title: '影片一', type: 'series', description: '简介', playlists: [ { id: 'p0', label: '线路', episodes: [ { id: 'e1', index: 1, label: '第1集', durationSec: 60 }, { id: 'e2', index: 2, label: '第2集' } ] } ] }; },
    async resolvePlayback(params) { if (params.episodeId !== 'e2') return { streams: [ { url: 'https://cdn.example.com/a/index.m3u8', kind: 'media', format: 'hls' } ] }; return { streams: [ { url: 'https://cdn.example.com/b/index.m3u8', kind: 'media', format: 'hls' } ] }; },
  },
});
"#;

    fn fake_package() -> SourcePackage {
        let value = json!({
            "schemaVersion": 1,
            "manifest": {
                "schemaVersion": 1,
                "id": "hpp.test.hq",
                "name": "测试源 · HPP",
                "version": "1.2.3",
                "apiVersion": "1",
                "description": "测试",
                "author": "测试",
                "runtime": { "kind": "hpp", "entry": "inline" },
                "network": { "origins": [], "mediaOrigins": [], "publishOrigins": [] },
                "capabilities": {
                    "home": true,
                    "search": true,
                    "catalog": { "categories": true, "topics": false, "tags": false, "rankings": false, "authors": false },
                    "detail": { "episodes": true, "related": false, "comments": false },
                    "playback": { "hls": true, "mp4": true, "subtitles": false, "qualities": false },
                    "posts": false, "account": false, "lines": false
                },
                "media": { "coverAspect": "portrait" },
                "catalog": { "channels": [] }
            },
            "code": FAKE_PLUGIN,
            "updateUrls": []
        });
        serde_json::from_value(value).expect("valid package")
    }

    #[test]
    fn manifest_detection_and_ids() {
        let manifest = r#"{"name":"HGhub-Plugin","plugins":[{"id":"bfzy.source","name":"暴风资源","version":"1.0.4","url":"../plugins/bfzy.source.js"}]}"#;
        assert!(is_hpp_manifest(manifest));
        assert!(!is_hpp_manifest(r#"{"schemaVersion":1,"manifest":{},"code":""}"#));
        assert!(!is_hpp_manifest(r#"{"sites":[{"key":"a","name":"b","api":"https://x"}]}"#));
        assert_eq!(sanitize_hgx_id("bfzy.source"), "hpp.bfzy.source");
        assert_eq!(normalize_version("1.0.4"), "1.0.4");
        assert_eq!(normalize_version("2.1"), "2.1.0");
        assert_eq!(normalize_version("weird"), "0.0.0");
        let a = numeric_raw("hpp.test.hq", "m1");
        let b = numeric_raw("hpp.test.hq", "m1");
        assert!(a > 0 && a == b);
        assert_ne!(a, numeric_raw("hpp.test.hq", "m2"));
    }

    #[tokio::test]
    async fn hpp_bridge_end_to_end() {
        let dir = std::env::temp_dir().join(format!("hpp-bridge-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        bind(&dir);
        let pkg = Arc::new(fake_package());
        crate::source::manifest::validate_package(&pkg).expect("validate hpp package");

        let init = invoke(pkg.clone(), "init", json!({}), Some(10)).await.expect("init");
        assert_eq!(init["ok"], true);

        let home = invoke(pkg.clone(), "home", json!({ "page": 1, "size": 20 }), Some(10))
            .await
            .expect("home");
        let items = home["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["title"], "影片一");
        assert_eq!(items[0]["episode_count"], 2);
        assert_eq!(items[0]["score"], 8.5);
        let id1 = items[0]["id"].as_i64().unwrap();
        assert!(id1 > 0);

        let cats = invoke(pkg.clone(), "categories", json!({}), Some(10)).await.expect("categories");
        assert_eq!(cats["items"].as_array().unwrap().len(), 2);
        assert_eq!(cats["items"][0]["name"], "电影");

        let cat = invoke(
            pkg.clone(),
            "category",
            json!({ "cate": "c1", "page": 1, "size": 20, "sort": null, "jsonOnly": false }),
            Some(10),
        )
        .await
        .expect("category");
        assert_eq!(cat["items"][0]["title"], "影片一");
        assert_eq!(cat["pagination"]["pages"], 1);

        let search = invoke(
            pkg.clone(),
            "search",
            json!({ "q": "kw", "page": 1, "size": 20, "kind": "video" }),
            Some(10),
        )
        .await
        .expect("search");
        assert_eq!(search["items"].as_array().unwrap().len(), 1);
        assert_eq!(search["keyword"], "kw");

        let detail = invoke(pkg.clone(), "detail", json!({ "id": id1 }), Some(10)).await.expect("detail");
        assert_eq!(detail["title"], "影片一");
        assert_eq!(detail["episodes"].as_array().unwrap().len(), 2);
        assert_eq!(detail["episodes"][1]["ep_num"], 2);
        assert_eq!(detail["author"]["name"], "测试源 · HPP");
        assert_eq!(detail["counts"]["hot"], 100);

        let pb = invoke(pkg.clone(), "playback", json!({ "id": id1, "ep": 2 }), Some(10))
            .await
            .expect("playback");
        assert_eq!(pb["video_url"], "https://cdn.example.com/b/index.m3u8");
        assert_eq!(pb["title"], "影片一 第2集");

        let pb1 = invoke(pkg.clone(), "playback", json!({ "id": id1, "ep": 1 }), Some(10))
            .await
            .expect("playback ep1");
        assert_eq!(pb1["video_url"], "https://cdn.example.com/a/index.m3u8");
        assert_eq!(pb1["headers"]["Referer"], "https://example.com/");

        let unsupported = invoke(pkg.clone(), "comments", json!({}), Some(10)).await.unwrap_err();
        assert!(unsupported.starts_with("SRC_UNSUPPORTED:"));

        // 模拟重启：清空内存注册表后重新初始化，仍能用数字 ID 取详情
        if let Some(b) = BRIDGE.get() {
            b.registry.lock().unwrap().clear();
            b.stores.lock().unwrap().clear();
        }
        let detail_again = invoke(pkg.clone(), "detail", json!({ "id": id1 }), Some(10))
            .await
            .expect("detail after restart");
        assert_eq!(detail_again["episodes"].as_array().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    #[ignore]
    async fn real_hpp_probe() {
        let path = std::env::var("HPP_PROBE_FILE").expect("HPP_PROBE_FILE");
        let code = std::fs::read_to_string(&path).expect("read plugin");
        let dir = std::env::temp_dir().join(format!("hpp-probe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        bind(&dir);
        let mut value = json!({
            "schemaVersion": 1,
            "manifest": {
                "schemaVersion": 1,
                "id": "hpp.probe",
                "name": "Probe · HPP",
                "version": "1.0.0",
                "apiVersion": "1",
                "description": "probe",
                "author": "probe",
                "runtime": { "kind": "hpp", "entry": "inline" },
                "network": { "origins": [], "mediaOrigins": [], "publishOrigins": [] },
                "capabilities": {
                    "home": true, "search": true,
                    "catalog": { "categories": true, "topics": false, "tags": false, "rankings": false, "authors": false },
                    "detail": { "episodes": true, "related": false, "comments": false },
                    "playback": { "hls": true, "mp4": true, "subtitles": false, "qualities": false },
                    "posts": false, "account": false, "lines": false
                },
                "media": { "coverAspect": "portrait" },
                "catalog": { "channels": [] }
            },
            "code": code,
            "updateUrls": []
        });
        value["manifest"]["id"] = json!("hpp.probe");
        let pkg: Arc<SourcePackage> = Arc::new(serde_json::from_value(value).expect("pkg"));
        crate::source::manifest::validate_package(&pkg).expect("validate");
        let init = invoke(pkg.clone(), "init", json!({}), Some(20)).await;
        eprintln!("INIT => {:?}", init.as_ref().map(|v| v.to_string().chars().take(300).collect::<String>()));
        let cats = invoke(pkg.clone(), "categories", json!({}), Some(20)).await;
        eprintln!("CATEGORIES => {:?}", cats);
        for cate in ["sort", "genre", "s:最新上市", "g:裏番"] {
            let r = invoke(pkg.clone(), "category", json!({ "cate": cate, "page": 1, "size": 12, "sort": null, "jsonOnly": false }), Some(25)).await;
            match &r {
                Ok(v) => eprintln!("CATEGORY {} => ok items={} first={} pagination={}", cate, v["items"].as_array().map(|a| a.len()).unwrap_or(0), v["items"].get(0).map(|x| x["title"].clone()).unwrap_or(Value::Null), v["pagination"]),
                Err(e) => eprintln!("CATEGORY {} => ERR {}", cate, e),
            }
        }
        let home = invoke(pkg.clone(), "home", json!({ "page": 1, "size": 20 }), Some(25)).await;
        match &home {
            Ok(v) => eprintln!("HOME => ok items={}", v["items"].as_array().map(|a| a.len()).unwrap_or(0)),
            Err(e) => eprintln!("HOME => ERR {}", e),
        }
        let search = invoke(pkg.clone(), "search", json!({ "q": "", "page": 1, "size": 20, "kind": "video" }), Some(25)).await;
        eprintln!("SEARCH empty => {:?}", search.as_ref().map(|v| v.to_string().chars().take(200).collect::<String>()));
        let cat = invoke(pkg.clone(), "category", json!({ "cate": "sort", "page": 1, "size": 12, "sort": null, "jsonOnly": false }), Some(25)).await;
        if let Ok(v) = &cat {
            if let Some(first) = v["items"].get(0) {
                let id = first["id"].as_i64().unwrap_or(0);
                eprintln!("first item: {:?}", first);
                let detail = invoke(pkg.clone(), "detail", json!({ "id": id }), Some(25)).await;
                match &detail {
                    Ok(d) => eprintln!("DETAIL => ok title={} episodes={} err=None", d["title"], d["episodes"].as_array().map(|a| a.len()).unwrap_or(0)),
                    Err(e) => eprintln!("DETAIL => ERR {}", e),
                }
                if detail.is_ok() {
                    let pb = invoke(pkg.clone(), "playback", json!({ "id": id, "ep": 1 }), Some(28)).await;
                    match &pb {
                        Ok(p) => eprintln!("PLAYBACK => ok url={} headers={}", p["video_url"], p["headers"]),
                        Err(e) => eprintln!("PLAYBACK => ERR {}", e),
                    }
                }
            }
        }
    }

    #[test]
    fn channels_from_categories_maps_groups_and_children() {
        let cats = json!([
            { "id": "sort", "label": "排序", "children": [ { "id": "s:最新上市", "label": "最新上市" }, { "id": "s:最新上傳", "label": "最新上传" } ] },
            { "id": "10", "label": "<科幻>" },
            { "id": "", "label": "坏条目" }
        ]);
        let ch = channels_from_categories(&cats);
        assert_eq!(ch.len(), 2);
        assert_eq!(ch[0]["id"], "sort");
        assert_eq!(ch[0]["sorts"][0]["key"], "s:最新上市");
        assert_eq!(ch[0]["sorts"][0]["name"], "最新上市");
        assert_eq!(ch[1]["label"], "科幻");
        assert!(ch[1].get("sorts").is_none());
    }

    #[test]
    fn site_link_matches_bundled_plugins() {
        let cases = [
            ("https://www.hanime16.com/", "hanime16.source"),
            ("https://hanime16.com/watch?v=4115", "hanime16.source"),
            ("http://m.hanime16.com/", "hanime16.source"),
            ("https://www.321av.art/", "av321.source"),
            ("https://dbku.tv/", "dbku.source"),
            ("https://iqiyizy.com/", "iqiyizy.source"),
            ("https://www.155zy2.com/", "zy155.source"),
            ("https://www.lzcaiji.com/", "lz.source"),
            ("https://www.zuida.xyz/", "zuida.source"),
        ];
        for (url, expect) in cases {
            let hit = match_site_plugin(url).map(|p| p.id);
            assert_eq!(hit, Some(expect), "url={url}");
        }
        assert!(match_site_plugin("https://raw.githubusercontent.com/poisonhs/HGhub-Plugin/main/manifest/manifest.json").is_none());
        assert!(match_site_plugin("https://example.com/").is_none());
        assert!(match_site_plugin("https://nothanime16.com/").is_none());
        assert_eq!(hpp_plugins::PLUGINS.len(), 32);
    }

    #[tokio::test]
    #[ignore]
    async fn real_bundled_site_probe() {
        let dir = std::env::temp_dir().join(format!("hpp-site-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        bind(&dir);
        let t0 = std::time::Instant::now();
        let pkgs = bundled_site_packages("https://www.hanime16.com/watch?v=4115")
            .await
            .expect("matched")
            .expect("packages");
        eprintln!("BUNDLED elapsed={:?} count={}", t0.elapsed(), pkgs.len());
        for pkg in &pkgs {
            eprintln!(
                "BUNDLED pkg id={} name={} channels={}",
                pkg.manifest.id,
                pkg.manifest.name,
                serde_json::to_string(&pkg.manifest.catalog).unwrap_or_default()
            );
            crate::source::manifest::validate_package(pkg).expect("validate");
            let arc = Arc::new(pkg.clone());
            let home = invoke(arc, "home", json!({ "cursor": null, "limit": 4 }), Some(20)).await;
            eprintln!("BUNDLED home => {:?}", home.map(|v| v["items"].as_array().map(|a| a.len())).map_err(|e| e.chars().take(120).collect::<String>()));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    #[ignore]
    async fn real_enrich_probe() {
        let dir = std::env::temp_dir().join(format!("hpp-enrich-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        bind(&dir);
        let base = "/home/user/.doubao/agent_mode/workspace/hgx/hpp_ref";
        let files = ["hanime16.source.js", "av321.source.js", "dbku.source.js", "bfzy.source.js", "tangxin.vlog.js"];
        let mut values: Vec<Value> = Vec::new();
        for f in files {
            let Ok(code) = std::fs::read_to_string(format!("{base}/{f}")) else { continue };
            values.push(json!({
                "schemaVersion": 1,
                "manifest": {
                    "schemaVersion": 1, "id": format!("hpp.{f}"), "name": format!("{f} · HPP"), "version": "1.0.0", "apiVersion": "1",
                    "description": "probe", "author": "probe",
                    "runtime": { "kind": "hpp", "entry": "inline" },
                    "network": { "origins": [], "mediaOrigins": [], "publishOrigins": [] },
                    "capabilities": { "home": true, "search": true,
                        "catalog": { "categories": true, "topics": false, "tags": false, "rankings": false, "authors": false },
                        "detail": { "episodes": true, "related": false, "comments": false },
                        "playback": { "hls": true, "mp4": true, "subtitles": false, "qualities": false },
                        "posts": false, "account": false, "lines": false },
                    "media": { "coverAspect": "portrait" },
                    "catalog": { "channels": [] }
                },
                "code": code,
                "updateUrls": []
            }));
        }
        let t0 = std::time::Instant::now();
        enrich_manifest_channels(&mut values).await;
        eprintln!("ENRICH elapsed={:?}", t0.elapsed());
        for v in &values {
            eprintln!("CHANNELS {} => {}", v["manifest"]["id"], v["manifest"]["catalog"]["channels"]);
        }
        // 校验并能序列化成 SourcePackage
        for v in values.clone() {
            let pkg: SourcePackage = serde_json::from_value(v).expect("pkg");
            crate::source::manifest::validate_package(&pkg).expect("validate channels");
        }
        // 用带二级分类的 hanime16 走 category(cate, sort)
        if let Some(han) = values.iter().find(|v| v["manifest"]["id"].as_str().unwrap_or("").contains("hanime16")) {
            let pkg: Arc<SourcePackage> = Arc::new(serde_json::from_value(han.clone()).expect("pkg"));
            let c = invoke(pkg.clone(), "category", json!({ "cate": "genre", "sort": "g:裏番", "page": 1, "size": 12, "jsonOnly": false }), Some(25)).await;
            match &c {
                Ok(v) => eprintln!("SORTED CATEGORY => items={} first={}", v["items"].as_array().map(|a| a.len()).unwrap_or(0), v["items"].get(0).map(|x| x["title"].clone()).unwrap_or(Value::Null)),
                Err(e) => eprintln!("SORTED CATEGORY => ERR {}", e),
            }
        }
        drop(values);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
