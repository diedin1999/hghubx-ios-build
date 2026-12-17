//! Sandboxed cryptographic, hashing, KDF, compression, and binary-codec primitives
//! backing `host.crypto` in the QuickJS source-plugin runtime.
//!
//! All input/output sizes and iteration counts are strictly bounded, and error
//! messages never echo keys, plaintexts, passwords, or raw decoded payloads.

use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::{Aes128, Aes192, Aes256, Block as AesBlock};
use base64::engine::general_purpose::{
    STANDARD as B64_STD, STANDARD_NO_PAD as B64_STD_NO_PAD, URL_SAFE as B64_URL_PAD,
    URL_SAFE_NO_PAD as B64_URL,
};
use base64::Engine;
use flate2::read::{DeflateDecoder, MultiGzDecoder, ZlibDecoder};
use flate2::write::{DeflateEncoder, GzEncoder, ZlibEncoder};
use flate2::Compression;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_128_GCM, AES_256_GCM};
use ring::agreement::{self, EphemeralPrivateKey, UnparsedPublicKey, ECDH_P256};
use ring::digest;
use ring::hkdf::{self, HKDF_SHA256, HKDF_SHA384, HKDF_SHA512};
use ring::hmac;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use rquickjs::{Array, Ctx, Object, Type, Value as JsValue};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) const MAX_EPHEMERAL_KEYS: usize = 16;
pub(super) const MAX_CRYPTO_INPUT_BYTES: usize = 4 * 1024 * 1024;
pub(super) const MAX_DECOMPRESS_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_PBKDF2_ITERATIONS: u32 = 250_000;
pub(super) const MAX_PBKDF2_KEY_LEN: usize = 256;
pub(super) const MAX_KDF_INPUT_BYTES: usize = 64 * 1024;
pub(super) const MAX_HKDF_OUTPUT_BYTES: usize = 1024;
pub(super) const MAX_AAD_BYTES: usize = 64 * 1024;

static NEXT_CRYPTO_HANDLE: AtomicU64 = AtomicU64::new(1);

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

pub(super) struct CryptoVault {
    keys: HashMap<u64, EphemeralPrivateKey>,
}

impl CryptoVault {
    pub(super) fn new() -> Self {
        Self {
            keys: HashMap::new(),
        }
    }
}

struct KeyLen(usize);
impl hkdf::KeyType for KeyLen {
    fn len(&self) -> usize {
        self.0
    }
}

pub(super) fn encode_hex(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX_LOWER[(b >> 4) as usize]);
        out.push(HEX_LOWER[(b & 0x0f) as usize]);
    }
    String::from_utf8(out).expect("hex table is ASCII")
}

pub(super) fn decode_hex(raw: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    if !raw.len().is_multiple_of(2) {
        return Err("SRC_RUNTIME: invalid hex encoding".into());
    }
    let byte_len = raw.len() / 2;
    if byte_len > max_bytes {
        return Err(format_size_limit_err(max_bytes));
    }
    let mut out = Vec::with_capacity(byte_len);
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let hi = hex_nibble(bytes[i]).ok_or_else(|| "SRC_RUNTIME: invalid hex encoding".to_string())?;
        let lo =
            hex_nibble(bytes[i + 1]).ok_or_else(|| "SRC_RUNTIME: invalid hex encoding".to_string())?;
        out.push((hi << 4) | lo);
        i += 2;
    }
    Ok(out)
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub(super) fn decode_b64_flexible(raw: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let max_encoded = max_bytes.saturating_mul(4) / 3 + 8;
    if raw.len() > max_encoded {
        return Err(format_size_limit_err(max_bytes));
    }
    let bytes = B64_STD
        .decode(raw.as_bytes())
        .or_else(|_| B64_URL.decode(raw.as_bytes()))
        .or_else(|_| B64_STD_NO_PAD.decode(raw.as_bytes()))
        .or_else(|_| B64_URL_PAD.decode(raw.as_bytes()))
        .map_err(|_| "SRC_RUNTIME: base64 decode failed".to_string())?;
    if bytes.len() > max_bytes {
        return Err(format_size_limit_err(max_bytes));
    }
    Ok(bytes)
}

fn format_size_limit_err(max_bytes: usize) -> String {
    if max_bytes >= 1024 {
        format!("SRC_RUNTIME: input exceeds {} KB limit", max_bytes / 1024)
    } else {
        format!("SRC_RUNTIME: input exceeds {max_bytes} byte limit")
    }
}

fn decode_b64_strict(
    engine: &impl Engine,
    raw: &str,
    max_bytes: usize,
    err_msg: &str,
) -> Result<Vec<u8>, String> {
    let max_encoded = max_bytes.saturating_mul(4) / 3 + 8;
    if raw.len() > max_encoded {
        return Err(format_size_limit_err(max_bytes));
    }
    let bytes = engine
        .decode(raw.as_bytes())
        .map_err(|_| err_msg.to_string())?;
    if bytes.len() > max_bytes {
        return Err(format_size_limit_err(max_bytes));
    }
    Ok(bytes)
}

pub(super) fn encode_b64_pair(bytes: &[u8]) -> (String, String) {
    (B64_STD.encode(bytes), B64_URL.encode(bytes))
}

#[derive(Clone, Copy)]
struct BytesKeys {
    prefix: &'static str,
    b64url: &'static str,
    b64: &'static str,
    hex: &'static str,
    utf8: &'static str,
}

const BYTES_DATA: BytesKeys = BytesKeys { prefix: "data", b64url: "dataB64Url", b64: "dataB64", hex: "dataHex", utf8: "dataUtf8" };
const BYTES_KEY: BytesKeys = BytesKeys { prefix: "key", b64url: "keyB64Url", b64: "keyB64", hex: "keyHex", utf8: "keyUtf8" };
const BYTES_IV: BytesKeys = BytesKeys { prefix: "iv", b64url: "ivB64Url", b64: "ivB64", hex: "ivHex", utf8: "ivUtf8" };
const BYTES_NONCE: BytesKeys = BytesKeys { prefix: "nonce", b64url: "nonceB64Url", b64: "nonceB64", hex: "nonceHex", utf8: "nonceUtf8" };
const BYTES_COUNTER: BytesKeys = BytesKeys { prefix: "counter", b64url: "counterB64Url", b64: "counterB64", hex: "counterHex", utf8: "counterUtf8" };
const BYTES_PLAINTEXT: BytesKeys = BytesKeys { prefix: "plaintext", b64url: "plaintextB64Url", b64: "plaintextB64", hex: "plaintextHex", utf8: "plaintextUtf8" };
const BYTES_CIPHERTEXT: BytesKeys = BytesKeys { prefix: "ciphertext", b64url: "ciphertextB64Url", b64: "ciphertextB64", hex: "ciphertextHex", utf8: "ciphertextUtf8" };
const BYTES_AAD: BytesKeys = BytesKeys { prefix: "aad", b64url: "aadB64Url", b64: "aadB64", hex: "aadHex", utf8: "aadUtf8" };
const BYTES_TAG: BytesKeys = BytesKeys { prefix: "tag", b64url: "tagB64Url", b64: "tagB64", hex: "tagHex", utf8: "tagUtf8" };
const BYTES_PASSWORD: BytesKeys = BytesKeys { prefix: "password", b64url: "passwordB64Url", b64: "passwordB64", hex: "passwordHex", utf8: "passwordUtf8" };
const BYTES_SALT: BytesKeys = BytesKeys { prefix: "salt", b64url: "saltB64Url", b64: "saltB64", hex: "saltHex", utf8: "saltUtf8" };
const BYTES_INFO: BytesKeys = BytesKeys { prefix: "info", b64url: "infoB64Url", b64: "infoB64", hex: "infoHex", utf8: "infoUtf8" };
const BYTES_IKM: BytesKeys = BytesKeys { prefix: "ikm", b64url: "ikmB64Url", b64: "ikmB64", hex: "ikmHex", utf8: "ikmUtf8" };

#[inline]
fn is_js_nullish(val: &JsValue<'_>) -> bool {
    matches!(
        val.type_of(),
        Type::Undefined
            | Type::Null
            | Type::Uninitialized
            | Type::Symbol
            | Type::Function
            | Type::Constructor
    )
}

#[inline]
fn js_val_as_u64(val: &JsValue<'_>) -> Option<u64> {
    match val.type_of() {
        Type::Int => val.as_int().and_then(|n| u64::try_from(n).ok()),
        Type::Float => {
            let f = val.as_float()?;
            if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (u64::MAX as f64) {
                Some(f as u64)
            } else {
                None
            }
        }
        _ => None,
    }
}

struct JsReq<'a, 'js>(&'a Object<'js>);

impl<'a, 'js> JsReq<'a, 'js> {
    fn has_non_null(&self, key: &str) -> rquickjs::Result<bool> {
        let val: JsValue<'js> = self.0.get(key)?;
        Ok(!is_js_nullish(&val))
    }

    fn with_opt_str<R>(
        &self,
        key: &str,
        f: impl FnOnce(Option<&str>) -> Result<R, String>,
    ) -> rquickjs::Result<Result<R, String>> {
        let val: JsValue<'js> = self.0.get(key)?;
        if is_js_nullish(&val) {
            return Ok(f(None));
        }
        if let Some(s) = val.into_string() {
            let cs = s.to_cstring()?;
            return Ok(f(Some(cs.as_str())));
        }
        Ok(Err(format!("SRC_RUNTIME: invalid {key} encoding")))
    }

    fn with_str_or_empty<R>(
        &self,
        key: &str,
        f: impl FnOnce(&str) -> Result<R, String>,
    ) -> rquickjs::Result<Result<R, String>> {
        let val: JsValue<'js> = self.0.get(key)?;
        if let Some(s) = val.into_string() {
            let cs = s.to_cstring()?;
            return Ok(f(cs.as_str()));
        }
        Ok(f(""))
    }

