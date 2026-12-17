//! 离线下载与本地回放。
//!
//! 下载完全复用 HGhubX 自己的播放管线：`media::load_playlist` 负责拉 m3u8 并按当前源改写，
//! `media::load_segment` 负责分片下载与站点自定义解密（cenc / hls-key / unwrap 等），
//! 所以下载到的内容与在线播放看到的画面一致。标准 `EXT-X-KEY: AES-128` 的 CBC 解密由
//! 播放器（hls.js / AVFoundation）完成，这里补上同一份逻辑。
//!
//! 落盘规则与 FVideoHub 一致：fMP4（有 `#EXT-X-MAP`）→ `.mp4`（init + 分片顺序拼接），
//! 纯 TS 分片 → `.ts`，直链 mp4/flv → 流式原样写入；同时写一份 `<文件>.idx.json`
//! 记录每个分片在文件里的字节区间与时长，回放时按字节区间切片即可拖动进度。
//!
//! 回放走 `dl://<token>/...` 伪地址：`media::handle_body` 认出 `dl://` 前缀后交给
//! [`serve_local`]，按需返回 m3u8 / init / 分片 / 整文件（Range），不额外开端口。

use crate::media_range::{respond_body, serve_cached_body, MediaBody};
use aes::cipher::{BlockDecrypt, KeyInit};
use aes::Aes128;
use once_cell::sync::Lazy;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::task::JoinSet;

/// 并发下载的分片数（手机上降到 2，减少解密与网络唤醒带来的发热和耗电）
#[cfg(target_os = "android")]
const PARALLEL: usize = 2;
#[cfg(not(target_os = "android"))]
const PARALLEL: usize = 4;

