//! Linux 桌面端的媒体通道：把 [`crate::media::handle_body`] 挂到一个只监听
//! 127.0.0.1 的异步 HTTP/1.1 keep-alive 服务上。
//!
//! 为什么需要它：Tauri 的自定义协议只对 WebView 自己的资源加载生效，而
//! WebKitGTK 的 `<video>` 是交给 GStreamer 播放的，GStreamer 只认 http/https/file
//! 这类常规 URI，直接给它 `hg://localhost` 打不开；同时 WebKitGTK 4.1 默认不提供
//! MediaSource，hls.js 也用不上。Linux 端的播放只能让 GStreamer 的 hlsdemux
//! 原生完成，而它需要一个真正可取的 HTTP 地址——就是这个服务。
//!
//! 端口固定，前端 `src/shared/api/api.ts` 的 `LOCAL` 必须与 [`ORIGIN`] 一致。

use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;

/// 监听端口。前端硬编码同一个值，两边必须同时改。
pub const PORT: u16 = 17650;

/// 前端与 m3u8 分片改写共用的 origin。
pub const ORIGIN: &str = "http://127.0.0.1:17650";

const MAX_CONNECTIONS: usize = 64;
const MAX_HEADERS: usize = 64;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_KEEPALIVE_REQUESTS: usize = 256;
const IDLE_TIMEOUT: Duration = Duration::from_secs(20);
const IO_TIMEOUT: Duration = Duration::from_secs(30);

