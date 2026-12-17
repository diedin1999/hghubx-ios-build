//! Ed25519 signature verification and SHA-256 helpers for official i18n packs.
//!
//! To enable mirror-accelerated `registry.v2.json` fetching with Ed25519 trust anchor:
//!   1. Run `node scripts/build-i18n-registry.mjs --keygen`
//!   2. Add `("k1", "<base64url-32-byte-public-key>")` into `TRUSTED_KEYS` below
//!   3. Store the generated PKCS#8 private key PEM in GitHub Environment `i18n-packs-publish`
//!      secret `I18N_PACKS_SIGNING_PRIVATE_KEY`
//!
//! While `TRUSTED_KEYS` is empty, `net.rs` enforces strict dual-track mode:
//! `registry.v2.json` is fetched exclusively via direct GitHub Release (with redirect whitelist),
//! while mirrors are only used to accelerate pack JSON downloads locked by `fileSha256`.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use base64::Engine;
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::Deserialize;

pub(crate) const TRUSTED_KEYS: &[(&str, &str)] =
    &[("k1", "0xeARZ7suUUgLi5f_1-w2ficj7WZ-yqs_YncEam9Tuk")];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistrySignatureDoc {
    key_id: String,
    algorithm: String,
    signature: String,
}

#[allow(clippy::const_is_empty)]
pub(crate) fn has_trusted_keys() -> bool {
    !TRUSTED_KEYS.is_empty()
}

pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = ring::digest::digest(&ring::digest::SHA256, data);
    let mut out = String::with_capacity(64);
    for &b in digest.as_ref() {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn verify_registry_signature(
    registry_bytes: &[u8],
    sig_bytes: &[u8],
) -> Result<(), String> {
    let sig_doc: RegistrySignatureDoc = serde_json::from_slice(sig_bytes)
        .map_err(|_| crate::i18n_err::key("error.i18nRegistrySigInvalid"))?;
    if !sig_doc.algorithm.eq_ignore_ascii_case("ed25519") {
        return Err(crate::i18n_err::key("error.i18nRegistrySigUnsupportedAlg"));
    }
    let Some((_, pub_b64)) = TRUSTED_KEYS
        .iter()
        .find(|(id, _)| *id == sig_doc.key_id.trim())
    else {
        return Err(crate::i18n_err::key("error.i18nRegistrySigUntrustedKey"));
    };
    let raw_pub = B64_URL
        .decode(pub_b64.trim().as_bytes())
        .map_err(|_| crate::i18n_err::key("error.i18nRegistryPublicKeyInvalid"))?;
    if raw_pub.len() != 32 {
        return Err(crate::i18n_err::key("error.i18nRegistryPublicKeyInvalid"));
    }
    let sig_raw = B64_URL
        .decode(sig_doc.signature.trim().as_bytes())
        .map_err(|_| crate::i18n_err::key("error.i18nRegistrySigInvalid"))?;
    if sig_raw.len() != 64 {
        return Err(crate::i18n_err::key("error.i18nRegistrySigInvalid"));
    }
    UnparsedPublicKey::new(&ED25519, &raw_pub)
        .verify(registry_bytes, &sig_raw)
        .map_err(|_| crate::i18n_err::key("error.i18nRegistrySigVerifyFailed"))
}

pub(crate) fn check_revision_monotonic(
    prev_revision: Option<u64>,
    next_revision: u64,
) -> Result<(), String> {
    if prev_revision.is_some_and(|prev| next_revision < prev) {
        return Err(crate::i18n_err::key("error.i18nRegistryRollbackDetected"));
    }
    Ok(())
}