static CANCELED: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DlItem {
    /// 前端生成的任务 id（单集唯一）
    pub id: String,
    /// 列表里显示的名字，例如「剧名 · 第 3 集」
    pub name: String,
    /// 文件名主体（不含扩展名）
    pub file: String,
    /// 播放地址（上游原始地址 / hg-inline 内联列表）
    pub url: String,
    /// hls | progressive
    #[serde(default)]
    pub format: String,
    /// 下载清晰度上限（像素高度），None 表示最高码率
    #[serde(default)]
    pub max_height: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
struct Progress {
    id: String,
    name: String,
    /// queued | running | done | error | canceled
    state: String,
    done: u32,
    total: u32,
    bytes: u64,
    path: Option<String>,
    err: Option<String>,
}

fn emit(app: &AppHandle, p: &Progress) {
    let _ = app.emit("dl://progress", p);
}

fn is_canceled(id: &str) -> bool {
    CANCELED.lock().map(|g| g.contains(id)).unwrap_or(false)
}

/* ───────────────────────── 命令 ───────────────────────── */

/// 默认下载目录：应用数据目录下的 downloads（iOS / Android / 桌面一致）
#[tauri::command]
pub fn dl_default_dir(app: AppHandle) -> String {
    let dir = app
        .path()
        .app_data_dir()
        .map(|p| p.join("downloads"))
        .unwrap_or_else(|_| PathBuf::from("."));
    let _ = std::fs::create_dir_all(&dir);
    dir.to_string_lossy().to_string()
}

/// 手机端没有桌面文件夹选择框：直接返回应用自己的下载目录
#[tauri::command]
pub async fn dl_pick_dir(app: AppHandle) -> Result<Option<String>, String> {
    Ok(Some(dl_default_dir(app)))
}

/// 删除一个已下载的视频文件（连同 .idx.json 索引）；文件已不存在也算成功，保证记录能清掉
#[tauri::command]
pub fn dl_delete(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if p.is_dir() {
        return Err("这是文件夹，不能当视频删除".into());
    }
    if p.is_file() {
        std::fs::remove_file(&p).map_err(|e| format!("删除失败：{e}"))?;
    }
    let idx = PathBuf::from(format!("{}.idx.json", p.display()));
    let _ = std::fs::remove_file(idx);
    Ok(())
}

/// 批量检查文件是否仍存在：用于启动时清理被用户手动删掉的记录
#[tauri::command]
pub fn dl_exists(paths: Vec<String>) -> Vec<bool> {
    paths
        .iter()
        .map(|path| PathBuf::from(path).is_file())
        .collect()
}

/// 移动端没有「在文件管理器里定位」；保留命令让前端跨平台共用
#[tauri::command]
pub fn dl_reveal(path: String) -> Result<(), String> {
    let _ = path;
    Ok(())
}

#[tauri::command]
pub fn dl_cancel(id: String) {
    if let Ok(mut g) = CANCELED.lock() {
        g.insert(id);
    }
}

/// 批量入队：逐集串行下载，避免一次性打满上游
#[tauri::command]
pub async fn dl_start(
    app: AppHandle,
    items: Vec<DlItem>,
    dir: String,
) -> Result<Vec<String>, String> {
    if items.is_empty() {
        return Err("没有要下载的剧集".into());
    }
    let dir = dir.trim().to_string();
    if dir.is_empty() {
        return Err("请先选择下载文件夹".into());
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法写入目录：{e}"))?;

    let ids: Vec<String> = items.iter().map(|it| it.id.clone()).collect();

    for it in items.iter() {
        emit(
            &app,
            &Progress {
                id: it.id.clone(),
                name: it.name.clone(),
                state: "queued".into(),
                done: 0,
                total: 0,
                bytes: 0,
                path: None,
                err: None,
            },
        );
    }

    let app2 = app.clone();
    let items2 = items.clone();
    let ids2 = ids.clone();
    tauri::async_runtime::spawn(async move {
        for it in items2.iter() {
            let id = it.id.as_str();
            if is_canceled(id) {
                emit(
                    &app2,
                    &Progress {
                        id: id.into(),
                        name: it.name.clone(),
                        state: "canceled".into(),
                        done: 0,
                        total: 0,
                        bytes: 0,
                        path: None,
                        err: None,
                    },
                );
                continue;
            }
            emit(
                &app2,
                &Progress {
                    id: id.into(),
                    name: it.name.clone(),
                    state: "running".into(),
                    done: 0,
                    total: 0,
                    bytes: 0,
                    path: None,
                    err: None,
                },
            );
            match save_media(
                Some(&app2),
                id,
                &it.name,
                &it.file,
                &it.url,
                &it.format,
                it.max_height,
                &dir,
            )
            .await
            {
                Ok(path) => emit(
                    &app2,
                    &Progress {
                        id: id.into(),
                        name: it.name.clone(),
                        state: "done".into(),
                        done: 1,
                        total: 1,
                        bytes: std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
                        path: Some(path),
                        err: None,
                    },
                ),
                Err(e) => {
                    let state = if is_canceled(id) { "canceled" } else { "error" };
                    emit(
                        &app2,
                        &Progress {
                            id: id.into(),
                            name: it.name.clone(),
                            state: state.into(),
                            done: 0,
                            total: 0,
                            bytes: 0,
                            path: None,
                            err: Some(e),
                        },
                    );
                }
            }
        }
        if let Ok(mut g) = CANCELED.lock() {
            for id in &ids2 {
                g.remove(id);
            }
        }
    });

    Ok(ids)
}

/* ───────────────────────── 单集下载 ───────────────────────── */

/// 把一个播放地址落成文件
pub async fn save_media(
    app: Option<&AppHandle>,
    id: &str,
    label: &str,
    base_name: &str,
    url: &str,
    format: &str,
    max_height: Option<u32>,
    dir: &str,
) -> Result<String, String> {
    let base_name = sanitize(base_name);
    let lower = url.to_lowercase();
    let is_hls = format.eq_ignore_ascii_case("hls")
        || lower.contains(".m3u8")
        || url.starts_with("hg-inline://");

    if !is_hls {
        // 直链 mp4 / flv：原样流式下载
        let ext = ext_of(url).unwrap_or("mp4");
        let target = unique_path(dir, &format!("{base_name}.{ext}"));
        stream_to_file(app, id, label, url, &target).await?;
        return Ok(target);
    }

    // 拉 m3u8（可能是 master 列表，按 max_height 选一路）
    let text = resolve_media_playlist(url, max_height).await?;
    let pl = parse_media_playlist(&text)?;
    if pl.segs.is_empty() {
        return Err("播放列表里没有分片".into());
    }

    let ext = if pl.init.is_some() { "mp4" } else { "ts" };
    let target = unique_path(dir, &format!("{base_name}.{ext}"));
    let total = pl.segs.len() as u32 + if pl.init.is_some() { 1 } else { 0 };
    let hls_unwrap = crate::source::commands::active_hls_unwrap();
    let key_cache: Arc<Mutex<HashMap<String, Arc<Vec<u8>>>>> = Arc::new(Mutex::new(HashMap::new()));

    let file = std::fs::File::create(&target).map_err(|e| format!("创建文件失败：{e}"))?;
    let mut w = std::io::BufWriter::with_capacity(1 << 20, file);
    let mut done = 0u32;
    let mut bytes = 0u64;
    // 记录分片在文件里的字节区间与时长，供「下载」页本地回放
    let mut idx_segments: Vec<serde_json::Value> = Vec::new();
    let mut idx_init: Option<serde_json::Value> = None;

    let push = |done: u32, bytes: u64| {
        if let Some(app) = app {
            emit(
                app,
                &Progress {
                    id: id.to_string(),
                    name: label.to_string(),
                    state: "running".into(),
                    done,
                    total,
                    bytes,
                    path: None,
                    err: None,
                },
            );
        }
    };

    if let Some(init) = &pl.init {
        let b = match crate::media::load_segment(init, hls_unwrap).await {
            Ok((_, b)) => b.to_vec(),
            Err(e) => {
                drop(w);
                let _ = std::fs::remove_file(&target);
                return Err(format!("初始化分片下载失败：{e}"));
            }
        };
        idx_init = Some(serde_json::json!({"start": 0u64, "len": b.len() as u64}));
        w.write_all(&b).map_err(|e| e.to_string())?;
        bytes += b.len() as u64;
        done += 1;
        push(done, bytes);
    }

    for batch in pl.segs.chunks(PARALLEL) {
        if is_canceled(id) {
            drop(w);
            let _ = std::fs::remove_file(&target);
            return Err("已取消".into());
        }
        let mut set = JoinSet::new();
        for (i, seg) in batch.iter().enumerate() {
            let seg = seg.clone();
            let cache = Arc::clone(&key_cache);
            set.spawn(async move {
                let dur = seg.dur;
                (i, dur, fetch_seg_bytes(&seg, hls_unwrap, cache).await)
            });
        }
        let mut got: Vec<(usize, f64, Result<Vec<u8>, String>)> = Vec::new();
        while let Some(r) = set.join_next().await {
            match r {
                Ok(v) => got.push(v),
                Err(e) => {
                    drop(w);
                    let _ = std::fs::remove_file(&target);
                    return Err(format!("分片任务失败：{e}"));
                }
            }
        }
        got.sort_by_key(|(i, _, _)| *i);
        for (_, dur, res) in got {
            let b = match res {
                Ok(b) => b,
                Err(e) => {
                    drop(w);
                    let _ = std::fs::remove_file(&target);
                    return Err(e);
                }
            };
            idx_segments
                .push(serde_json::json!({"start": bytes, "len": b.len() as u64, "dur": dur}));
            w.write_all(&b).map_err(|e| e.to_string())?;
            bytes += b.len() as u64;
            done += 1;
        }
        push(done, bytes);
    }

    w.flush().map_err(|e| e.to_string())?;
    // 分片索引写到旁边，回放时按字节区间直接切片，拖动进度条不用重扫整个文件
    let idx = serde_json::json!({"init": idx_init, "segments": idx_segments});
    let _ = std::fs::write(format!("{target}.idx.json"), idx.to_string());
    Ok(target)
}

/// 直链（mp4 / flv）流式下载：与媒体代理共用同一套网络栈（DNS 回退 / 代理 / Referer）
async fn stream_to_file(
    app: Option<&AppHandle>,
    id: &str,
    label: &str,
    url: &str,
    target: &str,
) -> Result<(), String> {
    let resource = crate::playback_log::resource_id(url);
    let timeout = Duration::from_secs(30);
    let deadline = Instant::now() + timeout;
    let mut resp = crate::media_referer::get_with_fallback_for(
        url, &resource, 1, timeout, deadline, false, false, true,
    )
    .await?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let total_bytes = resp.content_length().unwrap_or(0);
    let mut f = std::fs::File::create(target).map_err(|e| format!("创建文件失败：{e}"))?;
    let mut bytes = 0u64;
    let mut last = 0u64;
    loop {
        if is_canceled(id) {
            drop(f);
            let _ = std::fs::remove_file(target);
            return Err("已取消".into());
        }
        let chunk = match resp.chunk().await {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(e) => {
                drop(f);
                let _ = std::fs::remove_file(target);
                return Err(format!("下载中断：{e}"));
            }
        };
        f.write_all(&chunk).map_err(|e| e.to_string())?;
        bytes += chunk.len() as u64;
        if bytes - last > 512 * 1024 {
            last = bytes;
            if let Some(app) = app {
                emit(
                    app,
                    &Progress {
                        id: id.to_string(),
                        name: label.to_string(),
                        state: "running".into(),
                        done: if total_bytes > 0 {
                            (bytes as f64 / total_bytes as f64 * 1000.0) as u32
                        } else {
                            0
                        },
                        total: if total_bytes > 0 { 1000 } else { 0 },
                        bytes,
                        path: None,
                        err: None,
                    },
                );
            }
        }
    }
    Ok(())
}

/* ───────────────────────── HLS 解析 ───────────────────────── */

#[derive(Clone)]
struct HlsKey {
    /// 密钥地址（上游原始地址 / hg-inline 内联 key）
    uri: String,
    iv: Option<[u8; 16]>,
}

#[derive(Clone)]
struct HlsSeg {
    /// 分片上游地址（交给 media::load_segment）
    target: String,
    seq: u64,
    dur: f64,
    key: Option<HlsKey>,
    /// EXT-X-BYTERANGE：从分片原始字节里截取 [off, off + len)
    byterange: Option<(u64, u64)>,
}

struct HlsPlaylist {
    init: Option<String>,
    segs: Vec<HlsSeg>,
}

/// 从改写后的地址（`.../seg?u=<enc>`）里还原上游原始 URL
fn decode_seg_target(uri: &str) -> Option<String> {
    let marker = "/seg?u=";
    let idx = uri.find(marker)?;
    let raw = &uri[idx + marker.len()..];
    let raw = raw.split('&').next().unwrap_or(raw);
    Some(percent_decode_str(raw).decode_utf8_lossy().to_string())
}

fn attr(line: &str, name: &str) -> Option<String> {
    let pat = format!("{name}=");
    let bytes = line.as_bytes();
    let mut from = 0usize;
    while let Some(pos) = line[from..].find(&pat) {
        let at = from + pos;
        // 前一个字符必须是 , 或 :，避免 XURI= 之类误匹配
        let boundary = at == 0 || matches!(bytes[at - 1], b',' | b':');
        if boundary {
            let start = at + pat.len();
            let rest = &line[start..];
            if let Some(stripped) = rest.strip_prefix('"') {
                if let Some(end) = stripped.find('"') {
                    return Some(stripped[..end].to_string());
                }
            } else {
                let end = rest.find(',').unwrap_or(rest.len());
                return Some(rest[..end].trim().to_string());
            }
        }
        from = at + pat.len();
    }
    None
}

fn parse_iv(s: &str) -> Option<[u8; 16]> {
    let hex = s.trim().trim_start_matches("0x").trim_start_matches("0X");
    if hex.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    for i in 0..16 {
        out[i] = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

/// 解析已改写的媒体播放列表（所有 URI 都是 `.../seg?u=<enc>` 形式）
fn parse_media_playlist(text: &str) -> Result<HlsPlaylist, String> {
    let mut out = HlsPlaylist {
        init: None,
        segs: Vec::new(),
    };
    let mut key: Option<HlsKey> = None;
    let mut dur = 0.0f64;
    let mut seq: u64 = 0;
    let mut pending_range: Option<(u64, Option<u64>)> = None;
    let mut last_url = String::new();
    let mut last_range_end: u64 = 0;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            seq = rest.trim().parse().unwrap_or(0);
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            dur = rest
                .split(',')
                .next()
                .and_then(|s| s.trim().parse::<f64>().ok())
                .unwrap_or(0.0);
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-KEY:") {
            let method = attr(rest, "METHOD").unwrap_or_default().to_uppercase();
            if method == "NONE" {
                key = None;
            } else if method == "AES-128" {
                let uri = attr(rest, "URI").ok_or_else(|| "AES-128 缺少密钥地址".to_string())?;
                let target = decode_seg_target(&uri).unwrap_or(uri);
                let iv = attr(rest, "IV").and_then(|v| parse_iv(&v));
                key = Some(HlsKey { uri: target, iv });
            } else if method.is_empty() {
                // 没有 METHOD 的 KEY 行忽略
            } else {
                return Err(format!("暂不支持这种 HLS 加密方式：{method}"));
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MAP:") {
            if let Some(uri) = attr(rest, "URI") {
                let target = decode_seg_target(&uri).unwrap_or(uri);
                out.init = Some(target);
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            let v = rest.trim();
            let (len, off) = match v.split_once('@') {
                Some((l, o)) => (l.trim().parse::<u64>().ok(), o.trim().parse::<u64>().ok()),
                None => (v.parse::<u64>().ok(), None),
            };
            if let Some(len) = len {
                pending_range = Some((len, off));
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        // URI 行
        let target = decode_seg_target(line).unwrap_or_else(|| line.to_string());
        let byterange = pending_range.take().map(|(len, off)| {
            let start = match off {
                Some(o) => o,
                None if last_url == target => last_range_end,
                None => 0,
            };
            last_range_end = start + len;
            (len, start)
        });
        last_url = target.clone();
        out.segs.push(HlsSeg {
            target,
            seq,
            dur,
            key: key.clone(),
            byterange,
        });
        seq += 1;
        dur = 0.0;
    }
    Ok(out)
}

/// 从 master 列表里选一路：优先 ≤ max_height 的最高分辨率，其次最低分辨率
fn pick_variant(text: &str, max_height: Option<u32>) -> Option<String> {
    let mut variants: Vec<(u32, u64, String)> = Vec::new();
    let mut pending: Option<(u32, u64)> = None;
    for raw in text.lines() {
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            let bandwidth: u64 = attr(rest, "BANDWIDTH")
                .or_else(|| attr(rest, "AVERAGE-BANDWIDTH"))
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
            let height: u32 = attr(rest, "RESOLUTION")
                .and_then(|v| v.split_once('x').map(|(_, h)| h.trim().to_string()))
                .and_then(|h| h.parse().ok())
                .unwrap_or(0);
            pending = Some((height, bandwidth));
            continue;
        }
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((height, bandwidth)) = pending.take() {
            let target = decode_seg_target(line).unwrap_or_else(|| line.to_string());
            variants.push((height, bandwidth, target));
        }
    }
    if variants.is_empty() {
        return None;
    }
    let pick = match max_height.filter(|h| *h > 0) {
        Some(limit) => {
            let fitting: Vec<&(u32, u64, String)> = variants
                .iter()
                .filter(|v| v.0 > 0 && v.0 <= limit)
                .collect();
            if fitting.is_empty() {
                variants
                    .iter()
                    .filter(|v| v.0 > 0)
                    .min_by_key(|v| v.0)
                    .or_else(|| variants.first())
            } else {
                fitting.into_iter().max_by_key(|v| (v.0, v.1))
            }
        }
        None => variants.iter().max_by_key(|v| (v.0, v.1)),
    }?;
    Some(pick.2.clone())
}

/// 拉取媒体播放列表：遇到 master 列表则按清晰度上限选一路并继续，最多嵌套 4 层
async fn resolve_media_playlist(url: &str, max_height: Option<u32>) -> Result<String, String> {
    let prefix = crate::media::LOCAL_ORIGIN;
    let mut current = url.to_string();
    for _ in 0..4 {
        let text = crate::media::load_playlist(&current, prefix, false, false).await?;
        if !text.contains("#EXT-X-STREAM-INF") {
            return Ok(text.as_ref().clone());
        }
        let Some(next) = pick_variant(&text, max_height) else {
            return Ok(text.as_ref().clone());
        };
        current = next;
    }
    Err("m3u8 嵌套层级过深".into())
}

/// 取标准 AES-128 的密钥（内联 key 直接读内存，普通 key 走媒体网络栈）
async fn fetch_key(
    uri: &str,
    cache: &Arc<Mutex<HashMap<String, Arc<Vec<u8>>>>>,
) -> Result<Arc<Vec<u8>>, String> {
    if let Some(hit) = cache.lock().ok().and_then(|c| c.get(uri).cloned()) {
        return Ok(hit);
    }
    let bytes = if uri.starts_with("hg-inline://") {
        crate::media_referer::resolve_inline_key(uri)
            .ok_or_else(|| "内联密钥已失效，请返回重新解析播放".to_string())?
    } else {
        let (_, b) = crate::net::fetch_bytes(uri).await?;
        Arc::new(b)
    };
    if let Ok(mut c) = cache.lock() {
        c.insert(uri.to_string(), Arc::clone(&bytes));
    }
    Ok(bytes)
}

async fn fetch_seg_bytes(
    seg: &HlsSeg,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    key_cache: Arc<Mutex<HashMap<String, Arc<Vec<u8>>>>>,
) -> Result<Vec<u8>, String> {
    let (_, data) = crate::media::load_segment(&seg.target, hls_unwrap).await?;
    let mut bytes: Vec<u8> = if let Some((len, off)) = seg.byterange {
        let start = (off as usize).min(data.len());
        let end = start.saturating_add(len as usize).min(data.len());
        data[start..end].to_vec()
    } else {
        data.as_ref().clone()
    };
    if let Some(key) = &seg.key {
        let key_bytes = fetch_key(&key.uri, &key_cache).await?;
        if key_bytes.len() != 16 {
            return Err("AES-128 密钥长度不对".into());
        }
        let iv = key.iv.unwrap_or_else(|| seq_iv(seg.seq));
        bytes =
            aes_cbc_decrypt(&key_bytes, &iv, &bytes).ok_or_else(|| "分片解密失败".to_string())?;
    }
    Ok(bytes)
}

fn seq_iv(seq: u64) -> [u8; 16] {
    let mut iv = [0u8; 16];
    iv[8..16].copy_from_slice(&seq.to_be_bytes());
    iv
}

fn aes_cbc_decrypt(key: &[u8], iv: &[u8; 16], data: &[u8]) -> Option<Vec<u8>> {
    if key.len() != 16 || data.is_empty() || data.len() % 16 != 0 {
        return None;
    }
    let cipher = Aes128::new_from_slice(key).ok()?;
    let mut prev = *iv;
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.chunks(16) {
        let mut ct = [0u8; 16];
        ct.copy_from_slice(chunk);
        let mut block = ct;
        cipher.decrypt_block((&mut block).into());
        for i in 0..16 {
            out.push(block[i] ^ prev[i]);
        }
        prev = ct;
    }
    // 去掉 PKCS#7 填充
    if let Some(&pad) = out.last() {
        let p = pad as usize;
        if (1..=16).contains(&p) && out.len() >= p && out[out.len() - p..].iter().all(|b| *b == pad)
        {
            out.truncate(out.len() - p);
        }
    }
    Some(out)
}

/* ───────────────────────── 文件名 ───────────────────────── */

fn sanitize(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => ' ',
            c if (c as u32) < 0x20 => ' ',
            c => c,
        })
        .collect();
    let squeezed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = squeezed.trim_matches(['.', ' ']).to_string();
    if trimmed.is_empty() {
        "未命名".to_string()
    } else if trimmed.chars().count() > 80 {
        trimmed.chars().take(80).collect()
    } else {
        trimmed
    }
}

fn unique_path(dir: &str, name: &str) -> String {
    let mut p = PathBuf::from(dir).join(name);
    if !p.exists() {
        return p.to_string_lossy().to_string();
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) => (s.to_string(), format!(".{e}")),
        None => (name.to_string(), String::new()),
    };
    for i in 2..1000 {
        p = PathBuf::from(dir).join(format!("{stem} ({i}){ext}"));
        if !p.exists() {
            return p.to_string_lossy().to_string();
        }
    }
    p.to_string_lossy().to_string()
}

fn ext_of(url: &str) -> Option<&'static str> {
    let lower = url.to_lowercase();
    if lower.contains(".mp4") {
        Some("mp4")
    } else if lower.contains(".flv") {
        Some("flv")
    } else if lower.contains(".m4v") {
        Some("m4v")
    } else if lower.contains(".webm") {
        Some("webm")
    } else {
        None
    }
}

/* ───────────────────── 已下载视频的本地回放 ───────────────────── */

/// 单个分片在文件里的位置与时长
#[derive(Clone)]
struct SegRange {
    start: u64,
    len: u64,
    dur: f64,
}

struct PlayEntry {
    path: PathBuf,
    ext: String,
    init: Option<SegRange>,
    segments: Vec<SegRange>,
}

static PLAY: Lazy<Mutex<HashMap<String, Arc<PlayEntry>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static TOKENS: Mutex<u64> = Mutex::new(0);

fn read_idx(path: &Path) -> Option<(Option<SegRange>, Vec<SegRange>)> {
    let text =
        std::fs::read_to_string(PathBuf::from(format!("{}.idx.json", path.display()))).ok()?;
    #[derive(Deserialize)]
    struct Part {
        start: u64,
        len: u64,
        #[serde(default)]
        dur: f64,
    }
    #[derive(Deserialize)]
    struct Idx {
        #[serde(default)]
        init: Option<Part>,
        #[serde(default)]
        segments: Vec<Part>,
    }
    let idx: Idx = serde_json::from_str(&text).ok()?;
    let conv = |p: Part| SegRange {
        start: p.start,
        len: p.len,
        dur: p.dur,
    };
    let init = idx.init.map(conv);
    let segments: Vec<SegRange> = idx.segments.into_iter().map(conv).collect();
    if segments.is_empty() {
        None
    } else {
        Some((init, segments))
    }
}

/// 为一个已下载文件注册回放令牌，返回 `{ token, url, hls, ext, duration }`
#[tauri::command]
pub fn dl_serve(path: String) -> Result<serde_json::Value, String> {
    let file = PathBuf::from(&path);
    if !file.is_file() {
        return Err("文件不存在，可能已被移动或删除".into());
    }
    let ext = file
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("mp4")
        .to_lowercase();
    let indexed = read_idx(&file);
    let hls = indexed.is_some() && ext != "flv" && ext != "webm";
    let duration: f64 = indexed
        .as_ref()
        .map(|(init, segs)| {
            segs.iter().map(|s| s.dur).sum::<f64>() + init.as_ref().map(|i| i.dur).unwrap_or(0.0)
        })
        .unwrap_or(0.0);

    let mut counter = TOKENS.lock().map_err(|_| "回放令牌不可用".to_string())?;
    *counter += 1;
    let nanis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let token = format!("{}-{}", *counter, nanis % 1_000_000_000);
    drop(counter);

    let entry = match indexed {
        Some((init, segments)) => PlayEntry {
            path: file,
            ext: ext.clone(),
            init,
            segments,
        },
        None => PlayEntry {
            path: file,
            ext: ext.clone(),
            init: None,
            segments: vec![SegRange {
                start: 0,
                len: 0,
                dur: 0.0,
            }],
        },
    };
    if let Ok(mut map) = PLAY.lock() {
        map.insert(token.clone(), Arc::new(entry));
        // 令牌只在本次会话里用，太久以前的清掉，避免一直涨内存
        if map.len() > 24 {
            let keys: Vec<String> = map.keys().cloned().collect();
            for k in keys.into_iter().take(map.len() - 24) {
                map.remove(&k);
            }
        }
    }
    Ok(serde_json::json!({
        "token": token,
        "url": format!("dl://{token}/index.m3u8"),
        "hls": hls,
        "ext": ext,
        "duration": duration,
    }))
}

fn content_type(ext: &str) -> &'static str {
    match ext {
        "mp4" | "m4v" => "video/mp4",
        "flv" => "video/x-flv",
        "webm" => "video/webm",
        _ => "video/mp2t",
    }
}