/// 在 Tauri Tokio 运行时上起异步服务。绑定失败时记日志并退出，本地媒体服务不可用，播放会失败。
pub fn start() {
    tauri::async_runtime::spawn(async {
        let listener = match TcpListener::bind(("127.0.0.1", PORT)).await {
            Ok(listener) => listener,
            Err(err) => {
                eprintln!("[hg] media port {PORT} bind failed: {err}");
                return;
            }
        };
        eprintln!("[hg] media proxy ready: {ORIGIN}");
        let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        loop {
            let Ok(permit) = slots.clone().acquire_owned().await else {
                break;
            };
            let (stream, peer) = match listener.accept().await {
                Ok(conn) => conn,
                Err(err) => {
                    drop(permit);
                    eprintln!("[hg] media proxy accept failed: {err}");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            };
            if !peer.ip().is_loopback() {
                drop(permit);
                continue;
            }
            tokio::spawn(async move {
                let _permit = permit;
                let _ = stream.set_nodelay(true);
                if let Err(err) = serve(stream).await {
                    eprintln!("[hg] media request failed: {err}");
                }
            });
        }
    });
}

enum ReadHead {
    Ready(usize),
    Eof,
    TooLarge,
    BadRequest,
}

async fn read_header_end(stream: &mut TcpStream, buf: &mut Vec<u8>) -> ReadHead {
    let mut scan_from = 0usize;
    loop {
        if let Some(pos) = buf[scan_from..].windows(4).position(|w| w == b"\r\n\r\n") {
            return ReadHead::Ready(scan_from + pos + 4);
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return ReadHead::TooLarge;
        }
        scan_from = buf.len().saturating_sub(3);
        let limit = 2048usize.min(MAX_HEADER_BYTES - buf.len());
        buf.reserve(limit);
        match (&mut *stream).take(limit as u64).read_buf(buf).await {
            Ok(0) => {
                return if buf.is_empty() {
                    ReadHead::Eof
                } else {
                    ReadHead::BadRequest
                };
            }
            Ok(_) => {}
            Err(_) => return ReadHead::BadRequest,
        }
    }
}

fn has_connection_token(value: &str, token: &str) -> bool {
    value
        .split(',')
        .any(|part| part.trim().eq_ignore_ascii_case(token))
}

struct HeaderGuard {
    host_count: usize,
    host_ok: bool,
    origin_count: usize,
    origin_ok: bool,
}

impl HeaderGuard {
    fn new() -> Self {
        Self {
            host_count: 0,
            host_ok: false,
            origin_count: 0,
            origin_ok: true,
        }
    }

    fn observe(&mut self, name: &str, value: &str) {
        if name.eq_ignore_ascii_case("Host") {
            self.host_count += 1;
            self.host_ok = matches!(value, "127.0.0.1:17650" | "localhost:17650");
        } else if name.eq_ignore_ascii_case("Origin") {
            self.origin_count += 1;
            self.origin_ok =
                value.is_empty() || value == "null" || crate::allowed_frontend_origin(value);
        }
    }

    fn allowed(&self) -> bool {
        self.host_count == 1 && self.host_ok && self.origin_count <= 1 && self.origin_ok
    }
}

async fn serve(mut stream: TcpStream) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(2048);
    let mut head_buf = String::with_capacity(384);
    for req_idx in 0..MAX_KEEPALIVE_REQUESTS {
        let read_timeout = if req_idx == 0 { IO_TIMEOUT } else { IDLE_TIMEOUT };
        let header_len = match tokio::time::timeout(
            read_timeout,
            read_header_end(&mut stream, &mut buf),
        )
        .await
        {
            Ok(ReadHead::Ready(len)) => len,
            Ok(ReadHead::Eof) => return Ok(()),
            Ok(ReadHead::TooLarge) => {
                let head = if buf.starts_with(b"HEAD ") { "HEAD" } else { "GET" };
                let _ = write_plain_async(&mut stream, &mut head_buf, head, 431, "request header fields too large").await;
                return Ok(());
            }
            Ok(ReadHead::BadRequest) => {
                if req_idx == 0 && !buf.is_empty() {
                    let head = if buf.starts_with(b"HEAD ") { "HEAD" } else { "GET" };
                    let _ = write_plain_async(&mut stream, &mut head_buf, head, 400, "bad request").await;
                }
                return Ok(());
            }
            Err(_) => {
                if req_idx > 0 && buf.is_empty() {
                    return Ok(());
                }
                let head = if buf.starts_with(b"HEAD ") { "HEAD" } else { "GET" };
                let _ = write_plain_async(&mut stream, &mut head_buf, head, 408, "request timeout").await;
                return Ok(());
            }
        };

        let keep_open = {
            let header_bytes = &buf[..header_len];
            let Ok(text) = std::str::from_utf8(header_bytes) else {
                let _ = write_plain_async(&mut stream, &mut head_buf, "GET", 400, "bad request").await;
                return Ok(());
            };
            let Some(text) = text.strip_suffix("\r\n\r\n") else {
                let _ = write_plain_async(&mut stream, &mut head_buf, "GET", 400, "bad request").await;
                return Ok(());
            };
            let mut lines = text.split("\r\n");
            let Some(request_line) = lines.next() else {
                return Ok(());
            };
            let mut request = request_line.split(' ');
            let (Some(method), Some(target), Some(version), None) = (
                request.next(),
                request.next(),
                request.next(),
                request.next(),
            ) else {
                let head = if request_line.starts_with("HEAD ") { "HEAD" } else { "GET" };
                let _ = write_plain_async(&mut stream, &mut head_buf, head, 400, "bad request").await;
                return Ok(());
            };
            if !matches!(version, "HTTP/1.0" | "HTTP/1.1")
                || !target.starts_with('/')
                || target.contains('#')
                || target.bytes().any(|b| b.is_ascii_control())
            {
                let _ = write_plain_async(&mut stream, &mut head_buf, method, 400, "bad request").await;
                return Ok(());
            }

            let mut range = None;
            let mut range_count = 0;
            let mut if_range = false;
            let mut conn_close = false;
            let mut conn_keep_alive = false;
            let mut guard = HeaderGuard::new();
            let mut header_count = 0;
            let mut invalid_framing = false;
            for line in lines {
                if line.is_empty() {
                    break;
                }
                header_count += 1;
                if header_count > MAX_HEADERS {
                    let _ = write_plain_async(&mut stream, &mut head_buf, method, 431, "request header fields too large").await;
                    return Ok(());
                }
                let Some((name, value)) = line.split_once(':') else {
                    let _ = write_plain_async(&mut stream, &mut head_buf, method, 400, "bad request").await;
                    return Ok(());
                };
                let name = name.trim();
                let value = value.trim();
                if name.eq_ignore_ascii_case("Host") || name.eq_ignore_ascii_case("Origin") {
                    guard.observe(name, value);
                } else if name.eq_ignore_ascii_case("Range") {
                    range_count += 1;
                    range = Some(value);
                } else if name.eq_ignore_ascii_case("If-Range") {
                    if_range = true;
                } else if name.eq_ignore_ascii_case("Connection") {
                    if has_connection_token(value, "close") {
                        conn_close = true;
                    }
                    if has_connection_token(value, "keep-alive") {
                        conn_keep_alive = true;
                    }
                } else if name.eq_ignore_ascii_case("Transfer-Encoding")
                    || (name.eq_ignore_ascii_case("Content-Length") && value != "0")
                {
                    invalid_framing = true;
                }
            }
            if invalid_framing {
                let _ = write_plain_async(&mut stream, &mut head_buf, method, 400, "bad request").await;
                return Ok(());
            }
            if !guard.allowed() {
                let _ = write_plain_async(&mut stream, &mut head_buf, method, 403, "forbidden").await;
                return Ok(());
            }
            if method != "GET" && method != "HEAD" {
                let _ = write_plain_async(&mut stream, &mut head_buf, method, 405, "method not allowed").await;
                return Ok(());
            }

            let (path, query) = match target.split_once('?') {
                Some((path, query)) => (path, query),
                None => (target, ""),
            };
            let range = if method == "GET" && range_count == 1 && !if_range {
                range
            } else {
                None
            };
            let keep_alive = req_idx + 1 < MAX_KEEPALIVE_REQUESTS
                && if version == "HTTP/1.1" {
                    !conn_close
                } else {
                    conn_keep_alive && !conn_close
                };

            let streamed = if path == "/seg" {
                match crate::media_range::open_stream_segment(query, range, method == "HEAD").await {
                    crate::media_range::StreamDecision::Stream(segment) => {
                        let is_head = method == "HEAD";
                        let effective_keep_alive = keep_alive
                            && (is_head
                                || segment.content_length.is_some()
                                || segment.status == tauri::http::StatusCode::NO_CONTENT);
                        format_stream_head_into(&mut head_buf, &segment, effective_keep_alive);
                        let keep = crate::media_range::pump_stream_segment(
                            &mut stream,
                            head_buf.as_bytes(),
                            segment,
                            is_head,
                            effective_keep_alive,
                        )
                        .await?;
                        Some(keep)
                    }
                    crate::media_range::StreamDecision::Buffered(resp) => {
                        write_buffered_response(&mut stream, &mut head_buf, method, resp, keep_alive).await?;
                        None
                    }
                    crate::media_range::StreamDecision::FallbackToBuffered => {
                        let resp = crate::media::handle_body(path, query, ORIGIN, range).await;
                        write_buffered_response(&mut stream, &mut head_buf, method, resp, keep_alive).await?;
                        None
                    }
                }
            } else {
                let resp = crate::media::handle_body(path, query, ORIGIN, range).await;
                write_buffered_response(&mut stream, &mut head_buf, method, resp, keep_alive).await?;
                None
            };

            match streamed {
                Some(keep) => keep,
                None => {
                    if !keep_alive {
                        let _ = stream.shutdown().await;
                        return Ok(());
                    }
                    true
                }
            }
        };

        if !keep_open {
            return Ok(());
        }
        if header_len == buf.len() {
            buf.clear();
        } else {
            buf.drain(..header_len);
        }
    }
    let _ = stream.shutdown().await;
    Ok(())
}

