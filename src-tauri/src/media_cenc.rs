//! Generic ISO BMFF Common Encryption (ISO/IEC 23001-7) transparent MP4/fMP4 decryptor.
//!
//! Supports all four standard Common Encryption schemes (`cenc`, `cens`, `cbc1`, `cbcs`),
//! single-key and multi-KID key maps (`Mp4CencKeySet`), fast-start and EOF-`moov` MP4 byte-range
//! decryption (`Mp4CencIndex::decrypt_window`), fragmented MP4 (`moof`/`traf`/`trun`), and
//! HLS-fMP4 split initialization + media segments (`#EXT-X-MAP` + `.m4s`) via a bounded
//! per-stream `CENC_FRAG_TRACKS_CACHE`.
//!
//! Decryption operates in-place while preserving exact file byte offsets and `Content-Length`:
//! - Rewrites encrypted sample entry types (`encv`/`enca`) in-place to the original fourCC
//!   from `sinf/frma` (e.g. `hvc1`, `avc1`, `mp4a`).
//! - Converts encryption metadata boxes (`sinf`, `senc`, `saio`, `saiz`, `pssh`) in-place
//!   into zero-filled `free` boxes so platform decoders (WebView, AVFoundation, GStreamer,
//!   ExoPlayer) consume a clean standard MP4 without shifting any `stco`/`co64` chunk offsets.

use aes::cipher::consts::U16;
use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes128;
use once_cell::sync::Lazy;
use std::sync::{Arc, Mutex};

pub(crate) const MAX_CENC_MOOV_BYTES: usize = 16 * 1024 * 1024;
const MAX_CENC_SAMPLES: usize = 1_000_000;
const MAX_CENC_SUBSAMPLES_TOTAL: usize = 4_000_000;
const CENC_INDEX_CACHE_MAX_ITEMS: usize = 16;
const CENC_INDEX_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;
const CENC_FRAG_CACHE_MAX_ITEMS: usize = 16;
const CENC_FRAG_CACHE_MAX_BYTES: usize = 256 * 1024;
const INLINE_DECRYPT_MAX_BYTES: usize = 64 * 1024;

