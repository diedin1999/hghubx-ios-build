//! Unified declarative `PlayInfo.decrypt` parser and composable byte-transform pipeline.
//!
//! Allows source plugins to declare per-stream decryption/de-obfuscation rules dynamically
//! in `PlayInfo.decrypt` (single object or ordered array) without adding site-specific Rust
//! code:
//! - `kind: "hls-key"`: in-memory `#EXT-X-KEY` AES-128 key injection / URI-scoped override
//! - `kind: "mp4-cenc"`: ISO/IEC 23001-7 Common Encryption (`cenc`/`cens`/`cbc1`/`cbcs`,
//!   single key or multi-KID map, fast-start / EOF `moov` Range, fragmented `moof`, HLS-fMP4)
//! - `kind: "bytes"`: ordered byte-level transforms (`strip-prefix`, `magic-scan`,
//!   `png-chunk`, `decompress`, `xor`, `rc4`, `aes` CBC/CTR/ECB) targeting segments and/or
//!   playlists, with native zero-copy Range window support for offset-preserving stream ops
//!   (`xor` and `aes` CTR).

use crate::media_cenc::{CencScheme, Mp4CencKeySet};
use crate::source::manifest::HlsUnwrapEncoding;
use aes::cipher::consts::U16;
use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::{Aes128, Aes192, Aes256};
use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine as _;
use flate2::read::{DeflateDecoder, GzDecoder, ZlibDecoder};
use serde_json::Value;
use std::io::Read;
use std::sync::Arc;

