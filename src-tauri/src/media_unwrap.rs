//! Declarative HLS unwrapping (`png-chunk`, `prefix-strip`, `ts-sync`),
//! cover image decryption/magic-scanning, and sanitized playlist diagnostics.
//!
//! When the active video source declares `manifest.media.hlsUnwrap`, `/hls` and `/seg`
//! extract playlist/segment payloads embedded inside PNG ancillary chunks or disguised
//! behind fake image headers while transparently passing through standard HLS streams
//! and encryption keys. When `manifest.media.imageDecrypt` is declared, `/img` decrypts
//! or strips disguised covers (AES-128/256 CBC/ECB, repeating XOR, prefix strip, or
//! bounded image-magic scan).

use crate::source::manifest::{HlsUnwrapEncoding, HlsUnwrapSpec, ImageDecryptSpec};
use aes::cipher::consts::U16;
use aes::cipher::{BlockDecrypt, KeyInit};
use aes::{Aes128, Aes256};
use flate2::read::ZlibDecoder;
use std::io::Read;

pub(crate) const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
pub(crate) const MAX_PLAYLIST_UNWRAP_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_SEGMENT_UNWRAP_BYTES: usize = 64 * 1024 * 1024;

pub(crate) fn is_png(bytes: &[u8]) -> bool {
    bytes.starts_with(PNG_SIG)
}

/// True when `bytes` starts with a PNG signature or is a non-empty prefix of it
/// (e.g. a native player's `Range: bytes=0-1` probe returning `89 50`).
pub(crate) fn looks_like_png_prefix(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    bytes.starts_with(PNG_SIG) || (bytes.len() < PNG_SIG.len() && PNG_SIG.starts_with(bytes))
}

pub(crate) fn scope_tag(spec: Option<HlsUnwrapSpec>) -> String {
    match spec {
        Some(HlsUnwrapSpec::PngChunk { chunk, encoding }) => {
            let chunk_str = std::str::from_utf8(&chunk).unwrap_or("????");
            format!("png-chunk:{chunk_str}:{}", encoding.as_str())
        }
        Some(HlsUnwrapSpec::PrefixStrip { strip_bytes }) => {
            format!("prefix-strip:{strip_bytes}")
        }
        Some(HlsUnwrapSpec::TsSync {
            max_scan_bytes,
            allow_fmp4,
        }) => format!("ts-sync:{max_scan_bytes}:{}", u8::from(allow_fmp4)),
        None => "-".to_string(),
    }
}

fn ends_with_ext_icase(path: &str, exts: &[&str]) -> bool {
    exts.iter().any(|ext| {
        path.len() >= ext.len()
            && path.as_bytes()[path.len() - ext.len()..].eq_ignore_ascii_case(ext.as_bytes())
    })
}

fn url_path_without_query(url: &str) -> &str {
    url.split(['?', '#']).next().unwrap_or(url)
}

pub(crate) fn looks_like_disguised_image_prefix(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    if looks_like_png_prefix(bytes) {
        return true;
    }
    // JPEG FF D8 (or 1-byte probe FF), GIF8, BMP "BM", WebP "RIFF....WEBP"
    if bytes[0] == 0xFF && (bytes.len() == 1 || bytes[1] == 0xD8) {
        return true;
    }
    if bytes.starts_with(b"GIF8") || (bytes.len() < 4 && b"GIF8".starts_with(bytes)) {
        return true;
    }
    if bytes.starts_with(b"BM") || bytes == b"B" {
        return true;
    }
    if bytes.len() >= 12 {
        return bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP";
    }
    if bytes.len() < 4 && b"RIFF".starts_with(bytes) {
        return true;
    }
    false
}

pub(crate) fn should_bypass_range(spec: Option<HlsUnwrapSpec>, url: &str) -> bool {
    let path = url_path_without_query(url);
    match spec {
        None => false,
        Some(HlsUnwrapSpec::PngChunk { .. }) => ends_with_ext_icase(path, &[".png"]),
        Some(HlsUnwrapSpec::PrefixStrip { .. } | HlsUnwrapSpec::TsSync { .. }) => {
            !ends_with_ext_icase(path, &[".mp4", ".m4v", ".webm", ".mov", ".ogv"])
        }
    }
}

pub(crate) fn looks_like_wrapped_mime(spec: Option<HlsUnwrapSpec>, ctype: Option<&str>) -> bool {
    let Some(raw) = ctype else {
        return false;
    };
    let mime = raw.split(';').next().unwrap_or("").trim();
    match spec {
        None => false,
        Some(HlsUnwrapSpec::PngChunk { .. }) => mime.eq_ignore_ascii_case("image/png"),
        Some(HlsUnwrapSpec::PrefixStrip { .. } | HlsUnwrapSpec::TsSync { .. }) => {
            mime.len() >= 6 && mime.as_bytes()[..6].eq_ignore_ascii_case(b"image/")
        }
    }
}

