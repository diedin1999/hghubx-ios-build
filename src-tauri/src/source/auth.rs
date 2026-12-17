//! Plugin-declared auth payload assembly, OTP code sending, and graphic captcha validation.

use super::manifest::{
    is_valid_auth_field_name, AuthFieldType, SourceAccountConfig, SourceAuthField,
    SourceAuthFormConfig,
};
use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

pub(crate) type AuthFieldMap = Option<HashMap<String, String>>;

const MAX_AUTH_MAP_ENTRIES: usize = 16;
const MAX_AUTH_TOTAL_BYTES: usize = 4096;
const MAX_CAPTCHA_IMAGE_BYTES: usize = 256 * 1024;
const MAX_CHALLENGE_ID_BYTES: usize = 256;
const MAX_TARGET_BYTES: usize = 256;
const MIN_COOLDOWN_SECS: u64 = 10;
const MAX_COOLDOWN_SECS: u64 = 600;
const DEFAULT_COOLDOWN_SECS: u64 = 60;
const MIN_CAPTCHA_EXPIRES_SECS: u64 = 15;
const MAX_CAPTCHA_EXPIRES_SECS: u64 = 3600;

const ALLOWED_CAPTCHA_PREFIXES: &[&str] = &[
    "data:image/png;base64,",
    "data:image/jpeg;base64,",
    "data:image/jpg;base64,",
    "data:image/webp;base64,",
    "data:image/gif;base64,",
];

fn validate_mode(mode: &str) -> Result<(), String> {
    if matches!(mode, "login" | "register") {
        Ok(())
    } else {
        Err(crate::i18n_err::key("error.authInvalidMode"))
    }
}

fn validate_purpose(purpose: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = purpose else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 32
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(crate::i18n_err::key("error.authInvalidPurpose"));
    }
    Ok(Some(trimmed.to_string()))
}

fn validate_auth_map(
    map: &HashMap<String, String>,
    label: &str,
    total_bytes: &mut usize,
) -> Result<(), String> {
    if map.len() > MAX_AUTH_MAP_ENTRIES {
        return Err(crate::i18n_err::fmt2(
            "error.authFieldCountExceeded",
            label,
            MAX_AUTH_MAP_ENTRIES,
        ));
    }
    for (k, v) in map {
        if !is_valid_auth_field_name(k) {
            return Err(crate::i18n_err::fmt1("error.authInvalidFieldName", label));
        }
        *total_bytes = total_bytes.saturating_add(k.len()).saturating_add(v.len());
        if *total_bytes > MAX_AUTH_TOTAL_BYTES {
            return Err(crate::i18n_err::fmt1("error.authPayloadTooLarge", label));
        }
    }
    Ok(())
}

fn form_config_for<'a>(
    account_cfg: Option<&'a SourceAccountConfig>,
    mode: &str,
) -> Option<&'a SourceAuthFormConfig> {
    match mode {
        "login" => account_cfg.and_then(|a| a.login.as_ref()),
        "register" => account_cfg.and_then(|a| a.register.as_ref()),
        _ => None,
    }
}

fn first_non_empty_of_type<'a>(
    field_defs: &[SourceAuthField],
    submitted: &'a HashMap<String, String>,
    target_type: AuthFieldType,
    exclude_confirm: bool,
) -> Option<&'a str> {
    field_defs.iter().find_map(|f| {
        if f.field_type != target_type {
            return None;
        }
        if exclude_confirm && f.confirm_of.is_some() {
            return None;
        }
        submitted
            .get(&f.name)
            .map(String::as_str)
            .filter(|v| !v.is_empty())
    })
}

fn is_password_like_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("password") || lower.contains("passwd") || lower.contains("pwd")
}

