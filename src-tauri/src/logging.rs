//! Shared UTC timestamps, panic hook redaction, and the bounded always-on debug journal.
use std::cell::Cell;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, Once, OnceLock};
use std::time::{Duration, Instant};
use time::{format_description::well_known::Rfc3339, OffsetDateTime, UtcOffset};

pub(crate) const DEFAULT_LOG_LIMIT_MB: u64 = 4;
pub(crate) const MIN_FINITE_LOG_LIMIT_MB: u64 = 1;
pub(crate) const MAX_FINITE_LOG_LIMIT_MB: u64 = 1024;
const DEFAULT_DEBUG_FILE_LIMIT: u64 = (DEFAULT_LOG_LIMIT_MB * 1024 * 1024) / 8;
const DEBUG_FLUSH_BUFFER_BYTES: usize = 4 * 1024;
const DEBUG_FLUSH_INTERVAL: Duration = Duration::from_secs(1);

struct DebugWriterState {
    writer: Option<BufWriter<File>>,
    path: Option<PathBuf>,
    writer_bytes: u64,
    buffered_bytes: usize,
    last_flush: Option<Instant>,
}

impl DebugWriterState {
    const fn new() -> Self {
        Self {
            writer: None,
            path: None,
            writer_bytes: 0,
            buffered_bytes: 0,
            last_flush: None,
        }
    }

    fn flush(&mut self) {
        if let Some(writer) = self.writer.as_mut() {
            let _ = writer.flush();
        }
        self.buffered_bytes = 0;
        self.last_flush = Some(Instant::now());
    }

    fn close(&mut self) {
        self.flush();
        self.writer = None;
        self.path = None;
        self.writer_bytes = 0;
        self.buffered_bytes = 0;
        self.last_flush = None;
    }

    fn ensure_writer(&mut self, dir: &Path, path: &Path) -> Result<&mut BufWriter<File>, String> {
        if self.writer.is_none() || self.path.as_deref() != Some(path) {
            self.close();
            fs::create_dir_all(dir).map_err(|_| "error.logCreateDirFailed")?;
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .map_err(|_| "error.debugLogWriteFailed".to_string())?;
            let len = file.metadata().map(|m| m.len()).unwrap_or(0);
            self.writer = Some(BufWriter::with_capacity(8 * 1024, file));
            self.path = Some(path.to_path_buf());
            self.writer_bytes = len;
            self.buffered_bytes = 0;
            self.last_flush = Some(Instant::now());
        }
        self.writer
            .as_mut()
            .ok_or_else(|| "error.debugLogWriteFailed".to_string())
    }
}

static DEBUG_WRITER: Mutex<DebugWriterState> = Mutex::new(DebugWriterState::new());
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static PANIC_HOOK_ONCE: Once = Once::new();
// 0 = unlimited; > 0 = per-file byte limit for debug.log & debug.previous.log.
static DEBUG_FILE_LIMIT: AtomicU64 = AtomicU64::new(DEFAULT_DEBUG_FILE_LIMIT);

thread_local! {
    static HOLDING_DEBUG_LOCK: Cell<bool> = const { Cell::new(false) };
    static IN_PANIC_HOOK: Cell<bool> = const { Cell::new(false) };
}

struct DebugLockGuard {
    guard: MutexGuard<'static, DebugWriterState>,
    prev_holding: bool,
}

impl Drop for DebugLockGuard {
    fn drop(&mut self) {
        HOLDING_DEBUG_LOCK.with(|flag| flag.set(self.prev_holding));
    }
}

fn lock_debug_writer() -> DebugLockGuard {
    let guard = DEBUG_WRITER.lock().unwrap_or_else(|e| e.into_inner());
    let prev_holding = HOLDING_DEBUG_LOCK.with(|flag| flag.replace(true));
    DebugLockGuard {
        guard,
        prev_holding,
    }
}