async fn write_buffered_response(
    stream: &mut TcpStream,
    head_buf: &mut String,
    method: &str,
    response: tauri::http::Response<crate::media_range::MediaBody>,
    keep_alive: bool,
) -> std::io::Result<()> {
    let (parts, body) = response.into_parts();
    match tokio::time::timeout(
        IO_TIMEOUT,
        write_response_async(stream, head_buf, method, &parts, body.as_slice(), keep_alive),
    )
    .await
    {
        Ok(res) => res,
        Err(_) => Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "response write timeout",
        )),
    }
}

fn format_stream_head_into(
    head: &mut String,
    segment: &crate::media_range::StreamedSegment,
    keep_alive: bool,
) {
    use std::fmt::Write as _;

    head.clear();
    let no_body = segment.status == tauri::http::StatusCode::NO_CONTENT;
    let _ = write!(
        head,
        "HTTP/1.1 {} {}\r\n",
        segment.status.as_u16(),
        segment.status.canonical_reason().unwrap_or("OK")
    );
    if let Some(len) = (!no_body).then_some(segment.content_length).flatten() {
        let _ = write!(head, "Content-Length: {len}\r\n");
    }
    head.push_str("content-type: ");
    head.push_str(&segment.mime);
    head.push_str("\r\naccess-control-expose-headers: Content-Length, Content-Type, Accept-Ranges, Content-Range\r\nx-content-type-options: nosniff\r\ncache-control: no-store\r\n");
    if segment.accept_ranges {
        head.push_str("accept-ranges: bytes\r\n");
    }
    if let Some(ref cr) = segment.content_range {
        head.push_str("content-range: ");
        head.push_str(cr);
        head.push_str("\r\n");
    }
    head.push_str("Access-Control-Allow-Origin: *\r\n");
    if keep_alive {
        head.push_str("Connection: keep-alive\r\nKeep-Alive: timeout=20\r\n\r\n");
    } else {
        head.push_str("Connection: close\r\n\r\n");
    }
}