pub(crate) fn looks_like_wrapped_prefix(spec: Option<HlsUnwrapSpec>, bytes: &[u8]) -> bool {
    match spec {
        None => false,
        Some(HlsUnwrapSpec::PngChunk { .. }) => looks_like_png_prefix(bytes),
        Some(HlsUnwrapSpec::PrefixStrip { .. } | HlsUnwrapSpec::TsSync { .. }) => {
            looks_like_disguised_image_prefix(bytes)
        }
    }
}

pub(crate) enum UnwrapResult {
    Unwrapped(Vec<u8>),
    /// Input was not PNG or did not contain the declared chunk; returns original buffer untouched.
    NoMatchingChunk(Vec<u8>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UnwrapError {
    MalformedPng(&'static str),
    InvalidPayload(&'static str),
    LimitExceeded,
}

impl UnwrapError {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::MalformedPng(msg) | Self::InvalidPayload(msg) => msg,
            Self::LimitExceeded => "unwrapped payload exceeded safety size limit",
        }
    }

    pub(crate) fn issue_code(self) -> &'static str {
        match self {
            Self::MalformedPng(_) => "malformed_png",
            Self::InvalidPayload(_) => "invalid_payload",
            Self::LimitExceeded => "limit_exceeded",
        }
    }
}

const INLINE_UNWRAP_MAX_BYTES: usize = 64 * 1024;
const INLINE_UNWRAP_ZLIB_MAX_BYTES: usize = 32 * 1024;

fn inflate_zlib_bounded(data: &[u8], max_bytes: usize) -> Result<Vec<u8>, UnwrapError> {
    let decoder = ZlibDecoder::new(data);
    let initial = data.len().saturating_mul(2).min(max_bytes).min(8 * 1024 * 1024);
    let mut out = Vec::with_capacity(initial);
    let limit = (max_bytes as u64).saturating_add(1);
    decoder
        .take(limit)
        .read_to_end(&mut out)
        .map_err(|_| UnwrapError::InvalidPayload("invalid zlib payload"))?;
    if out.len() > max_bytes {
        return Err(UnwrapError::LimitExceeded);
    }
    Ok(out)
}

fn extract_in_place(
    mut bytes: Vec<u8>,
    start: usize,
    end: usize,
    max_output_bytes: usize,
) -> Result<Vec<u8>, UnwrapError> {
    let len = end - start;
    if len > max_output_bytes {
        return Err(UnwrapError::LimitExceeded);
    }
    if start > 0 {
        bytes.copy_within(start..end, 0);
    }
    bytes.truncate(len);
    Ok(bytes)
}

fn scan_png_chunks(bytes: &[u8], target: [u8; 4]) -> Result<Vec<(usize, usize)>, UnwrapError> {
    let mut offset = PNG_SIG.len();
    let mut matched: Vec<(usize, usize)> = Vec::new();
    while offset < bytes.len() {
        if bytes.len() - offset < 12 {
            return Err(UnwrapError::MalformedPng("truncated PNG chunk header"));
        }
        let chunk_len = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        if chunk_len > 0x7fff_ffff {
            return Err(UnwrapError::MalformedPng("invalid PNG chunk length"));
        }
        let chunk_type = [
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ];
        let data_start = offset + 8;
        let Some(data_end) = data_start.checked_add(chunk_len) else {
            return Err(UnwrapError::MalformedPng("PNG chunk length overflow"));
        };
        let Some(next_offset) = data_end.checked_add(4) else {
            return Err(UnwrapError::MalformedPng("PNG chunk length overflow"));
        };
        if next_offset > bytes.len() {
            return Err(UnwrapError::MalformedPng("truncated PNG chunk payload"));
        }
        if chunk_type == target {
            matched.push((data_start, data_end));
        }
        offset = next_offset;
        if chunk_type == *b"IEND" {
            break;
        }
    }
    Ok(matched)
}

fn unwrap_scanned(
    mut bytes: Vec<u8>,
    matched: &[(usize, usize)],
    encoding: HlsUnwrapEncoding,
    max_output_bytes: usize,
) -> Result<UnwrapResult, UnwrapError> {
    let (start, end) = if matched.len() == 1 {
        matched[0]
    } else {
        let mut write_pos = 0usize;
        for &(s, e) in matched {
            let len = e - s;
            let next_pos = write_pos.checked_add(len).ok_or(UnwrapError::LimitExceeded)?;
            bytes.copy_within(s..e, write_pos);
            write_pos = next_pos;
        }
        (0, write_pos)
    };
    let decoded = match encoding {
        HlsUnwrapEncoding::Raw => extract_in_place(bytes, start, end, max_output_bytes)?,
        HlsUnwrapEncoding::Zlib => inflate_zlib_bounded(&bytes[start..end], max_output_bytes)?,
        HlsUnwrapEncoding::FlagZlib => {
            if start == end {
                return Err(UnwrapError::InvalidPayload("empty chunk payload"));
            }
            match bytes[start] {
                0x00 => extract_in_place(bytes, start + 1, end, max_output_bytes)?,
                0x01 => inflate_zlib_bounded(&bytes[start + 1..end], max_output_bytes)?,
                _ => return Err(UnwrapError::InvalidPayload("unsupported compression flag")),
            }
        }
    };
    Ok(UnwrapResult::Unwrapped(decoded))
}

fn needs_zlib_inflate(bytes: &[u8], matched: &[(usize, usize)], encoding: HlsUnwrapEncoding) -> bool {
    match encoding {
        HlsUnwrapEncoding::Raw => false,
        HlsUnwrapEncoding::Zlib => true,
        HlsUnwrapEncoding::FlagZlib => matched
            .iter()
            .find(|&&(s, e)| s < e)
            .is_some_and(|&(s, _)| bytes[s] == 0x01),
    }
}

async fn unwrap_png_chunk_async(
    bytes: Vec<u8>,
    chunk: [u8; 4],
    encoding: HlsUnwrapEncoding,
    max_output_bytes: usize,
) -> Result<Result<UnwrapResult, UnwrapError>, tokio::task::JoinError> {
    if !is_png(&bytes) {
        return Ok(Ok(UnwrapResult::NoMatchingChunk(bytes)));
    }
    if bytes.len() > INLINE_UNWRAP_MAX_BYTES {
        return tokio::task::spawn_blocking(move || {
            let matched = scan_png_chunks(&bytes, chunk)?;
            if matched.is_empty() {
                return Ok(UnwrapResult::NoMatchingChunk(bytes));
            }
            unwrap_scanned(bytes, &matched, encoding, max_output_bytes)
        })
        .await;
    }
    let matched = match scan_png_chunks(&bytes, chunk) {
        Ok(m) => m,
        Err(err) => return Ok(Err(err)),
    };
    if matched.is_empty() {
        return Ok(Ok(UnwrapResult::NoMatchingChunk(bytes)));
    }
    if needs_zlib_inflate(&bytes, &matched, encoding) && bytes.len() > INLINE_UNWRAP_ZLIB_MAX_BYTES
    {
        return tokio::task::spawn_blocking(move || {
            unwrap_scanned(bytes, &matched, encoding, max_output_bytes)
        })
        .await;
    }
    Ok(unwrap_scanned(bytes, &matched, encoding, max_output_bytes))
}

/// Extract and decode `chunk` from a PNG payload with checked chunk bounds and a
/// bounded decompression cap. Non-PNG inputs or PNGs without `chunk` return the
/// original buffer inside `UnwrapResult::NoMatchingChunk` without copying.
pub(crate) fn unwrap_png_chunk(
    bytes: Vec<u8>,
    spec: HlsUnwrapSpec,
    max_output_bytes: usize,
) -> Result<UnwrapResult, UnwrapError> {
    let HlsUnwrapSpec::PngChunk { chunk, encoding } = spec else {
        return Ok(UnwrapResult::NoMatchingChunk(bytes));
    };
    if !is_png(&bytes) {
        return Ok(UnwrapResult::NoMatchingChunk(bytes));
    }
    let matched = scan_png_chunks(&bytes, chunk)?;
    if matched.is_empty() {
        return Ok(UnwrapResult::NoMatchingChunk(bytes));
    }
    unwrap_scanned(bytes, &matched, encoding, max_output_bytes)
}

fn looks_like_mpeg_ts_at(bytes: &[u8], offset: usize) -> bool {
    let Some(rem) = bytes.get(offset..) else {
        return false;
    };
    if rem.len() < 188 || rem[0] != 0x47 {
        return false;
    }
    if rem.len() > 188 * 3 {
        rem[188] == 0x47 && rem[376] == 0x47 && rem[564] == 0x47
    } else if rem.len() > 188 * 2 {
        rem[188] == 0x47 && rem[376] == 0x47
    } else if rem.len() > 188 {
        rem[188] == 0x47
    } else {
        rem.len() == 188
    }
}

fn looks_like_mpeg_ts(bytes: &[u8]) -> bool {
    looks_like_mpeg_ts_at(bytes, 0)
}

fn looks_like_fmp4_at(bytes: &[u8], offset: usize) -> bool {
    let Some(rem) = bytes.get(offset..) else {
        return false;
    };
    if rem.len() < 16 {
        return false;
    }
    let box_size = u32::from_be_bytes([rem[0], rem[1], rem[2], rem[3]]) as usize;
    if box_size < 16 || box_size > rem.len() {
        return false;
    }
    match &rem[4..8] {
        b"ftyp" | b"styp" => {
            box_size <= 512
                && box_size.is_multiple_of(4)
                && rem[8..12].iter().all(|&b| (0x20..=0x7e).contains(&b))
        }
        b"moof" => {
            box_size >= 24 && matches!(&rem[12..16], b"mfhd" | b"traf")
        }
        _ => false,
    }
}

pub(crate) fn find_ts_sync_offset(bytes: &[u8], max_scan_bytes: usize) -> Option<usize> {
    if bytes.len() < 188 {
        return None;
    }
    let limit = max_scan_bytes.min(bytes.len() - 188);
    (0..=limit).find(|&off| looks_like_mpeg_ts_at(bytes, off))
}

pub(crate) fn find_fmp4_offset(bytes: &[u8], max_scan_bytes: usize) -> Option<usize> {
    if bytes.len() < 16 {
        return None;
    }
    let limit = max_scan_bytes.min(bytes.len() - 16);
    (0..=limit).find(|&off| looks_like_fmp4_at(bytes, off))
}

fn is_playlist_bytes(bytes: &[u8]) -> bool {
    bytes.starts_with(b"#EXTM3U") || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U")
}

pub(crate) fn sniff_unwrapped_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"#EXTM3U") || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U") {
        "application/vnd.apple.mpegurl"
    } else if looks_like_mpeg_ts(bytes) {
        "video/mp2t"
    } else if bytes.len() >= 8 && matches!(&bytes[4..8], b"ftyp" | b"styp" | b"moof" | b"sidx") {
        "video/mp4"
    } else if bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        "video/webm"
    } else {
        "application/octet-stream"
    }
}

