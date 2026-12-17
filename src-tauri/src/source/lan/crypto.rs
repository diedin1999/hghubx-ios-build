//! Cryptographic primitives for LAN Interconnect v2 built solely on `ring 0.17`.
//!
//! Security boundary:
//! - ECDH P-256 ephemeral key agreement + HKDF-SHA256 key derivation (`sas`, `session_key`, `pair_key`).
//! - Directional AES-256-GCM framing with monotonic sequence counters and sliding-window replay rejection.
//! - Mutual HMAC-SHA256 authentication for paired peers and QR/code pairing proofs.
//! - Custom `Debug` implementations guarantee private keys, session keys, SAS, and pair keys never appear in logs.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use base64::Engine;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::agreement::{self, EphemeralPrivateKey, UnparsedPublicKey, ECDH_P256};
#[allow(deprecated)]
use ring::constant_time::verify_slices_are_equal;
use ring::hkdf::{self, HKDF_SHA256};
use ring::hmac::{self, HMAC_SHA256};
use ring::rand::{SecureRandom, SystemRandom};
use std::collections::HashMap;
use std::fmt;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const FRAME_HEADER_LEN: usize = 9; // 8-byte BE sequence + 1-byte flags
const FLAG_GZIP: u8 = 0x01;
const GZIP_THRESHOLD_BYTES: usize = 4096;
pub(crate) const MAX_DECOMPRESSED_BYTES: usize = 20 * 1024 * 1024;
const REPLAY_TTL: Duration = Duration::from_secs(120);
const MAX_REPLAY_ENTRIES: usize = 1024;

struct FixedLen(usize);

impl hkdf::KeyType for FixedLen {
    fn len(&self) -> usize {
        self.0
    }
}

pub(crate) fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut out = [0u8; N];
    SystemRandom::new()
        .fill(&mut out)
        .map_err(|_| crate::i18n_err::key("error.lanCryptoRandomFailed"))?;
    Ok(out)
}

pub(crate) fn random_b64url(num_bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; num_bytes];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| crate::i18n_err::key("error.lanCryptoRandomFailed"))?;
    Ok(B64_URL.encode(&buf))
}

pub(crate) fn generate_4digit_code() -> Result<String, String> {
    let bytes = random_bytes::<4>()?;
    let val = u32::from_le_bytes(bytes) % 10_000;
    Ok(format!("{val:04}"))
}

#[allow(deprecated)]
pub(crate) fn constant_time_str_eq(a: &str, b: &str) -> bool {
    !a.is_empty() && verify_slices_are_equal(a.as_bytes(), b.as_bytes()).is_ok()
}

pub(crate) struct EphemeralKeypair {
    priv_key: EphemeralPrivateKey,
    pub_bytes: Vec<u8>,
}

impl fmt::Debug for EphemeralKeypair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EphemeralKeypair")
            .field("priv_key", &"[redacted]")
            .field("pub_len", &self.pub_bytes.len())
            .finish()
    }
}

impl EphemeralKeypair {
    pub(crate) fn generate() -> Result<Self, String> {
        let rng = SystemRandom::new();
        let priv_key = EphemeralPrivateKey::generate(&ECDH_P256, &rng)
            .map_err(|_| crate::i18n_err::key("error.lanCryptoKeypairFailed"))?;
        let pub_key = priv_key
            .compute_public_key()
            .map_err(|_| crate::i18n_err::key("error.lanCryptoKeypairFailed"))?;
        Ok(Self {
            priv_key,
            pub_bytes: pub_key.as_ref().to_vec(),
        })
    }

    pub(crate) fn pub_b64(&self) -> String {
        B64_URL.encode(&self.pub_bytes)
    }