const MAX_DECRYPT_ITEMS: usize = 8;
const MAX_BYTE_STEPS: usize = 8;
const MAX_HLS_KEY_ENTRIES: usize = 8;
const MAX_CENC_KIDS: usize = 32;
const MAX_STREAM_KEY_BYTES: usize = 256;
const MAX_STRIP_OR_OFFSET_BYTES: usize = 65_536;
const MAX_SCAN_BYTES: usize = 65_536;
const MAX_LIMIT_BYTES: usize = 64 * 1024 * 1024;
const MAX_URI_BYTES: usize = 2048;
const INLINE_TRANSFORM_MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedHlsKeyEntry {
    pub bytes: Vec<u8>,
    pub iv: Option<String>,
    pub match_uri: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DecryptTarget {
    Segment,
    Playlist,
    All,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MagicKind {
    Auto,
    Mp4,
    Ts,
    Fmp4,
    Webm,
    M3u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DecompressCodec {
    Gzip,
    Zlib,
    DeflateRaw,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AesCipherMode {
    Cbc,
    Ctr,
    Ecb,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ByteTransformStep {
    StripPrefix {
        bytes: usize,
    },
    MagicScan {
        magic: MagicKind,
        max_scan_bytes: usize,
    },
    PngChunk {
        chunk: [u8; 4],
        encoding: HlsUnwrapEncoding,
    },
    Decompress {
        codec: DecompressCodec,
    },
    Xor {
        key: Vec<u8>,
        offset: usize,
        limit: Option<usize>,
    },
    Rc4 {
        key: Vec<u8>,
        offset: usize,
        limit: Option<usize>,
    },
    Aes {
        mode: AesCipherMode,
        key: Vec<u8>,
        iv: Option<[u8; 16]>,
        pkcs7: bool,
        offset: usize,
        limit: Option<usize>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ByteTransformPipeline {
    pub steps: Vec<ByteTransformStep>,
}

impl ByteTransformPipeline {
    /// True when every step is an offset-preserving, random-access stream transform
    /// (`xor` or `aes` CTR) so `/seg` can decrypt arbitrary HTTP Range slices without
    /// buffering the whole file in memory.
    pub(crate) fn is_range_compatible(&self) -> bool {
        self.steps.iter().all(|step| {
            matches!(
                step,
                ByteTransformStep::Xor { .. }
                    | ByteTransformStep::Aes {
                        mode: AesCipherMode::Ctr,
                        ..
                    }
            )
        })
    }

    /// True when the pipeline preserves exact `Content-Length` (so upstream `HEAD` can
    /// stream through without buffering).
    pub(crate) fn preserves_length(&self) -> bool {
        self.steps.iter().all(|step| match step {
            ByteTransformStep::Xor { .. } | ByteTransformStep::Rc4 { .. } => true,
            ByteTransformStep::Aes {
                mode: AesCipherMode::Ctr,
                ..
            } => true,
            ByteTransformStep::Aes { pkcs7: false, .. } => true,
            _ => false,
        })
    }

    /// Apply random-access steps (`xor` / `aes` CTR) in-place to a byte window
    /// `[win_start, win_start + window.len())`.
    pub(crate) fn transform_window(&self, win_start: u64, window: &mut [u8]) {
        if window.is_empty() {
            return;
        }
        let win_end = win_start.saturating_add(window.len() as u64);
        for step in &self.steps {
            match step {
                ByteTransformStep::Xor { key, offset, limit } => {
                    if key.is_empty() {
                        continue;
                    }
                    let range_start = *offset as u64;
                    let range_end = limit
                        .map(|n| range_start.saturating_add(n as u64))
                        .unwrap_or(u64::MAX);
                    let ov_start = range_start.max(win_start);
                    let ov_end = range_end.min(win_end);
                    if ov_start < ov_end {
                        let dst = (ov_start - win_start) as usize;
                        let len = (ov_end - ov_start) as usize;
                        let key_off = ((ov_start - range_start) % (key.len() as u64)) as usize;
                        xor_with_key_offset(&mut window[dst..dst + len], key, key_off);
                    }
                }
                ByteTransformStep::Aes {
                    mode: AesCipherMode::Ctr,
                    key,
                    iv,
                    offset,
                    limit,
                    ..
                } => {
                    let Some(iv_bytes) = iv else { continue };
                    let range_start = *offset as u64;
                    let range_end = limit
                        .map(|n| range_start.saturating_add(n as u64))
                        .unwrap_or(u64::MAX);
                    let ov_start = range_start.max(win_start);
                    let ov_end = range_end.min(win_end);
                    if ov_start < ov_end {
                        let dst = (ov_start - win_start) as usize;
                        let len = (ov_end - ov_start) as usize;
                        let rel = ov_start - range_start;
                        let _ = aes_ctr_128be_xor(
                            key,
                            iv_bytes,
                            rel,
                            &mut window[dst..dst + len],
                        );
                    }
                }
                _ => {}
            }
        }
    }

    pub(crate) fn transform_full(
        &self,
        mut bytes: Vec<u8>,
        max_output_bytes: usize,
        is_playlist: bool,
    ) -> Result<(Vec<u8>, bool), String> {
        let mut modified = false;
        for step in &self.steps {
            match step {
                ByteTransformStep::StripPrefix { bytes: strip } => {
                    if !is_playlist
                        && (bytes.starts_with(b"#EXTM3U") || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U"))
                    {
                        continue;
                    }
                    if bytes.len() > *strip {
                        let new_len = bytes.len() - *strip;
                        bytes.copy_within(*strip.., 0);
                        bytes.truncate(new_len);
                        modified = true;
                    }
                }
                ByteTransformStep::MagicScan {
                    magic,
                    max_scan_bytes,
                } => {
                    if let Some(off) = find_magic_offset(&bytes, *magic, *max_scan_bytes) {
                        if off > 0 {
                            let new_len = bytes.len() - off;
                            bytes.copy_within(off.., 0);
                            bytes.truncate(new_len);
                            modified = true;
                        }
                    }
                }
                ByteTransformStep::PngChunk { chunk, encoding } => {
                    if crate::media_unwrap::is_png(&bytes) {
                        let spec = crate::source::manifest::HlsUnwrapSpec::PngChunk {
                            chunk: *chunk,
                            encoding: *encoding,
                        };
                        match crate::media_unwrap::unwrap_png_chunk(bytes, spec, max_output_bytes) {
                            Ok(crate::media_unwrap::UnwrapResult::Unwrapped(out)) => {
                                bytes = out;
                                modified = true;
                            }
                            Ok(crate::media_unwrap::UnwrapResult::NoMatchingChunk(orig)) => {
                                bytes = orig;
                            }
                            Err(err) => {
                                return Err(format!("stream decrypt png-chunk failed: {}", err.message()));
                            }
                        }
                    }
                }
                ByteTransformStep::Decompress { codec } => {
                    bytes = decompress_bounded(&bytes, *codec, max_output_bytes)?;
                    modified = true;
                }
                ByteTransformStep::Xor { key, offset, limit } => {
                    if *offset < bytes.len() && !key.is_empty() {
                        let end = limit
                            .map(|n| offset.saturating_add(n).min(bytes.len()))
                            .unwrap_or(bytes.len());
                        if *offset < end {
                            xor_with_key_offset(&mut bytes[*offset..end], key, 0);
                            modified = true;
                        }
                    }
                }
                ByteTransformStep::Rc4 { key, offset, limit } => {
                    if *offset < bytes.len() && !key.is_empty() {
                        let end = limit
                            .map(|n| offset.saturating_add(n).min(bytes.len()))
                            .unwrap_or(bytes.len());
                        if *offset < end {
                            rc4_in_place(&mut bytes[*offset..end], key);
                            modified = true;
                        }
                    }
                }
                ByteTransformStep::Aes {
                    mode,
                    key,
                    iv,
                    pkcs7,
                    offset,
                    limit,
                } => {
                    if *offset < bytes.len() {
                        let end = limit
                            .map(|n| offset.saturating_add(n).min(bytes.len()))
                            .unwrap_or(bytes.len());
                        if *offset < end {
                            match mode {
                                AesCipherMode::Ctr => {
                                    let iv_bytes =
                                        iv.as_ref().ok_or("stream decrypt AES-CTR missing IV")?;
                                    aes_ctr_128be_xor(key, iv_bytes, 0, &mut bytes[*offset..end])?;
                                    modified = true;
                                }
                                AesCipherMode::Cbc => {
                                    let iv_bytes =
                                        iv.as_ref().ok_or("stream decrypt AES-CBC missing IV")?;
                                    let strip_pad = *pkcs7 && end == bytes.len();
                                    let trimmed = aes_cbc_decrypt_in_place(
                                        key,
                                        iv_bytes,
                                        &mut bytes[*offset..end],
                                        strip_pad,
                                    )?;
                                    if trimmed < end - *offset {
                                        bytes.truncate(*offset + trimmed);
                                    }
                                    modified = true;
                                }
                                AesCipherMode::Ecb => {
                                    let strip_pad = *pkcs7 && end == bytes.len();
                                    let trimmed = aes_ecb_decrypt_in_place(
                                        key,
                                        &mut bytes[*offset..end],
                                        strip_pad,
                                    )?;
                                    if trimmed < end - *offset {
                                        bytes.truncate(*offset + trimmed);
                                    }
                                    modified = true;
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok((bytes, modified))
    }
}

#[derive(Clone, Debug)]
pub(crate) struct StreamDecryptPlan {
    pub id: u64,
    pub mp4_cenc: Option<Arc<Mp4CencKeySet>>,
    pub playlist_bytes: Option<Arc<ByteTransformPipeline>>,
    pub segment_bytes: Option<Arc<ByteTransformPipeline>>,
}

impl StreamDecryptPlan {
    pub(crate) fn has_segment_transform(&self) -> bool {
        self.mp4_cenc.is_some() || self.segment_bytes.is_some()
    }

    pub(crate) fn is_range_compatible(&self) -> bool {
        self.segment_bytes
            .as_deref()
            .is_none_or(ByteTransformPipeline::is_range_compatible)
    }

    pub(crate) fn preserves_length(&self) -> bool {
        self.segment_bytes
            .as_deref()
            .is_none_or(ByteTransformPipeline::preserves_length)
    }
}

pub(crate) struct ParsedPlayDecrypt {
    pub hls_keys: Vec<ParsedHlsKeyEntry>,
    pub mp4_cenc: Option<Mp4CencKeySet>,
    pub playlist_steps: Vec<ByteTransformStep>,
    pub segment_steps: Vec<ByteTransformStep>,
}

/* ───────────────────────── Key & Parameter Parsing ───────────────────────── */

pub(crate) fn decode_key_bytes(raw: &str, encoding: Option<&str>, max_len: usize) -> Option<Vec<u8>> {
    if raw.is_empty() || raw.len() > max_len.saturating_mul(4).max(64) {
        return None;
    }
    let bytes = match encoding.map(|e| e.trim().to_ascii_lowercase()).as_deref() {
        Some("utf8") => raw.as_bytes().to_vec(),
        Some("hex") => crate::source::manifest::decode_hex_bytes(raw.trim()).ok()?,
        Some("base64") => {
            let trimmed = raw.trim();
            B64_STD
                .decode(trimmed.as_bytes())
                .or_else(|_| B64_URL.decode(trimmed.as_bytes()))
                .ok()?
        }
        Some(_) => return None,
        None => {
            let trimmed = raw.trim();
            if raw.len() == 16 && raw.is_ascii() {
                raw.as_bytes().to_vec()
            } else if trimmed.len() % 2 == 0
                && matches!(trimmed.len(), 32 | 48 | 64)
                && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
            {
                crate::source::manifest::decode_hex_bytes(trimmed).ok()?
            } else if let Ok(decoded) = B64_STD
                .decode(trimmed.as_bytes())
                .or_else(|_| B64_URL.decode(trimmed.as_bytes()))
            {
                decoded
            } else {
                raw.as_bytes().to_vec()
            }
        }
    };
    if bytes.is_empty() || bytes.len() > max_len {
        return None;
    }
    Some(bytes)
}

pub(crate) fn decode_16_bytes(raw: &str, encoding: Option<&str>) -> Option<[u8; 16]> {
    let bytes = decode_key_bytes(raw, encoding, 16)?;
    bytes.try_into().ok()
}

pub(crate) fn parse_cenc_kid_bytes(raw: &str) -> Option<[u8; 16]> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    let hex_candidate = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    let compact: String = hex_candidate.chars().filter(|&c| c != '-').collect();
    if compact.len() == 32 && compact.bytes().all(|b| b.is_ascii_hexdigit()) {
        let bytes = crate::source::manifest::decode_hex_bytes(&compact).ok()?;
        return bytes.try_into().ok();
    }
    let bytes = decode_key_bytes(trimmed, Some("base64"), 16)?;
    bytes.try_into().ok()
}

pub(crate) fn parse_hls_key_iv(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if hex.len() != 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("0x{}", hex.to_ascii_lowercase()))
}

fn parse_hls_key_entry_obj(map: &serde_json::Map<String, Value>) -> Option<ParsedHlsKeyEntry> {
    let key_raw = map.get("key").and_then(Value::as_str)?;
    let encoding = match map.get("encoding") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return None,
    };
    let key = decode_16_bytes(key_raw, encoding)?.to_vec();
    let iv = match map.get("iv") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(parse_hls_key_iv(s)?),
        Some(Value::String(_)) => None,
        Some(_) => return None,
    };
    let match_uri = match map.get("uri") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty()
                || trimmed.len() > MAX_URI_BYTES
                || trimmed.chars().any(char::is_control)
            {
                return None;
            }
            Some(trimmed.to_string())
        }
        Some(_) => return None,
    };
    Some(ParsedHlsKeyEntry {
        bytes: key,
        iv,
        match_uri,
    })
}

pub(crate) fn parse_legacy_hls_key(raw: &Value) -> Option<ParsedHlsKeyEntry> {
    match raw {
        Value::String(s) => Some(ParsedHlsKeyEntry {
            bytes: decode_16_bytes(s, None)?.to_vec(),
            iv: None,
            match_uri: None,
        }),
        Value::Object(map) => parse_hls_key_entry_obj(map),
        _ => None,
    }
}

fn parse_key_spec_16(raw: &Value) -> Option<[u8; 16]> {
    match raw {
        Value::String(s) => decode_16_bytes(s, None),
        Value::Object(map) => {
            let key_raw = map.get("key").and_then(Value::as_str)?;
            let encoding = match map.get("encoding") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.as_str()),
                Some(_) => return None,
            };
            decode_16_bytes(key_raw, encoding)
        }
        _ => None,
    }
}

fn parse_mp4_cenc_obj(map: &serde_json::Map<String, Value>) -> Option<Mp4CencKeySet> {
    let scheme_filter = match map.get("scheme") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => CencScheme::from_str_name(s)?,
        Some(_) => return None,
    };
    let default_key = if let Some(key_val) = map.get("key").filter(|v| !v.is_null()) {
        let key_raw = key_val.as_str()?;
        let encoding = match map.get("encoding") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.as_str()),
            Some(_) => return None,
        };
        let key = decode_16_bytes(key_raw, encoding)?;
        let kid = match map.get("kid") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.trim().is_empty() => Some(parse_cenc_kid_bytes(s)?),
            Some(Value::String(_)) => None,
            Some(_) => return None,
        };
        Some((key, kid))
    } else {
        None
    };

    let mut keys_by_kid = Vec::new();
    if let Some(keys_obj) = map.get("keys").and_then(Value::as_object) {
        for (kid_str, key_val) in keys_obj.iter().take(MAX_CENC_KIDS) {
            let kid = parse_cenc_kid_bytes(kid_str)?;
            let key = parse_key_spec_16(key_val)?;
            keys_by_kid.push((kid, key));
        }
    }
    if default_key.is_none() && keys_by_kid.is_empty() {
        return None;
    }
    Some(Mp4CencKeySet {
        scheme_filter,
        default_key,
        keys_by_kid,
    })
}

fn parse_usize_opt(v: Option<&Value>, min: usize, max: usize) -> Option<Option<usize>> {
    match v {
        None | Some(Value::Null) => Some(None),
        Some(val) => {
            let n = val.as_u64()?;
            let n = usize::try_from(n).ok()?;
            (n >= min && n <= max).then_some(Some(n))
        }
    }
}

fn parse_byte_step(raw: &Value) -> Option<ByteTransformStep> {
    let map = raw.as_object()?;
    let op = map.get("op").and_then(Value::as_str)?.trim().to_ascii_lowercase();
    match op.as_str() {
        "strip-prefix" => {
            let n = parse_usize_opt(map.get("bytes"), 1, MAX_STRIP_OR_OFFSET_BYTES)??;
            Some(ByteTransformStep::StripPrefix { bytes: n })
        }
        "magic-scan" => {
            let magic = match map.get("magic").and_then(Value::as_str) {
                None => MagicKind::Auto,
                Some(s) => match s.trim().to_ascii_lowercase().as_str() {
                    "" | "auto" => MagicKind::Auto,
                    "mp4" => MagicKind::Mp4,
                    "ts" => MagicKind::Ts,
                    "fmp4" => MagicKind::Fmp4,
                    "webm" => MagicKind::Webm,
                    "m3u8" => MagicKind::M3u8,
                    _ => return None,
                },
            };
            let max_scan_bytes =
                parse_usize_opt(map.get("maxScanBytes"), 16, MAX_SCAN_BYTES)?.unwrap_or(8192);
            Some(ByteTransformStep::MagicScan {
                magic,
                max_scan_bytes,
            })
        }
        "png-chunk" => {
            let chunk_str = map.get("chunk").and_then(Value::as_str)?.trim();
            let cb = chunk_str.as_bytes();
            if cb.len() != 4
                || !cb[0].is_ascii_lowercase()
                || !cb.iter().all(|b| b.is_ascii_alphabetic())
            {
                return None;
            }
            let chunk = [cb[0], cb[1], cb[2], cb[3]];
            let encoding = match map.get("encoding").and_then(Value::as_str) {
                None => HlsUnwrapEncoding::FlagZlib,
                Some(s) => match s.trim().to_ascii_lowercase().as_str() {
                    "flag-zlib" => HlsUnwrapEncoding::FlagZlib,
                    "raw" => HlsUnwrapEncoding::Raw,
                    "zlib" => HlsUnwrapEncoding::Zlib,
                    _ => return None,
                },
            };
            Some(ByteTransformStep::PngChunk { chunk, encoding })
        }
        "decompress" => {
            let codec = match map
                .get("codec")
                .and_then(Value::as_str)?
                .trim()
                .to_ascii_lowercase()
                .as_str()
            {
                "gzip" => DecompressCodec::Gzip,
                "zlib" => DecompressCodec::Zlib,
                "deflate-raw" | "raw-deflate" => DecompressCodec::DeflateRaw,
                _ => return None,
            };
            Some(ByteTransformStep::Decompress { codec })
        }
        "xor" | "rc4" => {
            let key_raw = map.get("key").and_then(Value::as_str)?;
            let encoding = match map.get("encoding") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.as_str()),
                Some(_) => return None,
            };
            let key = decode_key_bytes(key_raw, encoding, MAX_STREAM_KEY_BYTES)?;
            let offset =
                parse_usize_opt(map.get("offset"), 0, MAX_STRIP_OR_OFFSET_BYTES)?.unwrap_or(0);
            let limit = parse_usize_opt(map.get("limit"), 1, MAX_LIMIT_BYTES)?;
            if op == "xor" {
                Some(ByteTransformStep::Xor { key, offset, limit })
            } else {
                Some(ByteTransformStep::Rc4 { key, offset, limit })
            }
        }
        "aes" => {
            let mode = match map
                .get("mode")
                .and_then(Value::as_str)?
                .trim()
                .to_ascii_lowercase()
                .as_str()
            {
                "cbc" => AesCipherMode::Cbc,
                "ctr" => AesCipherMode::Ctr,
                "ecb" => AesCipherMode::Ecb,
                _ => return None,
            };
            let key_raw = map.get("key").and_then(Value::as_str)?;
            let encoding = match map.get("encoding") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.as_str()),
                Some(_) => return None,
            };
            let key = decode_key_bytes(key_raw, encoding, 32)?;
            if !matches!(key.len(), 16 | 24 | 32) {
                return None;
            }
            let iv = match map.get("iv") {
                None | Some(Value::Null) => {
                    if mode == AesCipherMode::Ecb {
                        None
                    } else {
                        return None;
                    }
                }
                Some(Value::String(s)) => {
                    let iv_enc = match map.get("ivEncoding").or_else(|| map.get("encoding")) {
                        None | Some(Value::Null) => None,
                        Some(Value::String(e)) => Some(e.as_str()),
                        Some(_) => return None,
                    };
                    Some(decode_16_bytes(s, iv_enc)?)
                }
                Some(_) => return None,
            };
            let pkcs7 = match map.get("padding") {
                None | Some(Value::Null) => mode != AesCipherMode::Ctr,
                Some(Value::String(s)) => match s.trim().to_ascii_lowercase().as_str() {
                    "pkcs7" => mode != AesCipherMode::Ctr,
                    "none" => false,
                    _ => return None,
                },
                Some(_) => return None,
            };
            let offset =
                parse_usize_opt(map.get("offset"), 0, MAX_STRIP_OR_OFFSET_BYTES)?.unwrap_or(0);
            let limit = parse_usize_opt(map.get("limit"), 1, MAX_LIMIT_BYTES)?;
            Some(ByteTransformStep::Aes {
                mode,
                key,
                iv,
                pkcs7,
                offset,
                limit,
            })
        }
        _ => None,
    }
}