pub(crate) fn magic_hex(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return "empty".to_string();
    }
    let head = &bytes[..bytes.len().min(8)];
    let mut out = String::with_capacity(head.len() * 2);
    for b in head {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

pub(crate) fn sanitize_content_type(ctype: Option<&str>) -> Option<String> {
    let raw = ctype?.trim();
    if raw.is_empty() || raw.contains("://") {
        return None;
    }
    let cleaned: String = raw
        .chars()
        .filter(|&c| c.is_ascii() && (0x20..=0x7e).contains(&(c as u32)))
        .take(64)
        .collect();
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

pub(crate) fn playlist_error(
    route: &str,
    url: &str,
    issue: &str,
    reason: &str,
    ctype: Option<&str>,
    bytes: &[u8],
) -> String {
    let magic = magic_hex(bytes);
    playlist_error_with_meta(route, url, issue, reason, ctype, &magic, bytes.len())
}

pub(crate) fn playlist_error_with_meta(
    route: &str,
    url: &str,
    issue: &str,
    reason: &str,
    ctype: Option<&str>,
    magic: &str,
    bytes_len: usize,
) -> String {
    let clean_ctype = sanitize_content_type(ctype);
    if crate::playback_log::enabled() {
        crate::playback_log::record(
            "proxy.playlist_invalid",
            serde_json::json!({
                "route": route,
                "resource": crate::playback_log::resource_id(url),
                "issue": issue,
                "content_type": clean_ctype,
                "magic_hex": magic,
                "bytes": bytes_len,
            }),
        );
    }
    format!(
        "{reason} (Content-Type: {}, magic: {magic}, bytes: {bytes_len})",
        clean_ctype.as_deref().unwrap_or("none")
    )
}

pub(crate) fn segment_unwrap_error(
    url: &str,
    issue: &str,
    reason: &str,
    ctype: Option<&str>,
    magic: &str,
    bytes_len: usize,
) -> String {
    let clean_ctype = sanitize_content_type(ctype);
    if crate::playback_log::enabled() {
        crate::playback_log::record(
            "proxy.segment_unwrap_failed",
            serde_json::json!({
                "route": "segment_or_key",
                "resource": crate::playback_log::resource_id(url),
                "issue": issue,
                "content_type": clean_ctype,
                "magic_hex": magic,
                "bytes": bytes_len,
            }),
        );
    }
    format!(
        "{reason} (Content-Type: {}, magic: {magic}, bytes: {bytes_len})",
        clean_ctype.as_deref().unwrap_or("none")
    )
}

/// Unwrap (when declared and PNG) and validate an upstream HLS playlist response.
pub(crate) async fn decode_playlist_response(
    final_url: &str,
    ctype: Option<&str>,
    raw_bytes: Vec<u8>,
    spec: Option<HlsUnwrapSpec>,
) -> Result<String, String> {
    let (bytes, unwrapped) = if let Some(HlsUnwrapSpec::PngChunk { chunk, encoding }) =
        spec.filter(|_| is_png(&raw_bytes))
    {
        let raw_len = raw_bytes.len();
        let raw_magic = magic_hex(&raw_bytes);
        let decoded = unwrap_png_chunk_async(raw_bytes, chunk, encoding, MAX_PLAYLIST_UNWRAP_BYTES)
            .await
            .map_err(|_| "playlist unwrap worker failed".to_string())?;
        match decoded {
            Ok(UnwrapResult::Unwrapped(data)) => (data, true),
            Ok(UnwrapResult::NoMatchingChunk(orig)) => {
                let chunk_str = std::str::from_utf8(&chunk).unwrap_or("????");
                let reason = format!("PNG playlist missing declared chunk \"{chunk_str}\"");
                return Err(playlist_error(
                    "playlist",
                    final_url,
                    "missing_chunk",
                    &reason,
                    ctype,
                    &orig,
                ));
            }
            Err(err) => {
                let reason = format!("PNG playlist unwrap failed: {}", err.message());
                return Err(playlist_error_with_meta(
                    "playlist",
                    final_url,
                    err.issue_code(),
                    &reason,
                    ctype,
                    &raw_magic,
                    raw_len,
                ));
            }
        }
    } else {
        (raw_bytes, false)
    };
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) => {
            let reason = if unwrapped {
                "playlist is not valid UTF-8 after PNG unwrap"
            } else {
                "playlist is not valid UTF-8"
            };
            return Err(playlist_error(
                "playlist",
                final_url,
                "invalid_utf8",
                reason,
                ctype,
                err.as_bytes(),
            ));
        }
    };
    if !text.trim_start_matches('\u{feff}').starts_with("#EXTM3U") {
        let reason = if unwrapped {
            "response is not an HLS playlist after PNG unwrap"
        } else {
            "response is not an HLS playlist"
        };
        return Err(playlist_error(
            "playlist",
            final_url,
            "not_extm3u",
            reason,
            ctype,
            text.as_bytes(),
        ));
    }
    Ok(text)
}