fn read_slice(path: &Path, start: u64, len: u64) -> Result<Vec<u8>, String> {
    const CAP: u64 = 24 * 1024 * 1024;
    let len = len.min(CAP);
    let mut f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len as usize];
    let mut read = 0usize;
    while read < buf.len() {
        let n = f.read(&mut buf[read..]).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        read += n;
    }
    buf.truncate(read);
    Ok(buf)
}

/// 解析 `Range: bytes=start-end`
fn parse_range_header(raw: &str, size: u64) -> Option<(u64, u64)> {
    let rest = raw.trim().strip_prefix("bytes=")?;
    let (start, end) = rest.split_once('-')?;
    let start: u64 = start.trim().parse().ok()?;
    let end: u64 = if end.trim().is_empty() {
        size.saturating_sub(1)
    } else {
        end.trim().parse::<u64>().ok()?.min(size.saturating_sub(1))
    };
    if start > end || start >= size {
        return None;
    }
    Some((start, end))
}

/// 整文件按 Range 切片返回（直链 mp4 没有分片索引时使用）
fn serve_file_range(
    path: &Path,
    ext: &str,
    range: Option<&str>,
) -> tauri::http::Response<MediaBody> {
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if size == 0 {
        return respond_body(
            404,
            "text/plain",
            MediaBody::Static(b"not found"),
            "no-store",
        );
    }
    let parsed = range.and_then(|r| parse_range_header(r, size));
    let (start, end, ranged) = match parsed {
        Some((s, e)) => (s, e, true),
        None => (0, size - 1, false),
    };
    const CAP: u64 = 16 * 1024 * 1024;
    let want = (end - start + 1).min(CAP);
    let bytes = match read_slice(path, start, want) {
        Ok(b) if !b.is_empty() => b,
        _ => {
            return respond_body(
                404,
                "text/plain",
                MediaBody::Static(b"not found"),
                "no-store",
            )
        }
    };
    let actual = bytes.len() as u64;
    let mut resp = respond_body(
        if ranged { 206 } else { 200 },
        content_type(ext),
        MediaBody::Owned(bytes),
        "no-store",
    );
    let headers = resp.headers_mut();
    headers.insert(
        tauri::http::header::ACCEPT_RANGES,
        tauri::http::HeaderValue::from_static("bytes"),
    );
    if ranged {
        if let Ok(v) = tauri::http::HeaderValue::from_str(&format!(
            "bytes {}-{}/{}",
            start,
            start + actual - 1,
            size
        )) {
            headers.insert(tauri::http::header::CONTENT_RANGE, v);
        }
    }
    resp
}