pub(crate) fn build_auth_payload(
    mode: &str,
    username: &str,
    password: &str,
    email: Option<&str>,
    fields: AuthFieldMap,
    challenges: AuthFieldMap,
    account_cfg: Option<&SourceAccountConfig>,
) -> Result<Value, String> {
    validate_mode(mode)?;
    if mode == "register"
        && form_config_for(account_cfg, "register").and_then(|r| r.enabled) == Some(false)
    {
        return Err(crate::i18n_err::key("error.authRegisterDisabled"));
    }

    if fields.is_none() && challenges.is_none() {
        return Ok(if mode == "register" {
            json!({ "username": username, "password": password, "email": email.unwrap_or("") })
        } else {
            json!({ "username": username, "password": password })
        });
    }

    let mut total_bytes = 0usize;
    if let Some(ref f) = fields {
        validate_auth_map(f, "fields", &mut total_bytes)?;
    }
    if let Some(ref c) = challenges {
        validate_auth_map(c, "challenges", &mut total_bytes)?;
    }

    let field_defs = form_config_for(account_cfg, mode)
        .and_then(|f| f.fields.as_deref())
        .unwrap_or(&[]);
    let submitted = fields.unwrap_or_default();

    let resolved_username = submitted
        .get("username")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| (!username.is_empty()).then_some(username))
        .or_else(|| first_non_empty_of_type(field_defs, &submitted, AuthFieldType::Email, false))
        .or_else(|| first_non_empty_of_type(field_defs, &submitted, AuthFieldType::Tel, false))
        .or_else(|| first_non_empty_of_type(field_defs, &submitted, AuthFieldType::Text, false))
        .unwrap_or("");

    let resolved_password = submitted
        .get("password")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| (!password.is_empty()).then_some(password))
        .or_else(|| first_non_empty_of_type(field_defs, &submitted, AuthFieldType::Password, true))
        .unwrap_or("");

    let resolved_email = submitted
        .get("email")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| email.filter(|s| !s.is_empty()))
        .or_else(|| first_non_empty_of_type(field_defs, &submitted, AuthFieldType::Email, false));

    let mut obj = Map::with_capacity(submitted.len() + 5);
    let mut fields_obj = Map::with_capacity(submitted.len());
    for (k, v) in &submitted {
        obj.insert(k.clone(), Value::String(v.clone()));
        fields_obj.insert(k.clone(), Value::String(v.clone()));
    }
    obj.insert("username".into(), Value::String(resolved_username.to_string()));
    obj.insert("password".into(), Value::String(resolved_password.to_string()));
    if mode == "register" {
        obj.insert(
            "email".into(),
            Value::String(resolved_email.unwrap_or("").to_string()),
        );
    } else if let Some(em) = resolved_email {
        obj.insert("email".into(), Value::String(em.to_string()));
    }
    obj.insert("fields".into(), Value::Object(fields_obj));
    if let Some(ch) = challenges.filter(|m| !m.is_empty()) {
        let mut ch_obj = Map::with_capacity(ch.len());
        for (k, v) in ch {
            ch_obj.insert(k, Value::String(v));
        }
        obj.insert("challenges".into(), Value::Object(ch_obj));
    }
    Ok(Value::Object(obj))
}

pub(crate) fn build_active_auth_payload(
    mode: &str,
    username: &str,
    password: &str,
    email: Option<&str>,
    fields: AuthFieldMap,
    challenges: AuthFieldMap,
) -> Result<Value, String> {
    let pkg = super::store_arc().active_package();
    let cfg = pkg.as_ref().and_then(|p| p.manifest.account.as_ref());
    build_auth_payload(mode, username, password, email, fields, challenges, cfg)
}

pub(crate) fn strip_password_fields(
    fields: HashMap<String, String>,
    form_cfg: Option<&SourceAuthFormConfig>,
) -> HashMap<String, String> {
    let declared_passwords: HashSet<&str> = form_cfg
        .and_then(|f| f.fields.as_deref())
        .unwrap_or(&[])
        .iter()
        .filter(|f| f.field_type == AuthFieldType::Password)
        .map(|f| f.name.as_str())
        .collect();
    fields
        .into_iter()
        .filter(|(k, _)| !declared_passwords.contains(k.as_str()) && !is_password_like_key(k))
        .collect()
}

pub(crate) fn normalize_send_code_response(raw: Value, default_cooldown: Option<u32>) -> Value {
    let ok = raw.get("ok").and_then(Value::as_bool).unwrap_or(true);
    let fallback = default_cooldown
        .map(u64::from)
        .unwrap_or(DEFAULT_COOLDOWN_SECS)
        .clamp(MIN_COOLDOWN_SECS, MAX_COOLDOWN_SECS);
    let cooldown_secs = raw
        .get("cooldownSecs")
        .and_then(Value::as_u64)
        .unwrap_or(fallback)
        .clamp(MIN_COOLDOWN_SECS, MAX_COOLDOWN_SECS);
    let message = raw
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains('<') && !s.contains('>') && !s.chars().any(char::is_control))
        .map(|s| s.chars().take(120).collect::<String>());
    let mut out = Map::new();
    out.insert("ok".into(), Value::Bool(ok));
    out.insert("cooldownSecs".into(), Value::from(cooldown_secs));
    if let Some(msg) = message {
        out.insert("message".into(), Value::String(msg));
    }
    Value::Object(out)
}