pub(crate) fn flush() {
    let mut lock = lock_debug_writer();
    lock.guard.flush();
}

pub(crate) fn bind(dir: &Path) {
    let _ = LOG_DIR.set(dir.to_path_buf());
}

const SECRET_KEYS: &[&str] = &[
    "token",
    "password",
    "passwd",
    "pwd",
    "secret",
    "key",
    "cookie",
    "set-cookie",
    "set_cookie",
    "authorization",
    "auth",
    "apikey",
];
const SECRET_SUFFIXES: &[&str] = &["token", "secret", "password", "cookie", "_key", "-key"];
const AUTH_SCHEMES: &[&str] = &[
    "bearer",
    "basic",
    "digest",
    "token",
    "oauth",
    "apikey",
    "negotiate",
    "ntlm",
];

fn is_key_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn horiz_ws(s: &str) -> usize {
    s.bytes().take_while(|&b| b == b' ' || b == b'\t').count()
}

fn is_secret_key(raw: &str) -> bool {
    let k = raw.to_ascii_lowercase();
    SECRET_KEYS.contains(&k.as_str()) || SECRET_SUFFIXES.iter().any(|s| k.ends_with(s))
}

fn scan_quoted(s: &str) -> Option<usize> {
    let (quote, esc_outer, start) = if s.starts_with("\\\"") {
        (b'"', true, 2)
    } else if s.starts_with('"') {
        (b'"', false, 1)
    } else if s.starts_with('\'') {
        (b'\'', false, 1)
    } else {
        return None;
    };
    if matches!(
        s.as_bytes().get(start),
        None | Some(b',' | b';' | b'}' | b']' | b')' | b'\r' | b'\n')
    ) {
        return None;
    }
    let bytes = s.as_bytes();
    let mut i = start;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' | b'\n' => return Some(i),
            b'\\' if esc_outer && bytes.get(i + 1) == Some(&quote) => return Some(i + 2),
            b'\\' => i += 1 + s[i + 1..].chars().next().map_or(0, char::len_utf8),
            b if !esc_outer && b == quote => return Some(i + 1),
            _ => i += 1,
        }
    }
    Some(bytes.len())
}

