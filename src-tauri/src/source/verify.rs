//! Ed25519 signature verification and trust policy for source packages.

use super::manifest::SourcePackage;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use base64::Engine;
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};

/// Pure-shell client ships with NO built-in trusted signing keys.
/// Any community source (unsigned or self-signed) can be imported freely; if a package
/// carries an Ed25519 signature + publicKey, integrity is still verified to catch tampering.
pub const TRUSTED_KEYS: &[(&str, &str)] = &[];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SignatureInfo {
    /// `"trusted"` | `"self_signed"` | `"unsigned"`
    pub status: String,
    pub key_id: String,
    pub fingerprint: String,
}

fn sha256_hex(data: &[u8]) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, data);
    let mut out = String::with_capacity(64);
    for b in digest.as_ref() {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn key_fingerprint(raw_pub: &[u8]) -> String {
    let hex = sha256_hex(raw_pub);
    hex.as_bytes()
        .chunks(2)
        .take(8)
        .map(|c| std::str::from_utf8(c).unwrap_or("00"))
        .collect::<Vec<_>>()
        .join(":")
}

/// Deterministic, language-independent signing payload shared with `scripts/pack-source.mjs`.
pub fn canonical_payload(pkg: &SourcePackage) -> Vec<u8> {
    use std::fmt::Write as _;

    let m = &pkg.manifest;
    let media = m.media.as_ref();
    let img_dec_cfg = media.and_then(|mc| mc.image_decrypt.as_ref());
    let img_dec = img_dec_cfg
        .map(|d| {
            format!(
                "{}:{}:{}",
                d.algorithm,
                d.key.as_deref().unwrap_or(""),
                d.iv.as_deref().unwrap_or(""),
            )
        })
        .unwrap_or_default();
    let mut payload = format!(
        "hghubx-source-v1\nid={}\nversion={}\napi={}\nruntime={}\norigins={}\nmedia={}\npublish={}\nupdates={}\nimgdec={}\ncode_sha256={}\n",
        m.id,
        m.version,
        m.api_version,
        m.runtime.kind,
        m.network.origins.join(","),
        m.network.media_origins.join(","),
        m.network.publish_origins.join(","),
        pkg.update_urls.join(","),
        img_dec,
        sha256_hex(pkg.code.as_bytes()),
    );
    let hls_unwrap_cfg = media.and_then(|mc| mc.hls_unwrap.as_ref());
    if let Some(u) = hls_unwrap_cfg {
        let _ = writeln!(
            payload,
            "hlsunwrap={}:{}:{}",
            u.kind,
            u.chunk.as_deref().unwrap_or(""),
            u.encoding.as_deref().unwrap_or(""),
        );
    }
    if m.network.is_browser_mode() {
        payload.push_str("netmode=browser\n");
    }
    // Optional v1 extensions appended strictly when declared so existing signed v1 manifests
    // without these fields produce the exact same byte-for-byte signing payload.
    if let Some(d) = img_dec_cfg {
        let mut opts: Vec<String> = Vec::new();
        if let Some(enc) = d.key_encoding.as_deref() {
            opts.push(format!("enc={enc}"));
        }
        if let Some(offset) = d.offset {
            opts.push(format!("offset={offset}"));
        }
        if let Some(limit) = d.limit {
            opts.push(format!("limit={limit}"));
        }
        if let Some(strip) = d.strip_bytes {
            opts.push(format!("strip={strip}"));
        }
        if let Some(scan) = d.max_scan_bytes {
            opts.push(format!("scan={scan}"));
        }
        if !opts.is_empty() {
            let _ = writeln!(payload, "imgdec_opts={}", opts.join(","));
        }
    }
    if let Some(u) = hls_unwrap_cfg {
        let mut opts: Vec<String> = Vec::new();
        if let Some(strip) = u.strip_bytes {
            opts.push(format!("strip={strip}"));
        }
        if let Some(scan) = u.max_scan_bytes {
            opts.push(format!("scan={scan}"));
        }
        if let Some(fmp4) = u.allow_fmp4 {
            opts.push(format!("fmp4={}", u8::from(fmp4)));
        }
        if !opts.is_empty() {
            let _ = writeln!(payload, "hlsunwrap_opts={}", opts.join(","));
        }
    }
    if let Some(mc) = media {
        if !mc.image_hosts.is_empty() {
            let _ = writeln!(payload, "imghosts={}", mc.image_hosts.join(","));
        }
        if !mc.image_headers.is_empty() {
            let mut entries: Vec<(String, &str, &str)> = mc
                .image_headers
                .iter()
                .map(|(k, v)| (k.trim().to_ascii_lowercase(), k.as_str(), v.trim()))
                .collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1)));
            for (lower_k, _, val) in entries {
                let _ = writeln!(payload, "imgheader.{lower_k}={val}");
            }
        }
    }
    payload.into_bytes()
}