    fn get_str_opt_loose(&self, key: &str) -> rquickjs::Result<Option<String>> {
        let val: JsValue<'js> = self.0.get(key)?;
        Ok(val.as_string().and_then(|s| s.to_string().ok()))
    }

    fn get_u64_opt_loose(&self, key: &str) -> rquickjs::Result<Option<u64>> {
        let val: JsValue<'js> = self.0.get(key)?;
        Ok(js_val_as_u64(&val))
    }

    fn get_val(&self, key: &str) -> rquickjs::Result<JsValue<'js>> {
        self.0.get(key)
    }

    /// Decodes a binary field directly from JS `CString` borrows without intermediate `serde_json::Value`.
    fn decode_bytes_field(
        &self,
        keys: BytesKeys,
        max_bytes: usize,
        required: bool,
    ) -> rquickjs::Result<Result<Vec<u8>, String>> {
        match self.with_opt_str(keys.b64url, |opt| {
            opt.map(|raw| {
                decode_b64_flexible(raw, max_bytes)
                    .map_err(|_| format!("SRC_RUNTIME: invalid {} base64url", keys.prefix))
            })
            .transpose()
        })? {
            Ok(Some(v)) => return Ok(Ok(v)),
            Err(e) => return Ok(Err(e)),
            Ok(None) => {}
        }
        match self.with_opt_str(keys.b64, |opt| {
            opt.map(|raw| {
                decode_b64_flexible(raw, max_bytes)
                    .map_err(|_| format!("SRC_RUNTIME: invalid {} base64", keys.prefix))
            })
            .transpose()
        })? {
            Ok(Some(v)) => return Ok(Ok(v)),
            Err(e) => return Ok(Err(e)),
            Ok(None) => {}
        }
        match self.with_opt_str(keys.hex, |opt| {
            opt.map(|raw| {
                decode_hex(raw, max_bytes)
                    .map_err(|_| format!("SRC_RUNTIME: invalid {} hex", keys.prefix))
            })
            .transpose()
        })? {
            Ok(Some(v)) => return Ok(Ok(v)),
            Err(e) => return Ok(Err(e)),
            Ok(None) => {}
        }
        match self.with_opt_str(keys.utf8, |opt| {
            opt.map(|raw| {
                if raw.len() > max_bytes {
                    Err(format!(
                        "SRC_RUNTIME: {} exceeds {} KB limit",
                        keys.prefix,
                        max_bytes / 1024
                    ))
                } else {
                    Ok(raw.as_bytes().to_vec())
                }
            })
            .transpose()
        })? {
            Ok(Some(v)) => return Ok(Ok(v)),
            Err(e) => return Ok(Err(e)),
            Ok(None) => {}
        }
        if required {
            Ok(Err(format!("SRC_RUNTIME: missing {}", keys.prefix)))
        } else {
            Ok(Ok(Vec::new()))
        }
    }

    fn decode_bytes_field_aliases(
        &self,
        aliases: &[BytesKeys],
        max_bytes: usize,
        required: bool,
    ) -> rquickjs::Result<Result<Vec<u8>, String>> {
        for &keys in aliases {
            if self.has_non_null(keys.b64url)?
                || self.has_non_null(keys.b64)?
                || self.has_non_null(keys.hex)?
                || self.has_non_null(keys.utf8)?
            {
                return self.decode_bytes_field(keys, max_bytes, true);
            }
        }
        if required {
            Ok(Err(format!("SRC_RUNTIME: missing {}", aliases[0].prefix)))
        } else {
            Ok(Ok(Vec::new()))
        }
    }
}

/* ───────────────────────── RFC 1321 MD5 & RFC 2104 HMAC-MD5 ───────────────────────── */

const MD5_S: [u32; 64] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K: [u32; 64] = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

fn md5_digest(input: &[u8]) -> [u8; 16] {
    let mut a0: u32 = 0x6745_2301;
    let mut b0: u32 = 0xefcd_ab89;
    let mut c0: u32 = 0x98ba_dcfe;
    let mut d0: u32 = 0x1032_5476;

    let mut msg = Vec::with_capacity(input.len() + 72);
    msg.extend_from_slice(input);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.extend_from_slice(&bit_len.to_le_bytes());

    let mut m = [0u32; 16];
    let (blocks, _) = msg.as_chunks::<64>();
    for chunk in blocks {
        let (words, _) = chunk.as_chunks::<4>();
        for (i, word) in words.iter().enumerate() {
            m[i] = u32::from_le_bytes(*word);
        }
        let mut a = a0;
        let mut b = b0;
        let mut c = c0;
        let mut d = d0;
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let tmp = d;
            d = c;
            c = b;
            let sum = a
                .wrapping_add(f)
                .wrapping_add(MD5_K[i])
                .wrapping_add(m[g]);
            b = b.wrapping_add(sum.rotate_left(MD5_S[i]));
            a = tmp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

fn hmac_md5(key: &[u8], data: &[u8]) -> [u8; 16] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let h = md5_digest(key);
        k_block[..16].copy_from_slice(&h);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut inner_in = Vec::with_capacity(64 + data.len());
    for &b in &k_block {
        inner_in.push(b ^ 0x36);
    }
    inner_in.extend_from_slice(data);
    let inner = md5_digest(&inner_in);

    let mut outer_in = [0u8; 64 + 16];
    for (dst, &b) in outer_in[..64].iter_mut().zip(k_block.iter()) {
        *dst = b ^ 0x5c;
    }
    outer_in[64..].copy_from_slice(&inner);
    md5_digest(&outer_in)
}

#[derive(Clone, Copy)]
enum HashAlg {
    Md5,
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

fn parse_hash_alg(raw: &str) -> Result<HashAlg, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "md5" => Ok(HashAlg::Md5),
        "sha1" | "sha-1" => Ok(HashAlg::Sha1),
        "sha256" | "sha-256" => Ok(HashAlg::Sha256),
        "sha384" | "sha-384" => Ok(HashAlg::Sha384),
        "sha512" | "sha-512" => Ok(HashAlg::Sha512),
        _ => Err("SRC_RUNTIME: unsupported hash algorithm".into()),
    }
}

fn compute_hash(alg: HashAlg, data: &[u8]) -> Vec<u8> {
    match alg {
        HashAlg::Md5 => md5_digest(data).to_vec(),
        HashAlg::Sha1 => digest::digest(&digest::SHA1_FOR_LEGACY_USE_ONLY, data)
            .as_ref()
            .to_vec(),
        HashAlg::Sha256 => digest::digest(&digest::SHA256, data).as_ref().to_vec(),
        HashAlg::Sha384 => digest::digest(&digest::SHA384, data).as_ref().to_vec(),
        HashAlg::Sha512 => digest::digest(&digest::SHA512, data).as_ref().to_vec(),
    }
}

fn compute_hmac(alg: HashAlg, key: &[u8], data: &[u8]) -> Vec<u8> {
    match alg {
        HashAlg::Md5 => hmac_md5(key, data).to_vec(),
        HashAlg::Sha1 => {
            let k = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, key);
            hmac::sign(&k, data).as_ref().to_vec()
        }
        HashAlg::Sha256 => {
            let k = hmac::Key::new(hmac::HMAC_SHA256, key);
            hmac::sign(&k, data).as_ref().to_vec()
        }
        HashAlg::Sha384 => {
            let k = hmac::Key::new(hmac::HMAC_SHA384, key);
            hmac::sign(&k, data).as_ref().to_vec()
        }
        HashAlg::Sha512 => {
            let k = hmac::Key::new(hmac::HMAC_SHA512, key);
            hmac::sign(&k, data).as_ref().to_vec()
        }
    }
}

/* ───────────────────────── AES-128 / 192 / 256 Modes ───────────────────────── */

enum AesCipher {
    K128(Aes128),
    K192(Aes192),
    K256(Aes256),
}

impl AesCipher {
    fn from_key(key: &[u8], expected_bits: Option<u64>) -> Result<Self, String> {
        if let Some(bits) = expected_bits {
            if !matches!(bits, 128 | 192 | 256) {
                return Err("SRC_RUNTIME: AES bits must be 128, 192, or 256".into());
            }
            if key.len() * 8 != bits as usize {
                return Err("SRC_RUNTIME: AES key length does not match bits".into());
            }
        }
        match key.len() {
            16 => Aes128::new_from_slice(key)
                .map(Self::K128)
                .map_err(|_| "SRC_RUNTIME: invalid AES key length".into()),
            24 => Aes192::new_from_slice(key)
                .map(Self::K192)
                .map_err(|_| "SRC_RUNTIME: invalid AES key length".into()),
            32 => Aes256::new_from_slice(key)
                .map(Self::K256)
                .map_err(|_| "SRC_RUNTIME: invalid AES key length".into()),
            _ => Err("SRC_RUNTIME: AES key must be 16, 24, or 32 bytes".into()),
        }
    }

    #[inline]
    fn encrypt_block(&self, block: &mut [u8; 16]) {
        match self {
            Self::K128(c) => c.encrypt_block(block.into()),
            Self::K192(c) => c.encrypt_block(block.into()),
            Self::K256(c) => c.encrypt_block(block.into()),
        }
    }

    #[inline]
    fn encrypt_blocks(&self, blocks: &mut [AesBlock]) {
        match self {
            Self::K128(c) => c.encrypt_blocks(blocks),
            Self::K192(c) => c.encrypt_blocks(blocks),
            Self::K256(c) => c.encrypt_blocks(blocks),
        }
    }

    #[inline]
    fn decrypt_blocks(&self, blocks: &mut [AesBlock]) {
        match self {
            Self::K128(c) => c.decrypt_blocks(blocks),
            Self::K192(c) => c.decrypt_blocks(blocks),
            Self::K256(c) => c.decrypt_blocks(blocks),
        }
    }
}

const AES_BATCH: usize = 16;