fn scan_unquoted(s: &str) -> usize {
    let mut i = 0;
    while i < s.len() {
        let tail = &s[i..];
        if tail.starts_with("[redacted]") {
            i += 10;
        } else if tail.starts_with("[url]") {
            i += 5;
        } else if let Some(ch) = tail.chars().next() {
            if ch.is_whitespace()
                || matches!(
                    ch,
                    '"' | '\'' | ',' | ';' | '}' | ']' | ')' | '<' | '>' | '&' | '\\'
                )
            {
                break;
            }
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    i
}

fn scan_auth_params(s: &str) -> usize {
    let mut i = 0;
    loop {
        let k_start = i + horiz_ws(&s[i..]);
        let k_len = s[k_start..].bytes().take_while(|&b| is_key_byte(b)).count();
        if k_len == 0 || s.as_bytes().get(k_start + k_len) != Some(&b'=') {
            break;
        }
        let v_start = k_start + k_len + 1;
        i = v_start + scan_quoted(&s[v_start..]).unwrap_or_else(|| scan_unquoted(&s[v_start..]));
        let comma = i + horiz_ws(&s[i..]);
        if s.as_bytes().get(comma) == Some(&b',') {
            i = comma + 1;
            i += s[i..]
                .bytes()
                .take_while(|&b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
                .count();
        } else {
            break;
        }
    }
    i
}

fn match_auth_scheme(s: &str) -> Option<(&'static str, usize)> {
    let len = s.bytes().take_while(|b| b.is_ascii_alphabetic()).count();
    let word = &s[..len];
    AUTH_SCHEMES
        .iter()
        .copied()
        .find(|sc| word.eq_ignore_ascii_case(sc))
        .map(|sc| (sc, len))
}

fn scan_atom(s: &str) -> usize {
    scan_quoted(s).unwrap_or_else(|| scan_unquoted(s))
}

fn scan_scheme_val(s: &str, scheme: &str, slen: usize) -> Option<(usize, usize)> {
    let ws = horiz_ws(&s[slen..]);
    if ws == 0 {
        return None;
    }
    let after = &s[slen + ws..];
    let vlen = if matches!(scheme, "digest" | "oauth") {
        scan_auth_params(after)
    } else {
        scan_atom(after)
    };
    (vlen > 0).then_some((slen + ws, slen + ws + vlen))
}

fn scan_secret_value(s: &str, key_lower: &str, sep: u8) -> usize {
    if let Some(n) = scan_quoted(s) {
        return n;
    }
    if key_lower == "authorization" {
        return match_auth_scheme(s).map_or_else(
            || scan_unquoted(s),
            |(scheme, slen)| scan_scheme_val(s, scheme, slen).map_or(slen, |(_, end)| end),
        );
    }
    if sep == b':' && matches!(key_lower, "cookie" | "set-cookie" | "set_cookie") {
        return s
            .find(['\r', '\n', '}', ']', '"', '\''])
            .unwrap_or(s.len());
    }
    if let Some((scheme, slen)) = match_auth_scheme(s) {
        if matches!(scheme, "bearer" | "basic" | "token") {
            if let Some((_, end)) = scan_scheme_val(s, scheme, slen) {
                return end;
            }
        }
    }
    scan_unquoted(s)
}

fn match_secret_assignment(s: &str, at_boundary: bool) -> Option<(usize, usize)> {
    let (k_start, close) = if s.starts_with("\\\"") {
        (2, "\\\"")
    } else if s.starts_with('"') {
        (1, "\"")
    } else if s.starts_with('\'') {
        (1, "'")
    } else if at_boundary {
        (0, "")
    } else {
        return None;
    };
    let k_len = s[k_start..].bytes().take_while(|&b| is_key_byte(b)).count();
    let key = &s[k_start..k_start + k_len];
    if k_len == 0 || !is_secret_key(key) || !s[k_start + k_len..].starts_with(close) {
        return None;
    }
    let after_key = k_start + k_len + close.len();
    let sep_pos = after_key + horiz_ws(&s[after_key..]);
    let sep = *s.as_bytes().get(sep_pos)?;
    if sep != b'=' && sep != b':' {
        return None;
    }
    let val_start = sep_pos + 1 + horiz_ws(&s[sep_pos + 1..]);
    let val_len = scan_secret_value(&s[val_start..], &key.to_ascii_lowercase(), sep);
    (val_len > 0).then_some((val_start, val_start + val_len))
}

fn redact_secrets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < input.len() {
        let rest = &input[i..];
        let at_boundary = i == 0 || !is_key_byte(bytes[i - 1]);
        if let Some((prefix_len, total_len)) = match_secret_assignment(rest, at_boundary) {
            out.push_str(&rest[..prefix_len]);
            out.push_str("[redacted]");
            i += total_len;
            continue;
        }
        if at_boundary {
            if let Some((scheme, slen)) = match_auth_scheme(rest) {
                if matches!(scheme, "bearer" | "basic" | "digest") {
                    if let Some((prefix_len, total_len)) = scan_scheme_val(rest, scheme, slen) {
                        out.push_str(&rest[..prefix_len]);
                        out.push_str("[redacted]");
                        i += total_len;
                        continue;
                    }
                }
            }
        }
        let Some(ch) = rest.chars().next() else { break };
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub(crate) fn sanitize_diagnostic_text(raw: &str) -> String {
    static URL: OnceLock<regex::Regex> = OnceLock::new();
    // Consume the entire URL, including local media routes and JSON-escaped
    // slashes; signed paths can be credentials even without a query string.
    let url = URL.get_or_init(|| {
        regex::Regex::new(r#"(?i)(?:[a-z][a-z0-9+.-]*:(?://|\\/\\/)|/(?:seg|hls|img)\?)[^\s<>"']+"#)
            .expect("diagnostic URL pattern")
    });
    // Assignments such as Authorization/Cookie may contain a URL as one of
    // their values, so redact the whole credential before scanning for URLs.
    let secrets_removed = redact_secrets(raw);
    url.replace_all(&secrets_removed, "[url]").into_owned()
}

pub(crate) fn sanitize_panic_payload(raw: &str, redact_urls: fn(&str) -> String) -> String {
    let cleaned: String = redact_secrets(&redact_urls(raw))
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let flat = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    const MAX_BYTES: usize = 512;
    if flat.len() <= MAX_BYTES {
        return flat;
    }
    let mut end = MAX_BYTES - 3;
    while end > 0 && !flat.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &flat[..end])
}

pub(crate) fn format_panic_record(
    payload: &str,
    location: Option<(&str, u32, u32)>,
    redact_urls: fn(&str) -> String,
) -> String {
    let msg = sanitize_panic_payload(payload, redact_urls);
    match location {
        Some((file, line, col)) => {
            let safe_file = sanitize_panic_payload(file, redact_urls);
            format!("[panic] location={safe_file}:{line}:{col} msg={msg}")
        }
        None => format!("[panic] location=unknown msg={msg}"),
    }
}

pub(crate) fn install_panic_hook(redact_urls: fn(&str) -> String) {
    PANIC_HOOK_ONCE.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if IN_PANIC_HOOK.with(|flag| flag.replace(true)) {
                prev(info);
                return;
            }
            struct ResetHookFlag;
            impl Drop for ResetHookFlag {
                fn drop(&mut self) {
                    IN_PANIC_HOOK.with(|flag| flag.set(false));
                }
            }
            let _guard = ResetHookFlag;

            let payload = info
                .payload()
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
                .unwrap_or("non-string panic payload");
            let loc = info.location().map(|l| (l.file(), l.line(), l.column()));
            let record = format_panic_record(payload, loc, redact_urls);
            if !HOLDING_DEBUG_LOCK.with(Cell::get) {
                if let Some(dir) = LOG_DIR.get() {
                    let _ = append_debug_with_limit(dir, &record, current_debug_file_limit(), true);
                }
            }
            prev(info);
        }));
    });
}