fn verify_ed25519(raw_pub: &[u8], payload: &[u8], sig_b64url: &str) -> Result<(), String> {
    if raw_pub.len() != 32 {
        return Err(crate::i18n_err::key("error.sourceSigPublicKeyInvalid"));
    }
    let sig_bytes = B64_URL
        .decode(sig_b64url.trim().as_bytes())
        .map_err(|_| crate::i18n_err::key("error.sourceSigInvalid"))?;
    if sig_bytes.len() != 64 {
        return Err(crate::i18n_err::key("error.sourceSigInvalid"));
    }
    UnparsedPublicKey::new(&ED25519, raw_pub)
        .verify(payload, &sig_bytes)
        .map_err(|_| crate::i18n_err::key("error.sourceSigVerifyFailed"))
}

fn find_trusted_key_by_id<'a>(keys: &'a [(&'a str, &'a str)], key_id: &str) -> Option<&'a str> {
    keys.iter()
        .find(|(id, _)| *id == key_id)
        .map(|(_, key)| *key)
}

fn find_trusted_id_by_key<'a>(keys: &'a [(&'a str, &'a str)], pub_b64url: &str) -> Option<&'a str> {
    keys.iter()
        .find(|(_, key)| *key == pub_b64url)
        .map(|(id, _)| *id)
}

/// Verify package integrity when a signature is present.
/// Unsigned and self-signed community sources are allowed freely (no built-in gatekeeping);
/// a tampered/corrupted signature is still rejected.
pub fn verify_package(pkg: &SourcePackage, allow_untrusted: bool) -> Result<SignatureInfo, String> {
    verify_package_with_keys(pkg, allow_untrusted, TRUSTED_KEYS)
}

pub(crate) fn verify_package_with_keys(
    pkg: &SourcePackage,
    _allow_untrusted: bool,
    trusted_keys: &[(&str, &str)],
) -> Result<SignatureInfo, String> {
    let payload = canonical_payload(pkg);
    let Some(sig) = &pkg.signature else {
        return Ok(SignatureInfo {
            status: "unsigned".into(),
            key_id: String::new(),
            fingerprint: String::new(),
        });
    };
    if !sig.algorithm.eq_ignore_ascii_case("ed25519") {
        return Err(crate::i18n_err::fmt1(
            "error.sourceSigUnsupportedAlg",
            &sig.algorithm,
        ));
    }

    if let Some(trusted_b64) = find_trusted_key_by_id(trusted_keys, sig.key_id.trim()) {
        let raw_pub = B64_URL
            .decode(trusted_b64.as_bytes())
            .map_err(|_| crate::i18n_err::key("error.sourceSigPublicKeyInvalid"))?;
        verify_ed25519(&raw_pub, &payload, &sig.sig)?;
        return Ok(SignatureInfo {
            status: "trusted".into(),
            key_id: sig.key_id.trim().to_string(),
            fingerprint: key_fingerprint(&raw_pub),
        });
    }

    if let Some(pub_b64) = sig.public_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let raw_pub = B64_URL
            .decode(pub_b64.as_bytes())
            .map_err(|_| crate::i18n_err::key("error.sourceSigPublicKeyInvalid"))?;
        verify_ed25519(&raw_pub, &payload, &sig.sig)?;
        let fp = key_fingerprint(&raw_pub);
        if let Some(trusted_id) = find_trusted_id_by_key(trusted_keys, pub_b64) {
            return Ok(SignatureInfo {
                status: "trusted".into(),
                key_id: trusted_id.to_string(),
                fingerprint: fp,
            });
        }
        return Ok(SignatureInfo {
            status: "self_signed".into(),
            key_id: sig.key_id.trim().to_string(),
            fingerprint: fp,
        });
    }

    Ok(SignatureInfo {
        status: "unsigned".into(),
        key_id: sig.key_id.trim().to_string(),
        fingerprint: String::new(),
    })
}

#[cfg(test)]
pub(crate) fn sign_for_test(pkg: &mut SourcePackage, pkcs8_der: &[u8], key_id: &str, include_pub: bool) {
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let pair = Ed25519KeyPair::from_pkcs8_maybe_unchecked(pkcs8_der).expect("valid pkcs8");
    let payload = canonical_payload(pkg);
    let sig = pair.sign(&payload);
    pkg.signature = Some(super::manifest::SourceSignature {
        algorithm: "ed25519".into(),
        key_id: key_id.into(),
        public_key: include_pub.then(|| B64_URL.encode(pair.public_key().as_ref())),
        sig: B64_URL.encode(sig.as_ref()),
    });
}