pub(crate) fn parse_play_decrypt(raw: &Value) -> ParsedPlayDecrypt {
    let mut out = ParsedPlayDecrypt {
        hls_keys: Vec::new(),
        mp4_cenc: None,
        playlist_steps: Vec::new(),
        segment_steps: Vec::new(),
    };
    let items: Vec<&Value> = match raw {
        Value::Object(_) => vec![raw],
        Value::Array(arr) => arr.iter().take(MAX_DECRYPT_ITEMS).collect(),
        _ => return out,
    };

    for item in items {
        let Some(map) = item.as_object() else { continue };
        let Some(kind) = map.get("kind").and_then(Value::as_str) else {
            continue;
        };
        match kind.trim().to_ascii_lowercase().as_str() {
            "hls-key" => {
                if let Some(entries) = map.get("entries").and_then(Value::as_array) {
                    for entry in entries.iter().take(MAX_HLS_KEY_ENTRIES) {
                        if let Some(parsed) = entry.as_object().and_then(parse_hls_key_entry_obj) {
                            if out.hls_keys.len() < MAX_HLS_KEY_ENTRIES {
                                out.hls_keys.push(parsed);
                            }
                        }
                    }
                } else if let Some(parsed) = parse_hls_key_entry_obj(map) {
                    if out.hls_keys.len() < MAX_HLS_KEY_ENTRIES {
                        out.hls_keys.push(parsed);
                    }
                }
            }
            "mp4-cenc" => {
                if let Some(parsed) = parse_mp4_cenc_obj(map) {
                    match out.mp4_cenc.as_mut() {
                        Some(existing) => {
                            if existing.scheme_filter.is_none() {
                                existing.scheme_filter = parsed.scheme_filter;
                            }
                            if existing.default_key.is_none() {
                                existing.default_key = parsed.default_key;
                            }
                            for pair in parsed.keys_by_kid {
                                if existing.keys_by_kid.len() < MAX_CENC_KIDS
                                    && !existing.keys_by_kid.iter().any(|(k, _)| *k == pair.0)
                                {
                                    existing.keys_by_kid.push(pair);
                                }
                            }
                        }
                        None => out.mp4_cenc = Some(parsed),
                    }
                }
            }
            "bytes" => {
                let target = match map.get("target").and_then(Value::as_str) {
                    None => DecryptTarget::Segment,
                    Some(s) => match s.trim().to_ascii_lowercase().as_str() {
                        "" | "segment" => DecryptTarget::Segment,
                        "playlist" => DecryptTarget::Playlist,
                        "all" => DecryptTarget::All,
                        _ => continue,
                    },
                };
                let Some(steps_arr) = map.get("steps").and_then(Value::as_array) else {
                    continue;
                };
                let mut parsed_steps = Vec::new();
                let mut all_valid = !steps_arr.is_empty() && steps_arr.len() <= MAX_BYTE_STEPS;
                if all_valid {
                    for s in steps_arr {
                        match parse_byte_step(s) {
                            Some(step) => parsed_steps.push(step),
                            None => {
                                all_valid = false;
                                break;
                            }
                        }
                    }
                }
                if !all_valid {
                    continue;
                }
                if matches!(target, DecryptTarget::Playlist | DecryptTarget::All) {
                    for step in &parsed_steps {
                        if out.playlist_steps.len() < MAX_BYTE_STEPS {
                            out.playlist_steps.push(step.clone());
                        }
                    }
                }
                if matches!(target, DecryptTarget::Segment | DecryptTarget::All) {
                    for step in parsed_steps {
                        if out.segment_steps.len() < MAX_BYTE_STEPS {
                            out.segment_steps.push(step);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/* ───────────────────────── Cipher & Transform Primitives ───────────────────────── */

fn xor_with_key_offset(data: &mut [u8], key: &[u8], start_key_off: usize) {
    let klen = key.len();
    if klen == 0 || data.is_empty() {
        return;
    }
    let ki = start_key_off % klen;
    if ki > 0 {
        let head = (klen - ki).min(data.len());
        for i in 0..head {
            data[i] ^= key[ki + i];
        }
        let rest = &mut data[head..];
        for chunk in rest.chunks_mut(klen) {
            for (b, &k) in chunk.iter_mut().zip(key.iter()) {
                *b ^= k;
            }
        }
        return;
    }
    for chunk in data.chunks_mut(klen) {
        for (b, &k) in chunk.iter_mut().zip(key.iter()) {
            *b ^= k;
        }
    }
}

fn rc4_in_place(data: &mut [u8], key: &[u8]) {
    if data.is_empty() || key.is_empty() {
        return;
    }
    let mut s = [0u8; 256];
    for (i, slot) in s.iter_mut().enumerate() {
        *slot = i as u8;
    }
    let mut j: u8 = 0;
    for i in 0..256 {
        j = j.wrapping_add(s[i]).wrapping_add(key[i % key.len()]);
        s.swap(i, j as usize);
    }
    let mut i: u8 = 0;
    j = 0;
    for b in data.iter_mut() {
        i = i.wrapping_add(1);
        j = j.wrapping_add(s[i as usize]);
        s.swap(i as usize, j as usize);
        let k = s[s[i as usize].wrapping_add(s[j as usize]) as usize];
        *b ^= k;
    }
}

enum AesKeySchedule {
    A128(Aes128),
    A192(Aes192),
    A256(Aes256),
}

impl AesKeySchedule {
    fn new(key: &[u8]) -> Result<Self, String> {
        match key.len() {
            16 => Aes128::new_from_slice(key)
                .map(Self::A128)
                .map_err(|_| "invalid AES-128 key".to_string()),
            24 => Aes192::new_from_slice(key)
                .map(Self::A192)
                .map_err(|_| "invalid AES-192 key".to_string()),
            32 => Aes256::new_from_slice(key)
                .map(Self::A256)
                .map_err(|_| "invalid AES-256 key".to_string()),
            _ => Err("unsupported AES key length".to_string()),
        }
    }

    #[inline]
    fn encrypt_block(&self, block: &mut GenericArray<u8, U16>) {
        match self {
            Self::A128(c) => c.encrypt_block(block),
            Self::A192(c) => c.encrypt_block(block),
            Self::A256(c) => c.encrypt_block(block),
        }
    }

    #[inline]
    fn decrypt_block(&self, block: &mut GenericArray<u8, U16>) {
        match self {
            Self::A128(c) => c.decrypt_block(block),
            Self::A192(c) => c.decrypt_block(block),
            Self::A256(c) => c.decrypt_block(block),
        }
    }
}

fn aes_ctr_128be_xor(
    key: &[u8],
    iv: &[u8; 16],
    stream_byte_offset: u64,
    data: &mut [u8],
) -> Result<(), String> {
    if data.is_empty() {
        return Ok(());
    }
    let cipher = AesKeySchedule::new(key)?;
    let base_ctr = u128::from_be_bytes(*iv);
    let mut blk_idx = (stream_byte_offset / 16) as u128;
    let mut byte_in_blk = (stream_byte_offset % 16) as usize;
    let mut pos = 0usize;
    let mut block = GenericArray::<u8, U16>::default();
    while pos < data.len() {
        block.copy_from_slice(&base_ctr.wrapping_add(blk_idx).to_be_bytes());
        cipher.encrypt_block(&mut block);
        let take = (16 - byte_in_blk).min(data.len() - pos);
        for i in 0..take {
            data[pos + i] ^= block[byte_in_blk + i];
        }
        pos += take;
        blk_idx = blk_idx.wrapping_add(1);
        byte_in_blk = 0;
    }
    Ok(())
}

fn strip_pkcs7_len(data: &[u8]) -> Result<usize, String> {
    let Some(&pad) = data.last() else {
        return Ok(0);
    };
    let pad_len = pad as usize;
    if pad_len == 0 || pad_len > 16 || pad_len > data.len() {
        return Err("stream decrypt invalid PKCS7 padding".into());
    }
    if !data[data.len() - pad_len..].iter().all(|&b| b == pad) {
        return Err("stream decrypt invalid PKCS7 padding".into());
    }
    Ok(data.len() - pad_len)
}

fn aes_cbc_decrypt_in_place(
    key: &[u8],
    iv: &[u8; 16],
    data: &mut [u8],
    pkcs7: bool,
) -> Result<usize, String> {
    if data.is_empty() {
        return Ok(0);
    }
    if !data.len().is_multiple_of(16) {
        return Err("stream decrypt AES-CBC length is not a multiple of 16".into());
    }
    let cipher = AesKeySchedule::new(key)?;
    let mut prev = *iv;
    let mut block = GenericArray::<u8, U16>::default();
    for chunk in data.chunks_exact_mut(16) {
        let mut next_prev = [0u8; 16];
        next_prev.copy_from_slice(chunk);
        block.copy_from_slice(&next_prev);
        cipher.decrypt_block(&mut block);
        for i in 0..16 {
            chunk[i] = block[i] ^ prev[i];
        }
        prev = next_prev;
    }
    if pkcs7 {
        strip_pkcs7_len(data)
    } else {
        Ok(data.len())
    }
}

fn aes_ecb_decrypt_in_place(key: &[u8], data: &mut [u8], pkcs7: bool) -> Result<usize, String> {
    if data.is_empty() {
        return Ok(0);
    }
    if !data.len().is_multiple_of(16) {
        return Err("stream decrypt AES-ECB length is not a multiple of 16".into());
    }
    let cipher = AesKeySchedule::new(key)?;
    let mut block = GenericArray::<u8, U16>::default();
    for chunk in data.chunks_exact_mut(16) {
        block.copy_from_slice(chunk);
        cipher.decrypt_block(&mut block);
        chunk.copy_from_slice(&block);
    }
    if pkcs7 {
        strip_pkcs7_len(data)
    } else {
        Ok(data.len())
    }
}

fn decompress_bounded(
    data: &[u8],
    codec: DecompressCodec,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let cap = data.len().saturating_mul(2).min(max_bytes).min(8 * 1024 * 1024);
    let mut out = Vec::with_capacity(cap);
    let limit = (max_bytes as u64).saturating_add(1);
    let res = match codec {
        DecompressCodec::Gzip => GzDecoder::new(data).take(limit).read_to_end(&mut out),
        DecompressCodec::Zlib => ZlibDecoder::new(data).take(limit).read_to_end(&mut out),
        DecompressCodec::DeflateRaw => DeflateDecoder::new(data).take(limit).read_to_end(&mut out),
    };
    res.map_err(|_| "stream decrypt decompression failed".to_string())?;
    if out.len() > max_bytes {
        return Err("stream decrypt decompressed payload exceeded safety limit".into());
    }
    Ok(out)
}

fn find_m3u8_offset(bytes: &[u8], max_scan: usize) -> Option<usize> {
    if bytes.len() < 7 {
        return None;
    }
    let limit = max_scan.min(bytes.len() - 7);
    (0..=limit).find(|&off| {
        bytes[off..].starts_with(b"#EXTM3U") || bytes[off..].starts_with(b"\xef\xbb\xbf#EXTM3U")
    })
}

fn find_webm_offset(bytes: &[u8], max_scan: usize) -> Option<usize> {
    if bytes.len() < 4 {
        return None;
    }
    let limit = max_scan.min(bytes.len() - 4);
    (0..=limit).find(|&off| bytes[off..].starts_with(&[0x1a, 0x45, 0xdf, 0xa3]))
}

fn find_magic_offset(bytes: &[u8], magic: MagicKind, max_scan: usize) -> Option<usize> {
    match magic {
        MagicKind::M3u8 => find_m3u8_offset(bytes, max_scan),
        MagicKind::Ts => crate::media_unwrap::find_ts_sync_offset(bytes, max_scan),
        MagicKind::Mp4 | MagicKind::Fmp4 => crate::media_unwrap::find_fmp4_offset(bytes, max_scan),
        MagicKind::Webm => find_webm_offset(bytes, max_scan),
        MagicKind::Auto => find_m3u8_offset(bytes, max_scan)
            .or_else(|| crate::media_unwrap::find_ts_sync_offset(bytes, max_scan))
            .or_else(|| crate::media_unwrap::find_fmp4_offset(bytes, max_scan))
            .or_else(|| find_webm_offset(bytes, max_scan)),
    }
}

/* ───────────────────────── Async Entry Points ───────────────────────── */

pub(crate) async fn transform_playlist_if_needed(
    url: &str,
    raw_bytes: Vec<u8>,
) -> Result<Vec<u8>, String> {
    let Some(plan) = crate::media_referer::lookup_stream_decrypt_plan(url) else {
        return Ok(raw_bytes);
    };
    let Some(pipe) = plan.playlist_bytes.clone() else {
        return Ok(raw_bytes);
    };
    if raw_bytes.len() <= INLINE_TRANSFORM_MAX_BYTES {
        let (out, _) = pipe.transform_full(
            raw_bytes,
            crate::media_unwrap::MAX_PLAYLIST_UNWRAP_BYTES,
            true,
        )?;
        return Ok(out);
    }
    tokio::task::spawn_blocking(move || {
        pipe.transform_full(
            raw_bytes,
            crate::media_unwrap::MAX_PLAYLIST_UNWRAP_BYTES,
            true,
        )
        .map(|(out, _)| out)
    })
    .await
    .map_err(|_| "stream decrypt playlist worker cancelled".to_string())?
}

pub(crate) async fn transform_window_async(
    pipe: Arc<ByteTransformPipeline>,
    win_start: u64,
    mut bytes: Vec<u8>,
) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        return Ok(bytes);
    }
    if bytes.len() <= INLINE_TRANSFORM_MAX_BYTES {
        pipe.transform_window(win_start, &mut bytes);
        return Ok(bytes);
    }
    tokio::task::spawn_blocking(move || {
        pipe.transform_window(win_start, &mut bytes);
        bytes
    })
    .await
    .map_err(|_| "stream decrypt window worker cancelled".to_string())
}

/// Unified `/seg` buffer decode + decrypt helper:
/// - For `ChildPlaylist` URLs (nested HLS playlists discovered under a master playlist),
///   applies only `plan.playlist_bytes` before `hls_unwrap` so `target: "segment"` rules
///   never corrupt plaintext child playlists.
/// - For `Direct` and `Segment` URLs, runs `hls_unwrap` then `plan.segment_bytes` and/or
///   `plan.mp4_cenc` (including `#EXT-X-MAP` init + `.m4s` `moof` sharing via `plan.id`).
pub(crate) async fn decode_and_decrypt_segment_async(
    url: &str,
    ctype: Option<String>,
    mut raw_bytes: Vec<u8>,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    decrypt: Option<&(Arc<StreamDecryptPlan>, crate::media_referer::DecryptUrlRole)>,
) -> Result<(Vec<u8>, String), String> {
    if let Some((plan, crate::media_referer::DecryptUrlRole::ChildPlaylist)) = decrypt {
        if let Some(ref pipe) = plan.playlist_bytes {
            let pipe_clone = Arc::clone(pipe);
            let (out, modified) = if raw_bytes.len() <= INLINE_TRANSFORM_MAX_BYTES {
                pipe_clone.transform_full(
                    raw_bytes,
                    crate::media_unwrap::MAX_PLAYLIST_UNWRAP_BYTES,
                    true,
                )?
            } else {
                tokio::task::spawn_blocking(move || {
                    pipe_clone.transform_full(
                        raw_bytes,
                        crate::media_unwrap::MAX_PLAYLIST_UNWRAP_BYTES,
                        true,
                    )
                })
                .await
                .map_err(|_| "stream decrypt playlist worker cancelled".to_string())??
            };
            raw_bytes = out;
            let (bytes, mut mime) =
                crate::media_unwrap::decode_segment_response(url, ctype, raw_bytes, hls_unwrap)
                    .await?;
            if modified {
                let sniffed = crate::media_unwrap::sniff_unwrapped_mime(&bytes);
                if sniffed != "application/octet-stream" {
                    mime = sniffed.to_string();
                }
            }
            return Ok((bytes, mime));
        }
        return crate::media_unwrap::decode_segment_response(url, ctype, raw_bytes, hls_unwrap)
            .await;
    }

    let (bytes, mime) =
        crate::media_unwrap::decode_segment_response(url, ctype, raw_bytes, hls_unwrap).await?;
    if let Some((plan, _)) = decrypt {
        if plan.has_segment_transform() {
            return decrypt_segment_buffer_async(mime, bytes, Arc::clone(plan)).await;
        }
    }
    Ok((bytes, mime))
}

/// Apply a stream's full-buffer `segment_bytes` pipeline and/or `mp4_cenc` decryption
/// (including `#EXT-X-MAP` init + `.m4s` `moof` sharing via `plan.id`).
pub(crate) async fn decrypt_segment_buffer_async(
    mut mime: String,
    mut bytes: Vec<u8>,
    plan: Arc<StreamDecryptPlan>,
) -> Result<(Vec<u8>, String), String> {
    if let Some(ref pipe) = plan.segment_bytes {
        let pipe_clone = Arc::clone(pipe);
        let (out, modified) = if bytes.len() <= INLINE_TRANSFORM_MAX_BYTES {
            pipe_clone.transform_full(
                bytes,
                crate::media_unwrap::MAX_SEGMENT_UNWRAP_BYTES,
                false,
            )?
        } else {
            tokio::task::spawn_blocking(move || {
                pipe_clone.transform_full(
                    bytes,
                    crate::media_unwrap::MAX_SEGMENT_UNWRAP_BYTES,
                    false,
                )
            })
            .await
            .map_err(|_| "stream decrypt worker cancelled".to_string())??
        };
        bytes = out;
        if modified {
            let sniffed = crate::media_unwrap::sniff_unwrapped_mime(&bytes);
            if sniffed != "application/octet-stream" {
                mime = sniffed.to_string();
            }
        }
    }
    if let Some(ref keyset) = plan.mp4_cenc {
        let (dec, decrypted) =
            crate::media_cenc::decrypt_mp4_async(plan.id, bytes, Arc::clone(keyset)).await?;
        bytes = dec;
        if decrypted && (mime.is_empty() || mime == "application/octet-stream") {
            mime = "video/mp4".into();
        }
    }
    Ok((bytes, mime))
}