fn fallback_segment_mime(url: &str, ctype: Option<String>) -> String {
    ctype.unwrap_or_else(|| {
        let p = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
        if p.ends_with(".ts") {
            "video/mp2t".to_string()
        } else if p.ends_with(".m4s") || p.ends_with(".mp4") {
            "video/mp4".to_string()
        } else {
            "application/octet-stream".to_string()
        }
    })
}

fn decode_ts_sync_sync(
    raw_bytes: Vec<u8>,
    max_scan_bytes: usize,
    allow_fmp4: bool,
) -> Result<(Vec<u8>, Option<&'static str>), UnwrapError> {
    let raw_len = raw_bytes.len();
    if let Some(off) = find_ts_sync_offset(&raw_bytes, max_scan_bytes) {
        if off == 0 {
            return Ok((raw_bytes, Some("video/mp2t")));
        }
        let data = extract_in_place(raw_bytes, off, raw_len, MAX_SEGMENT_UNWRAP_BYTES)?;
        return Ok((data, Some("video/mp2t")));
    }
    if allow_fmp4 {
        if let Some(off) = find_fmp4_offset(&raw_bytes, max_scan_bytes) {
            if off == 0 {
                return Ok((raw_bytes, Some("video/mp4")));
            }
            let data = extract_in_place(raw_bytes, off, raw_len, MAX_SEGMENT_UNWRAP_BYTES)?;
            return Ok((data, Some("video/mp4")));
        }
    }
    Ok((raw_bytes, None))
}