    pub(crate) fn agree(self, peer_pub_b64: &str) -> Result<Vec<u8>, String> {
        let peer_bytes = B64_URL
            .decode(peer_pub_b64.trim())
            .map_err(|_| crate::i18n_err::key("error.lanCryptoPeerKeyInvalid"))?;
        if peer_bytes.len() != 65 || peer_bytes[0] != 0x04 {
            return Err(crate::i18n_err::key("error.lanCryptoPeerKeyInvalid"));
        }
        let peer_pub = UnparsedPublicKey::new(&ECDH_P256, peer_bytes);
        agreement::agree_ephemeral(self.priv_key, &peer_pub, |shared| shared.to_vec())
            .map_err(|_| crate::i18n_err::key("error.lanCryptoHandshakeFailed"))
    }
}

pub(crate) struct DerivedHandshake {
    pub(crate) sas: String,
    pub(crate) session_key: [u8; 32],
    pub(crate) pair_key: String,
}

impl fmt::Debug for DerivedHandshake {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DerivedHandshake")
            .field("sas", &"[redacted]")
            .field("session_key", &"[redacted]")
            .field("pair_key", &"[redacted]")
            .finish()
    }
}

fn hkdf_expand<const N: usize>(shared: &[u8], salt: &[u8], info: &[u8]) -> Result<[u8; N], String> {
    let prk = hkdf::Salt::new(HKDF_SHA256, salt).extract(shared);
    let info_slices = [info];
    let okm = prk
        .expand(&info_slices, FixedLen(N))
        .map_err(|_| crate::i18n_err::key("error.lanCryptoHandshakeFailed"))?;
    let mut out = [0u8; N];
    okm.fill(&mut out)
        .map_err(|_| crate::i18n_err::key("error.lanCryptoHandshakeFailed"))?;
    Ok(out)
}

pub(crate) fn derive_handshake_keys(
    shared: &[u8],
    nonce_a: &str,
    nonce_b: &str,
) -> Result<DerivedHandshake, String> {
    let mut salt = Vec::with_capacity(nonce_a.len() + nonce_b.len() + 1);
    salt.extend_from_slice(nonce_a.as_bytes());
    salt.push(b'|');
    salt.extend_from_slice(nonce_b.as_bytes());

    let sas_raw = hkdf_expand::<4>(shared, &salt, b"hghubx-sas-v2")?;
    let sas_num = u32::from_be_bytes(sas_raw) % 10_000;
    let sas = format!("{sas_num:04}");

    let session_key = hkdf_expand::<32>(shared, &salt, b"hghubx-sess-v2")?;
    let pair_key_raw = hkdf_expand::<32>(shared, &salt, b"hghubx-pair-v2")?;
    let pair_key = B64_URL.encode(pair_key_raw);

    Ok(DerivedHandshake {
        sas,
        session_key,
        pair_key,
    })
}

fn hmac_b64(key_bytes: &[u8], parts: &[&[u8]]) -> String {
    let key = hmac::Key::new(HMAC_SHA256, key_bytes);
    let mut ctx = hmac::Context::with_key(&key);
    for (idx, part) in parts.iter().enumerate() {
        if idx > 0 {
            ctx.update(b"|");
        }
        ctx.update(part);
    }
    B64_URL.encode(ctx.sign().as_ref())
}

pub(crate) fn compute_pair_proof_a(
    pair_key: &str,
    req_id: &str,
    ts: u64,
    nonce_a: &str,
    ecdh_pub_a: &str,
) -> String {
    let ts_s = ts.to_string();
    hmac_b64(
        pair_key.as_bytes(),
        &[
            b"hghubx-auth-v2",
            b"A",
            req_id.as_bytes(),
            ts_s.as_bytes(),
            nonce_a.as_bytes(),
            ecdh_pub_a.as_bytes(),
        ],
    )
}

pub(crate) fn compute_pair_proof_b(
    pair_key: &str,
    req_id: &str,
    ts: u64,
    nonce_a: &str,
    nonce_b: &str,
    ecdh_pub_a: &str,
    ecdh_pub_b: &str,
) -> String {
    let ts_s = ts.to_string();
    hmac_b64(
        pair_key.as_bytes(),
        &[
            b"hghubx-auth-v2",
            b"B",
            req_id.as_bytes(),
            ts_s.as_bytes(),
            nonce_a.as_bytes(),
            nonce_b.as_bytes(),
            ecdh_pub_a.as_bytes(),
            ecdh_pub_b.as_bytes(),
        ],
    )
}