pub(crate) fn normalize_log_limit_mb(limit_mb: u64) -> Option<u64> {
    if limit_mb == 0 || (MIN_FINITE_LOG_LIMIT_MB..=MAX_FINITE_LOG_LIMIT_MB).contains(&limit_mb) {
        Some(limit_mb)
    } else {
        None
    }
}

/// Split total log budget (`limit_mb` MiB) into per-file caps for
/// `(playback.log / playback.previous.log, debug.log / debug.previous.log)`.
/// Total across all 4 files stays strictly `<= limit_mb` MiB: 3/4 playback + 1/4 debug.
pub(crate) fn log_file_limits(limit_mb: u64) -> (Option<u64>, Option<u64>) {
    if limit_mb == 0 {
        return (None, None);
    }
    let total = limit_mb.saturating_mul(1024 * 1024);
    let playback_per_file = (total * 3) / 8;
    let debug_per_file = total / 8;
    (Some(playback_per_file), Some(debug_per_file))
}

pub(crate) fn set_debug_file_limit(bytes_per_file: Option<u64>) {
    DEBUG_FILE_LIMIT.store(bytes_per_file.unwrap_or(0), Ordering::Release);
}

fn current_debug_file_limit() -> Option<u64> {
    match DEBUG_FILE_LIMIT.load(Ordering::Acquire) {
        0 => None,
        n => Some(n),
    }
}