/// Unwrap (when declared) and infer MIME for a `/seg` response.
pub(crate) async fn decode_segment_response(
    url: &str,
    ctype: Option<String>,
    raw_bytes: Vec<u8>,
    spec: Option<HlsUnwrapSpec>,
) -> Result<(Vec<u8>, String), String> {
    let Some(spec) = spec else {
        return Ok((raw_bytes, fallback_segment_mime(url, ctype)));
    };
    match spec {
        HlsUnwrapSpec::PngChunk { chunk, encoding } => {
            if !is_png(&raw_bytes) {
                return Ok((raw_bytes, fallback_segment_mime(url, ctype)));
            }
            let raw_len = raw_bytes.len();
            let raw_magic = magic_hex(&raw_bytes);
            let decoded =
                unwrap_png_chunk_async(raw_bytes, chunk, encoding, MAX_SEGMENT_UNWRAP_BYTES)
                    .await
                    .map_err(|_| "segment unwrap worker failed".to_string())?;
            match decoded {
                Ok(UnwrapResult::Unwrapped(data)) => {
                    let mime = sniff_unwrapped_mime(&data).to_string();
                    Ok((data, mime))
                }
                Ok(UnwrapResult::NoMatchingChunk(orig)) => {
                    Ok((orig, fallback_segment_mime(url, ctype)))
                }
                Err(err) => {
                    let reason = format!("PNG segment unwrap failed: {}", err.message());
                    Err(segment_unwrap_error(
                        url,
                        err.issue_code(),
                        &reason,
                        ctype.as_deref(),
                        &raw_magic,
                        raw_len,
                    ))
                }
            }
        }
        HlsUnwrapSpec::PrefixStrip { strip_bytes } => {
            if is_playlist_bytes(&raw_bytes) {
                return Ok((raw_bytes, fallback_segment_mime(url, ctype)));
            }
            if looks_like_mpeg_ts(&raw_bytes) {
                return Ok((raw_bytes, "video/mp2t".to_string()));
            }
            if looks_like_fmp4_at(&raw_bytes, 0) {
                return Ok((raw_bytes, "video/mp4".to_string()));
            }
            let raw_len = raw_bytes.len();
            if raw_len <= strip_bytes {
                return Ok((raw_bytes, fallback_segment_mime(url, ctype)));
            }
            // Protect small non-disguised payloads such as 16/32-byte #EXT-X-KEY responses.
            if raw_len < 188
                && !looks_like_disguised_image_prefix(&raw_bytes)
                && sniff_unwrapped_mime(&raw_bytes[strip_bytes..]) == "application/octet-stream"
            {
                return Ok((raw_bytes, fallback_segment_mime(url, ctype)));
            }
            let raw_magic = (raw_len > MAX_SEGMENT_UNWRAP_BYTES).then(|| magic_hex(&raw_bytes));
            let decoded = if raw_len > INLINE_UNWRAP_MAX_BYTES {
                tokio::task::spawn_blocking(move || {
                    let data = extract_in_place(
                        raw_bytes,
                        strip_bytes,
                        raw_len,
                        MAX_SEGMENT_UNWRAP_BYTES,
                    )?;
                    let mime = sniff_unwrapped_mime(&data);
                    Ok::<_, UnwrapError>((data, mime))
                })
                .await
                .map_err(|_| "segment unwrap worker failed".to_string())?
            } else {
                extract_in_place(raw_bytes, strip_bytes, raw_len, MAX_SEGMENT_UNWRAP_BYTES).map(
                    |data| {
                        let mime = sniff_unwrapped_mime(&data);
                        (data, mime)
                    },
                )
            };
            let (data, mime) = decoded.map_err(|err| {
                let reason = format!("segment unwrap failed: {}", err.message());
                segment_unwrap_error(
                    url,
                    err.issue_code(),
                    &reason,
                    ctype.as_deref(),
                    raw_magic.as_deref().unwrap_or("empty"),
                    raw_len,
                )
            })?;
            Ok((data, mime.to_string()))
        }
        HlsUnwrapSpec::TsSync {
            max_scan_bytes,
            allow_fmp4,
        } => {
            if is_playlist_bytes(&raw_bytes) {
                return Ok((raw_bytes, fallback_segment_mime(url, ctype)));
            }
            if looks_like_mpeg_ts(&raw_bytes) {
                return Ok((raw_bytes, "video/mp2t".to_string()));
            }
            let raw_len = raw_bytes.len();
            let raw_magic = (raw_len > MAX_SEGMENT_UNWRAP_BYTES).then(|| magic_hex(&raw_bytes));
            let decoded = if raw_len > INLINE_UNWRAP_MAX_BYTES {
                tokio::task::spawn_blocking(move || {
                    decode_ts_sync_sync(raw_bytes, max_scan_bytes, allow_fmp4)
                })
                .await
                .map_err(|_| "segment unwrap worker failed".to_string())?
            } else {
                decode_ts_sync_sync(raw_bytes, max_scan_bytes, allow_fmp4)
            };
            let (data, sniffed_mime) = decoded.map_err(|err| {
                let reason = format!("segment unwrap failed: {}", err.message());
                segment_unwrap_error(
                    url,
                    err.issue_code(),
                    &reason,
                    ctype.as_deref(),
                    raw_magic.as_deref().unwrap_or("empty"),
                    raw_len,
                )
            })?;
            let mime = match sniffed_mime {
                Some(m) => m.to_string(),
                None => fallback_segment_mime(url, ctype),
            };
            Ok((data, mime))
        }
    }
}