#[inline]
fn xor_block(a: [u8; 16], b: [u8; 16]) -> [u8; 16] {
    (u128::from_ne_bytes(a) ^ u128::from_ne_bytes(b)).to_ne_bytes()
}

fn parse_expected_bits(req: &JsReq<'_, '_>) -> rquickjs::Result<Result<Option<u64>, String>> {
    let val = req.get_val("bits")?;
    if is_js_nullish(&val) {
        return Ok(Ok(None));
    }
    Ok(js_val_as_u64(&val)
        .filter(|&b| matches!(b, 128 | 192 | 256))
        .map(Some)
        .ok_or_else(|| "SRC_RUNTIME: AES bits must be 128, 192, or 256".into()))
}

fn parse_use_pkcs7_padding(req: &JsReq<'_, '_>) -> rquickjs::Result<Result<bool, String>> {
    let no_pad_val = req.get_val("noPadding")?;
    let no_pad_opt = if is_js_nullish(&no_pad_val) {
        None
    } else if let Some(b) = no_pad_val.as_bool() {
        Some(b)
    } else {
        return Ok(Err("SRC_RUNTIME: noPadding must be a boolean".into()));
    };
    let padding_val = req.get_val("padding")?;
    let padding_opt = if is_js_nullish(&padding_val) {
        None
    } else if let Some(s) = padding_val.into_string() {
        let cs = s.to_cstring()?;
        match cs.as_str().trim().to_ascii_lowercase().as_str() {
            "pkcs7" | "pkcs5" => Some(true),
            "none" | "nopadding" => Some(false),
            _ => return Ok(Err("SRC_RUNTIME: padding only supports pkcs7 or none".into())),
        }
    } else {
        return Ok(Err("SRC_RUNTIME: padding only supports pkcs7 or none".into()));
    };
    Ok(match (no_pad_opt, padding_opt) {
        (Some(no_pad), Some(use_pkcs7)) if no_pad == use_pkcs7 => {
            Err("SRC_RUNTIME: conflicting noPadding and padding options".into())
        }
        (Some(no_pad), _) => Ok(!no_pad),
        (None, Some(use_pkcs7)) => Ok(use_pkcs7),
        (None, None) => Ok(true),
    })
}

fn pkcs7_pad(buf: &mut Vec<u8>) {
    let pad = 16 - (buf.len() % 16);
    buf.resize(buf.len() + pad, pad as u8);
}

fn pkcs7_unpad(buf: &mut Vec<u8>) -> Result<(), String> {
    if buf.is_empty() || !buf.len().is_multiple_of(16) {
        return Err("SRC_RUNTIME: AES decryption failed".into());
    }
    let pad = *buf.last().unwrap_or(&0) as usize;
    if pad == 0 || pad > 16 || buf.len() < pad {
        return Err("SRC_RUNTIME: AES decryption failed".into());
    }
    let start = buf.len() - pad;
    let mut diff = 0u8;
    for &b in &buf[start..] {
        diff |= b ^ (pad as u8);
    }
    if diff != 0 {
        return Err("SRC_RUNTIME: AES decryption failed".into());
    }
    buf.truncate(start);
    Ok(())
}

fn aes_cbc_encrypt_bytes(
    cipher: &AesCipher,
    iv: [u8; 16],
    mut data: Vec<u8>,
    use_pkcs7: bool,
) -> Result<Vec<u8>, String> {
    if use_pkcs7 {
        pkcs7_pad(&mut data);
    } else if !data.len().is_multiple_of(16) {
        return Err("SRC_RUNTIME: AES-CBC noPadding input must be a multiple of 16 bytes".into());
    }
    let mut prev = iv;
    let (blocks, _) = data.as_chunks_mut::<16>();
    for chunk in blocks {
        *chunk = xor_block(*chunk, prev);
        cipher.encrypt_block(chunk);
        prev = *chunk;
    }
    Ok(data)
}

fn aes_cbc_decrypt_bytes(
    cipher: &AesCipher,
    iv: [u8; 16],
    mut data: Vec<u8>,
    use_pkcs7: bool,
) -> Result<Vec<u8>, String> {
    if !data.len().is_multiple_of(16) || (use_pkcs7 && data.is_empty()) {
        return Err("SRC_RUNTIME: AES-CBC ciphertext length must be a multiple of 16 bytes".into());
    }
    let mut prev = iv;
    let (blocks, _) = data.as_chunks_mut::<16>();
    let mut ct_buf = [[0u8; 16]; AES_BATCH];
    let mut dec_buf = [AesBlock::default(); AES_BATCH];
    for batch in blocks.chunks_mut(AES_BATCH) {
        let n = batch.len();
        for i in 0..n {
            ct_buf[i] = batch[i];
            dec_buf[i].copy_from_slice(&batch[i]);
        }
        cipher.decrypt_blocks(&mut dec_buf[..n]);
        for i in 0..n {
            let mut plain_blk = [0u8; 16];
            plain_blk.copy_from_slice(&dec_buf[i]);
            let mask = if i == 0 { prev } else { ct_buf[i - 1] };
            batch[i] = xor_block(plain_blk, mask);
        }
        prev = ct_buf[n - 1];
    }
    if use_pkcs7 {
        pkcs7_unpad(&mut data)?;
    }
    Ok(data)
}

fn aes_ecb_encrypt_bytes(
    cipher: &AesCipher,
    mut data: Vec<u8>,
    use_pkcs7: bool,
) -> Result<Vec<u8>, String> {
    if use_pkcs7 {
        pkcs7_pad(&mut data);
    } else if !data.len().is_multiple_of(16) {
        return Err("SRC_RUNTIME: AES-ECB noPadding input must be a multiple of 16 bytes".into());
    }
    let (blocks, _) = data.as_chunks_mut::<16>();
    let mut buf = [AesBlock::default(); AES_BATCH];
    for batch in blocks.chunks_mut(AES_BATCH) {
        let n = batch.len();
        for i in 0..n {
            buf[i].copy_from_slice(&batch[i]);
        }
        cipher.encrypt_blocks(&mut buf[..n]);
        for i in 0..n {
            batch[i].copy_from_slice(&buf[i]);
        }
    }
    Ok(data)
}

fn aes_ecb_decrypt_bytes(
    cipher: &AesCipher,
    mut data: Vec<u8>,
    use_pkcs7: bool,
) -> Result<Vec<u8>, String> {
    if !data.len().is_multiple_of(16) || (use_pkcs7 && data.is_empty()) {
        return Err("SRC_RUNTIME: AES-ECB ciphertext length must be a multiple of 16 bytes".into());
    }
    let (blocks, _) = data.as_chunks_mut::<16>();
    let mut buf = [AesBlock::default(); AES_BATCH];
    for batch in blocks.chunks_mut(AES_BATCH) {
        let n = batch.len();
        for i in 0..n {
            buf[i].copy_from_slice(&batch[i]);
        }
        cipher.decrypt_blocks(&mut buf[..n]);
        for i in 0..n {
            batch[i].copy_from_slice(&buf[i]);
        }
    }
    if use_pkcs7 {
        pkcs7_unpad(&mut data)?;
    }
    Ok(data)
}

#[inline]
fn increment_ctr_be(counter: &mut [u8; 16], counter_bits: u32) {
    let val = u128::from_be_bytes(*counter);
    let next = if counter_bits >= 128 {
        val.wrapping_add(1)
    } else {
        let mask = (1u128 << counter_bits) - 1;
        (val & !mask) | (val.wrapping_add(1) & mask)
    };
    *counter = next.to_be_bytes();
}

fn aes_ctr_xor_bytes(
    cipher: &AesCipher,
    mut counter: [u8; 16],
    counter_bits: u32,
    mut data: Vec<u8>,
) -> Vec<u8> {
    let mut ks_buf = [AesBlock::default(); AES_BATCH];
    for batch in data.chunks_mut(AES_BATCH * 16) {
        let n = batch.len().div_ceil(16);
        for ks in ks_buf.iter_mut().take(n) {
            ks.copy_from_slice(&counter);
            increment_ctr_be(&mut counter, counter_bits);
        }
        cipher.encrypt_blocks(&mut ks_buf[..n]);
        let (full_blocks, rem) = batch.as_chunks_mut::<16>();
        for (blk, ks) in full_blocks.iter_mut().zip(ks_buf.iter()) {
            let mut ks_arr = [0u8; 16];
            ks_arr.copy_from_slice(ks);
            *blk = xor_block(*blk, ks_arr);
        }
        if !rem.is_empty() {
            for (b, &k) in rem.iter_mut().zip(ks_buf[full_blocks.len()].iter()) {
                *b ^= k;
            }
        }
    }
    data
}

/* ───────────────────────── NIST SP 800-38D AES-192-GCM ───────────────────────── */

/// Precomputed 4-bit reduction table for GF(2^128) (polynomial x^128 + x^7 + x^2 + x + 1).
const GHASH_REDUCE_4BIT: [u16; 16] = {
    let mut table = [0u16; 16];
    let r: u16 = 0xe100;
    let mut i = 0;
    while i < 16 {
        let mut v = 0u16;
        if (i & 8) != 0 {
            v ^= r;
        }
        if (i & 4) != 0 {
            v ^= r >> 1;
        }
        if (i & 2) != 0 {
            v ^= r >> 2;
        }
        if (i & 1) != 0 {
            v ^= r >> 3;
        }
        table[i] = v;
        i += 1;
    }
    table
};

#[inline]
fn ghash_mul_x(v: u128) -> u128 {
    let lsb = v & 1;
    let red = 0u128.wrapping_sub(lsb) & (0xe1u128 << 120);
    (v >> 1) ^ red
}

fn ghash_build_table(h: u128) -> [u128; 16] {
    let mut m = [0u128; 16];
    m[8] = h;
    m[4] = ghash_mul_x(m[8]);
    m[2] = ghash_mul_x(m[4]);
    m[1] = ghash_mul_x(m[2]);
    for i in 1..16 {
        m[i] = m[i & 8] ^ m[i & 4] ^ m[i & 2] ^ m[i & 1];
    }
    m
}