fn format_utc(at: OffsetDateTime) -> Result<String, String> {
    at.to_offset(UtcOffset::UTC)
        .format(&Rfc3339)
        .map_err(|_| crate::i18n_err::key("error.logTimestampFormatInvalid"))
}

pub(crate) fn utc_timestamp() -> Result<String, String> {
    format_utc(OffsetDateTime::now_utc())
}

/// Find the earliest start offset in `buf` so `&buf[start..]` is `<= max_bytes`
/// and starts on a clean newline boundary (or `buf.len()` if a single tail line exceeds `max_bytes`).
pub(crate) fn newline_aligned_tail_start(buf: &[u8], max_bytes: usize) -> usize {
    if buf.len() <= max_bytes {
        return 0;
    }
    let raw_start = buf.len() - max_bytes;
    if raw_start > 0 && buf[raw_start - 1] == b'\n' {
        return raw_start;
    }
    match buf[raw_start..].iter().position(|&b| b == b'\n') {
        Some(rel) => raw_start + rel + 1,
        None => buf.len(),
    }
}

/// Read at most the trailing `max_bytes` of `path` without loading multi-gigabyte files into RAM.
/// Returns `(bytes, total_file_len, truncated)`.
pub(crate) fn read_tail_window(
    path: &Path,
    max_bytes: usize,
) -> Result<(Vec<u8>, u64, bool), String> {
    let mut file = File::open(path).map_err(|_| "error.logReadFailed")?;
    let total = file.metadata().map_err(|_| "error.logReadFailed")?.len();
    if max_bytes == 0 || total == 0 {
        return Ok((Vec::new(), total, total > 0));
    }
    let take = (total.min(max_bytes as u64)) as usize;
    let truncated = total > take as u64;
    if truncated {
        file.seek(SeekFrom::End(-(take as i64)))
            .map_err(|_| "error.logReadFailed")?;
    }
    let mut buf = Vec::with_capacity(take);
    file.take(take as u64)
        .read_to_end(&mut buf)
        .map_err(|_| "error.logReadFailed")?;
    if truncated {
        // Drop any partial leading line cut in half by the seek offset.
        if let Some(nl) = buf.iter().position(|&b| b == b'\n') {
            buf.drain(..=nl);
        } else {
            buf.clear();
        }
    }
    Ok((buf, total, truncated))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("log.trim.tmp");
    fs::write(&tmp, bytes).map_err(|_| "error.logTrimFailed")?;
    fs::rename(&tmp, path).map_err(|_| {
        let _ = fs::remove_file(&tmp);
        "error.logSaveTrimmedFailed".to_string()
    })
}

/// Immediately trim a `(current, previous)` rotated log pair to `per_file_limit` bytes each,
/// preserving the newest complete newline-terminated lines.
pub(crate) fn trim_rotated_pair(
    dir: &Path,
    current_name: &str,
    previous_name: &str,
    per_file_limit: u64,
) -> Result<(), String> {
    let limit = usize::try_from(per_file_limit).unwrap_or(usize::MAX);
    if limit == 0 {
        return Ok(());
    }
    let curr_path = dir.join(current_name);
    let prev_path = dir.join(previous_name);
    let curr_len = fs::metadata(&curr_path).map(|m| m.len()).unwrap_or(0);
    let prev_len = fs::metadata(&prev_path).map(|m| m.len()).unwrap_or(0);

    if curr_len > per_file_limit {
        let window = limit.saturating_mul(2).saturating_add(65536);
        let (buf, _, _) = read_tail_window(&curr_path, window)?;
        let curr_start = newline_aligned_tail_start(&buf, limit);
        let curr_slice = &buf[curr_start..];
        let older = &buf[..curr_start];
        let prev_start = newline_aligned_tail_start(older, limit);
        let prev_slice = &older[prev_start..];

        if prev_slice.is_empty() {
            if prev_path.exists() {
                fs::remove_file(&prev_path).map_err(|_| "error.logClearOldFailed")?;
            }
        } else {
            write_atomic(&prev_path, prev_slice)?;
        }
        if curr_slice.is_empty() {
            fs::remove_file(&curr_path).map_err(|_| "error.logTrimFailed")?;
        } else {
            write_atomic(&curr_path, curr_slice)?;
        }
        return Ok(());
    }

    if prev_len > per_file_limit {
        let (buf, _, _) = read_tail_window(&prev_path, limit.saturating_add(65536))?;
        let start = newline_aligned_tail_start(&buf, limit);
        let slice = &buf[start..];
        if slice.is_empty() {
            fs::remove_file(&prev_path).map_err(|_| "error.logClearOldFailed")?;
        } else {
            write_atomic(&prev_path, slice)?;
        }
    }
    Ok(())
}