/* ───────────────────────── Cover image codecs & magic scan ───────────────────────── */

fn detect_isobmff_image_mime(buf: &[u8]) -> Option<&'static str> {
    if buf.len() < 16 {
        return None;
    }
    let box_size = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    if box_size < 16 || box_size > buf.len() || box_size > 512 || !box_size.is_multiple_of(4) {
        return None;
    }
    if &buf[4..8] != b"ftyp" {
        return None;
    }
    match &buf[8..12] {
        b"avif" | b"avis" => Some("image/avif"),
        b"heic" | b"heix" | b"hevc" | b"hevx" | b"heim" | b"heis" => Some("image/heif"),
        b"mif1" | b"msf1" => {
            if buf[16..box_size]
                .as_chunks::<4>()
                .0
                .iter()
                .any(|brand| matches!(brand, b"avif" | b"avis"))
            {
                Some("image/avif")
            } else {
                Some("image/heif")
            }
        }
        _ => None,
    }
}

pub(crate) fn image_kind(buf: &[u8]) -> Option<&'static str> {
    if buf.len() < 12 {
        return None;
    }
    if buf[0] == 0xFF && buf[1] == 0xD8 {
        return Some("image/jpeg");
    }
    if buf.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        return Some("image/png");
    }
    if buf.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    if buf.starts_with(b"RIFF") && &buf[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    detect_isobmff_image_mime(buf)
}