/// 4-bit table GF(2^128) multiplication per NIST SP 800-38D (32 nibbles/block vs 128 bit steps).
#[inline]
fn ghash_mul_table(x: u128, m: &[u128; 16]) -> u128 {
    let mut z = m[(x & 0x0f) as usize];
    let mut shift = 4u32;
    while shift < 128 {
        let rem = (z & 0x0f) as usize;
        z = (z >> 4)
            ^ ((GHASH_REDUCE_4BIT[rem] as u128) << 112)
            ^ m[((x >> shift) & 0x0f) as usize];
        shift += 4;
    }
    z
}

fn ghash_update(mut y: u128, m: &[u128; 16], data: &[u8]) -> u128 {
    let (blocks, rem) = data.as_chunks::<16>();
    for block in blocks {
        y = ghash_mul_table(y ^ u128::from_be_bytes(*block), m);
    }
    if !rem.is_empty() {
        let mut block = [0u8; 16];
        block[..rem.len()].copy_from_slice(rem);
        y = ghash_mul_table(y ^ u128::from_be_bytes(block), m);
    }
    y
}

fn ghash_compute(h: u128, aad: &[u8], ciphertext: &[u8]) -> [u8; 16] {
    let table = ghash_build_table(h);
    let mut y = ghash_update(0, &table, aad);
    y = ghash_update(y, &table, ciphertext);
    let mut len_block = [0u8; 16];
    len_block[0..8].copy_from_slice(&((aad.len() as u64).wrapping_mul(8)).to_be_bytes());
    len_block[8..16].copy_from_slice(&((ciphertext.len() as u64).wrapping_mul(8)).to_be_bytes());
    y = ghash_mul_table(y ^ u128::from_be_bytes(len_block), &table);
    y.to_be_bytes()
}

fn aes192_gcm_gctr(cipher: &Aes192, j0: [u8; 16], data: &mut [u8]) {
    let mut counter = j0;
    let mut ctr_u32 = u32::from_be_bytes([counter[12], counter[13], counter[14], counter[15]]);
    let mut ks_buf = [AesBlock::default(); AES_BATCH];
    for batch in data.chunks_mut(AES_BATCH * 16) {
        let n = batch.len().div_ceil(16);
        for ks in ks_buf.iter_mut().take(n) {
            ctr_u32 = ctr_u32.wrapping_add(1);
            counter[12..16].copy_from_slice(&ctr_u32.to_be_bytes());
            ks.copy_from_slice(&counter);
        }
        cipher.encrypt_blocks(&mut ks_buf[..n]);
        let (full_blocks, rem) = batch.as_chunks_mut::<16>();
        for (blk, ks) in full_blocks.iter_mut().zip(ks_buf.iter()) {
            let mut ks_arr = [0u8; 16];
            ks_arr.copy_from_slice(ks);
            *blk = xor_block(*blk, ks_arr);
        }
        if !rem.is_empty() {
            for (b, &k) in rem.iter_mut().zip(ks_buf[full_blocks.len()].iter()) {
                *b ^= k;
            }
        }
    }
}

fn aes192_gcm_encrypt(
    key: &[u8],
    nonce: [u8; 12],
    aad: &[u8],
    mut plaintext: Vec<u8>,
) -> Result<Vec<u8>, String> {
    let cipher = Aes192::new_from_slice(key)
        .map_err(|_| "SRC_RUNTIME: invalid AES-192 key length".to_string())?;
    let mut h_block = [0u8; 16];
    cipher.encrypt_block((&mut h_block).into());
    let h = u128::from_be_bytes(h_block);

    let mut j0 = [0u8; 16];
    j0[0..12].copy_from_slice(&nonce);
    j0[15] = 1;

    aes192_gcm_gctr(&cipher, j0, &mut plaintext);

    let s = ghash_compute(h, aad, &plaintext);
    let mut e_j0 = j0;
    cipher.encrypt_block((&mut e_j0).into());
    let mut tag = [0u8; 16];
    for i in 0..16 {
        tag[i] = s[i] ^ e_j0[i];
    }
    plaintext.extend_from_slice(&tag);
    Ok(plaintext)
}

fn aes192_gcm_decrypt(
    key: &[u8],
    nonce: [u8; 12],
    aad: &[u8],
    mut ciphertext_and_tag: Vec<u8>,
) -> Result<Vec<u8>, String> {
    if ciphertext_and_tag.len() < 16 {
        return Err("SRC_RUNTIME: AES-GCM decryption failed".into());
    }
    let cipher = Aes192::new_from_slice(key)
        .map_err(|_| "SRC_RUNTIME: invalid AES-192 key length".to_string())?;
    let mut h_block = [0u8; 16];
    cipher.encrypt_block((&mut h_block).into());
    let h = u128::from_be_bytes(h_block);

    let mut j0 = [0u8; 16];
    j0[0..12].copy_from_slice(&nonce);
    j0[15] = 1;

    let ct_len = ciphertext_and_tag.len() - 16;
    let s = ghash_compute(h, aad, &ciphertext_and_tag[..ct_len]);
    let mut e_j0 = j0;
    cipher.encrypt_block((&mut e_j0).into());
    let mut expected_tag = [0u8; 16];
    for i in 0..16 {
        expected_tag[i] = s[i] ^ e_j0[i];
    }
    let mut diff = 0u8;
    for (&a, &b) in expected_tag.iter().zip(ciphertext_and_tag[ct_len..].iter()) {
        diff |= a ^ b;
    }
    if diff != 0 {
        return Err("SRC_RUNTIME: AES-GCM decryption failed".to_string());
    }

    ciphertext_and_tag.truncate(ct_len);
    aes192_gcm_gctr(&cipher, j0, &mut ciphertext_and_tag);
    Ok(ciphertext_and_tag)
}

fn aes_gcm_encrypt_any(
    key: &[u8],
    expected_bits: Option<u64>,
    nonce: [u8; 12],
    aad: &[u8],
    mut plaintext: Vec<u8>,
) -> Result<Vec<u8>, String> {
    if let Some(bits) = expected_bits {
        if !matches!(bits, 128 | 192 | 256) {
            return Err("SRC_RUNTIME: AES bits must be 128, 192, or 256".into());
        }
        if key.len() * 8 != bits as usize {
            return Err("SRC_RUNTIME: AES key length does not match bits".into());
        }
    }
    match key.len() {
        16 => {
            let unbound = UnboundKey::new(&AES_128_GCM, key)
                .map_err(|_| "SRC_RUNTIME: invalid AES-128 key length")?;
            LessSafeKey::new(unbound)
                .seal_in_place_append_tag(
                    Nonce::assume_unique_for_key(nonce),
                    Aad::from(aad),
                    &mut plaintext,
                )
                .map_err(|_| "SRC_RUNTIME: AES-GCM encryption failed")?;
            Ok(plaintext)
        }
        24 => aes192_gcm_encrypt(key, nonce, aad, plaintext),
        32 => {
            let unbound = UnboundKey::new(&AES_256_GCM, key)
                .map_err(|_| "SRC_RUNTIME: invalid AES-256 key length")?;
            LessSafeKey::new(unbound)
                .seal_in_place_append_tag(
                    Nonce::assume_unique_for_key(nonce),
                    Aad::from(aad),
                    &mut plaintext,
                )
                .map_err(|_| "SRC_RUNTIME: AES-GCM encryption failed")?;
            Ok(plaintext)
        }
        _ => Err("SRC_RUNTIME: AES-GCM key must be 16, 24, or 32 bytes".into()),
    }
}

fn aes_gcm_decrypt_any(
    key: &[u8],
    expected_bits: Option<u64>,
    nonce: [u8; 12],
    aad: &[u8],
    mut ciphertext_and_tag: Vec<u8>,
) -> Result<Vec<u8>, String> {
    if let Some(bits) = expected_bits {
        if !matches!(bits, 128 | 192 | 256) {
            return Err("SRC_RUNTIME: AES bits must be 128, 192, or 256".into());
        }
        if key.len() * 8 != bits as usize {
            return Err("SRC_RUNTIME: AES key length does not match bits".into());
        }
    }
    match key.len() {
        16 => {
            let unbound = UnboundKey::new(&AES_128_GCM, key)
                .map_err(|_| "SRC_RUNTIME: invalid AES-128 key length")?;
            let plain_len = LessSafeKey::new(unbound)
                .open_in_place(
                    Nonce::assume_unique_for_key(nonce),
                    Aad::from(aad),
                    &mut ciphertext_and_tag,
                )
                .map_err(|_| "SRC_RUNTIME: AES-GCM decryption failed")?
                .len();
            ciphertext_and_tag.truncate(plain_len);
            Ok(ciphertext_and_tag)
        }
        24 => aes192_gcm_decrypt(key, nonce, aad, ciphertext_and_tag),
        32 => {
            let unbound = UnboundKey::new(&AES_256_GCM, key)
                .map_err(|_| "SRC_RUNTIME: invalid AES-256 key length")?;
            let plain_len = LessSafeKey::new(unbound)
                .open_in_place(
                    Nonce::assume_unique_for_key(nonce),
                    Aad::from(aad),
                    &mut ciphertext_and_tag,
                )
                .map_err(|_| "SRC_RUNTIME: AES-GCM decryption failed")?
                .len();
            ciphertext_and_tag.truncate(plain_len);
            Ok(ciphertext_and_tag)
        }
        _ => Err("SRC_RUNTIME: AES-GCM key must be 16, 24, or 32 bytes".into()),
    }
}

/* ───────────────────────── Bounded Compression ───────────────────────── */

#[derive(Clone, Copy)]
enum CompressKind {
    Gzip,
    Zlib,
    DeflateRaw,
}