fn bound_record(record: &str, max_bytes: usize) -> String {
    if record.len() <= max_bytes {
        return record.to_string();
    }
    if max_bytes == 0 {
        return String::new();
    }
    let start = newline_aligned_tail_start(record.as_bytes(), max_bytes);
    if start < record.len() {
        return record[start..].to_string();
    }
    // Single line exceeded max_bytes: keep a valid UTF-8 suffix ending with '\n'.
    let content_budget = max_bytes.saturating_sub(1);
    let mut cut = record.len().saturating_sub(content_budget);
    while cut < record.len() && !record.is_char_boundary(cut) {
        cut += 1;
    }
    let mut out = record[cut..].trim_end_matches('\n').to_string();
    out.push('\n');
    out
}

fn append_debug_with_limit(
    dir: &Path,
    message: &str,
    limit: Option<u64>,
    force_flush: bool,
) -> Result<(), String> {
    let mut lock = lock_debug_writer();
    let state = &mut *lock.guard;
    let at = utc_timestamp()?;
    let prefix = format!("[{at}] [pid={}] ", std::process::id());
    let mut record = String::new();
    // Stamp continuation lines too, including stack traces, HTML errors and pretty JSON.
    for line in message.lines() {
        record.push_str(&prefix);
        record.push_str(line);
        record.push('\n');
    }
    if record.is_empty() {
        record.push_str(&prefix);
        record.push('\n');
    }

    let path = dir.join("debug.log");
    let to_write = if let Some(max_bytes) = limit {
        let current_len = if state.writer.is_some() && state.path.as_deref() == Some(path.as_path()) {
            state.writer_bytes
        } else {
            fs::metadata(&path).map(|m| m.len()).unwrap_or(0)
        };
        if current_len > 0 && current_len.saturating_add(record.len() as u64) > max_bytes {
            state.close();
            let previous = dir.join("debug.previous.log");
            if previous.exists() {
                fs::remove_file(&previous).map_err(|_| "error.debugLogRotateFailed")?;
            }
            if path.exists() {
                fs::rename(&path, previous).map_err(|_| "error.debugLogRotateFailed")?;
            }
        }
        bound_record(&record, usize::try_from(max_bytes).unwrap_or(usize::MAX))
    } else {
        record
    };

    let write_len = to_write.len();
    let next_buffered = state.buffered_bytes.saturating_add(write_len);
    let need_flush = force_flush
        || next_buffered >= DEBUG_FLUSH_BUFFER_BYTES
        || message.starts_with("[panic]")
        || state
            .last_flush
            .is_some_and(|last| last.elapsed() >= DEBUG_FLUSH_INTERVAL);
    {
        let writer = state.ensure_writer(dir, &path)?;
        writer
            .write_all(to_write.as_bytes())
            .map_err(|_| "error.debugLogWriteFailed".to_string())?;
        if need_flush {
            writer
                .flush()
                .map_err(|_| "error.debugLogWriteFailed".to_string())?;
        }
    }
    state.writer_bytes = state.writer_bytes.saturating_add(write_len as u64);
    if need_flush {
        state.buffered_bytes = 0;
        state.last_flush = Some(Instant::now());
    } else {
        state.buffered_bytes = next_buffered;
    }
    Ok(())
}