fn format_response_head_into(
    head: &mut String,
    parts: &tauri::http::response::Parts,
    body_len: usize,
    keep_alive: bool,
) -> bool {
    use std::fmt::Write as _;

    head.clear();
    let no_body = parts.status == tauri::http::StatusCode::NO_CONTENT;
    let _ = write!(
        head,
        "HTTP/1.1 {} {}\r\n",
        parts.status.as_u16(),
        parts.status.canonical_reason().unwrap_or("OK")
    );
    if !no_body {
        let _ = write!(head, "Content-Length: {body_len}\r\n");
    }
    for (name, value) in parts.headers.iter() {
        // Emit one authoritative framing & CORS header set so WebKit/GStreamer
        // never observes duplicate Content-Length or upstream Transfer-Encoding.
        if matches!(
            name.as_str(),
            "content-length" | "transfer-encoding" | "connection" | "keep-alive" | "access-control-allow-origin"
        ) {
            continue;
        }
        if let Ok(value) = value.to_str() {
            head.push_str(name.as_str());
            head.push_str(": ");
            head.push_str(value);
            head.push_str("\r\n");
        }
    }
    head.push_str("Access-Control-Allow-Origin: *\r\n");
    if keep_alive {
        head.push_str("Connection: keep-alive\r\nKeep-Alive: timeout=20\r\n\r\n");
    } else {
        head.push_str("Connection: close\r\n\r\n");
    }
    no_body
}

async fn write_response_async(
    stream: &mut TcpStream,
    head_buf: &mut String,
    method: &str,
    parts: &tauri::http::response::Parts,
    body: &[u8],
    keep_alive: bool,
) -> std::io::Result<()> {
    let no_body = format_response_head_into(head_buf, parts, body.len(), keep_alive);
    let body_slice = if method != "HEAD" && !no_body {
        body
    } else {
        &[]
    };
    crate::media_range::write_all_vectored(stream, head_buf.as_bytes(), body_slice).await?;
    stream.flush().await
}

fn format_plain_head_into(head: &mut String, status: u16, body_len: usize) {
    use std::fmt::Write as _;

    head.clear();
    let reason = tauri::http::StatusCode::from_u16(status)
        .ok()
        .and_then(|code| code.canonical_reason())
        .unwrap_or("Error");
    let _ = write!(
        head,
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain\r\nContent-Length: {body_len}\r\nConnection: close\r\n\r\n"
    );
}