/// 处理 `dl://<token>/<part>` 的本地回放请求（由 media::handle_body 在识别到 dl:// 前缀后调用）
pub(crate) async fn serve_local(
    tail: &str,
    origin: &str,
    range: Option<&str>,
) -> tauri::http::Response<MediaBody> {
    let Some((token, part)) = tail.split_once('/') else {
        return respond_body(
            404,
            "text/plain",
            MediaBody::Static(b"not found"),
            "no-store",
        );
    };
    let entry = PLAY.lock().ok().and_then(|m| m.get(token).cloned());
    let Some(entry) = entry else {
        return respond_body(
            404,
            "text/plain",
            MediaBody::Static(b"not found"),
            "no-store",
        );
    };
    match part {
        "index.m3u8" => {
            let enc = |s: &str| utf8_percent_encode(s, NON_ALPHANUMERIC).to_string();
            let mut out = String::with_capacity(256 + entry.segments.len() * 80);
            out.push_str(
                "#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MEDIA-SEQUENCE:0\n",
            );
            let longest = entry
                .segments
                .iter()
                .map(|s| s.dur)
                .filter(|d| d.is_finite() && *d > 0.0)
                .fold(2.0f64, f64::max);
            out.push_str(&format!(
                "#EXT-X-TARGETDURATION:{}\n",
                longest.ceil() as u64
            ));
            if entry.init.is_some() {
                out.push_str(&format!(
                    "#EXT-X-MAP:URI=\"{origin}/hls?u={}\"\n",
                    enc(&format!("dl://{token}/init"))
                ));
            }
            let indexed = entry.path.extension().is_some()
                && entry.segments.first().map(|s| s.len > 0).unwrap_or(false);
            if indexed {
                for (i, seg) in entry.segments.iter().enumerate() {
                    let d = if seg.dur > 0.0 { seg.dur } else { 2.0 };
                    out.push_str(&format!(
                        "#EXTINF:{:.3},\n{origin}/hls?u={}\n",
                        d,
                        enc(&format!("dl://{token}/seg/{i}"))
                    ));
                }
            } else {
                // 老记录没有 idx：整文件当作一个分片
                out.push_str(&format!(
                    "#EXTINF:2.0,\n{origin}/hls?u={}\n",
                    enc(&format!("dl://{token}/file"))
                ));
            }
            out.push_str("#EXT-X-ENDLIST\n");
            respond_body(
                200,
                "application/vnd.apple.mpegurl",
                MediaBody::SharedStr(Arc::new(out)),
                "no-store",
            )
        }
        "init" => {
            let Some(init) = &entry.init else {
                return respond_body(
                    404,
                    "text/plain",
                    MediaBody::Static(b"not found"),
                    "no-store",
                );
            };
            match read_slice(&entry.path, init.start, init.len) {
                Ok(bytes) => {
                    serve_cached_body(content_type(&entry.ext), Arc::new(bytes), range, "no-store")
                }
                Err(_) => respond_body(
                    404,
                    "text/plain",
                    MediaBody::Static(b"not found"),
                    "no-store",
                ),
            }
        }
        "file" => serve_file_range(&entry.path, &entry.ext, range),
        _ => {
            let Some(idx) = part
                .strip_prefix("seg/")
                .and_then(|s| s.parse::<usize>().ok())
            else {
                return respond_body(
                    404,
                    "text/plain",
                    MediaBody::Static(b"not found"),
                    "no-store",
                );
            };
            let Some(seg) = entry.segments.get(idx) else {
                return respond_body(
                    404,
                    "text/plain",
                    MediaBody::Static(b"not found"),
                    "no-store",
                );
            };
            match read_slice(&entry.path, seg.start, seg.len) {
                Ok(bytes) => {
                    serve_cached_body(content_type(&entry.ext), Arc::new(bytes), range, "no-store")
                }
                Err(_) => respond_body(
                    404,
                    "text/plain",
                    MediaBody::Static(b"not found"),
                    "no-store",
                ),
            }
        }
    }
}