pub(crate) fn append_debug(dir: &Path, message: &str) -> Result<(), String> {
    let safe_message = sanitize_diagnostic_text(message);
    append_debug_with_limit(dir, &safe_message, current_debug_file_limit(), false)
}

pub(crate) fn trim_debug_files(dir: &Path, per_file_limit: u64) -> Result<(), String> {
    let mut lock = lock_debug_writer();
    lock.guard.close();
    trim_rotated_pair(dir, "debug.log", "debug.previous.log", per_file_limit)
}

pub(crate) fn clear_debug_files(dir: &Path) -> Result<u64, String> {
    let mut lock = lock_debug_writer();
    lock.guard.close();
    let mut freed = 0u64;
    for name in ["debug.log", "debug.previous.log"] {
        let path = dir.join(name);
        if path.exists() {
            let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            fs::remove_file(&path).map_err(|_| "error.debugLogClearFailed")?;
            freed = freed.saturating_add(len);
        }
    }
    Ok(freed)
}

pub(crate) fn debug_used_bytes(dir: &Path) -> u64 {
    {
        let mut lock = lock_debug_writer();
        if lock
            .guard
            .path
            .as_ref()
            .is_some_and(|p| p.parent() == Some(dir))
        {
            lock.guard.flush();
        }
    }
    ["debug.log", "debug.previous.log"]
        .iter()
        .map(|name| fs::metadata(dir.join(name)).map(|m| m.len()).unwrap_or(0))
        .fold(0u64, u64::saturating_add)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn test_dir() -> std::path::PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "hghubx-debug-log-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn timestamps_are_utc_even_when_input_has_another_offset() {
        let instant = OffsetDateTime::from_unix_timestamp(0)
            .unwrap()
            .replace_nanosecond(123_456_789)
            .unwrap();
        for offset in [
            UtcOffset::UTC,
            UtcOffset::from_hms(8, 0, 0).unwrap(),
            UtcOffset::from_hms(-7, 0, 0).unwrap(),
        ] {
            assert_eq!(
                format_utc(instant.to_offset(offset)).unwrap(),
                "1970-01-01T00:00:00.123456789Z"
            );
        }
    }

    #[test]
    fn debug_errors_and_continuation_lines_have_utc_and_preserve_history() {
        let dir = test_dir();
        let path = dir.join("debug.log");
        fs::write(&path, "legacy entry without timestamp\n").unwrap();
        append_debug(&dir, "[api] api_feed → HTTP 503\r\n<html>\r\nerror\n").unwrap();
        append_debug(&dir, "[reject] failure\n    at handler").unwrap();
        append_debug(&dir, "").unwrap();
        flush();
        let text = fs::read_to_string(&path).unwrap();
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(lines[0], "legacy entry without timestamp");
        assert_eq!(lines.len(), 7);
        for line in &lines[1..] {
            let (at, rest) = line.strip_prefix('[').unwrap().split_once("] ").unwrap();
            assert!(at.ends_with('Z'));
            assert!(at.contains('T'));
            assert!(rest.starts_with(&format!("[pid={}] ", std::process::id())));
            assert!(!line.contains('\r'));
        }
        assert!(lines[1].ends_with("[api] api_feed → HTTP 503"));
        assert!(lines[5].ends_with("    at handler"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_multiline_records_remain_together() {
        let dir = test_dir();
        let writers: Vec<_> = (0..4)
            .map(|worker| {
                let dir = dir.clone();
                std::thread::spawn(move || {
                    for entry in 0..8 {
                        append_debug(
                            &dir,
                            &format!("start {worker}/{entry}\nend {worker}/{entry}"),
                        )
                        .unwrap();
                    }
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }
        flush();
        let text = fs::read_to_string(dir.join("debug.log")).unwrap();
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(lines.len(), 64);
        for pair in lines.as_chunks::<2>().0 {
            assert_eq!(pair[1], pair[0].replace("start ", "end "));
            assert!(pair[0].contains("Z] [pid="));
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn debug_log_rotates_trims_to_cap_and_clears() {
        let dir = test_dir();
        for i in 0..8 {
            append_debug_with_limit(
                &dir,
                &format!("entry-{i}-{}", "x".repeat(60)),
                Some(220),
                false,
            )
            .unwrap();
        }
        flush();
        let curr_path = dir.join("debug.log");
        let prev_path = dir.join("debug.previous.log");
        assert!(curr_path.exists());
        assert!(prev_path.exists());
        assert!(fs::metadata(&curr_path).unwrap().len() <= 220);
        assert!(fs::metadata(&prev_path).unwrap().len() <= 220);
        assert!(fs::read_to_string(&curr_path).unwrap().contains("entry-7-"));

        // Lower limit below current size and verify newest complete lines remain.
        trim_debug_files(&dir, 140).unwrap();
        assert!(fs::metadata(&curr_path).unwrap().len() <= 140);
        assert!(fs::metadata(&prev_path).unwrap().len() <= 140);
        assert!(fs::read_to_string(&curr_path).unwrap().contains("entry-7-"));
        assert!(debug_used_bytes(&dir) > 0 && debug_used_bytes(&dir) <= 280);

        let freed = clear_debug_files(&dir).unwrap();
        assert!(freed > 0);
        assert_eq!(debug_used_bytes(&dir), 0);
        assert!(!curr_path.exists());
        assert!(!prev_path.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn panic_payload_redacts_secrets_and_truncates_utf8_safely() {
        let redact_url = crate::net::redact_error_proxy_auth;
        let record = format_panic_record(
            "boom at https://u:p@example.com/p?token=q1#f\nAuthorization: Bearer jwt123\nAuthorization: Basic dXNlcjpwYXNz\nAuthorization: Digest username=\"alice\", response=\"h1\" next=ok\nCookie: sid=c1; theme=dark\nSet-Cookie: sid=c2; HttpOnly\n{\"token\":\"t1\",\"api_key\": \"k1\", \"password\": \"pw1\"} key=k2 secret=\"a\\\"b\"",
            Some(("src/lib.rs", 42, 7)),
            redact_url,
        );
        assert!(record.starts_with("[panic] location=src/lib.rs:42:7 msg="));
        for leaked in [
            "u:p",
            "token=q1",
            "jwt123",
            "dXNlcjpwYXNz",
            "h1",
            "c1",
            "c2",
            "t1",
            "k1",
            "pw1",
            "k2",
            "a\\\"b",
        ] {
            assert!(!record.contains(leaked), "leaked {leaked} in {record}");
        }
        assert!(record.contains("https://[redacted]@example.com/p"));
        assert!(record.contains("next=ok"));

        let boundary = sanitize_panic_payload(
            r#"{"note": "Bearer ", "password": "my_secret"} {"note": "token=", "secret": "s2"} Bearer 中文token"#,
            redact_url,
        );
        assert!(
            !boundary.contains("my_secret")
                && !boundary.contains("s2")
                && !boundary.contains("中文token")
        );
        assert!(boundary.contains(r#""note": "Bearer ""#));

        let long = format!("前缀{}", "中".repeat(300));
        let truncated = sanitize_panic_payload(&long, redact_url);
        assert!(truncated.len() <= 512 && truncated.ends_with("..."));
    }

    #[test]
    fn debug_lock_guard_tracks_reentrancy_flag() {
        assert!(!HOLDING_DEBUG_LOCK.with(Cell::get));
        {
            let _guard = lock_debug_writer();
            assert!(HOLDING_DEBUG_LOCK.with(Cell::get));
        }
        assert!(!HOLDING_DEBUG_LOCK.with(Cell::get));
    }
}