fn read_bounded<R: Read>(mut reader: R, limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let n = reader
            .read(&mut chunk)
            .map_err(|_| "SRC_RUNTIME: decompression failed".to_string())?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > limit {
            return Err(format!(
                "SRC_RUNTIME: decompressed size exceeds {} KB limit",
                limit / 1024
            ));
        }
        out.extend_from_slice(&chunk[..n]);
    }
    Ok(out)
}

fn run_compress(kind: CompressKind, data: &[u8], level: u32) -> Result<Vec<u8>, String> {
    let comp = Compression::new(level.min(9));
    match kind {
        CompressKind::Gzip => {
            let mut enc = GzEncoder::new(Vec::new(), comp);
            enc.write_all(data)
                .map_err(|_| "SRC_RUNTIME: gzip compression failed")?;
            enc.finish()
                .map_err(|_| "SRC_RUNTIME: gzip compression failed".into())
        }
        CompressKind::Zlib => {
            let mut enc = ZlibEncoder::new(Vec::new(), comp);
            enc.write_all(data)
                .map_err(|_| "SRC_RUNTIME: zlib compression failed")?;
            enc.finish()
                .map_err(|_| "SRC_RUNTIME: zlib compression failed".into())
        }
        CompressKind::DeflateRaw => {
            let mut enc = DeflateEncoder::new(Vec::new(), comp);
            enc.write_all(data)
                .map_err(|_| "SRC_RUNTIME: deflate compression failed")?;
            enc.finish()
                .map_err(|_| "SRC_RUNTIME: deflate compression failed".into())
        }
    }
}

fn run_decompress(kind: CompressKind, data: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    match kind {
        CompressKind::Gzip => read_bounded(MultiGzDecoder::new(data), limit),
        CompressKind::Zlib => read_bounded(ZlibDecoder::new(data), limit),
        CompressKind::DeflateRaw => read_bounded(DeflateDecoder::new(data), limit),
    }
}

fn parse_compress_level(req: &JsReq<'_, '_>) -> rquickjs::Result<Result<u32, String>> {
    let val = req.get_val("level")?;
    if is_js_nullish(&val) {
        return Ok(Ok(6));
    }
    Ok(js_val_as_u64(&val)
        .filter(|&v| v <= 9)
        .map(|v| v as u32)
        .ok_or_else(|| "SRC_RUNTIME: compression level must be 0..=9".into()))
}

fn parse_decompress_limit(req: &JsReq<'_, '_>) -> rquickjs::Result<Result<usize, String>> {
    let val = req.get_val("maxBytes")?;
    if is_js_nullish(&val) {
        return Ok(Ok(MAX_DECOMPRESS_BYTES));
    }
    Ok(match js_val_as_u64(&val) {
        Some(0) => Err("SRC_RUNTIME: maxBytes must be >= 1".into()),
        Some(raw) => Ok(raw.min(MAX_DECOMPRESS_BYTES as u64) as usize),
        None => Err("SRC_RUNTIME: maxBytes must be a positive integer".into()),
    })
}

fn parse_counter_bits(req: &JsReq<'_, '_>) -> rquickjs::Result<Result<u32, String>> {
    let val = req.get_val("counterBits")?;
    if is_js_nullish(&val) {
        return Ok(Ok(128));
    }
    Ok(js_val_as_u64(&val)
        .filter(|&v| (32..=128).contains(&v))
        .map(|v| v as u32)
        .ok_or_else(|| "SRC_RUNTIME: AES-CTR counterBits must be 32..=128".into()))
}

fn js_obj_hex<'js>(ctx: &Ctx<'js>, hex: String) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("hex", hex)?;
    Ok(obj.into_value())
}

fn js_obj_text<'js>(ctx: &Ctx<'js>, text: &str) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("text", text)?;
    Ok(obj.into_value())
}

fn js_obj_b64_pair<'js>(ctx: &Ctx<'js>, bytes: &[u8]) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("b64", B64_STD.encode(bytes))?;
    obj.set("b64url", B64_URL.encode(bytes))?;
    Ok(obj.into_value())
}

fn js_obj_b64_hex<'js>(ctx: &Ctx<'js>, bytes: &[u8]) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("b64", B64_STD.encode(bytes))?;
    obj.set("hex", encode_hex(bytes))?;
    Ok(obj.into_value())
}

fn js_obj_all_encodings<'js>(ctx: &Ctx<'js>, bytes: &[u8]) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("b64", B64_STD.encode(bytes))?;
    obj.set("b64url", B64_URL.encode(bytes))?;
    obj.set("hex", encode_hex(bytes))?;
    Ok(obj.into_value())
}

fn encrypt_result_js<'js>(ctx: &Ctx<'js>, ciphertext: &[u8]) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("ciphertextB64", B64_STD.encode(ciphertext))?;
    obj.set("ciphertextB64Url", B64_URL.encode(ciphertext))?;
    obj.set("ciphertextHex", encode_hex(ciphertext))?;
    Ok(obj.into_value())
}

fn decrypt_result_js<'js>(ctx: &Ctx<'js>, plaintext: &[u8]) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("plaintextB64", B64_STD.encode(plaintext))?;
    obj.set("plaintextHex", encode_hex(plaintext))?;
    obj.set("plaintextUtf8", String::from_utf8_lossy(plaintext).as_ref())?;
    Ok(obj.into_value())
}

/* ───────────────────────── Direct JS Unified Dispatcher ───────────────────────── */

macro_rules! try_op {
    ($expr:expr) => {
        match $expr? {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        }
    };
}