/// PIFF sample encryption UUID (`a2394f52-5a9b-4f14-a244-6c427c648df4`).
const PIFF_SENC_UUID: [u8; 16] = [
    0xa2, 0x39, 0x4f, 0x52, 0x5a, 0x9b, 0x4f, 0x14, 0xa2, 0x44, 0x6c, 0x42, 0x7c, 0x64, 0x8d, 0xf4,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CencScheme {
    Cenc,
    Cens,
    Cbc1,
    Cbcs,
}

impl CencScheme {
    pub(crate) fn from_fourcc(fourcc: [u8; 4]) -> Option<Self> {
        match &fourcc {
            b"cenc" => Some(Self::Cenc),
            b"cens" => Some(Self::Cens),
            b"cbc1" => Some(Self::Cbc1),
            b"cbcs" => Some(Self::Cbcs),
            _ => None,
        }
    }

    pub(crate) fn from_str_name(raw: &str) -> Option<Option<Self>> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "auto" => Some(None),
            "cenc" => Some(Some(Self::Cenc)),
            "cens" => Some(Some(Self::Cens)),
            "cbc1" => Some(Some(Self::Cbc1)),
            "cbcs" => Some(Some(Self::Cbcs)),
            _ => None,
        }
    }

    fn is_cbc(self) -> bool {
        matches!(self, Self::Cbc1 | Self::Cbcs)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Mp4CencKeySet {
    pub scheme_filter: Option<CencScheme>,
    pub default_key: Option<([u8; 16], Option<[u8; 16]>)>,
    pub keys_by_kid: Vec<([u8; 16], [u8; 16])>,
}

impl Mp4CencKeySet {
    pub(crate) fn resolve_key(&self, kid: [u8; 16]) -> Option<[u8; 16]> {
        if let Some((_, key)) = self.keys_by_kid.iter().find(|(k, _)| *k == kid) {
            return Some(*key);
        }
        if let Some((key, filter_kid)) = self.default_key {
            if filter_kid.is_none() || filter_kid == Some(kid) {
                return Some(key);
            }
        }
        None
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct BoxHeader {
    start: usize,
    payload_start: usize,
    end: usize,
    kind: [u8; 4],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum TopLevelLayout {
    MoovComplete { moov_start: u64, moov_end: u64 },
    NeedMoovRange { start: u64, end: Option<u64> },
    NeedMoreHead { next_offset: u64 },
    Fragmented,
    NotMp4,
}

#[derive(Clone, Debug)]
pub(crate) enum HeaderPatch {
    ReplaceFourCc { offset: u64, fourcc: [u8; 4] },
    ZeroRange { start: u64, end: u64 },
}

#[derive(Clone, Copy, Debug)]
struct SubsampleRange {
    clear_bytes: u32,
    enc_bytes: u32,
}

#[derive(Clone, Copy, Debug)]
struct TrackCencMeta {
    key: [u8; 16],
    scheme: CencScheme,
    crypt_blocks: u8,
    skip_blocks: u8,
}

#[derive(Clone, Debug)]
struct EncryptedSample {
    offset: u64,
    len: u32,
    iv: [u8; 16],
    sub_start: u32,
    sub_count: u16,
    track_idx: u8,
}

#[derive(Clone, Debug)]
pub(crate) struct FragTrackInfo {
    track_id: u32,
    default_sample_size: u32,
    iv_size: u8,
    constant_iv: [u8; 16],
    meta: TrackCencMeta,
}

pub(crate) struct Mp4CencIndex {
    passthrough: bool,
    has_cbc: bool,
    tracks: Vec<TrackCencMeta>,
    patches: Vec<HeaderPatch>,
    samples: Vec<EncryptedSample>,
    subsamples: Vec<SubsampleRange>,
}

pub(crate) enum ParsedMoov {
    Indexed(Mp4CencIndex),
    Fragmented {
        patches: Vec<HeaderPatch>,
        tracks: Vec<FragTrackInfo>,
    },
}

static CENC_INDEX_CACHE: Lazy<Mutex<crate::cache::LruCache<Arc<Mp4CencIndex>>>> = Lazy::new(|| {
    Mutex::new(crate::cache::LruCache::new(
        CENC_INDEX_CACHE_MAX_ITEMS,
        CENC_INDEX_CACHE_MAX_BYTES,
    ))
});

static CENC_FRAG_TRACKS_CACHE: Lazy<Mutex<crate::cache::LruCache<Arc<Vec<FragTrackInfo>>>>> =
    Lazy::new(|| {
        Mutex::new(crate::cache::LruCache::new(
            CENC_FRAG_CACHE_MAX_ITEMS,
            CENC_FRAG_CACHE_MAX_BYTES,
        ))
    });

pub(crate) fn clear_cache() {
    CENC_INDEX_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    CENC_FRAG_TRACKS_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

pub(crate) fn get_cached_index(cache_key: &str) -> Option<Arc<Mp4CencIndex>> {
    CENC_INDEX_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(cache_key)
}

pub(crate) fn store_cached_index(cache_key: String, index: Arc<Mp4CencIndex>) {
    let approx_bytes = index.estimated_bytes();
    CENC_INDEX_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(cache_key, index, approx_bytes);
}

fn frag_tracks_cache_key(stream_id: u64) -> String {
    let req = crate::net::request_scope();
    format!("{}:{}:{stream_id}", u8::from(req.strict), req.generation)
}

fn get_cached_frag_tracks(stream_id: u64) -> Option<Arc<Vec<FragTrackInfo>>> {
    if stream_id == 0 {
        return None;
    }
    let key = frag_tracks_cache_key(stream_id);
    CENC_FRAG_TRACKS_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
}

fn store_cached_frag_tracks(stream_id: u64, tracks: Vec<FragTrackInfo>) {
    if stream_id == 0 || tracks.is_empty() {
        return;
    }
    let approx = tracks.len() * std::mem::size_of::<FragTrackInfo>() + 64;
    let key = frag_tracks_cache_key(stream_id);
    CENC_FRAG_TRACKS_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, Arc::new(tracks), approx);
}

fn read_u16_be(bytes: &[u8], off: usize) -> Option<u16> {
    let slice = bytes.get(off..off.checked_add(2)?)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u24_be(bytes: &[u8], off: usize) -> Option<u32> {
    let slice = bytes.get(off..off.checked_add(3)?)?;
    Some(((slice[0] as u32) << 16) | ((slice[1] as u32) << 8) | (slice[2] as u32))
}

fn read_u32_be(bytes: &[u8], off: usize) -> Option<u32> {
    let slice = bytes.get(off..off.checked_add(4)?)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_u64_be(bytes: &[u8], off: usize) -> Option<u64> {
    let slice = bytes.get(off..off.checked_add(8)?)?;
    Some(u64::from_be_bytes([
        slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
    ]))
}

fn read_box_header(bytes: &[u8], start: usize, limit: usize) -> Option<BoxHeader> {
    if start.checked_add(8)? > limit || limit > bytes.len() {
        return None;
    }
    let size32 = read_u32_be(bytes, start)? as u64;
    let kind = [
        bytes[start + 4],
        bytes[start + 5],
        bytes[start + 6],
        bytes[start + 7],
    ];
    let (hdr_len, total_size) = if size32 == 1 {
        if start.checked_add(16)? > limit {
            return None;
        }
        (16usize, read_u64_be(bytes, start + 8)?)
    } else if size32 == 0 {
        (8usize, (limit - start) as u64)
    } else {
        (8usize, size32)
    };
    if total_size < hdr_len as u64 {
        return None;
    }
    let total_usize = usize::try_from(total_size).ok()?;
    let end = start.checked_add(total_usize)?;
    if end > limit {
        return None;
    }
    Some(BoxHeader {
        start,
        payload_start: start + hdr_len,
        end,
        kind,
    })
}

fn iter_boxes(bytes: &[u8], start: usize, limit: usize) -> Vec<BoxHeader> {
    let mut out = Vec::new();
    let mut off = start;
    while off + 8 <= limit && limit <= bytes.len() {
        let Some(b) = read_box_header(bytes, off, limit) else {
            break;
        };
        off = b.end;
        out.push(b);
    }
    out
}

/// Inspect top-level ISO BMFF box headers starting at file offset 0.
pub(crate) fn inspect_top_level_boxes(head: &[u8], total_file_size: Option<u64>) -> TopLevelLayout {
    if head.len() < 12 {
        return TopLevelLayout::NotMp4;
    }
    let first_kind = &head[4..8];
    if !matches!(
        first_kind,
        b"ftyp" | b"moov" | b"free" | b"wide" | b"mdat" | b"styp" | b"sidx" | b"moof"
    ) {
        return TopLevelLayout::NotMp4;
    }
    let mut off: u64 = 0;
    let head_len = head.len() as u64;
    while off + 8 <= head_len {
        let idx = off as usize;
        let Some(size32) = read_u32_be(head, idx) else {
            break;
        };
        let kind = [head[idx + 4], head[idx + 5], head[idx + 6], head[idx + 7]];
        let (hdr_len, box_size) = if size32 == 1 {
            if off + 16 > head_len {
                break;
            }
            let Some(s64) = read_u64_be(head, idx + 8) else {
                break;
            };
            (16u64, s64)
        } else if size32 == 0 {
            match total_file_size {
                Some(total) if total > off => (8u64, total - off),
                _ => (8u64, head_len - off),
            }
        } else {
            (8u64, size32 as u64)
        };
        if box_size < hdr_len {
            return TopLevelLayout::NotMp4;
        }
        let Some(box_end) = off.checked_add(box_size) else {
            return TopLevelLayout::NotMp4;
        };
        if kind == *b"moof" {
            return TopLevelLayout::Fragmented;
        }
        if kind == *b"moov" {
            if box_size > MAX_CENC_MOOV_BYTES as u64 {
                return TopLevelLayout::NotMp4;
            }
            if box_end <= head_len {
                return TopLevelLayout::MoovComplete {
                    moov_start: off,
                    moov_end: box_end,
                };
            }
            return TopLevelLayout::NeedMoovRange {
                start: off,
                end: Some(box_end),
            };
        }
        if box_end > head_len {
            if kind == *b"mdat" {
                if let Some(total) = total_file_size {
                    if box_end < total && total - box_end <= MAX_CENC_MOOV_BYTES as u64 {
                        return TopLevelLayout::NeedMoovRange {
                            start: box_end,
                            end: Some(total),
                        };
                    }
                    return TopLevelLayout::NotMp4;
                }
                return TopLevelLayout::NeedMoovRange {
                    start: box_end,
                    end: None,
                };
            }
            if total_file_size.is_some_and(|total| box_end >= total) {
                return TopLevelLayout::NotMp4;
            }
            if matches!(
                &kind,
                b"free" | b"wide" | b"skip" | b"meta" | b"udta" | b"pdin"
            ) {
                if let Some(total) = total_file_size {
                    if box_end < total && total - box_end <= MAX_CENC_MOOV_BYTES as u64 {
                        return TopLevelLayout::NeedMoovRange {
                            start: box_end,
                            end: Some(total),
                        };
                    }
                }
            }
            return TopLevelLayout::NeedMoreHead {
                next_offset: box_end,
            };
        }
        off = box_end;
    }
    if off <= head_len && total_file_size.is_none_or(|total| off < total) {
        return TopLevelLayout::NeedMoreHead { next_offset: off };
    }
    TopLevelLayout::NotMp4
}

#[derive(Clone, Debug)]
struct TencInfo {
    is_protected: bool,
    iv_size: u8,
    crypt_blocks: u8,
    skip_blocks: u8,
    kid: [u8; 16],
    constant_iv: [u8; 16],
}

#[derive(Clone, Debug)]
struct SinfInfo {
    orig_format: [u8; 4],
    scheme_type: [u8; 4],
    tenc: TencInfo,
}

fn parse_sinf(bytes: &[u8], sinf: BoxHeader) -> Result<SinfInfo, String> {
    let mut orig_format: Option<[u8; 4]> = None;
    let mut scheme_type: Option<[u8; 4]> = None;
    let mut tenc_info: Option<TencInfo> = None;

    for child in iter_boxes(bytes, sinf.payload_start, sinf.end) {
        match &child.kind {
            b"frma" => {
                if child.end - child.payload_start >= 4 {
                    let s = child.payload_start;
                    orig_format = Some([bytes[s], bytes[s + 1], bytes[s + 2], bytes[s + 3]]);
                }
            }
            b"schm" => {
                // Fullbox: version(1) + flags(3) + scheme_type(4) + scheme_version(4)
                if child.end - child.payload_start >= 8 {
                    let s = child.payload_start + 4;
                    scheme_type = Some([bytes[s], bytes[s + 1], bytes[s + 2], bytes[s + 3]]);
                }
            }
            b"schi" => {
                for schi_child in iter_boxes(bytes, child.payload_start, child.end) {
                    if &schi_child.kind == b"tenc" {
                        let p = schi_child.payload_start;
                        let plen = schi_child.end - p;
                        if plen < 24 {
                            return Err("malformed MP4 tenc box".into());
                        }
                        let version = bytes[p];
                        let (crypt_blocks, skip_blocks) = if version >= 1 {
                            ((bytes[p + 5] >> 4) & 0x0f, bytes[p + 5] & 0x0f)
                        } else {
                            (0, 0)
                        };
                        let is_protected = bytes[p + 6] != 0;
                        let iv_size = bytes[p + 7];
                        if !matches!(iv_size, 0 | 8 | 16) {
                            return Err(format!("unsupported CENC IV size: {iv_size}"));
                        }
                        let mut kid = [0u8; 16];
                        kid.copy_from_slice(&bytes[p + 8..p + 24]);
                        let mut constant_iv = [0u8; 16];
                        if is_protected && iv_size == 0 {
                            if plen < 25 {
                                return Err("malformed MP4 tenc constant IV".into());
                            }
                            let civ_len = bytes[p + 24] as usize;
                            if !matches!(civ_len, 8 | 16) || plen < 25 + civ_len {
                                return Err("unsupported CENC constant IV size".into());
                            }
                            constant_iv[..civ_len]
                                .copy_from_slice(&bytes[p + 25..p + 25 + civ_len]);
                        }
                        tenc_info = Some(TencInfo {
                            is_protected,
                            iv_size,
                            crypt_blocks,
                            skip_blocks,
                            kid,
                            constant_iv,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    let orig_format = orig_format.ok_or_else(|| "missing frma inside MP4 sinf".to_string())?;
    let scheme_type = scheme_type.ok_or_else(|| "missing schm inside MP4 sinf".to_string())?;
    let tenc = tenc_info.ok_or_else(|| "missing tenc inside MP4 sinf".to_string())?;
    Ok(SinfInfo {
        orig_format,
        scheme_type,
        tenc,
    })
}

fn sample_entry_child_offset(bytes: &[u8], entry: BoxHeader) -> Option<usize> {
    let payload_len = entry.end.checked_sub(entry.payload_start)?;
    match &entry.kind {
        b"encv" => (payload_len >= 78).then_some(entry.payload_start + 78),
        b"enca" => {
            if payload_len < 28 {
                return None;
            }
            let version = read_u16_be(bytes, entry.payload_start + 8)?;
            let extra = match version {
                0 => 28usize,
                1 => 44usize,
                2 => 64usize,
                _ => 28usize,
            };
            (payload_len >= extra).then_some(entry.payload_start + extra)
        }
        _ => None,
    }
}

fn parse_tkhd_track_id(bytes: &[u8], tkhd: BoxHeader) -> Option<u32> {
    let p = tkhd.payload_start;
    let version = *bytes.get(p)?;
    if version == 1 {
        read_u32_be(bytes, p + 20)
    } else {
        read_u32_be(bytes, p + 12)
    }
}

fn parse_stsz(bytes: &[u8], stsz: BoxHeader) -> Result<Vec<u32>, String> {
    let p = stsz.payload_start;
    let plen = stsz.end - p;
    if plen < 12 {
        return Err("malformed MP4 stsz box".into());
    }
    let sample_size = read_u32_be(bytes, p + 4).ok_or("malformed MP4 stsz")?;
    let sample_count = read_u32_be(bytes, p + 8).ok_or("malformed MP4 stsz")? as usize;
    if sample_count > MAX_CENC_SAMPLES {
        return Err("MP4 sample count exceeds safety limit".into());
    }
    if sample_size != 0 {
        return Ok(vec![sample_size; sample_count]);
    }
    if plen < 12 + sample_count.saturating_mul(4) {
        return Err("truncated MP4 stsz entries".into());
    }
    let mut out = Vec::with_capacity(sample_count);
    for i in 0..sample_count {
        out.push(read_u32_be(bytes, p + 12 + i * 4).ok_or("truncated MP4 stsz")?);
    }
    Ok(out)
}

fn parse_stz2(bytes: &[u8], stz2: BoxHeader) -> Result<Vec<u32>, String> {
    let p = stz2.payload_start;
    let plen = stz2.end - p;
    if plen < 12 {
        return Err("malformed MP4 stz2 box".into());
    }
    let field_size = bytes[p + 7];
    let sample_count = read_u32_be(bytes, p + 8).ok_or("malformed MP4 stz2")? as usize;
    if sample_count > MAX_CENC_SAMPLES {
        return Err("MP4 sample count exceeds safety limit".into());
    }
    let mut out = Vec::with_capacity(sample_count);
    match field_size {
        4 => {
            let need = 12 + sample_count.div_ceil(2);
            if plen < need {
                return Err("truncated MP4 stz2 entries".into());
            }
            for i in 0..sample_count {
                let b = bytes[p + 12 + i / 2];
                let val = if i % 2 == 0 { (b >> 4) & 0x0f } else { b & 0x0f };
                out.push(val as u32);
            }
        }
        8 => {
            if plen < 12 + sample_count {
                return Err("truncated MP4 stz2 entries".into());
            }
            for i in 0..sample_count {
                out.push(bytes[p + 12 + i] as u32);
            }
        }
        16 => {
            if plen < 12 + sample_count.saturating_mul(2) {
                return Err("truncated MP4 stz2 entries".into());
            }
            for i in 0..sample_count {
                out.push(read_u16_be(bytes, p + 12 + i * 2).ok_or("truncated MP4 stz2")? as u32);
            }
        }
        _ => return Err("unsupported MP4 stz2 field_size".into()),
    }
    Ok(out)
}

fn parse_stsc(bytes: &[u8], stsc: BoxHeader) -> Result<Vec<(u32, u32)>, String> {
    let p = stsc.payload_start;
    let plen = stsc.end - p;
    if plen < 8 {
        return Err("malformed MP4 stsc box".into());
    }
    let count = read_u32_be(bytes, p + 4).ok_or("malformed MP4 stsc")? as usize;
    if count > MAX_CENC_SAMPLES || plen < 8 + count.saturating_mul(12) {
        return Err("truncated MP4 stsc entries".into());
    }
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let base = p + 8 + i * 12;
        let first_chunk = read_u32_be(bytes, base).ok_or("truncated stsc")?;
        let samples_per_chunk = read_u32_be(bytes, base + 4).ok_or("truncated stsc")?;
        out.push((first_chunk, samples_per_chunk));
    }
    Ok(out)
}

fn parse_chunk_offsets(bytes: &[u8], chunk_box: BoxHeader) -> Result<Vec<u64>, String> {
    let p = chunk_box.payload_start;
    let plen = chunk_box.end - p;
    if plen < 8 {
        return Err("malformed MP4 stco/co64 box".into());
    }
    let count = read_u32_be(bytes, p + 4).ok_or("malformed stco")? as usize;
    if count > MAX_CENC_SAMPLES {
        return Err("MP4 chunk count exceeds safety limit".into());
    }
    let is_64 = &chunk_box.kind == b"co64";
    let step = if is_64 { 8usize } else { 4usize };
    if plen < 8 + count.saturating_mul(step) {
        return Err("truncated MP4 stco/co64 entries".into());
    }
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let pos = p + 8 + i * step;
        let offset = if is_64 {
            read_u64_be(bytes, pos).ok_or("truncated co64")?
        } else {
            read_u32_be(bytes, pos).ok_or("truncated stco")? as u64
        };
        out.push(offset);
    }
    Ok(out)
}

fn compute_sample_offsets(
    sample_sizes: &[u32],
    stsc: &[(u32, u32)],
    chunk_offsets: &[u64],
) -> Result<Vec<u64>, String> {
    let total_samples = sample_sizes.len();
    let mut offsets = Vec::with_capacity(total_samples);
    if total_samples == 0 {
        return Ok(offsets);
    }
    let total_chunks = chunk_offsets.len();
    let mut sample_idx = 0usize;
    for (entry_idx, &(first_chunk_1, samples_per_chunk)) in stsc.iter().enumerate() {
        if first_chunk_1 == 0 {
            return Err("invalid 0-based first_chunk in MP4 stsc".into());
        }
        let start_chunk = (first_chunk_1 as usize) - 1;
        let end_chunk = stsc
            .get(entry_idx + 1)
            .map(|&(next_1, _)| next_1.saturating_sub(1) as usize)
            .unwrap_or(total_chunks)
            .min(total_chunks);
        for &chunk_off in chunk_offsets.get(start_chunk..end_chunk).unwrap_or(&[]) {
            let mut cursor = chunk_off;
            for _ in 0..samples_per_chunk {
                if sample_idx >= total_samples {
                    break;
                }
                offsets.push(cursor);
                cursor = cursor
                    .checked_add(sample_sizes[sample_idx] as u64)
                    .ok_or("MP4 sample offset overflow")?;
                sample_idx += 1;
            }
            if sample_idx >= total_samples {
                break;
            }
        }
        if sample_idx >= total_samples {
            break;
        }
    }
    if offsets.len() != total_samples {
        return Err("MP4 sample table count mismatch".into());
    }
    Ok(offsets)
}

struct ParsedSencEntries {
    ivs: Vec<[u8; 16]>,
    sub_ranges: Vec<(u32, u16)>,
}

fn parse_senc_payload(
    bytes: &[u8],
    payload_start: usize,
    payload_end: usize,
    iv_size: u8,
    constant_iv: [u8; 16],
    subsamples_out: &mut Vec<SubsampleRange>,
) -> Result<ParsedSencEntries, String> {
    if payload_end.saturating_sub(payload_start) < 8 {
        return Err("malformed MP4 senc box".into());
    }
    let flags = read_u24_be(bytes, payload_start + 1).ok_or("malformed senc flags")?;
    let use_subsamples = (flags & 0x00_0002) != 0;
    let count = read_u32_be(bytes, payload_start + 4).ok_or("malformed senc count")? as usize;
    if count > MAX_CENC_SAMPLES {
        return Err("MP4 senc sample count exceeds safety limit".into());
    }
    let iv_len = iv_size as usize;
    let mut off = payload_start + 8;
    let mut ivs = Vec::with_capacity(count);
    let mut sub_ranges = Vec::with_capacity(count);
    for _ in 0..count {
        if off.checked_add(iv_len).is_none_or(|e| e > payload_end) {
            return Err("truncated MP4 senc IV".into());
        }
        let mut iv = if iv_len == 0 { constant_iv } else { [0u8; 16] };
        if iv_len > 0 {
            iv[..iv_len].copy_from_slice(&bytes[off..off + iv_len]);
            off += iv_len;
        }
        let sub_start = subsamples_out.len() as u32;
        let mut sub_count = 0u16;
        if use_subsamples {
            let sc = read_u16_be(bytes, off).ok_or("truncated MP4 senc subsample count")?;
            off += 2;
            let need = (sc as usize).saturating_mul(6);
            if off.checked_add(need).is_none_or(|e| e > payload_end) {
                return Err("truncated MP4 senc subsamples".into());
            }
            if subsamples_out.len().saturating_add(sc as usize) > MAX_CENC_SUBSAMPLES_TOTAL {
                return Err("MP4 subsample table exceeds safety limit".into());
            }
            for _ in 0..sc {
                let clear = read_u16_be(bytes, off).ok_or("truncated subsample")? as u32;
                let enc = read_u32_be(bytes, off + 2).ok_or("truncated subsample")?;
                off += 6;
                subsamples_out.push(SubsampleRange {
                    clear_bytes: clear,
                    enc_bytes: enc,
                });
            }
            sub_count = sc;
        }
        ivs.push(iv);
        sub_ranges.push((sub_start, sub_count));
    }
    Ok(ParsedSencEntries { ivs, sub_ranges })
}

fn parse_saiz_saio_aux(
    bytes: &[u8],
    base_file_offset: u64,
    saiz: BoxHeader,
    saio: BoxHeader,
    iv_size: u8,
    constant_iv: [u8; 16],
    subsamples_out: &mut Vec<SubsampleRange>,
) -> Result<Option<ParsedSencEntries>, String> {
    let zp = saiz.payload_start;
    if saiz.end - zp < 9 {
        return Ok(None);
    }
    let zflags = read_u24_be(bytes, zp + 1).ok_or("malformed saiz")?;
    let mut zoff = zp + 4;
    if (zflags & 1) != 0 {
        zoff += 8;
    }
    if zoff + 5 > saiz.end {
        return Ok(None);
    }
    let def_size = bytes[zoff];
    let sample_count = read_u32_be(bytes, zoff + 1).ok_or("malformed saiz count")? as usize;
    if sample_count > MAX_CENC_SAMPLES {
        return Err("MP4 saiz sample count exceeds safety limit".into());
    }
    let mut sizes = Vec::with_capacity(sample_count);
    if def_size != 0 {
        sizes.resize(sample_count, def_size as usize);
    } else {
        if zoff + 5 + sample_count > saiz.end {
            return Ok(None);
        }
        for i in 0..sample_count {
            sizes.push(bytes[zoff + 5 + i] as usize);
        }
    }

    let op = saio.payload_start;
    if saio.end - op < 8 {
        return Ok(None);
    }
    let over = bytes[op];
    let oflags = read_u24_be(bytes, op + 1).ok_or("malformed saio")?;
    let mut ooff = op + 4;
    if (oflags & 1) != 0 {
        ooff += 8;
    }
    if ooff + 4 > saio.end {
        return Ok(None);
    }
    let ocount = read_u32_be(bytes, ooff).ok_or("malformed saio count")? as usize;
    if ocount == 0 {
        return Ok(None);
    }
    let first_aux_file_off = if over == 0 {
        read_u32_be(bytes, ooff + 4).ok_or("malformed saio offset")? as u64
    } else {
        read_u64_be(bytes, ooff + 4).ok_or("malformed saio offset64")?
    };
    let Some(rel_start) = first_aux_file_off.checked_sub(base_file_offset) else {
        return Ok(None);
    };
    let Ok(mut cursor) = usize::try_from(rel_start) else {
        return Ok(None);
    };
    let iv_len = iv_size as usize;
    let mut ivs = Vec::with_capacity(sample_count);
    let mut sub_ranges = Vec::with_capacity(sample_count);
    for sz in sizes {
        let Some(entry_end) = cursor.checked_add(sz) else {
            return Ok(None);
        };
        if entry_end > bytes.len() {
            return Ok(None);
        }
        let mut p = cursor;
        let mut iv = if iv_len == 0 { constant_iv } else { [0u8; 16] };
        if iv_len > 0 {
            if p + iv_len > entry_end {
                return Err("truncated MP4 saio IV".into());
            }
            iv[..iv_len].copy_from_slice(&bytes[p..p + iv_len]);
            p += iv_len;
        }
        let sub_start = subsamples_out.len() as u32;
        let mut sub_count = 0u16;
        if p + 2 <= entry_end {
            let sc = read_u16_be(bytes, p).ok_or("truncated saio subsample count")?;
            p += 2;
            let need = (sc as usize).saturating_mul(6);
            if p + need <= entry_end {
                if subsamples_out.len().saturating_add(sc as usize) > MAX_CENC_SUBSAMPLES_TOTAL {
                    return Err("MP4 subsample table exceeds safety limit".into());
                }
                for _ in 0..sc {
                    let clear = read_u16_be(bytes, p).ok_or("truncated subsample")? as u32;
                    let enc = read_u32_be(bytes, p + 2).ok_or("truncated subsample")?;
                    p += 6;
                    subsamples_out.push(SubsampleRange {
                        clear_bytes: clear,
                        enc_bytes: enc,
                    });
                }
                sub_count = sc;
            }
        }
        ivs.push(iv);
        sub_ranges.push((sub_start, sub_count));
        cursor = entry_end;
    }
    Ok(Some(ParsedSencEntries { ivs, sub_ranges }))
}

fn push_free_box_patch(patches: &mut Vec<HeaderPatch>, box_file_offset: u64, hdr: BoxHeader) {
    patches.push(HeaderPatch::ReplaceFourCc {
        offset: box_file_offset + 4,
        fourcc: *b"free",
    });
    let payload_offset = box_file_offset + (hdr.payload_start - hdr.start) as u64;
    let end_offset = box_file_offset + (hdr.end - hdr.start) as u64;
    if end_offset > payload_offset {
        patches.push(HeaderPatch::ZeroRange {
            start: payload_offset,
            end: end_offset,
        });
    }
}

/// Parse a `moov` box slice (whose first byte is at `moov_file_offset` in the MP4)
/// into a reusable `Mp4CencIndex` or fragmented track metadata.
pub(crate) fn parse_moov(
    moov_bytes: &[u8],
    moov_file_offset: u64,
    keyset: &Mp4CencKeySet,
) -> Result<ParsedMoov, String> {
    let moov = read_box_header(moov_bytes, 0, moov_bytes.len())
        .filter(|b| &b.kind == b"moov")
        .ok_or_else(|| "missing or truncated MP4 moov box".to_string())?;

    let mut has_mvex = false;
    let mut trex_defaults: Vec<(u32, u32)> = Vec::new();
    let mut patches: Vec<HeaderPatch> = Vec::new();
    let mut tracks: Vec<TrackCencMeta> = Vec::new();
    let mut samples: Vec<EncryptedSample> = Vec::new();
    let mut subsamples: Vec<SubsampleRange> = Vec::new();
    let mut frag_tracks: Vec<FragTrackInfo> = Vec::new();
    let mut any_encrypted_track = false;
    let mut has_cbc = false;

    for top_child in iter_boxes(moov_bytes, moov.payload_start, moov.end) {
        if &top_child.kind == b"mvex" {
            has_mvex = true;
            for mc in iter_boxes(moov_bytes, top_child.payload_start, top_child.end) {
                if &mc.kind == b"trex" && mc.end - mc.payload_start >= 20 {
                    let p = mc.payload_start;
                    if let (Some(tid), Some(def_sz)) =
                        (read_u32_be(moov_bytes, p + 4), read_u32_be(moov_bytes, p + 16))
                    {
                        trex_defaults.push((tid, def_sz));
                    }
                }
            }
        } else if &top_child.kind == b"pssh" {
            push_free_box_patch(
                &mut patches,
                moov_file_offset + top_child.start as u64,
                top_child,
            );
        }
    }

    for trak in iter_boxes(moov_bytes, moov.payload_start, moov.end) {
        if &trak.kind != b"trak" {
            continue;
        }
        let mut track_id = 0u32;
        let mut mdia_box = None;
        let mut trak_senc_box = None;
        let mut trak_piff_senc_box = None;
        for tc in iter_boxes(moov_bytes, trak.payload_start, trak.end) {
            match &tc.kind {
                b"tkhd" => track_id = parse_tkhd_track_id(moov_bytes, tc).unwrap_or(0),
                b"mdia" => mdia_box = Some(tc),
                b"senc" => trak_senc_box = Some(tc),
                b"uuid"
                    if tc.end - tc.payload_start >= 16
                        && moov_bytes[tc.payload_start..tc.payload_start + 16]
                            == PIFF_SENC_UUID =>
                {
                    trak_piff_senc_box = Some(tc);
                }
                _ => {}
            }
        }
        let Some(mdia) = mdia_box else { continue };
        let Some(minf) = iter_boxes(moov_bytes, mdia.payload_start, mdia.end)
            .into_iter()
            .find(|b| &b.kind == b"minf")
        else {
            continue;
        };
        let Some(stbl) = iter_boxes(moov_bytes, minf.payload_start, minf.end)
            .into_iter()
            .find(|b| &b.kind == b"stbl")
        else {
            continue;
        };

        let mut stsd_box = None;
        let mut stsz_box = None;
        let mut stz2_box = None;
        let mut stsc_box = None;
        let mut stco_box = None;
        let mut senc_box = trak_senc_box;
        let mut piff_senc_box = trak_piff_senc_box;
        let mut saiz_box = None;
        let mut saio_box = None;
        for sc in iter_boxes(moov_bytes, stbl.payload_start, stbl.end) {
            match &sc.kind {
                b"stsd" => stsd_box = Some(sc),
                b"stsz" => stsz_box = Some(sc),
                b"stz2" => stz2_box = Some(sc),
                b"stsc" => stsc_box = Some(sc),
                b"stco" | b"co64" => stco_box = Some(sc),
                b"senc" => senc_box = Some(sc),
                b"uuid"
                    if sc.end - sc.payload_start >= 16
                        && moov_bytes[sc.payload_start..sc.payload_start + 16]
                            == PIFF_SENC_UUID =>
                {
                    piff_senc_box = Some(sc);
                }
                b"saiz" => saiz_box = Some(sc),
                b"saio" => saio_box = Some(sc),
                _ => {}
            }
        }

        let Some(stsd) = stsd_box else { continue };
        if stsd.end - stsd.payload_start < 8 {
            continue;
        }
        let entry_count = read_u32_be(moov_bytes, stsd.payload_start + 4).unwrap_or(0);
        let mut track_match: Option<(TencInfo, TrackCencMeta)> = None;
        let mut eoff = stsd.payload_start + 8;
        for _ in 0..entry_count {
            let Some(entry) = read_box_header(moov_bytes, eoff, stsd.end) else {
                break;
            };
            eoff = entry.end;
            if &entry.kind != b"encv" && &entry.kind != b"enca" {
                continue;
            }
            let Some(child_start) = sample_entry_child_offset(moov_bytes, entry) else {
                continue;
            };
            let Some(sinf) = iter_boxes(moov_bytes, child_start, entry.end)
                .into_iter()
                .find(|b| &b.kind == b"sinf")
            else {
                continue;
            };
            let info = parse_sinf(moov_bytes, sinf)?;
            if !info.tenc.is_protected {
                continue;
            }
            let Some(scheme) = CencScheme::from_fourcc(info.scheme_type) else {
                let name = String::from_utf8_lossy(&info.scheme_type);
                return Err(format!("unsupported MP4 encryption scheme: {name}"));
            };
            if let Some(want_scheme) = keyset.scheme_filter {
                if scheme != want_scheme {
                    continue;
                }
            }
            let Some(track_key) = keyset.resolve_key(info.tenc.kid) else {
                continue;
            };
            any_encrypted_track = true;
            if scheme.is_cbc() {
                has_cbc = true;
            }
            patches.push(HeaderPatch::ReplaceFourCc {
                offset: moov_file_offset + entry.start as u64 + 4,
                fourcc: info.orig_format,
            });
            push_free_box_patch(&mut patches, moov_file_offset + sinf.start as u64, sinf);
            let meta = TrackCencMeta {
                key: track_key,
                scheme,
                crypt_blocks: info.tenc.crypt_blocks,
                skip_blocks: info.tenc.skip_blocks,
            };
            track_match = Some((info.tenc, meta));
        }

        let Some((tenc, meta)) = track_match else {
            continue;
        };

        let sample_sizes = if let Some(b) = stsz_box {
            parse_stsz(moov_bytes, b)?
        } else if let Some(b) = stz2_box {
            parse_stz2(moov_bytes, b)?
        } else {
            Vec::new()
        };

        if sample_sizes.is_empty() && has_mvex {
            let default_sample_size = trex_defaults
                .iter()
                .find(|(tid, _)| *tid == track_id)
                .map_or(0, |(_, sz)| *sz);
            frag_tracks.push(FragTrackInfo {
                track_id,
                default_sample_size,
                iv_size: tenc.iv_size,
                constant_iv: tenc.constant_iv,
                meta,
            });
            continue;
        }

        if sample_sizes.is_empty() {
            continue;
        }
        if tracks.len() >= u8::MAX as usize {
            return Err("MP4 CENC track count exceeds limit".into());
        }
        let track_idx = tracks.len() as u8;
        tracks.push(meta);

        let stsc = stsc_box
            .map(|b| parse_stsc(moov_bytes, b))
            .transpose()?
            .unwrap_or_default();
        let chunk_offsets = stco_box
            .map(|b| parse_chunk_offsets(moov_bytes, b))
            .transpose()?
            .unwrap_or_default();
        let sample_offsets = compute_sample_offsets(&sample_sizes, &stsc, &chunk_offsets)?;

        let senc_entries = if let Some(sb) = senc_box {
            push_free_box_patch(&mut patches, moov_file_offset + sb.start as u64, sb);
            parse_senc_payload(
                moov_bytes,
                sb.payload_start,
                sb.end,
                tenc.iv_size,
                tenc.constant_iv,
                &mut subsamples,
            )?
        } else if let Some(pb) = piff_senc_box {
            push_free_box_patch(&mut patches, moov_file_offset + pb.start as u64, pb);
            parse_senc_payload(
                moov_bytes,
                pb.payload_start + 16,
                pb.end,
                tenc.iv_size,
                tenc.constant_iv,
                &mut subsamples,
            )?
        } else if let (Some(zb), Some(ob)) = (saiz_box, saio_box) {
            parse_saiz_saio_aux(
                moov_bytes,
                moov_file_offset,
                zb,
                ob,
                tenc.iv_size,
                tenc.constant_iv,
                &mut subsamples,
            )?
            .ok_or_else(|| "missing senc box in CENC MP4 track".to_string())?
        } else if tenc.iv_size == 0 && meta.scheme == CencScheme::Cbcs {
            // ISO/IEC 23001-7 cbcs allows omitting `senc` for full-sample constant-IV tracks (e.g. audio).
            ParsedSencEntries {
                ivs: vec![tenc.constant_iv; sample_sizes.len()],
                sub_ranges: vec![(0, 0); sample_sizes.len()],
            }
        } else {
            return Err("missing senc/saio metadata in CENC MP4 track".into());
        };

        if let Some(zb) = saiz_box {
            push_free_box_patch(&mut patches, moov_file_offset + zb.start as u64, zb);
        }
        if let Some(ob) = saio_box {
            push_free_box_patch(&mut patches, moov_file_offset + ob.start as u64, ob);
        }

        if senc_entries.ivs.len() != sample_sizes.len() {
            return Err("MP4 senc sample count does not match stsz".into());
        }
        for i in 0..sample_sizes.len() {
            let (sub_start, sub_count) = senc_entries.sub_ranges[i];
            samples.push(EncryptedSample {
                offset: sample_offsets[i],
                len: sample_sizes[i],
                iv: senc_entries.ivs[i],
                sub_start,
                sub_count,
                track_idx,
            });
        }
    }

    if !frag_tracks.is_empty() && samples.is_empty() {
        return Ok(ParsedMoov::Fragmented {
            patches,
            tracks: frag_tracks,
        });
    }

    if !any_encrypted_track {
        return Ok(ParsedMoov::Indexed(Mp4CencIndex::passthrough()));
    }

    samples.sort_unstable_by_key(|s| s.offset);
    Ok(ParsedMoov::Indexed(Mp4CencIndex {
        passthrough: false,
        has_cbc,
        tracks,
        patches,
        samples,
        subsamples,
    }))
}

#[inline]
fn aes_ctr_xor_span(
    cipher: &Aes128,
    iv: &[u8; 16],
    enc_byte_start: u64,
    data: &mut [u8],
) {
    if data.is_empty() {
        return;
    }
    let base_counter = u64::from_be_bytes([
        iv[8], iv[9], iv[10], iv[11], iv[12], iv[13], iv[14], iv[15],
    ]);
    let mut block_idx = enc_byte_start / 16;
    let mut byte_in_block = (enc_byte_start % 16) as usize;
    let mut pos = 0usize;
    let mut block = GenericArray::<u8, U16>::default();

    while pos < data.len() {
        let counter = base_counter.wrapping_add(block_idx).to_be_bytes();
        block[..8].copy_from_slice(&iv[..8]);
        block[8..16].copy_from_slice(&counter);
        cipher.encrypt_block(&mut block);

        let take = (16 - byte_in_block).min(data.len() - pos);
        for i in 0..take {
            data[pos + i] ^= block[byte_in_block + i];
        }
        pos += take;
        block_idx = block_idx.wrapping_add(1);
        byte_in_block = 0;
    }
}

/// ISO/IEC 23001-7 `cens` pattern AES-128-CTR decryption on a window slice overlapping
/// an encrypted range `[range_start, range_start + range_len)`. Returns the number of
/// encrypted 16-byte blocks in the ENTIRE range so the caller can advance `ctr_block_base`.
fn aes_cens_xor_window(
    cipher: &Aes128,
    iv: &[u8; 16],
    ctr_block_base: u64,
    crypt_blocks: u8,
    skip_blocks: u8,
    range_start: u64,
    range_len: u64,
    win_start: u64,
    window: &mut [u8],
) -> u64 {
    let win_end = win_start.saturating_add(window.len() as u64);
    let range_end = range_start.saturating_add(range_len);
    let full_blocks = range_len / 16;
    let c = crypt_blocks as u64;
    let s = skip_blocks as u64;
    if c == 0 || s == 0 {
        let ov_start = range_start.max(win_start);
        let ov_end = range_end.min(win_end);
        if ov_start < ov_end {
            let dst = (ov_start - win_start) as usize;
            let len = (ov_end - ov_start) as usize;
            let enc_byte = ctr_block_base
                .saturating_mul(16)
                .saturating_add(ov_start - range_start);
            aes_ctr_xor_span(cipher, iv, enc_byte, &mut window[dst..dst + len]);
        }
        return range_len.div_ceil(16);
    }

    let cycle = c + s;
    let total_enc_blocks = (full_blocks / cycle) * c + (full_blocks % cycle).min(c);
    let enc_limit = range_start.saturating_add(full_blocks * 16);
    let ov_start = range_start.max(win_start);
    let ov_end = enc_limit.min(win_end);
    if ov_start >= ov_end {
        return total_enc_blocks;
    }

    let first_blk = (ov_start - range_start) / 16;
    let last_blk = (ov_end - 1 - range_start) / 16;
    let base_counter = u64::from_be_bytes([
        iv[8], iv[9], iv[10], iv[11], iv[12], iv[13], iv[14], iv[15],
    ]);
    let mut block = GenericArray::<u8, U16>::default();
    for blk in first_blk..=last_blk {
        let pos_in_cycle = blk % cycle;
        if pos_in_cycle >= c {
            continue;
        }
        let ctr_idx = ctr_block_base + (blk / cycle) * c + pos_in_cycle;
        let counter = base_counter.wrapping_add(ctr_idx).to_be_bytes();
        block[..8].copy_from_slice(&iv[..8]);
        block[8..16].copy_from_slice(&counter);
        cipher.encrypt_block(&mut block);

        let b_start = range_start + blk * 16;
        let b_end = b_start + 16;
        let s0 = b_start.max(ov_start);
        let s1 = b_end.min(ov_end);
        let in_blk = (s0 - b_start) as usize;
        let dst = (s0 - win_start) as usize;
        let len = (s1 - s0) as usize;
        for i in 0..len {
            window[dst + i] ^= block[in_blk + i];
        }
    }
    total_enc_blocks
}

/// ISO/IEC 23001-7 `cbc1` / `cbcs` in-place decryption over a complete encrypted range
/// slice (partial trailing `< 16` bytes are left clear per spec). Updates `chain_iv`
/// when `chain_across_blocks` is true (`cbc1` carries across subsamples; `cbcs` resets).
fn aes_cbc_decrypt_range_in_place(
    cipher: &Aes128,
    chain_iv: &mut [u8; 16],
    crypt_blocks: u8,
    skip_blocks: u8,
    data: &mut [u8],
) {
    let full_blocks = data.len() / 16;
    if full_blocks == 0 {
        return;
    }
    let use_pattern = crypt_blocks > 0 && skip_blocks > 0;
    let c = crypt_blocks as usize;
    let cycle = (crypt_blocks as usize) + (skip_blocks as usize);
    let mut block = GenericArray::<u8, U16>::default();
    for blk in 0..full_blocks {
        if use_pattern && (blk % cycle) >= c {
            continue;
        }
        let off = blk * 16;
        let mut next_iv = [0u8; 16];
        next_iv.copy_from_slice(&data[off..off + 16]);
        block.copy_from_slice(&next_iv);
        cipher.decrypt_block(&mut block);
        for i in 0..16 {
            data[off + i] = block[i] ^ chain_iv[i];
        }
        *chain_iv = next_iv;
    }
}

fn apply_patches_to_window(patches: &[HeaderPatch], win_start: u64, window: &mut [u8]) {
    let win_end = win_start.saturating_add(window.len() as u64);
    for patch in patches {
        match *patch {
            HeaderPatch::ReplaceFourCc { offset, fourcc } => {
                let patch_end = offset.saturating_add(4);
                let ov_start = offset.max(win_start);
                let ov_end = patch_end.min(win_end);
                if ov_start < ov_end {
                    let src_start = (ov_start - offset) as usize;
                    let dst_start = (ov_start - win_start) as usize;
                    let len = (ov_end - ov_start) as usize;
                    window[dst_start..dst_start + len]
                        .copy_from_slice(&fourcc[src_start..src_start + len]);
                }
            }
            HeaderPatch::ZeroRange { start, end } => {
                let ov_start = start.max(win_start);
                let ov_end = end.min(win_end);
                if ov_start < ov_end {
                    let dst_start = (ov_start - win_start) as usize;
                    let len = (ov_end - ov_start) as usize;
                    window[dst_start..dst_start + len].fill(0);
                }
            }
        }
    }
}

impl Mp4CencIndex {
    pub(crate) fn passthrough() -> Self {
        Self {
            passthrough: true,
            has_cbc: false,
            tracks: Vec::new(),
            patches: Vec::new(),
            samples: Vec::new(),
            subsamples: Vec::new(),
        }
    }

    pub(crate) fn is_passthrough(&self) -> bool {
        self.passthrough
    }

    pub(crate) fn has_cbc(&self) -> bool {
        self.has_cbc
    }

    /// For `cbc1`/`cbcs` streams, expand a requested inclusive byte range `[start, end]`
    /// to cover the full boundaries of any overlapping CBC sample so CBC block chains
    /// always have their preceding ciphertext block available.
    pub(crate) fn expand_cbc_window(&self, start: u64, end_inclusive: u64) -> (u64, u64) {
        if !self.has_cbc || self.samples.is_empty() {
            return (start, end_inclusive);
        }
        let req_end_excl = end_inclusive.saturating_add(1);
        let first_idx = self
            .samples
            .partition_point(|s| s.offset.saturating_add(s.len as u64) <= start);
        let mut aligned_start = start;
        let mut aligned_end_excl = req_end_excl;
        for sample in &self.samples[first_idx..] {
            if sample.offset >= req_end_excl {
                break;
            }
            let Some(meta) = self.tracks.get(sample.track_idx as usize) else {
                continue;
            };
            if meta.scheme.is_cbc() {
                aligned_start = aligned_start.min(sample.offset);
                aligned_end_excl = aligned_end_excl.max(sample.offset.saturating_add(sample.len as u64));
            }
        }
        (aligned_start, aligned_end_excl.saturating_sub(1))
    }

    /// For streaming `cbc1`/`cbcs` decryption, returns the largest file offset
    /// `<= buf_end` that does not split any encrypted CBC sample across the end
    /// of `[buf_start, buf_end)` so `[buf_start, safe_end)` can be decrypted and
    /// emitted immediately while `[safe_end, buf_end)` waits for the next chunk.
    #[cfg(any(target_os = "linux", target_os = "ios", test))]
    pub(crate) fn cbc_flushable_end(&self, buf_start: u64, buf_end: u64) -> u64 {
        if !self.has_cbc || buf_end <= buf_start || self.samples.is_empty() {
            return buf_end;
        }
        let first_idx = self
            .samples
            .partition_point(|s| s.offset.saturating_add(s.len as u64) <= buf_start);
        let end_idx = self.samples.partition_point(|s| s.offset < buf_end);
        if first_idx >= end_idx {
            return buf_end;
        }
        let mut safe = buf_end;
        for sample in &self.samples[first_idx..end_idx] {
            let sample_end = sample.offset.saturating_add(sample.len as u64);
            if sample_end > buf_end
                && self
                    .tracks
                    .get(sample.track_idx as usize)
                    .is_some_and(|t| t.scheme.is_cbc())
            {
                safe = safe.min(sample.offset.max(buf_start));
            }
        }
        safe
    }

    fn estimated_bytes(&self) -> usize {
        self.samples.len() * std::mem::size_of::<EncryptedSample>()
            + self.subsamples.len() * std::mem::size_of::<SubsampleRange>()
            + self.patches.len() * std::mem::size_of::<HeaderPatch>()
            + self.tracks.len() * std::mem::size_of::<TrackCencMeta>()
            + 256
    }

    /// Decrypt an arbitrary byte window `[win_start, win_start + window.len())` in-place.
    /// For `cbc1`/`cbcs` tracks, callers should align `win_start..win_end` to full sample
    /// boundaries via [`Self::expand_cbc_window`] so CBC chains remain intact.
    pub(crate) fn decrypt_window(&self, win_start: u64, window: &mut [u8]) {
        if self.passthrough || window.is_empty() {
            return;
        }
        let win_end = win_start.saturating_add(window.len() as u64);
        apply_patches_to_window(&self.patches, win_start, window);

        let ciphers: Vec<Option<Aes128>> = self
            .tracks
            .iter()
            .map(|t| Aes128::new_from_slice(&t.key).ok())
            .collect();

        let first_idx = self
            .samples
            .partition_point(|s| s.offset.saturating_add(s.len as u64) <= win_start);
        for sample in &self.samples[first_idx..] {
            if sample.offset >= win_end {
                break;
            }
            let Some(meta) = self.tracks.get(sample.track_idx as usize) else {
                continue;
            };
            let Some(cipher) = ciphers
                .get(sample.track_idx as usize)
                .and_then(|c| c.as_ref())
            else {
                continue;
            };
            let sample_end = sample.offset.saturating_add(sample.len as u64);

            match meta.scheme {
                CencScheme::Cenc => {
                    if sample.sub_count == 0 {
                        let ov_start = sample.offset.max(win_start);
                        let ov_end = sample_end.min(win_end);
                        if ov_start < ov_end {
                            let enc_pos = ov_start - sample.offset;
                            let dst_start = (ov_start - win_start) as usize;
                            let len = (ov_end - ov_start) as usize;
                            aes_ctr_xor_span(
                                cipher,
                                &sample.iv,
                                enc_pos,
                                &mut window[dst_start..dst_start + len],
                            );
                        }
                    } else {
                        let s0 = sample.sub_start as usize;
                        let s1 = s0
                            .saturating_add(sample.sub_count as usize)
                            .min(self.subsamples.len());
                        let mut cursor = sample.offset;
                        let mut enc_pos = 0u64;
                        for sub in &self.subsamples[s0..s1] {
                            cursor = cursor.saturating_add(sub.clear_bytes as u64);
                            let enc_span_end =
                                cursor.saturating_add(sub.enc_bytes as u64).min(sample_end);
                            if sub.enc_bytes > 0 && cursor < enc_span_end {
                                let ov_start = cursor.max(win_start);
                                let ov_end = enc_span_end.min(win_end);
                                if ov_start < ov_end {
                                    let rel_enc = enc_pos.saturating_add(ov_start - cursor);
                                    let dst_start = (ov_start - win_start) as usize;
                                    let len = (ov_end - ov_start) as usize;
                                    aes_ctr_xor_span(
                                        cipher,
                                        &sample.iv,
                                        rel_enc,
                                        &mut window[dst_start..dst_start + len],
                                    );
                                }
                                enc_pos = enc_pos.saturating_add(enc_span_end - cursor);
                            }
                            cursor = enc_span_end;
                            if cursor >= sample_end {
                                break;
                            }
                        }
                    }
                }
                CencScheme::Cens => {
                    if sample.sub_count == 0 {
                        aes_cens_xor_window(
                            cipher,
                            &sample.iv,
                            0,
                            meta.crypt_blocks,
                            meta.skip_blocks,
                            sample.offset,
                            sample.len as u64,
                            win_start,
                            window,
                        );
                    } else {
                        let s0 = sample.sub_start as usize;
                        let s1 = s0
                            .saturating_add(sample.sub_count as usize)
                            .min(self.subsamples.len());
                        let mut cursor = sample.offset;
                        let mut ctr_blocks = 0u64;
                        for sub in &self.subsamples[s0..s1] {
                            cursor = cursor.saturating_add(sub.clear_bytes as u64);
                            let enc_span_end =
                                cursor.saturating_add(sub.enc_bytes as u64).min(sample_end);
                            if sub.enc_bytes > 0 && cursor < enc_span_end {
                                let used = aes_cens_xor_window(
                                    cipher,
                                    &sample.iv,
                                    ctr_blocks,
                                    meta.crypt_blocks,
                                    meta.skip_blocks,
                                    cursor,
                                    enc_span_end - cursor,
                                    win_start,
                                    window,
                                );
                                ctr_blocks = ctr_blocks.saturating_add(used);
                            }
                            cursor = enc_span_end;
                            if cursor >= sample_end {
                                break;
                            }
                        }
                    }
                }
                CencScheme::Cbc1 | CencScheme::Cbcs => {
                    if sample.offset < win_start || sample_end > win_end {
                        continue;
                    }
                    let is_cbcs = meta.scheme == CencScheme::Cbcs;
                    let (cb, sb) = if is_cbcs {
                        (meta.crypt_blocks, meta.skip_blocks)
                    } else {
                        (0, 0)
                    };
                    if sample.sub_count == 0 {
                        let dst_start = (sample.offset - win_start) as usize;
                        let dst_end = (sample_end - win_start) as usize;
                        let mut iv = sample.iv;
                        aes_cbc_decrypt_range_in_place(
                            cipher,
                            &mut iv,
                            cb,
                            sb,
                            &mut window[dst_start..dst_end],
                        );
                    } else {
                        let s0 = sample.sub_start as usize;
                        let s1 = s0
                            .saturating_add(sample.sub_count as usize)
                            .min(self.subsamples.len());
                        let mut cursor = sample.offset;
                        let mut iv = sample.iv;
                        for sub in &self.subsamples[s0..s1] {
                            cursor = cursor.saturating_add(sub.clear_bytes as u64);
                            let enc_span_end =
                                cursor.saturating_add(sub.enc_bytes as u64).min(sample_end);
                            if sub.enc_bytes > 0 && cursor < enc_span_end {
                                if is_cbcs {
                                    iv = sample.iv;
                                }
                                let dst_start = (cursor - win_start) as usize;
                                let dst_end = (enc_span_end - win_start) as usize;
                                aes_cbc_decrypt_range_in_place(
                                    cipher,
                                    &mut iv,
                                    cb,
                                    sb,
                                    &mut window[dst_start..dst_end],
                                );
                            }
                            cursor = enc_span_end;
                            if cursor >= sample_end {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
}

fn decrypt_fragmented_in_place(
    bytes: &mut [u8],
    moov_patches: &[HeaderPatch],
    frag_tracks: &[FragTrackInfo],
) -> Result<bool, String> {
    let mut all_patches: Vec<HeaderPatch> = moov_patches.to_vec();
    let mut tracks: Vec<TrackCencMeta> = Vec::with_capacity(frag_tracks.len());
    let mut has_cbc = false;
    for ft in frag_tracks {
        if ft.meta.scheme.is_cbc() {
            has_cbc = true;
        }
        tracks.push(ft.meta);
    }
    let mut samples: Vec<EncryptedSample> = Vec::new();
    let mut subsamples: Vec<SubsampleRange> = Vec::new();
    let mut saw_moof = false;

    for top in iter_boxes(bytes, 0, bytes.len()) {
        if &top.kind != b"moof" {
            continue;
        }
        saw_moof = true;
        let moof_offset = top.start as u64;
        for traf in iter_boxes(bytes, top.payload_start, top.end) {
            if &traf.kind != b"traf" {
                continue;
            }
            let mut tfhd_box = None;
            let mut truns = Vec::new();
            let mut senc_box = None;
            let mut piff_senc_box = None;
            let mut saiz_box = None;
            let mut saio_box = None;
            for tc in iter_boxes(bytes, traf.payload_start, traf.end) {
                match &tc.kind {
                    b"tfhd" => tfhd_box = Some(tc),
                    b"trun" => truns.push(tc),
                    b"senc" => senc_box = Some(tc),
                    b"uuid"
                        if tc.end - tc.payload_start >= 16
                            && bytes[tc.payload_start..tc.payload_start + 16] == PIFF_SENC_UUID =>
                    {
                        piff_senc_box = Some(tc);
                    }
                    b"saiz" => saiz_box = Some(tc),
                    b"saio" => saio_box = Some(tc),
                    _ => {}
                }
            }
            let Some(tfhd) = tfhd_box else { continue };
            if tfhd.end - tfhd.payload_start < 8 {
                continue;
            }
            let tf_flags = read_u24_be(bytes, tfhd.payload_start + 1).unwrap_or(0);
            let track_id = read_u32_be(bytes, tfhd.payload_start + 4).unwrap_or(0);
            let Some((track_idx, tinfo)) = frag_tracks
                .iter()
                .enumerate()
                .find(|(_, t)| t.track_id == track_id)
            else {
                continue;
            };
            let mut tfoff = tfhd.payload_start + 8;
            let base_data_offset = if (tf_flags & 0x00_0001) != 0 {
                let v = read_u64_be(bytes, tfoff).ok_or("truncated tfhd base_data_offset")?;
                tfoff += 8;
                v
            } else {
                moof_offset
            };
            if (tf_flags & 0x00_0002) != 0 {
                tfoff += 4;
            }
            if (tf_flags & 0x00_0008) != 0 {
                tfoff += 4;
            }
            let default_sample_size = if (tf_flags & 0x00_0010) != 0 {
                read_u32_be(bytes, tfoff).unwrap_or(tinfo.default_sample_size)
            } else {
                tinfo.default_sample_size
            };

            let senc_entries = if let Some(sb) = senc_box {
                push_free_box_patch(&mut all_patches, sb.start as u64, sb);
                Some(parse_senc_payload(
                    bytes,
                    sb.payload_start,
                    sb.end,
                    tinfo.iv_size,
                    tinfo.constant_iv,
                    &mut subsamples,
                )?)
            } else if let Some(pb) = piff_senc_box {
                push_free_box_patch(&mut all_patches, pb.start as u64, pb);
                Some(parse_senc_payload(
                    bytes,
                    pb.payload_start + 16,
                    pb.end,
                    tinfo.iv_size,
                    tinfo.constant_iv,
                    &mut subsamples,
                )?)
            } else if let (Some(zb), Some(ob)) = (saiz_box, saio_box) {
                parse_saiz_saio_aux(
                    bytes,
                    0,
                    zb,
                    ob,
                    tinfo.iv_size,
                    tinfo.constant_iv,
                    &mut subsamples,
                )?
            } else {
                None
            };
            if let Some(zb) = saiz_box {
                push_free_box_patch(&mut all_patches, zb.start as u64, zb);
            }
            if let Some(ob) = saio_box {
                push_free_box_patch(&mut all_patches, ob.start as u64, ob);
            }
            let allow_constant_iv = senc_entries.is_none()
                && tinfo.iv_size == 0
                && tinfo.meta.scheme == CencScheme::Cbcs;
            if senc_entries.is_none() && !allow_constant_iv {
                continue;
            }

            let mut senc_idx = 0usize;
            let mut running_offset = base_data_offset;
            for trun in truns {
                if trun.end - trun.payload_start < 8 {
                    continue;
                }
                let tr_flags = read_u24_be(bytes, trun.payload_start + 1).unwrap_or(0);
                let sample_count = read_u32_be(bytes, trun.payload_start + 4).unwrap_or(0) as usize;
                let mut toff = trun.payload_start + 8;
                if (tr_flags & 0x00_0001) != 0 {
                    let rel = read_u32_be(bytes, toff).ok_or("truncated trun data_offset")? as i32;
                    toff += 4;
                    running_offset = base_data_offset.wrapping_add_signed(rel as i64);
                }
                if (tr_flags & 0x00_0004) != 0 {
                    toff += 4;
                }
                let has_dur = (tr_flags & 0x00_0100) != 0;
                let has_sz = (tr_flags & 0x00_0200) != 0;
                let has_flg = (tr_flags & 0x00_0400) != 0;
                let has_cto = (tr_flags & 0x00_0800) != 0;
                for _ in 0..sample_count {
                    if has_dur {
                        toff += 4;
                    }
                    let sz = if has_sz {
                        let v = read_u32_be(bytes, toff).ok_or("truncated trun sample_size")?;
                        toff += 4;
                        v
                    } else {
                        default_sample_size
                    };
                    if has_flg {
                        toff += 4;
                    }
                    if has_cto {
                        toff += 4;
                    }
                    if let Some(ref entries) = senc_entries {
                        if senc_idx < entries.ivs.len() {
                            let (sub_start, sub_count) = entries.sub_ranges[senc_idx];
                            samples.push(EncryptedSample {
                                offset: running_offset,
                                len: sz,
                                iv: entries.ivs[senc_idx],
                                sub_start,
                                sub_count,
                                track_idx: track_idx as u8,
                            });
                        }
                    } else if allow_constant_iv {
                        samples.push(EncryptedSample {
                            offset: running_offset,
                            len: sz,
                            iv: tinfo.constant_iv,
                            sub_start: 0,
                            sub_count: 0,
                            track_idx: track_idx as u8,
                        });
                    }
                    senc_idx += 1;
                    running_offset = running_offset.saturating_add(sz as u64);
                }
            }
        }
    }

    if !saw_moof && all_patches.is_empty() {
        return Ok(false);
    }
    samples.sort_unstable_by_key(|s| s.offset);
    let index = Mp4CencIndex {
        passthrough: false,
        has_cbc,
        tracks,
        patches: all_patches,
        samples,
        subsamples,
    };
    index.decrypt_window(0, bytes);
    Ok(true)
}

/// Locate the `moov` box inside `region` (whose first byte is at `region_file_offset`)
/// and parse its CENC tables. Returns `ParsedMoov::Indexed(passthrough)` if no `moov`
/// box is present in `region`.
pub(crate) fn parse_moov_in_region(
    region: &[u8],
    region_file_offset: u64,
    keyset: &Mp4CencKeySet,
) -> Result<ParsedMoov, String> {
    let moov = iter_boxes(region, 0, region.len())
        .into_iter()
        .find(|b| &b.kind == b"moov");
    let Some(moov) = moov else {
        return Ok(ParsedMoov::Indexed(Mp4CencIndex::passthrough()));
    };
    if moov.end - moov.start > MAX_CENC_MOOV_BYTES {
        return Err("MP4 moov box exceeds safety size limit".into());
    }
    parse_moov(
        &region[moov.start..moov.end],
        region_file_offset + moov.start as u64,
        keyset,
    )
}

pub(crate) async fn parse_moov_in_region_async(
    region: Vec<u8>,
    region_file_offset: u64,
    keyset: Arc<Mp4CencKeySet>,
) -> Result<ParsedMoov, String> {
    if region.len() <= INLINE_DECRYPT_MAX_BYTES {
        return parse_moov_in_region(&region, region_file_offset, &keyset);
    }
    tokio::task::spawn_blocking(move || {
        parse_moov_in_region(&region, region_file_offset, &keyset)
    })
    .await
    .map_err(|_| "MP4 CENC parse worker cancelled".to_string())?
}

/// Decrypt a complete MP4 / fMP4 / `#EXT-X-MAP` init segment / `.m4s` media segment buffer
/// in-place. When `stream_id > 0`, fragmented `moov` track metadata from an init segment
/// is cached under `stream_id` so subsequent `.m4s` `moof` segments decrypt seamlessly.
pub(crate) fn decrypt_mp4_for_stream_in_place(
    stream_id: u64,
    bytes: &mut [u8],
    keyset: &Mp4CencKeySet,
) -> Result<bool, String> {
    if bytes.len() < 16 {
        return Ok(false);
    }
    let boxes = iter_boxes(bytes, 0, bytes.len());
    if let Some(moov) = boxes.iter().find(|b| &b.kind == b"moov").copied() {
        if moov.end - moov.start > MAX_CENC_MOOV_BYTES {
            return Err("MP4 moov box exceeds safety size limit".into());
        }
        let parsed = parse_moov(&bytes[moov.start..moov.end], moov.start as u64, keyset)?;
        return match parsed {
            ParsedMoov::Indexed(index) => {
                if index.is_passthrough() {
                    return Ok(false);
                }
                index.decrypt_window(0, bytes);
                Ok(true)
            }
            ParsedMoov::Fragmented { patches, tracks } => {
                let has_moof = boxes.iter().any(|b| &b.kind == b"moof");
                if stream_id > 0 && !tracks.is_empty() {
                    store_cached_frag_tracks(stream_id, tracks.clone());
                }
                if has_moof {
                    decrypt_fragmented_in_place(bytes, &patches, &tracks)
                } else {
                    // Standalone `#EXT-X-MAP` init segment: apply header patches only.
                    apply_patches_to_window(&patches, 0, bytes);
                    Ok(!patches.is_empty())
                }
            }
        };
    }

    // Media-only `.m4s` segment (`styp`/`sidx`/`moof` without `moov`): reuse cached init track metadata.
    if boxes.iter().any(|b| &b.kind == b"moof") {
        if let Some(tracks) = get_cached_frag_tracks(stream_id) {
            return decrypt_fragmented_in_place(bytes, &[], &tracks);
        }
    }
    Ok(false)
}

pub(crate) async fn decrypt_mp4_async(
    stream_id: u64,
    mut bytes: Vec<u8>,
    keyset: Arc<Mp4CencKeySet>,
) -> Result<(Vec<u8>, bool), String> {
    if bytes.len() <= INLINE_DECRYPT_MAX_BYTES {
        let decrypted = decrypt_mp4_for_stream_in_place(stream_id, &mut bytes, &keyset)?;
        return Ok((bytes, decrypted));
    }
    tokio::task::spawn_blocking(move || {
        let decrypted = decrypt_mp4_for_stream_in_place(stream_id, &mut bytes, &keyset)?;
        Ok::<(Vec<u8>, bool), String>((bytes, decrypted))
    })
    .await
    .map_err(|_| "MP4 CENC decrypt worker cancelled".to_string())?
}

pub(crate) async fn decrypt_window_async(
    index: Arc<Mp4CencIndex>,
    win_start: u64,
    mut bytes: Vec<u8>,
) -> Result<Vec<u8>, String> {
    if index.is_passthrough() || bytes.is_empty() {
        return Ok(bytes);
    }
    if bytes.len() <= INLINE_DECRYPT_MAX_BYTES {
        index.decrypt_window(win_start, &mut bytes);
        return Ok(bytes);
    }
    tokio::task::spawn_blocking(move || {
        index.decrypt_window(win_start, &mut bytes);
        bytes
    })
    .await
    .map_err(|_| "MP4 CENC decrypt worker cancelled".to_string())
}

#[cfg(test)]
impl Mp4CencIndex {
    pub(crate) fn test_fixture(
        scheme: CencScheme,
        key: [u8; 16],
        samples: Vec<(u64, u32, [u8; 16])>,
    ) -> Self {
        let mut enc_samples: Vec<EncryptedSample> = samples
            .into_iter()
            .map(|(offset, len, iv)| EncryptedSample {
                offset,
                len,
                iv,
                sub_start: 0,
                sub_count: 0,
                track_idx: 0,
            })
            .collect();
        enc_samples.sort_unstable_by_key(|s| s.offset);
        Self {
            passthrough: false,
            has_cbc: scheme.is_cbc(),
            tracks: vec![TrackCencMeta {
                key,
                scheme,
                crypt_blocks: 0,
                skip_blocks: 0,
            }],
            patches: Vec::new(),
            samples: enc_samples,
            subsamples: Vec::new(),
        }
    }

    pub(crate) fn test_encrypt_cbc_sample(key: [u8; 16], iv: [u8; 16], data: &mut [u8]) {
        let cipher = Aes128::new_from_slice(&key).expect("16-byte AES key");
        let full_blocks = data.len() / 16;
        let mut prev = iv;
        let mut block = GenericArray::<u8, U16>::default();
        for blk in 0..full_blocks {
            let off = blk * 16;
            for i in 0..16 {
                block[i] = data[off + i] ^ prev[i];
            }
            cipher.encrypt_block(&mut block);
            data[off..off + 16].copy_from_slice(&block);
            prev.copy_from_slice(&block);
        }
    }
}

#[cfg(test)]
mod cenc_stream_tests {
    use super::*;

    fn box_hdr(size: u32, kind: &[u8; 4]) -> Vec<u8> {
        let mut out = Vec::with_capacity(size.max(8) as usize);
        out.extend_from_slice(&size.to_be_bytes());
        out.extend_from_slice(kind);
        if size > 8 {
            out.resize(size as usize, 0);
        }
        out
    }

    #[test]
    fn inspect_top_level_boxes_handles_small_head_probes_and_eof_mdat() {
        let mut mp4 = Vec::new();
        mp4.extend_from_slice(&box_hdr(28, b"ftyp"));
        mp4.extend_from_slice(&box_hdr(36, b"free"));
        mp4.extend_from_slice(&box_hdr(120, b"moov"));
        mp4.extend_from_slice(&box_hdr(1000, b"mdat"));
        let total = Some(mp4.len() as u64);

        // Truncated ftyp, exact ftyp boundary, and exact ftyp+free boundary must ask for more head, not NotMp4.
        assert_eq!(
            inspect_top_level_boxes(&mp4[..16], total),
            TopLevelLayout::NeedMoreHead { next_offset: 28 }
        );
        assert_eq!(
            inspect_top_level_boxes(&mp4[..28], total),
            TopLevelLayout::NeedMoreHead { next_offset: 28 }
        );
        assert_eq!(
            inspect_top_level_boxes(&mp4[..64], total),
            TopLevelLayout::NeedMoreHead { next_offset: 64 }
        );
        // Partial moov returns exact moov bounds; complete moov returns MoovComplete.
        assert_eq!(
            inspect_top_level_boxes(&mp4[..80], total),
            TopLevelLayout::NeedMoovRange {
                start: 64,
                end: Some(184),
            }
        );
        assert_eq!(
            inspect_top_level_boxes(&mp4[..184], total),
            TopLevelLayout::MoovComplete {
                moov_start: 64,
                moov_end: 184,
            }
        );

        // mdat extending to EOF (or leaving a tail > MAX_CENC_MOOV_BYTES) must return NotMp4.
        let mut eof_mdat = box_hdr(28, b"ftyp");
        eof_mdat.extend_from_slice(&0u32.to_be_bytes());
        eof_mdat.extend_from_slice(b"mdat");
        eof_mdat.resize(64, 0);
        assert_eq!(inspect_top_level_boxes(&eof_mdat, Some(1028)), TopLevelLayout::NotMp4);

        let mut huge_tail = box_hdr(28, b"ftyp");
        huge_tail.extend_from_slice(&1000u32.to_be_bytes());
        huge_tail.extend_from_slice(b"mdat");
        huge_tail.resize(64, 0);
        let over_limit_total = Some(28 + 1000 + MAX_CENC_MOOV_BYTES as u64 + 1);
        assert_eq!(inspect_top_level_boxes(&huge_tail, over_limit_total), TopLevelLayout::NotMp4);
    }

    #[test]
    fn cbc_flushable_end_holds_only_split_cbc_sample() {
        let key = [0x11u8; 16];
        let iv = [0x22u8; 16];
        let cbcs = Mp4CencIndex::test_fixture(
            CencScheme::Cbcs,
            key,
            vec![(100, 48, iv), (148, 80, iv), (228, 32, iv)],
        );
        assert_eq!(cbcs.cbc_flushable_end(0, 120), 100);
        assert_eq!(cbcs.cbc_flushable_end(100, 148), 148);
        assert_eq!(cbcs.cbc_flushable_end(100, 200), 148);
        assert_eq!(cbcs.cbc_flushable_end(148, 260), 260);

        let cenc = Mp4CencIndex::test_fixture(CencScheme::Cenc, key, vec![(100, 48, iv)]);
        assert_eq!(cenc.cbc_flushable_end(0, 120), 120);
    }
}