fn scan_image_magic_offset(buf: &[u8], max_scan_bytes: usize) -> Option<usize> {
    if buf.len() < 12 {
        return None;
    }
    let limit = max_scan_bytes.min(buf.len() - 12);
    for i in 0..=limit {
        let slice = &buf[i..];
        if slice[0] == 0xFF && slice[1] == 0xD8 && slice[2] == 0xFF && slice[3] >= 0xC0 {
            return Some(i);
        }
        if slice.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
            return Some(i);
        }
        if slice.starts_with(b"GIF8") {
            return Some(i);
        }
        if slice.starts_with(b"RIFF") && &slice[8..12] == b"WEBP" {
            return Some(i);
        }
        if detect_isobmff_image_mime(slice).is_some() {
            return Some(i);
        }
    }
    None
}

fn decrypt_cbc_blocks<C: BlockDecrypt<BlockSize = U16>>(
    cipher: &C,
    mut data: Vec<u8>,
    iv: &[u8; 16],
) -> Option<Vec<u8>> {
    if data.is_empty() || !data.len().is_multiple_of(16) {
        return None;
    }
    let mut prev = *iv;
    let mut blocks = [aes::Block::default(); 16];
    for group in data.chunks_mut(16 * 16) {
        let (chunks, _) = group.as_chunks_mut::<16>();
        let count = chunks.len();
        for (i, chunk) in chunks.iter().enumerate() {
            blocks[i].copy_from_slice(chunk);
        }
        cipher.decrypt_blocks(&mut blocks[..count]);
        for (i, chunk) in chunks.iter_mut().enumerate() {
            let ct = *chunk;
            for j in 0..16 {
                chunk[j] = blocks[i][j] ^ prev[j];
            }
            prev = ct;
        }
    }
    Some(data)
}

fn decrypt_ecb_blocks<C: BlockDecrypt<BlockSize = U16>>(
    cipher: &C,
    mut data: Vec<u8>,
) -> Option<Vec<u8>> {
    if data.is_empty() || !data.len().is_multiple_of(16) {
        return None;
    }
    let mut blocks = [aes::Block::default(); 16];
    for group in data.chunks_mut(16 * 16) {
        let (chunks, _) = group.as_chunks_mut::<16>();
        let count = chunks.len();
        for (i, chunk) in chunks.iter().enumerate() {
            blocks[i].copy_from_slice(chunk);
        }
        cipher.decrypt_blocks(&mut blocks[..count]);
        for (i, chunk) in chunks.iter_mut().enumerate() {
            chunk.copy_from_slice(&blocks[i]);
        }
    }
    Some(data)
}

pub(crate) fn strip_pkcs7_padding(mut buf: Vec<u8>) -> Vec<u8> {
    let pad = *buf.last().unwrap_or(&0) as usize;
    if pad > 0
        && pad <= 16
        && buf.len() >= pad
        && buf[buf.len() - pad..].iter().all(|b| *b as usize == pad)
    {
        buf.truncate(buf.len() - pad);
    }
    buf
}

pub(crate) fn aes_128_cbc_decrypt(data: Vec<u8>, key: &[u8; 16], iv: &[u8; 16]) -> Option<Vec<u8>> {
    let cipher = Aes128::new_from_slice(key).ok()?;
    decrypt_cbc_blocks(&cipher, data, iv)
}

fn aes_128_ecb_decrypt(data: Vec<u8>, key: &[u8; 16]) -> Option<Vec<u8>> {
    let cipher = Aes128::new_from_slice(key).ok()?;
    decrypt_ecb_blocks(&cipher, data)
}

fn aes_256_cbc_decrypt(data: Vec<u8>, key: &[u8; 32], iv: &[u8; 16]) -> Option<Vec<u8>> {
    let cipher = Aes256::new_from_slice(key).ok()?;
    decrypt_cbc_blocks(&cipher, data, iv)
}