pub(crate) fn validate_captcha_response(raw: Value) -> Result<Value, String> {
    let image = raw
        .get("image")
        .and_then(Value::as_str)
        .map(str::trim)
        .ok_or_else(|| crate::i18n_err::key("error.authCaptchaMissingImage"))?;
    if image.len() > MAX_CAPTCHA_IMAGE_BYTES {
        return Err(crate::i18n_err::key("error.authCaptchaImageTooLarge"));
    }
    let Some(b64_payload) = ALLOWED_CAPTCHA_PREFIXES
        .iter()
        .find_map(|prefix| image.strip_prefix(prefix))
    else {
        return Err(crate::i18n_err::key("error.authCaptchaInvalidFormat"));
    };
    if b64_payload.is_empty()
        || !b64_payload
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
        || B64_STD.decode(b64_payload.as_bytes()).is_err()
    {
        return Err(crate::i18n_err::key("error.authCaptchaInvalidBase64"));
    }

    let challenge_id = match raw.get("challengeId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.len() > MAX_CHALLENGE_ID_BYTES || trimmed.chars().any(char::is_control) {
                return Err(crate::i18n_err::key("error.authCaptchaInvalidChallengeId"));
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(_) => return Err(crate::i18n_err::key("error.authCaptchaInvalidChallengeId")),
    };

    let expires_in_secs = raw
        .get("expiresInSecs")
        .and_then(Value::as_u64)
        .map(|s| s.clamp(MIN_CAPTCHA_EXPIRES_SECS, MAX_CAPTCHA_EXPIRES_SECS));

    let mut out = Map::new();
    out.insert("image".into(), Value::String(image.to_string()));
    if let Some(cid) = challenge_id {
        out.insert("challengeId".into(), Value::String(cid));
    }
    if let Some(secs) = expires_in_secs {
        out.insert("expiresInSecs".into(), Value::from(secs));
    }
    Ok(Value::Object(out))
}

#[tauri::command]
pub async fn api_auth_send_code(
    mode: String,
    field: String,
    target: String,
    purpose: Option<String>,
    fields: AuthFieldMap,
    challenges: AuthFieldMap,
) -> Result<Value, String> {
    validate_mode(&mode)?;
    if !is_valid_auth_field_name(&field) {
        return Err(crate::i18n_err::key("error.authCodeFieldInvalid"));
    }
    let target_trimmed = target.trim();
    if target_trimmed.is_empty()
        || target_trimmed.len() > MAX_TARGET_BYTES
        || target_trimmed.chars().any(char::is_control)
    {
        return Err(crate::i18n_err::key("error.authCodeTargetInvalid"));
    }
    let safe_purpose = validate_purpose(purpose.as_deref())?;

    let mut total_bytes = 0usize;
    if let Some(ref f) = fields {
        validate_auth_map(f, "fields", &mut total_bytes)?;
    }
    if let Some(ref c) = challenges {
        validate_auth_map(c, "challenges", &mut total_bytes)?;
    }

    let pkg = super::store_arc().active_package();
    if pkg.as_ref().is_some_and(|p| !p.manifest.capabilities.account) {
        return Err(crate::i18n_err::key("error.authUnsupported"));
    }
    let form_cfg = form_config_for(pkg.as_ref().and_then(|p| p.manifest.account.as_ref()), &mode);
    if mode == "register" && form_cfg.and_then(|f| f.enabled) == Some(false) {
        return Err(crate::i18n_err::key("error.authRegisterDisabled"));
    }
    let default_cooldown = form_cfg
        .and_then(|f| f.fields.as_deref())
        .and_then(|list| list.iter().find(|item| item.name == field))
        .and_then(|item| item.cooldown_secs);

    let safe_fields = strip_password_fields(fields.unwrap_or_default(), form_cfg);
    let mut input = Map::new();
    input.insert("mode".into(), Value::String(mode));
    input.insert("field".into(), Value::String(field));
    input.insert("target".into(), Value::String(target_trimmed.to_string()));
    if let Some(p) = safe_purpose {
        input.insert("purpose".into(), Value::String(p));
    }
    let mut fields_obj = Map::with_capacity(safe_fields.len());
    for (k, v) in safe_fields {
        fields_obj.insert(k, Value::String(v));
    }
    input.insert("fields".into(), Value::Object(fields_obj));
    if let Some(ch) = challenges.filter(|m| !m.is_empty()) {
        let mut ch_obj = Map::with_capacity(ch.len());
        for (k, v) in ch {
            ch_obj.insert(k, Value::String(v));
        }
        input.insert("challenges".into(), Value::Object(ch_obj));
    }

    let origin = crate::net::base();
    let raw = super::invoke_active("authSendCode", Value::Object(input), None, Some(origin)).await?;
    Ok(normalize_send_code_response(raw, default_cooldown))
}