async fn write_plain_async(
    stream: &mut TcpStream,
    head_buf: &mut String,
    method: &str,
    status: u16,
    message: &str,
) -> std::io::Result<()> {
    let body = message.as_bytes();
    format_plain_head_into(head_buf, status, body.len());
    let body_slice = if method != "HEAD" { body } else { &[] };
    crate::media_range::write_all_vectored(stream, head_buf.as_bytes(), body_slice).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

#[cfg(test)]
fn headers_allowed(headers: &[(&str, &str)]) -> bool {
    let mut guard = HeaderGuard::new();
    for (name, value) in headers {
        guard.observe(name, value);
    }
    guard.allowed()
}

#[cfg(test)]
fn write_response(
    stream: &mut impl std::io::Write,
    method: &str,
    parts: tauri::http::response::Parts,
    body: &[u8],
) -> std::io::Result<()> {
    let mut head = String::with_capacity(320);
    let no_body = format_response_head_into(&mut head, &parts, body.len(), false);
    stream.write_all(head.as_bytes())?;
    if method != "HEAD" && !no_body && !body.is_empty() {
        stream.write_all(body)?;
    }
    stream.flush()
}

#[cfg(test)]
fn write_plain_to(
    stream: &mut impl std::io::Write,
    method: &str,
    status: u16,
    message: &str,
) -> std::io::Result<()> {
    let body = message.as_bytes();
    let mut head = String::with_capacity(160);
    format_plain_head_into(&mut head, status, body.len());
    stream.write_all(head.as_bytes())?;
    if method != "HEAD" {
        stream.write_all(body)?;
    }
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::{write_plain_to, write_response};
    use tauri::http::Response;

    #[test]
    fn duplicate_host_or_origin_headers_are_rejected_and_head_errors_omit_body() {
        assert!(super::headers_allowed(&[("Host", "127.0.0.1:17650")]));
        assert!(!super::headers_allowed(&[
            ("Host", "evil.example"),
            ("Host", "127.0.0.1:17650"),
        ]));
        assert!(!super::headers_allowed(&[
            ("Host", "127.0.0.1:17650"),
            ("Origin", "https://evil.example"),
            ("Origin", "tauri://localhost"),
        ]));
        let mut wire = Vec::new();
        write_plain_to(&mut wire, "HEAD", 403, "forbidden").unwrap();
        let text = String::from_utf8(wire).unwrap();
        assert!(text.contains("Content-Length: 9\r\n"));
        assert!(text.ends_with("\r\n\r\n"));
    }

    #[test]
    fn get_has_one_authoritative_length_and_cors_header() {
        let (parts, body) = Response::builder()
            .header("Content-Length", "999")
            .header("Transfer-Encoding", "chunked")
            .header("Connection", "keep-alive")
            .header("Access-Control-Allow-Origin", "*")
            .header("Content-Type", "application/vnd.apple.mpegurl")
            .body(b"#EXTM3U\n".to_vec())
            .unwrap()
            .into_parts();
        let mut wire = Vec::new();
        write_response(&mut wire, "GET", parts, &body).unwrap();
        let wire = String::from_utf8(wire).unwrap();
        let (head, data) = wire.split_once("\r\n\r\n").unwrap();
        let headers = head.to_ascii_lowercase();
        assert_eq!(headers.matches("content-length:").count(), 1);
        assert!(headers.contains("content-length: 8\r\n"));
        assert_eq!(headers.matches("access-control-allow-origin:").count(), 1);
        assert_eq!(headers.matches("connection:").count(), 1);
        assert!(headers.ends_with("connection: close"));
        assert!(!headers.contains("transfer-encoding:"));
        assert!(headers.contains("content-type: application/vnd.apple.mpegurl"));
        assert_eq!(data, "#EXTM3U\n");
    }

    #[test]
    fn head_keeps_representation_length_without_sending_body() {
        let (parts, body) = Response::builder()
            .status(206)
            .header("Content-Range", "bytes 0-3/20")
            .body(b"data".to_vec())
            .unwrap()
            .into_parts();
        let mut wire = Vec::new();
        write_response(&mut wire, "HEAD", parts, &body).unwrap();
        let wire = String::from_utf8(wire).unwrap();
        assert!(wire.starts_with("HTTP/1.1 206 Partial Content\r\n"));
        assert!(wire.contains("Content-Length: 4\r\n"));
        assert!(wire.contains("content-range: bytes 0-3/20\r\n"));
        assert!(wire.ends_with("\r\n\r\n"));
    }
}