pub(crate) fn compute_pairing_proof(secret: &str, ecdh_pub_a: &str, nonce_a: &str) -> String {
    hmac_b64(
        secret.as_bytes(),
        &[
            b"hghubx-pair-proof-v2",
            ecdh_pub_a.as_bytes(),
            nonce_a.as_bytes(),
        ],
    )
}

pub(crate) fn compute_accept_proof(
    session_key: &[u8; 32],
    req_id: &str,
    session_id: &str,
    pair_id: Option<&str>,
) -> String {
    hmac_b64(
        session_key,
        &[
            b"hghubx-accept-v2",
            req_id.as_bytes(),
            session_id.as_bytes(),
            pair_id.unwrap_or("").as_bytes(),
        ],
    )
}

struct ReplayWindow {
    highest: u64,
    bitmap: u64,
}

impl ReplayWindow {
    fn new() -> Self {
        Self {
            highest: 0,
            bitmap: 0,
        }
    }

    fn check_and_record(&mut self, seq: u64) -> bool {
        if seq == 0 {
            return false;
        }
        if seq > self.highest {
            let shift = seq - self.highest;
            if shift >= 64 {
                self.bitmap = 1;
            } else {
                self.bitmap = (self.bitmap << shift) | 1;
            }
            self.highest = seq;
            true
        } else {
            let diff = self.highest - seq;
            if diff >= 64 {
                return false;
            }
            let mask = 1u64 << diff;
            if (self.bitmap & mask) != 0 {
                return false;
            }
            self.bitmap |= mask;
            true
        }
    }
}

pub(crate) struct SessionCipher {
    key: LessSafeKey,
    dir_send: u8,
    dir_recv: u8,
    send_seq: AtomicU64,
    recv_window: Mutex<ReplayWindow>,
}

impl fmt::Debug for SessionCipher {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionCipher")
            .field("key", &"[redacted]")
            .field("dir_send", &self.dir_send)
            .field("dir_recv", &self.dir_recv)
            .finish()
    }
}

impl SessionCipher {
    pub(crate) fn new_initiator(session_key: &[u8; 32]) -> Result<Self, String> {
        Self::new(session_key, 0x01, 0x02)
    }

    pub(crate) fn new_responder(session_key: &[u8; 32]) -> Result<Self, String> {
        Self::new(session_key, 0x02, 0x01)
    }

    fn new(session_key: &[u8; 32], dir_send: u8, dir_recv: u8) -> Result<Self, String> {
        let unbound = UnboundKey::new(&AES_256_GCM, session_key)
            .map_err(|_| crate::i18n_err::key("error.lanCryptoHandshakeFailed"))?;
        Ok(Self {
            key: LessSafeKey::new(unbound),
            dir_send,
            dir_recv,
            send_seq: AtomicU64::new(1),
            recv_window: Mutex::new(ReplayWindow::new()),
        })
    }

    fn make_nonce(dir: u8, seq: u64) -> Nonce {
        let mut raw = [0u8; 12];
        raw[0] = dir;
        raw[4..12].copy_from_slice(&seq.to_be_bytes());
        Nonce::assume_unique_for_key(raw)
    }

    fn build_aad(session_id: &str, scope: &str, flags: u8) -> Vec<u8> {
        let mut aad = Vec::with_capacity(session_id.len() + scope.len() + 3);
        aad.extend_from_slice(session_id.as_bytes());
        aad.push(b'|');
        aad.extend_from_slice(scope.as_bytes());
        aad.push(b'|');
        aad.push(flags);
        aad
    }