/// Direct `rquickjs::Value` dispatcher eliminating `serde_json::Value` round-trips and large
/// string copies. Never invokes `with_vault` across JS property reads or writes.
pub(super) fn run_crypto_op_js<'js, F>(
    ctx: &Ctx<'js>,
    req_val: &JsValue<'js>,
    with_vault: F,
) -> rquickjs::Result<Result<JsValue<'js>, String>>
where
    F: FnOnce(
        Box<dyn FnOnce(&mut CryptoVault) -> Result<Vec<String>, String>>,
    ) -> Result<Vec<String>, String>,
{
    let Some(req_obj) = (req_val.type_of() == Type::Object)
        .then(|| req_val.as_object())
        .flatten()
    else {
        return Ok(Err("SRC_RUNTIME: crypto missing op".to_string()));
    };
    let req = JsReq(req_obj);
    let Some(op) = req.get_str_opt_loose("op")? else {
        return Ok(Err("SRC_RUNTIME: crypto missing op".to_string()));
    };
    let rng = SystemRandom::new();
    match op.as_str() {
        "sha256Hex" => {
            let hex = try_op!(req.with_str_or_empty("text", |text| {
                if text.len() > MAX_CRYPTO_INPUT_BYTES {
                    return Err("SRC_RUNTIME: hash input exceeds limit".into());
                }
                Ok(encode_hex(&compute_hash(HashAlg::Sha256, text.as_bytes())))
            }));
            Ok(Ok(js_obj_hex(ctx, hex)?))
        }
        "md5Hex" => {
            let hex = try_op!(req.with_str_or_empty("text", |text| {
                if text.len() > MAX_CRYPTO_INPUT_BYTES {
                    return Err("SRC_RUNTIME: hash input exceeds limit".into());
                }
                Ok(encode_hex(&md5_digest(text.as_bytes())))
            }));
            Ok(Ok(js_obj_hex(ctx, hex)?))
        }
        "sha1Hex" => {
            let hex = try_op!(req.with_str_or_empty("text", |text| {
                if text.len() > MAX_CRYPTO_INPUT_BYTES {
                    return Err("SRC_RUNTIME: hash input exceeds limit".into());
                }
                Ok(encode_hex(&compute_hash(HashAlg::Sha1, text.as_bytes())))
            }));
            Ok(Ok(js_obj_hex(ctx, hex)?))
        }
        "sha384Hex" => {
            let hex = try_op!(req.with_str_or_empty("text", |text| {
                if text.len() > MAX_CRYPTO_INPUT_BYTES {
                    return Err("SRC_RUNTIME: hash input exceeds limit".into());
                }
                Ok(encode_hex(&compute_hash(HashAlg::Sha384, text.as_bytes())))
            }));
            Ok(Ok(js_obj_hex(ctx, hex)?))
        }
        "sha512Hex" => {
            let hex = try_op!(req.with_str_or_empty("text", |text| {
                if text.len() > MAX_CRYPTO_INPUT_BYTES {
                    return Err("SRC_RUNTIME: hash input exceeds limit".into());
                }
                Ok(encode_hex(&compute_hash(HashAlg::Sha512, text.as_bytes())))
            }));
            Ok(Ok(js_obj_hex(ctx, hex)?))
        }
        "hash" | "hashHex" => {
            let Some(alg_str) = req.get_str_opt_loose("alg")? else {
                return Ok(Err("SRC_RUNTIME: missing hash alg".to_string()));
            };
            let alg = match parse_hash_alg(&alg_str) {
                Ok(a) => a,
                Err(e) => return Ok(Err(e)),
            };
            let out_opt = try_op!(req.with_opt_str("text", |opt| {
                opt.map(|text| {
                    if text.len() > MAX_CRYPTO_INPUT_BYTES {
                        Err("SRC_RUNTIME: hash input exceeds limit".into())
                    } else {
                        Ok(compute_hash(alg, text.as_bytes()))
                    }
                })
                .transpose()
            }));
            let out = match out_opt {
                Some(h) => h,
                None => {
                    let data = try_op!(req.decode_bytes_field(BYTES_DATA, MAX_CRYPTO_INPUT_BYTES, false));
                    compute_hash(alg, &data)
                }
            };
            if op == "hashHex" {
                Ok(Ok(js_obj_hex(ctx, encode_hex(&out))?))
            } else {
                let obj = Object::new(ctx.clone())?;
                obj.set("hex", encode_hex(&out))?;
                obj.set("b64", B64_STD.encode(&out))?;
                obj.set("b64url", B64_URL.encode(&out))?;
                Ok(Ok(obj.into_value()))
            }
        }
        "randomBytes" => {
            let len = req.get_u64_opt_loose("len")?.unwrap_or(16).clamp(1, 256) as usize;
            let mut buf = vec![0u8; len];
            if rng.fill(&mut buf).is_err() {
                return Ok(Err("SRC_RUNTIME: failed to generate random bytes".into()));
            }
            Ok(Ok(js_obj_all_encodings(ctx, &buf)?))
        }
        "base64Encode" => {
            let pair = try_op!(req.with_str_or_empty("text", |text| {
                if text.len() > MAX_CRYPTO_INPUT_BYTES {
                    return Err("SRC_RUNTIME: base64 input exceeds limit".into());
                }
                Ok(encode_b64_pair(text.as_bytes()))
            }));
            let obj = Object::new(ctx.clone())?;
            obj.set("b64", pair.0)?;
            obj.set("b64url", pair.1)?;
            Ok(Ok(obj.into_value()))
        }
        "base64Decode" => {
            let bytes = try_op!(req.with_str_or_empty("b64", |raw| {
                decode_b64_flexible(raw, MAX_CRYPTO_INPUT_BYTES)
            }));
            Ok(Ok(js_obj_text(ctx, &String::from_utf8_lossy(&bytes))?))
        }
        "base64ToHex" => {
            let bytes = try_op!(req.with_str_or_empty("b64", |raw| {
                decode_b64_flexible(raw, MAX_CRYPTO_INPUT_BYTES)
            }));
            Ok(Ok(js_obj_hex(ctx, encode_hex(&bytes))?))
        }
        "hexToBase64" => {
            let bytes = try_op!(req.with_str_or_empty("hex", |raw| {
                decode_hex(raw, MAX_CRYPTO_INPUT_BYTES)
            }));
            Ok(Ok(js_obj_b64_pair(ctx, &bytes)?))
        }
        "utf8ToHex" => {
            let hex = try_op!(req.with_str_or_empty("text", |text| {
                if text.len() > MAX_CRYPTO_INPUT_BYTES {
                    return Err("SRC_RUNTIME: input exceeds limit".into());
                }
                Ok(encode_hex(text.as_bytes()))
            }));
            Ok(Ok(js_obj_hex(ctx, hex)?))
        }
        "hexToUtf8" => {
            let bytes = try_op!(req.with_str_or_empty("hex", |raw| {
                decode_hex(raw, MAX_CRYPTO_INPUT_BYTES)
            }));
            Ok(Ok(js_obj_text(ctx, &String::from_utf8_lossy(&bytes))?))
        }
        "ecdhP256Create" => {
            let res = with_vault(Box::new(move |vault| {
                if vault.keys.len() >= MAX_EPHEMERAL_KEYS {
                    return Err("SRC_RUNTIME: ephemeral key limit exceeded".into());
                }
                let priv_key = EphemeralPrivateKey::generate(&ECDH_P256, &rng)
                    .map_err(|_| "SRC_RUNTIME: failed to generate ECDH P-256 key")?;
                let pub_key = priv_key
                    .compute_public_key()
                    .map_err(|_| "SRC_RUNTIME: failed to export ECDH public key")?;
                let handle = NEXT_CRYPTO_HANDLE.fetch_add(1, Ordering::Relaxed);
                vault.keys.insert(handle, priv_key);
                Ok(vec![
                    handle.to_string(),
                    B64_URL.encode(pub_key.as_ref()),
                    B64_STD.encode(pub_key.as_ref()),
                ])
            }));
            let parts = match res {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            let handle: u64 = parts[0].parse().unwrap_or(0);
            let obj = Object::new(ctx.clone())?;
            obj.set("handle", handle)?;
            obj.set("publicKeyB64Url", parts[1].as_str())?;
            obj.set("publicKeyB64", parts[2].as_str())?;
            Ok(Ok(obj.into_value()))
        }
        "ecdhP256Derive" => {
            let Some(handle) = req.get_u64_opt_loose("handle")? else {
                return Ok(Err("SRC_RUNTIME: missing handle".to_string()));
            };
            let Some(peer_raw) = req.get_str_opt_loose("peerPubB64Url")? else {
                return Ok(Err("SRC_RUNTIME: missing peerPubB64Url".to_string()));
            };
            let Some(salt_raw) = req.get_str_opt_loose("saltB64Url")? else {
                return Ok(Err("SRC_RUNTIME: missing saltB64Url".to_string()));
            };
            let infos_val = req.get_val("infos")?;
            let Some(infos_arr) = infos_val.as_array() else {
                return Ok(Err("SRC_RUNTIME: missing infos array".to_string()));
            };
            if infos_arr.len() > 1024 {
                return Ok(Err("SRC_RUNTIME: crypto arguments too large".to_string()));
            }
            let mut infos = Vec::with_capacity(infos_arr.len().min(8));
            for i in 0..infos_arr.len() {
                let item: JsValue<'js> = infos_arr.get(i)?;
                if let Some(s) = item.as_string().and_then(|s| s.to_string().ok()) {
                    infos.push(s);
                }
            }
            if infos.is_empty() || infos.len() > 8 {
                return Ok(Err("SRC_RUNTIME: invalid infos length (expected 1..=8)".into()));
            }
            let peer_bytes = match decode_b64_flexible(&peer_raw, 256) {
                Ok(b) => b,
                Err(_) => return Ok(Err("SRC_RUNTIME: invalid peer public key encoding".into())),
            };
            let salt_bytes = match decode_b64_flexible(&salt_raw, MAX_KDF_INPUT_BYTES) {
                Ok(b) => b,
                Err(_) => return Ok(Err("SRC_RUNTIME: invalid salt encoding".into())),
            };
            let derived = match with_vault(Box::new(move |vault| {
                let priv_key = vault
                    .keys
                    .remove(&handle)
                    .ok_or_else(|| "SRC_RUNTIME: invalid or consumed ECDH handle".to_string())?;
                let peer = UnparsedPublicKey::new(&ECDH_P256, &peer_bytes);
                agreement::agree_ephemeral(priv_key, &peer, |shared| {
                    let prk = hkdf::Salt::new(HKDF_SHA256, &salt_bytes).extract(shared);
                    let mut out = Vec::with_capacity(infos.len());
                    for info in &infos {
                        let slices = [info.as_bytes()];
                        let okm = prk
                            .expand(&slices, KeyLen(32))
                            .map_err(|_| "SRC_RUNTIME: HKDF expand failed")?;
                        let mut raw = [0u8; 32];
                        okm.fill(&mut raw)
                            .map_err(|_| "SRC_RUNTIME: HKDF key read failed")?;
                        out.push(B64_STD.encode(raw));
                    }
                    Ok::<Vec<String>, String>(out)
                })
                .map_err(|_| "SRC_RUNTIME: ECDH agreement failed")?
            })) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            let arr = Array::new(ctx.clone())?;
            for (idx, item) in derived.into_iter().enumerate() {
                arr.set(idx, item)?;
            }
            let obj = Object::new(ctx.clone())?;
            obj.set("keysB64", arr)?;
            Ok(Ok(obj.into_value()))
        }
        "aes256GcmEncrypt" => {
            let key_bytes = try_op!(req.with_str_or_empty("keyB64", |raw| {
                decode_b64_strict(&B64_STD, raw, 64, "SRC_RUNTIME: invalid AES key encoding")
            }));
            let nonce_bytes = try_op!(req.with_str_or_empty("nonceB64", |raw| {
                decode_b64_strict(&B64_STD, raw, 32, "SRC_RUNTIME: invalid nonce encoding")
            }));
            let nonce_arr: [u8; 12] = match nonce_bytes.try_into() {
                Ok(a) => a,
                Err(_) => return Ok(Err("SRC_RUNTIME: AES-GCM nonce must be 12 bytes".into())),
            };
            let buf = try_op!(req.decode_bytes_field(BYTES_PLAINTEXT, MAX_CRYPTO_INPUT_BYTES, false));
            let aad = try_op!(req.decode_bytes_field(BYTES_AAD, MAX_AAD_BYTES, false));
            let ct = match aes_gcm_encrypt_any(&key_bytes, Some(256), nonce_arr, &aad, buf) {
                Ok(v) => v,
                Err(e) => {
                    return Ok(Err(if e.contains("key length") {
                        "SRC_RUNTIME: invalid AES-256 key length".to_string()
                    } else {
                        "SRC_RUNTIME: AES-256-GCM encryption failed".to_string()
                    }));
                }
            };
            let obj = Object::new(ctx.clone())?;
            obj.set("ciphertextB64", B64_STD.encode(&ct))?;
            obj.set("ciphertextB64Url", B64_URL.encode(&ct))?;
            Ok(Ok(obj.into_value()))
        }
        "aes256GcmDecrypt" => {
            let key_bytes = try_op!(req.with_str_or_empty("keyB64", |raw| {
                decode_b64_strict(&B64_STD, raw, 64, "SRC_RUNTIME: invalid AES key encoding")
            }));
            let nonce_bytes = try_op!(req.with_str_or_empty("nonceB64", |raw| {
                decode_b64_strict(&B64_STD, raw, 32, "SRC_RUNTIME: invalid nonce encoding")
            }));
            let nonce_arr: [u8; 12] = match nonce_bytes.try_into() {
                Ok(a) => a,
                Err(_) => return Ok(Err("SRC_RUNTIME: AES-GCM nonce must be 12 bytes".into())),
            };
            let ct_url_val = req.get_val("ciphertextB64Url")?;
            let mut buf = if let Some(s) = ct_url_val.into_string() {
                let cs = s.to_cstring()?;
                match decode_b64_strict(
                    &B64_URL,
                    cs.as_str(),
                    MAX_CRYPTO_INPUT_BYTES + 16,
                    "SRC_RUNTIME: invalid ciphertext base64url",
                ) {
                    Ok(v) => v,
                    Err(e) => return Ok(Err(e)),
                }
            } else {
                try_op!(req.with_str_or_empty("ciphertextB64", |raw| {
                    decode_b64_strict(
                        &B64_STD,
                        raw,
                        MAX_CRYPTO_INPUT_BYTES + 16,
                        "SRC_RUNTIME: invalid ciphertext base64",
                    )
                }))
            };
            if req.has_non_null("tagB64")?
                || req.has_non_null("tagB64Url")?
                || req.has_non_null("tagHex")?
            {
                let tag = try_op!(req.decode_bytes_field(BYTES_TAG, 16, true));
                if tag.len() != 16 {
                    return Ok(Err("SRC_RUNTIME: AES-GCM tag must be 16 bytes".into()));
                }
                buf.extend_from_slice(&tag);
            }
            let aad = try_op!(req.decode_bytes_field(BYTES_AAD, MAX_AAD_BYTES, false));
            let plain = match aes_gcm_decrypt_any(&key_bytes, Some(256), nonce_arr, &aad, buf) {
                Ok(v) => v,
                Err(e) => {
                    return Ok(Err(if e.contains("key length") {
                        "SRC_RUNTIME: invalid AES-256 key length".to_string()
                    } else {
                        "SRC_RUNTIME: AES-256-GCM decryption failed".to_string()
                    }));
                }
            };
            let obj = Object::new(ctx.clone())?;
            obj.set("plaintextB64", B64_STD.encode(&plain))?;
            obj.set("plaintextUtf8", String::from_utf8_lossy(&plain).as_ref())?;
            Ok(Ok(obj.into_value()))
        }
        "aesGcmEncrypt" => {
            let expected_bits = try_op!(parse_expected_bits(&req));
            let key = try_op!(req.decode_bytes_field(BYTES_KEY, 32, true));
            let nonce_vec = try_op!(req.decode_bytes_field_aliases(&[BYTES_NONCE, BYTES_IV], 12, true));
            let nonce: [u8; 12] = match nonce_vec.try_into() {
                Ok(a) => a,
                Err(_) => return Ok(Err("SRC_RUNTIME: AES-GCM nonce must be 12 bytes".into())),
            };
            let plain = try_op!(req.decode_bytes_field(BYTES_PLAINTEXT, MAX_CRYPTO_INPUT_BYTES, false));
            let aad = try_op!(req.decode_bytes_field(BYTES_AAD, MAX_AAD_BYTES, false));
            let ct = match aes_gcm_encrypt_any(&key, expected_bits, nonce, &aad, plain) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            Ok(Ok(encrypt_result_js(ctx, &ct)?))
        }
        "aesGcmDecrypt" => {
            let expected_bits = try_op!(parse_expected_bits(&req));
            let key = try_op!(req.decode_bytes_field(BYTES_KEY, 32, true));
            let nonce_vec = try_op!(req.decode_bytes_field_aliases(&[BYTES_NONCE, BYTES_IV], 12, true));
            let nonce: [u8; 12] = match nonce_vec.try_into() {
                Ok(a) => a,
                Err(_) => return Ok(Err("SRC_RUNTIME: AES-GCM nonce must be 12 bytes".into())),
            };
            let mut ct = try_op!(req.decode_bytes_field(BYTES_CIPHERTEXT, MAX_CRYPTO_INPUT_BYTES + 16, true));
            if req.has_non_null("tagB64")?
                || req.has_non_null("tagB64Url")?
                || req.has_non_null("tagHex")?
            {
                let tag = try_op!(req.decode_bytes_field(BYTES_TAG, 16, true));
                if tag.len() != 16 {
                    return Ok(Err("SRC_RUNTIME: AES-GCM tag must be 16 bytes".into()));
                }
                ct.extend_from_slice(&tag);
            }
            let aad = try_op!(req.decode_bytes_field(BYTES_AAD, MAX_AAD_BYTES, false));
            let plain = match aes_gcm_decrypt_any(&key, expected_bits, nonce, &aad, ct) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            Ok(Ok(decrypt_result_js(ctx, &plain)?))
        }
        "aesCbcEncrypt" => {
            let expected_bits = try_op!(parse_expected_bits(&req));
            let key = try_op!(req.decode_bytes_field(BYTES_KEY, 32, true));
            let cipher = match AesCipher::from_key(&key, expected_bits) {
                Ok(c) => c,
                Err(e) => return Ok(Err(e)),
            };
            let iv_vec = try_op!(req.decode_bytes_field(BYTES_IV, 16, true));
            let iv: [u8; 16] = match iv_vec.try_into() {
                Ok(a) => a,
                Err(_) => return Ok(Err("SRC_RUNTIME: AES-CBC iv must be 16 bytes".into())),
            };
            let use_pkcs7 = try_op!(parse_use_pkcs7_padding(&req));
            let plain = try_op!(req.decode_bytes_field(BYTES_PLAINTEXT, MAX_CRYPTO_INPUT_BYTES, false));
            let ct = match aes_cbc_encrypt_bytes(&cipher, iv, plain, use_pkcs7) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            Ok(Ok(encrypt_result_js(ctx, &ct)?))
        }
        "aesCbcDecrypt" => {
            let expected_bits = try_op!(parse_expected_bits(&req));
            let key = try_op!(req.decode_bytes_field(BYTES_KEY, 32, true));
            let cipher = match AesCipher::from_key(&key, expected_bits) {
                Ok(c) => c,
                Err(e) => return Ok(Err(e)),
            };
            let iv_vec = try_op!(req.decode_bytes_field(BYTES_IV, 16, true));
            let iv: [u8; 16] = match iv_vec.try_into() {
                Ok(a) => a,
                Err(_) => return Ok(Err("SRC_RUNTIME: AES-CBC iv must be 16 bytes".into())),
            };
            let use_pkcs7 = try_op!(parse_use_pkcs7_padding(&req));
            let ct = try_op!(req.decode_bytes_field(BYTES_CIPHERTEXT, MAX_CRYPTO_INPUT_BYTES + 16, true));
            let plain = match aes_cbc_decrypt_bytes(&cipher, iv, ct, use_pkcs7) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            Ok(Ok(decrypt_result_js(ctx, &plain)?))
        }
        "aesEcbEncrypt" => {
            let expected_bits = try_op!(parse_expected_bits(&req));
            let key = try_op!(req.decode_bytes_field(BYTES_KEY, 32, true));
            let cipher = match AesCipher::from_key(&key, expected_bits) {
                Ok(c) => c,
                Err(e) => return Ok(Err(e)),
            };
            let use_pkcs7 = try_op!(parse_use_pkcs7_padding(&req));
            let plain = try_op!(req.decode_bytes_field(BYTES_PLAINTEXT, MAX_CRYPTO_INPUT_BYTES, false));
            let ct = match aes_ecb_encrypt_bytes(&cipher, plain, use_pkcs7) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            Ok(Ok(encrypt_result_js(ctx, &ct)?))
        }
        "aesEcbDecrypt" => {
            let expected_bits = try_op!(parse_expected_bits(&req));
            let key = try_op!(req.decode_bytes_field(BYTES_KEY, 32, true));
            let cipher = match AesCipher::from_key(&key, expected_bits) {
                Ok(c) => c,
                Err(e) => return Ok(Err(e)),
            };
            let use_pkcs7 = try_op!(parse_use_pkcs7_padding(&req));
            let ct = try_op!(req.decode_bytes_field(BYTES_CIPHERTEXT, MAX_CRYPTO_INPUT_BYTES + 16, true));
            let plain = match aes_ecb_decrypt_bytes(&cipher, ct, use_pkcs7) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            Ok(Ok(decrypt_result_js(ctx, &plain)?))
        }
        "aesCtrEncrypt" => {
            let expected_bits = try_op!(parse_expected_bits(&req));
            let key = try_op!(req.decode_bytes_field(BYTES_KEY, 32, true));
            let cipher = match AesCipher::from_key(&key, expected_bits) {
                Ok(c) => c,
                Err(e) => return Ok(Err(e)),
            };
            let iv_vec = try_op!(req.decode_bytes_field_aliases(&[BYTES_IV, BYTES_COUNTER, BYTES_NONCE], 16, true));
            let iv: [u8; 16] = match iv_vec.try_into() {
                Ok(a) => a,
                Err(_) => return Ok(Err("SRC_RUNTIME: AES-CTR iv must be 16 bytes".into())),
            };
            let counter_bits = try_op!(parse_counter_bits(&req));
            let plain = try_op!(req.decode_bytes_field(BYTES_PLAINTEXT, MAX_CRYPTO_INPUT_BYTES, false));
            let ct = aes_ctr_xor_bytes(&cipher, iv, counter_bits, plain);
            Ok(Ok(encrypt_result_js(ctx, &ct)?))
        }
        "aesCtrDecrypt" => {
            let expected_bits = try_op!(parse_expected_bits(&req));
            let key = try_op!(req.decode_bytes_field(BYTES_KEY, 32, true));
            let cipher = match AesCipher::from_key(&key, expected_bits) {
                Ok(c) => c,
                Err(e) => return Ok(Err(e)),
            };
            let iv_vec = try_op!(req.decode_bytes_field_aliases(&[BYTES_IV, BYTES_COUNTER, BYTES_NONCE], 16, true));
            let iv: [u8; 16] = match iv_vec.try_into() {
                Ok(a) => a,
                Err(_) => return Ok(Err("SRC_RUNTIME: AES-CTR iv must be 16 bytes".into())),
            };
            let counter_bits = try_op!(parse_counter_bits(&req));
            let ct = try_op!(req.decode_bytes_field(BYTES_CIPHERTEXT, MAX_CRYPTO_INPUT_BYTES, false));
            let plain = aes_ctr_xor_bytes(&cipher, iv, counter_bits, ct);
            Ok(Ok(decrypt_result_js(ctx, &plain)?))
        }
        "hmacSha256" => {
            let key_bytes = try_op!(req.decode_bytes_field(BYTES_KEY, MAX_KDF_INPUT_BYTES, false));
            let data = try_op!(req.decode_bytes_field(BYTES_DATA, MAX_CRYPTO_INPUT_BYTES, false));
            let tag = compute_hmac(HashAlg::Sha256, &key_bytes, &data);
            Ok(Ok(js_obj_b64_hex(ctx, &tag)?))
        }
        "hmacMd5" => {
            let key_bytes = try_op!(req.decode_bytes_field(BYTES_KEY, MAX_KDF_INPUT_BYTES, false));
            let data = try_op!(req.decode_bytes_field(BYTES_DATA, MAX_CRYPTO_INPUT_BYTES, false));
            let tag = compute_hmac(HashAlg::Md5, &key_bytes, &data);
            Ok(Ok(js_obj_b64_hex(ctx, &tag)?))
        }
        "hmacSha1" => {
            let key_bytes = try_op!(req.decode_bytes_field(BYTES_KEY, MAX_KDF_INPUT_BYTES, false));
            let data = try_op!(req.decode_bytes_field(BYTES_DATA, MAX_CRYPTO_INPUT_BYTES, false));
            let tag = compute_hmac(HashAlg::Sha1, &key_bytes, &data);
            Ok(Ok(js_obj_b64_hex(ctx, &tag)?))
        }
        "hmacSha512" => {
            let key_bytes = try_op!(req.decode_bytes_field(BYTES_KEY, MAX_KDF_INPUT_BYTES, false));
            let data = try_op!(req.decode_bytes_field(BYTES_DATA, MAX_CRYPTO_INPUT_BYTES, false));
            let tag = compute_hmac(HashAlg::Sha512, &key_bytes, &data);
            Ok(Ok(js_obj_b64_hex(ctx, &tag)?))
        }
        "hmac" => {
            let Some(alg_str) = req.get_str_opt_loose("alg")? else {
                return Ok(Err("SRC_RUNTIME: missing hmac alg".to_string()));
            };
            let alg = match parse_hash_alg(&alg_str) {
                Ok(a) => a,
                Err(e) => return Ok(Err(e)),
            };
            let key_bytes = try_op!(req.decode_bytes_field(BYTES_KEY, MAX_KDF_INPUT_BYTES, false));
            let data = try_op!(req.decode_bytes_field(BYTES_DATA, MAX_CRYPTO_INPUT_BYTES, false));
            let tag = compute_hmac(alg, &key_bytes, &data);
            Ok(Ok(js_obj_all_encodings(ctx, &tag)?))
        }
        "pbkdf2" => {
            let alg_str = req.get_str_opt_loose("alg")?.unwrap_or_else(|| "sha256".to_string());
            let alg = match alg_str.trim().to_ascii_lowercase().as_str() {
                "sha1" | "sha-1" => pbkdf2::PBKDF2_HMAC_SHA1,
                "sha256" | "sha-256" => pbkdf2::PBKDF2_HMAC_SHA256,
                "sha384" | "sha-384" => pbkdf2::PBKDF2_HMAC_SHA384,
                "sha512" | "sha-512" => pbkdf2::PBKDF2_HMAC_SHA512,
                _ => return Ok(Err("SRC_RUNTIME: unsupported pbkdf2 algorithm".into())),
            };
            let iters_val = req.get_val("iterations")?;
            let iters_raw = if is_js_nullish(&iters_val) {
                return Ok(Err("SRC_RUNTIME: missing pbkdf2 iterations".to_string()));
            } else if let Some(v) = js_val_as_u64(&iters_val) {
                v
            } else {
                return Ok(Err(format!(
                    "SRC_RUNTIME: pbkdf2 iterations out of range (1..={MAX_PBKDF2_ITERATIONS})"
                )));
            };
            if iters_raw == 0 || iters_raw > u64::from(MAX_PBKDF2_ITERATIONS) {
                return Ok(Err(format!(
                    "SRC_RUNTIME: pbkdf2 iterations out of range (1..={MAX_PBKDF2_ITERATIONS})"
                )));
            }
            let Some(iterations) = NonZeroU32::new(iters_raw as u32) else {
                return Ok(Err("SRC_RUNTIME: invalid pbkdf2 iterations".to_string()));
            };
            let kl_val = {
                let v = req.get_val("keyLen")?;
                if is_js_nullish(&v) { req.get_val("len")? } else { v }
            };
            let key_len = if is_js_nullish(&kl_val) {
                32usize
            } else if let Some(v) = js_val_as_u64(&kl_val) {
                if v == 0 || v > MAX_PBKDF2_KEY_LEN as u64 {
                    return Ok(Err(format!(
                        "SRC_RUNTIME: pbkdf2 keyLen out of range (1..={MAX_PBKDF2_KEY_LEN})"
                    )));
                }
                v as usize
            } else {
                return Ok(Err("SRC_RUNTIME: invalid pbkdf2 keyLen".into()));
            };
            let password = try_op!(req.decode_bytes_field(BYTES_PASSWORD, MAX_KDF_INPUT_BYTES, false));
            let salt = try_op!(req.decode_bytes_field(BYTES_SALT, MAX_KDF_INPUT_BYTES, false));
            let mut out = vec![0u8; key_len];
            pbkdf2::derive(alg, iterations, &salt, &password, &mut out);
            Ok(Ok(js_obj_all_encodings(ctx, &out)?))
        }
        "hkdf" => {
            let alg_str = req.get_str_opt_loose("alg")?.unwrap_or_else(|| "sha256".to_string());
            let alg = match alg_str.trim().to_ascii_lowercase().as_str() {
                "sha256" | "sha-256" => HKDF_SHA256,
                "sha384" | "sha-384" => HKDF_SHA384,
                "sha512" | "sha-512" => HKDF_SHA512,
                _ => return Ok(Err("SRC_RUNTIME: unsupported hkdf algorithm".into())),
            };
            let len_val = {
                let v = req.get_val("len")?;
                if is_js_nullish(&v) { req.get_val("keyLen")? } else { v }
            };
            let out_len = if is_js_nullish(&len_val) {
                32usize
            } else if let Some(v) = js_val_as_u64(&len_val) {
                if v == 0 || v > MAX_HKDF_OUTPUT_BYTES as u64 {
                    return Ok(Err(format!(
                        "SRC_RUNTIME: hkdf len out of range (1..={MAX_HKDF_OUTPUT_BYTES})"
                    )));
                }
                v as usize
            } else {
                return Ok(Err("SRC_RUNTIME: invalid hkdf len".into()));
            };
            let ikm = try_op!(req.decode_bytes_field_aliases(&[BYTES_IKM, BYTES_KEY], MAX_KDF_INPUT_BYTES, true));
            let salt = try_op!(req.decode_bytes_field(BYTES_SALT, MAX_KDF_INPUT_BYTES, false));
            let info = try_op!(req.decode_bytes_field(BYTES_INFO, MAX_KDF_INPUT_BYTES, false));
            let prk = hkdf::Salt::new(alg, &salt).extract(&ikm);
            let slices = [info.as_slice()];
            let okm = match prk.expand(&slices, KeyLen(out_len)) {
                Ok(v) => v,
                Err(_) => return Ok(Err("SRC_RUNTIME: HKDF expand failed".into())),
            };
            let mut out = vec![0u8; out_len];
            if okm.fill(&mut out).is_err() {
                return Ok(Err("SRC_RUNTIME: HKDF key read failed".into()));
            }
            Ok(Ok(js_obj_all_encodings(ctx, &out)?))
        }
        "gzipCompress" | "zlibDeflate" | "deflateRaw" => {
            let kind = match op.as_str() {
                "gzipCompress" => CompressKind::Gzip,
                "zlibDeflate" => CompressKind::Zlib,
                _ => CompressKind::DeflateRaw,
            };
            let level = try_op!(parse_compress_level(&req));
            let compressed_opt = try_op!(req.with_opt_str("text", |opt| {
                opt.map(|text| {
                    if text.len() > MAX_CRYPTO_INPUT_BYTES {
                        Err("SRC_RUNTIME: compression input exceeds limit".into())
                    } else {
                        run_compress(kind, text.as_bytes(), level)
                    }
                })
                .transpose()
            }));
            let compressed = match compressed_opt {
                Some(c) => c,
                None => {
                    let data = try_op!(req.decode_bytes_field(BYTES_DATA, MAX_CRYPTO_INPUT_BYTES, false));
                    match run_compress(kind, &data, level) {
                        Ok(v) => v,
                        Err(e) => return Ok(Err(e)),
                    }
                }
            };
            Ok(Ok(js_obj_all_encodings(ctx, &compressed)?))
        }
        "gzipDecompress" | "zlibInflate" | "inflateRaw" => {
            let kind = match op.as_str() {
                "gzipDecompress" => CompressKind::Gzip,
                "zlibInflate" => CompressKind::Zlib,
                _ => CompressKind::DeflateRaw,
            };
            let limit = try_op!(parse_decompress_limit(&req));
            let data_opt = try_op!(req.with_opt_str("b64", |opt| {
                opt.map(|b64| decode_b64_flexible(b64, MAX_CRYPTO_INPUT_BYTES))
                    .transpose()
            }));
            let data = match data_opt {
                Some(d) => d,
                None => try_op!(req.decode_bytes_field(BYTES_DATA, MAX_CRYPTO_INPUT_BYTES, true)),
            };
            let plain = match run_decompress(kind, &data, limit) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            let obj = Object::new(ctx.clone())?;
            obj.set("b64", B64_STD.encode(&plain))?;
            obj.set("text", String::from_utf8_lossy(&plain).as_ref())?;
            Ok(Ok(obj.into_value()))
        }
        other => Ok(Err(format!("SRC_RUNTIME: unsupported crypto op: {other}"))),
    }
}