#[tauri::command]
pub async fn api_auth_captcha(
    mode: String,
    field: String,
    purpose: Option<String>,
) -> Result<Value, String> {
    validate_mode(&mode)?;
    if !is_valid_auth_field_name(&field) {
        return Err(crate::i18n_err::key("error.authCaptchaFieldInvalid"));
    }
    let safe_purpose = validate_purpose(purpose.as_deref())?;
    let pkg = super::store_arc().active_package();
    if pkg.as_ref().is_some_and(|p| !p.manifest.capabilities.account) {
        return Err(crate::i18n_err::key("error.authUnsupported"));
    }
    if mode == "register"
        && form_config_for(pkg.as_ref().and_then(|p| p.manifest.account.as_ref()), "register")
            .and_then(|f| f.enabled)
            == Some(false)
    {
        return Err(crate::i18n_err::key("error.authRegisterDisabled"));
    }

    let mut input = Map::new();
    input.insert("mode".into(), Value::String(mode));
    input.insert("field".into(), Value::String(field));
    if let Some(p) = safe_purpose {
        input.insert("purpose".into(), Value::String(p));
    }
    let origin = crate::net::base();
    let raw = super::invoke_active("authCaptcha", Value::Object(input), None, Some(origin)).await?;
    validate_captcha_response(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::manifest::SourceAccountConfig;
    use base64::engine::general_purpose::STANDARD as B64_STD;
    use base64::Engine;
    use serde_json::json;

    fn sample_account_cfg() -> SourceAccountConfig {
        serde_json::from_value(json!({
            "login": {
                "fields": [
                    { "name": "email", "type": "email", "label": "邮箱" },
                    { "name": "secretPass", "type": "password", "label": "密码" },
                    { "name": "captcha", "type": "captcha", "label": "图形验证码" }
                ]
            },
            "register": {
                "fields": [
                    { "name": "email", "type": "email", "label": "邮箱" },
                    { "name": "emailCode", "type": "code", "label": "邮箱验证码", "targetField": "email", "cooldownSecs": 90 },
                    { "name": "secretPass", "type": "password", "label": "密码" },
                    { "name": "confirmSecret", "type": "password", "label": "确认密码", "confirmOf": "secretPass" },
                    { "name": "inviteCode", "type": "text", "label": "邀请码", "required": false }
                ]
            }
        }))
        .unwrap()
    }

    #[test]
    fn build_auth_payload_keeps_legacy_shape_and_flattens_custom_fields() {
        // Legacy login without fields/challenges preserves exact shape.
        let legacy_login =
            build_auth_payload("login", "alice", "pw123", None, None, None, None).unwrap();
        assert_eq!(legacy_login, json!({ "username": "alice", "password": "pw123" }));

        let legacy_reg = build_auth_payload(
            "register",
            "alice",
            "pw123",
            Some("a@example.com"),
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            legacy_reg,
            json!({ "username": "alice", "password": "pw123", "email": "a@example.com" })
        );

        // Custom register form backfills username/email/password, flattens custom keys, attaches fields + challenges.
        let cfg = sample_account_cfg();
        let fields = HashMap::from([
            ("email".into(), "user@example.com".into()),
            ("emailCode".into(), "654321".into()),
            ("secretPass".into(), "P@ssw0rd!".into()),
            ("confirmSecret".into(), "P@ssw0rd!".into()),
            ("inviteCode".into(), "INV-99".into()),
        ]);
        let challenges = HashMap::from([("captcha".into(), "chal-001".into())]);
        let payload = build_auth_payload(
            "register",
            "",
            "",
            None,
            Some(fields),
            Some(challenges),
            Some(&cfg),
        )
        .unwrap();
        assert_eq!(payload["username"], "user@example.com");
        assert_eq!(payload["email"], "user@example.com");
        assert_eq!(payload["password"], "P@ssw0rd!");
        assert_eq!(payload["emailCode"], "654321");
        assert_eq!(payload["inviteCode"], "INV-99");
        assert_eq!(payload["fields"]["emailCode"], "654321");
        assert_eq!(payload["challenges"]["captcha"], "chal-001");

        // Reject reserved field name.
        let bad_key = HashMap::from([("__proto__".into(), "x".into())]);
        assert!(build_auth_payload("login", "", "", None, Some(bad_key), None, Some(&cfg)).is_err());

        // Reject > 4 KiB payload.
        let huge = HashMap::from([("email".into(), "x".repeat(4100))]);
        assert!(build_auth_payload("login", "", "", None, Some(huge), None, Some(&cfg)).is_err());
    }

    #[test]
    fn strip_password_fields_removes_declared_and_named_passwords() {
        let cfg = sample_account_cfg();
        let fields = HashMap::from([
            ("email".into(), "user@example.com".into()),
            ("captcha".into(), "ABCD".into()),
            ("secretPass".into(), "topsecret".into()),
            ("confirmSecret".into(), "topsecret".into()),
            ("password".into(), "p1".into()),
            ("password2".into(), "p2".into()),
            ("confirmPassword".into(), "p3".into()),
        ]);
        let stripped = strip_password_fields(fields, cfg.register.as_ref());
        assert_eq!(stripped.get("email").map(String::as_str), Some("user@example.com"));
        assert_eq!(stripped.get("captcha").map(String::as_str), Some("ABCD"));
        assert!(!stripped.contains_key("secretPass"));
        assert!(!stripped.contains_key("confirmSecret"));
        assert!(!stripped.contains_key("password"));
        assert!(!stripped.contains_key("password2"));
        assert!(!stripped.contains_key("confirmPassword"));
    }

    #[test]
    fn validate_captcha_response_accepts_raster_and_rejects_svg_or_urls() {
        let png_b64 = B64_STD.encode([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        let valid = validate_captcha_response(json!({
            "challengeId": "cid-42",
            "image": format!("data:image/png;base64,{png_b64}"),
            "expiresInSecs": 120
        }))
        .expect("valid png data url should pass");
        assert_eq!(valid["challengeId"], "cid-42");
        assert_eq!(valid["expiresInSecs"], 120);

        // Reject SVG data URL (XSS risk).
        let svg_b64 = B64_STD.encode(b"<svg xmlns='http://www.w3.org/2000/svg'/>");
        assert!(validate_captcha_response(json!({
            "image": format!("data:image/svg+xml;base64,{svg_b64}")
        }))
        .is_err());

        // Reject remote URL.
        assert!(validate_captcha_response(json!({
            "image": "https://example.com/a.png"
        }))
        .is_err());

        // Reject invalid base64.
        assert!(validate_captcha_response(json!({
            "image": "data:image/png;base64,%%%not-base64%%%"
        }))
        .is_err());

        // Reject oversized > 256 KiB.
        let huge = B64_STD.encode(vec![0u8; 220 * 1024]);
        assert!(validate_captcha_response(json!({
            "image": format!("data:image/png;base64,{huge}")
        }))
        .is_err());

        // Reject control chars in challengeId.
        assert!(validate_captcha_response(json!({
            "challengeId": "bad\nid",
            "image": format!("data:image/png;base64,{png_b64}")
        }))
        .is_err());
    }

    #[test]
    fn normalize_send_code_response_clamps_cooldown() {
        assert_eq!(
            normalize_send_code_response(json!({ "ok": true, "cooldownSecs": 3 }), None)["cooldownSecs"],
            10
        );
        assert_eq!(
            normalize_send_code_response(json!({ "ok": true, "cooldownSecs": 9999 }), None)["cooldownSecs"],
            600
        );
        assert_eq!(
            normalize_send_code_response(json!({}), Some(90))["cooldownSecs"],
            90
        );
        assert_eq!(
            normalize_send_code_response(json!({}), None)["cooldownSecs"],
            60
        );
    }
}