    pub(crate) fn seal(
        &self,
        session_id: &str,
        scope: &str,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, String> {
        let seq = self.send_seq.fetch_add(1, Ordering::Relaxed);
        if seq == 0 || seq == u64::MAX {
            return Err(crate::i18n_err::key("error.lanSessionSeqExhausted"));
        }

        let (mut payload, flags) = if plaintext.len() > GZIP_THRESHOLD_BYTES {
            let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
            enc.write_all(plaintext)
                .map_err(|_| crate::i18n_err::key("error.lanCryptoEncryptFailed"))?;
            let compressed = enc
                .finish()
                .map_err(|_| crate::i18n_err::key("error.lanCryptoEncryptFailed"))?;
            if compressed.len() < plaintext.len() {
                (compressed, FLAG_GZIP)
            } else {
                (plaintext.to_vec(), 0u8)
            }
        } else {
            (plaintext.to_vec(), 0u8)
        };

        let aad_bytes = Self::build_aad(session_id, scope, flags);
        let nonce = Self::make_nonce(self.dir_send, seq);
        self.key
            .seal_in_place_append_tag(nonce, Aad::from(&aad_bytes), &mut payload)
            .map_err(|_| crate::i18n_err::key("error.lanCryptoEncryptFailed"))?;

        let mut frame = Vec::with_capacity(FRAME_HEADER_LEN + payload.len());
        frame.extend_from_slice(&seq.to_be_bytes());
        frame.push(flags);
        frame.extend_from_slice(&payload);
        Ok(frame)
    }

    pub(crate) fn open(
        &self,
        session_id: &str,
        scope: &str,
        frame: &[u8],
    ) -> Result<Vec<u8>, String> {
        if frame.len() <= FRAME_HEADER_LEN + AES_256_GCM.tag_len() {
            return Err(crate::i18n_err::key("error.lanCryptoFrameInvalid"));
        }
        let mut seq_bytes = [0u8; 8];
        seq_bytes.copy_from_slice(&frame[0..8]);
        let seq = u64::from_be_bytes(seq_bytes);
        let flags = frame[8];
        if (flags & !FLAG_GZIP) != 0 {
            return Err(crate::i18n_err::key("error.lanCryptoFrameInvalid"));
        }

        // Authenticate BEFORE updating replay window so forged packets cannot shift the window.
        let mut buf = frame[FRAME_HEADER_LEN..].to_vec();
        let aad_bytes = Self::build_aad(session_id, scope, flags);
        let nonce = Self::make_nonce(self.dir_recv, seq);
        let pt = self
            .key
            .open_in_place(nonce, Aad::from(&aad_bytes), &mut buf)
            .map_err(|_| crate::i18n_err::key("error.lanCryptoAuthFailed"))?;
        let pt_len = pt.len();

        {
            let mut win = self.recv_window.lock().unwrap_or_else(|e| e.into_inner());
            if !win.check_and_record(seq) {
                return Err(crate::i18n_err::key("error.lanCryptoReplayRejected"));
            }
        }

        let raw_pt = &buf[..pt_len];
        if (flags & FLAG_GZIP) != 0 {
            let mut dec = GzDecoder::new(raw_pt).take((MAX_DECOMPRESSED_BYTES + 1) as u64);
            let mut out = Vec::new();
            dec.read_to_end(&mut out)
                .map_err(|_| crate::i18n_err::key("error.lanCryptoDecompressFailed"))?;
            if out.len() > MAX_DECOMPRESSED_BYTES {
                return Err(crate::i18n_err::key("error.lanCryptoPayloadTooLarge"));
            }
            Ok(out)
        } else {
            Ok(raw_pt.to_vec())
        }
    }
}

/// Replay guard for paired-peer handshake nonces within the ±60s timestamp window.
pub(crate) struct ReplayCache {
    seen: HashMap<String, Instant>,
}

impl ReplayCache {
    pub(crate) fn new() -> Self {
        Self {
            seen: HashMap::new(),
        }
    }