fn aes_256_ecb_decrypt(data: Vec<u8>, key: &[u8; 32]) -> Option<Vec<u8>> {
    let cipher = Aes256::new_from_slice(key).ok()?;
    decrypt_ecb_blocks(&cipher, data)
}

fn xor_transform(mut data: Vec<u8>, key: &[u8], offset: usize, limit: Option<usize>) -> Vec<u8> {
    if key.is_empty() || offset >= data.len() {
        return data;
    }
    let end = limit.map_or(data.len(), |l| offset.saturating_add(l).min(data.len()));
    let slice = &mut data[offset..end];
    if key.len() == 1 {
        let k = key[0];
        for b in slice {
            *b ^= k;
        }
    } else {
        for chunk in slice.chunks_mut(key.len()) {
            for (b, &k) in chunk.iter_mut().zip(key) {
                *b ^= k;
            }
        }
    }
    data
}

pub(crate) fn decode_image_sync(
    mut bytes: Vec<u8>,
    spec: Option<&ImageDecryptSpec>,
) -> Result<(String, Vec<u8>), String> {
    if bytes.is_empty() {
        return Err("empty cover image body".into());
    }
    if let Some(ImageDecryptSpec::PrefixStrip { strip_bytes }) = spec {
        let strip = *strip_bytes;
        if bytes.len() > strip && image_kind(&bytes[strip..]).is_some() {
            let len = bytes.len();
            bytes.copy_within(strip..len, 0);
            bytes.truncate(len - strip);
            let kind = image_kind(&bytes)
                .ok_or_else(|| "invalid cover image format".to_string())?;
            return Ok((kind.to_string(), bytes));
        }
        if let Some(kind) = image_kind(&bytes) {
            return Ok((kind.to_string(), bytes));
        }
        return Err("cover image decryption failed".into());
    }
    if let Some(ImageDecryptSpec::Xor { key, offset, limit }) = spec {
        if *offset > 0 {
            let plain = xor_transform(bytes, key, *offset, *limit);
            let kind = image_kind(&plain)
                .ok_or_else(|| "invalid cover image format".to_string())?;
            return Ok((kind.to_string(), plain));
        }
    }
    if let Some(kind) = image_kind(&bytes) {
        return Ok((kind.to_string(), bytes));
    }
    let Some(spec) = spec else {
        return Err(
            "invalid cover image format (active source declares no imageDecrypt config)".into(),
        );
    };
    let plain = match spec {
        ImageDecryptSpec::Aes128Cbc { key, iv } => {
            aes_128_cbc_decrypt(bytes, key, iv).map(strip_pkcs7_padding)
        }
        ImageDecryptSpec::Aes128Ecb { key } => {
            aes_128_ecb_decrypt(bytes, key).map(strip_pkcs7_padding)
        }
        ImageDecryptSpec::Aes256Cbc { key, iv } => {
            aes_256_cbc_decrypt(bytes, key, iv).map(strip_pkcs7_padding)
        }
        ImageDecryptSpec::Aes256Ecb { key } => {
            aes_256_ecb_decrypt(bytes, key).map(strip_pkcs7_padding)
        }
        ImageDecryptSpec::Xor { key, offset, limit } => {
            Some(xor_transform(bytes, key, *offset, *limit))
        }
        ImageDecryptSpec::PrefixStrip { .. } => unreachable!(),
        ImageDecryptSpec::MagicScan { max_scan_bytes } => {
            scan_image_magic_offset(&bytes, *max_scan_bytes).map(|off| {
                let len = bytes.len();
                if off > 0 {
                    bytes.copy_within(off..len, 0);
                    bytes.truncate(len - off);
                }
                bytes
            })
        }
    }
    .ok_or_else(|| "cover image decryption failed".to_string())?;
    let kind = image_kind(&plain)
        .ok_or_else(|| "invalid cover image format".to_string())?;
    Ok((kind.to_string(), plain))
}

pub(crate) async fn decode_image_response(
    bytes: Vec<u8>,
    spec: Option<ImageDecryptSpec>,
) -> Result<(String, Vec<u8>), String> {
    let needs_transform_before_sniff = matches!(
        &spec,
        Some(ImageDecryptSpec::PrefixStrip { .. } | ImageDecryptSpec::Xor { offset: 1.., .. })
    );
    let already_plain = !needs_transform_before_sniff && image_kind(&bytes).is_some();
    let heavy = bytes.len() > INLINE_UNWRAP_MAX_BYTES && spec.is_some() && !already_plain;
    if !heavy {
        return decode_image_sync(bytes, spec.as_ref());
    }
    tokio::task::spawn_blocking(move || decode_image_sync(bytes, spec.as_ref()))
        .await
        .map_err(|_| "cover image decryption failed".to_string())?
}