    pub(crate) fn check_and_insert(&mut self, key: String) -> bool {
        let now = Instant::now();
        self.seen.retain(|_, ts| now.duration_since(*ts) < REPLAY_TTL);
        if self.seen.contains_key(&key) {
            return false;
        }
        if self.seen.len() >= MAX_REPLAY_ENTRIES {
            if let Some(oldest) = self
                .seen
                .iter()
                .min_by_key(|(_, ts)| *ts)
                .map(|(k, _)| k.clone())
            {
                self.seen.remove(&oldest);
            }
        }
        self.seen.insert(key, now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ecdh_hkdf_sas_agreement_and_aead_tamper_replay_rejection() {
        let a = EphemeralKeypair::generate().unwrap();
        let b = EphemeralKeypair::generate().unwrap();
        let pub_a = a.pub_b64();
        let pub_b = b.pub_b64();

        let nonce_a = random_b64url(16).unwrap();
        let nonce_b = random_b64url(16).unwrap();

        let shared_a = a.agree(&pub_b).unwrap();
        let shared_b = b.agree(&pub_a).unwrap();
        assert_eq!(shared_a, shared_b);

        let keys_a = derive_handshake_keys(&shared_a, &nonce_a, &nonce_b).unwrap();
        let keys_b = derive_handshake_keys(&shared_b, &nonce_a, &nonce_b).unwrap();
        assert_eq!(keys_a.sas, keys_b.sas);
        assert_eq!(keys_a.sas.len(), 4);
        assert!(keys_a.sas.bytes().all(|c| c.is_ascii_digit()));
        assert_eq!(keys_a.session_key, keys_b.session_key);
        assert_eq!(keys_a.pair_key, keys_b.pair_key);

        // Debug formatting must never expose secrets.
        let dbg = format!("{keys_a:?}");
        assert!(!dbg.contains(&keys_a.sas));
        assert!(!dbg.contains(&keys_a.pair_key));

        let cipher_a = SessionCipher::new_initiator(&keys_a.session_key).unwrap();
        let cipher_b = SessionCipher::new_responder(&keys_b.session_key).unwrap();

        // Small plaintext roundtrip
        let frame = cipher_a.seal("sess-1", "POST|/v2/catalog", b"hello-lan").unwrap();
        let plain = cipher_b.open("sess-1", "POST|/v2/catalog", &frame).unwrap();
        assert_eq!(plain, b"hello-lan");

        // Replay of the exact same frame MUST be rejected.
        assert!(cipher_b.open("sess-1", "POST|/v2/catalog", &frame).is_err());

        // Large payload (>4KB) exercises gzip compression + AEAD roundtrip.
        let large = vec![b'A'; 12_000];
        let gz_frame = cipher_b.seal("sess-1", "RESP|/v2/source/pkg", &large).unwrap();
        assert!(gz_frame.len() < 512, "gzip should compress repetitive payload");
        let large_out = cipher_a.open("sess-1", "RESP|/v2/source/pkg", &gz_frame).unwrap();
        assert_eq!(large_out, large);

        // Tampering ciphertext or AAD scope MUST fail authentication.
        let frame2 = cipher_a.seal("sess-1", "POST|/v2/handoff", b"payload").unwrap();
        assert!(cipher_b.open("sess-1", "POST|/v2/wrong", &frame2).is_err());
        let mut tampered = frame2.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        assert!(cipher_b.open("sess-1", "POST|/v2/handoff", &tampered).is_err());
        // Genuine frame still opens because failed forgery did not advance replay window.
        assert_eq!(
            cipher_b.open("sess-1", "POST|/v2/handoff", &frame2).unwrap(),
            b"payload"
        );
    }

    #[test]
    fn mutual_pair_hmac_and_replay_cache() {
        let pk = random_b64url(32).unwrap();
        let pa = compute_pair_proof_a(&pk, "req1", 1700000000, "na", "puba");
        assert!(constant_time_str_eq(
            &pa,
            &compute_pair_proof_a(&pk, "req1", 1700000000, "na", "puba")
        ));
        assert!(!constant_time_str_eq(
            &pa,
            &compute_pair_proof_a(&pk, "req1", 1700000001, "na", "puba")
        ));

        let mut cache = ReplayCache::new();
        assert!(cache.check_and_insert("p1|req1|na".into()));
        assert!(!cache.check_and_insert("p1|req1|na".into()));
    }
}
