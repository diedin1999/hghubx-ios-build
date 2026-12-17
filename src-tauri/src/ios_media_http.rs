//! Process-local, capability-protected loopback HTTP media bridge for native
//! `<video>` playback on platforms where `hg://` custom scheme cannot serve
//! direct media cleanly: iOS AVFoundation cannot fetch WKWebView's `hg://`,
//! and HarmonyOS ArkWeb/Chromium ignores HTTP `206`/`Content-Range` on
//! non-HTTP schemes (`hg://`). Exposes only `/hls` and `/seg` (never `/img`
//! or business APIs), and starts only when the first player asks for it.

use crate::media_range::MediaBody;
use ring::rand::{SecureRandom, SystemRandom};
use std::io;
use std::sync::Arc;
use std::time::Duration;
use tauri::http::{HeaderName, HeaderValue, Response, StatusCode};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinHandle;

const MAX_CONNECTIONS: usize = 64;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_HEADERS: usize = 64;
const MAX_KEEPALIVE_REQUESTS: usize = 256;
const HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const IDLE_TIMEOUT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);

static SERVER: Mutex<Option<Running>> = Mutex::const_new(None);

struct Running {
    endpoint: Endpoint,
    task: JoinHandle<()>,
}

#[derive(Clone)]
struct Endpoint {
    host: String,
    capability: String,
    origin: String,
}

impl Endpoint {
    fn new(port: u16) -> Result<Self, String> {
        let mut random = [0_u8; 32];
        SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| crate::i18n_err::key("error.mediaChannelTokenFailed"))?;
        let capability: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let host = format!("127.0.0.1:{port}");
        let origin = format!("http://{host}/{capability}");
        Ok(Self { host, capability, origin })
    }
}

/// A completed listener is replaced on the next call instead of caching its
/// now-unusable address. The mutex also coalesces simultaneous player requests.
pub(crate) async fn origin() -> Result<String, String> {
    let mut state = SERVER.lock().await;
    if let Some(running) = state.as_ref().filter(|running| !running.task.is_finished()) {
        return Ok(running.endpoint.origin.clone());
    }
    let running = start(Handler::Media).await?;
    let origin = running.endpoint.origin.clone();
    *state = Some(running);
    Ok(origin)
}

async fn start(handler: Handler) -> Result<Running, String> {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await
        .map_err(|_| crate::i18n_err::key("error.mediaChannelStartFailed"))?;
    let port = listener
        .local_addr()
        .map_err(|_| crate::i18n_err::key("error.mediaChannelAddrFailed"))?
        .port();
    let endpoint = Endpoint::new(port)?;
    let task = tokio::spawn(listen(listener, endpoint.clone(), handler));
    Ok(Running { endpoint, task })
}

#[derive(Clone)]
enum Handler {
    Media,
    #[cfg(test)]
    Fixture(Arc<std::sync::atomic::AtomicUsize>),
}

impl Handler {
    async fn response(&self, request: &Request<'_>, origin: &str) -> Response<MediaBody> {
        match self {
            Self::Media => crate::media::handle_body(request.path, request.query, origin, request.range).await,
            #[cfg(test)]
            Self::Fixture(calls) => {
                calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let (mime, bytes) = if request.query == "u=playlist" || request.path == "/hls" {
                    ("application/vnd.apple.mpegurl", b"#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI=\"audio.m3u8\"\n#EXTINF:4,\nclip.ts\n".as_slice())
                } else if request.query == "u=nested" {
                    // A sub-playlist is often served with an unhelpful MIME type.
                    ("application/octet-stream", b"#EXTM3U\n#EXTINF:4,\nnested.ts\n".as_slice())
                } else {
                    ("video/mp2t", b"0123456789".as_slice())
                };
                crate::media::fixture_response("https://fixture.example/video/master.m3u8", mime, bytes, origin, request.range)
                    .map(MediaBody::Owned)
            }
        }
    }
}

async fn listen(listener: TcpListener, endpoint: Endpoint, handler: Handler) {
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        // Bound concurrency with awaiting permit before accept so burst spikes
        // queue smoothly in the OS listen backlog instead of silently dropping sockets.
        let Ok(slot) = slots.clone().acquire_owned().await else { break };
        let Ok((stream, peer)) = listener.accept().await else { break };
        if !peer.ip().is_loopback() {
            drop(slot);
            continue;
        }
        let endpoint = endpoint.clone();
        let handler = handler.clone();
        tokio::spawn(async move {
            let _slot = slot;
            let _ = stream.set_nodelay(true);
            let _ = serve(stream, &endpoint, &handler).await;
        });
    }
}

struct Request<'a> {
    head: bool,
    path: &'static str,
    query: &'a str,
    range: Option<&'a str>,
    origin: Option<&'a str>,
    keep_alive: bool,
}

fn app_origin(origin: &str) -> bool {
    if matches!(origin, "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost") {
        return true;
    }
    // A relaxed upstream network policy never relaxes the loopback boundary.
    cfg!(debug_assertions) && url::Url::parse(origin).is_ok_and(|url| {
        url.scheme() == "http" && url.port() == Some(1420)
            && url.host_str().is_some_and(crate::allowed_dev_host)
            && url.origin().ascii_serialization() == origin
    })
}

fn parse_request<'a>(bytes: &'a [u8], endpoint: &Endpoint) -> Result<Request<'a>, u16> {
    let text = std::str::from_utf8(bytes).map_err(|_| 400_u16)?;
    let text = text.strip_suffix("\r\n\r\n").ok_or(400_u16)?;
    let mut lines = text.split("\r\n");
    let mut first = lines.next().ok_or(400_u16)?.split(' ');
    let method = first.next().ok_or(400_u16)?;
    let target = first.next().ok_or(400_u16)?;
    let version = first.next().ok_or(400_u16)?;
    if first.next().is_some() || !matches!(version, "HTTP/1.0" | "HTTP/1.1")
        || !target.starts_with('/') || target.contains('#') || target.bytes().any(|b| b.is_ascii_control())
    {
        return Err(400);
    }
    if !matches!(method, "GET" | "HEAD") { return Err(405); }
    let mut host_count = 0usize;
    let mut host_val: Option<&str> = None;
    let mut origin_count = 0usize;
    let mut origin_val: Option<&str> = None;
    let mut range_count = 0usize;
    let mut range_val: Option<&str> = None;
    let mut if_range = false;
    let mut conn_close = false;
    let mut conn_keep_alive = false;
    for (index, line) in lines.enumerate() {
        if index >= MAX_HEADERS { return Err(431); }
        let (name, value) = line.split_once(':').ok_or(400_u16)?;
        HeaderName::from_bytes(name.as_bytes()).map_err(|_| 400_u16)?;
        let value = value.trim_matches([' ', '\t']);
        HeaderValue::from_str(value).map_err(|_| 400_u16)?;
        if name.eq_ignore_ascii_case("host") {
            host_count += 1;
            host_val = Some(value);
        } else if name.eq_ignore_ascii_case("origin") {
            origin_count += 1;
            origin_val = Some(value);
        } else if name.eq_ignore_ascii_case("range") {
            range_count += 1;
            range_val = Some(value);
        } else if name.eq_ignore_ascii_case("if-range") {
            if_range = true;
        } else if name.eq_ignore_ascii_case("connection") {
            if value.split(',').any(|t| t.trim().eq_ignore_ascii_case("close")) {
                conn_close = true;
            }
            if value.split(',').any(|t| t.trim().eq_ignore_ascii_case("keep-alive")) {
                conn_keep_alive = true;
            }
        } else if name.eq_ignore_ascii_case("transfer-encoding")
            || (name.eq_ignore_ascii_case("content-length") && value != "0")
        {
            return Err(400);
        }
    }
    if host_count != 1 || host_val != Some(endpoint.host.as_str()) { return Err(403); }
    if origin_count > 1 || origin_val.is_some_and(|origin| !app_origin(origin)) {
        return Err(403);
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let path = path
        .strip_prefix('/')
        .and_then(|rest| rest.strip_prefix(endpoint.capability.as_str()))
        .ok_or(404_u16)?;
    let path = match path {
        "/hls" => "/hls",
        "/seg" => "/seg",
        _ => return Err(404),
    };
    let range = if method == "GET" && !if_range && range_count == 1 {
        range_val
    } else {
        None
    };
    let keep_alive = if version == "HTTP/1.1" {
        !conn_close
    } else {
        conn_keep_alive && !conn_close
    };
    Ok(Request {
        head: method == "HEAD",
        path,
        query,
        range,
        origin: origin_val,
        keep_alive,
    })
}

async fn read_headers(stream: &mut TcpStream, buf: &mut Vec<u8>) -> Result<Option<usize>, u16> {
    let mut scan_from = 0usize;
    loop {
        if let Some(pos) = buf[scan_from..].windows(4).position(|part| part == b"\r\n\r\n") {
            return Ok(Some(scan_from + pos + 4));
        }
        if buf.len() >= MAX_HEADER_BYTES { return Err(431); }
        scan_from = buf.len().saturating_sub(3);
        let remaining = 2048usize.min(MAX_HEADER_BYTES - buf.len());
        buf.reserve(remaining);
        let count = (&mut *stream)
            .take(remaining as u64)
            .read_buf(buf)
            .await
            .map_err(|_| 400_u16)?;
        if count == 0 {
            return if buf.is_empty() { Ok(None) } else { Err(400) };
        }
    }
}

fn error_response(status: u16) -> Response<MediaBody> {
    let message = match status {
        400 => "bad request", 403 => "forbidden", 404 => "not found",
        405 => "method not allowed", 408 => "request timeout", 431 => "headers too large",
        _ => "request failed",
    };
    Response::builder().status(status).header("Content-Type", "text/plain")
        .body(MediaBody::Static(message.as_bytes())).expect("fixed HTTP response")
}

async fn serve(mut stream: TcpStream, endpoint: &Endpoint, handler: &Handler) -> io::Result<()> {
    let mut buf = Vec::with_capacity(2048);
    let mut head_buf = String::with_capacity(384);
    for req_idx in 0..MAX_KEEPALIVE_REQUESTS {
        let timeout = if req_idx == 0 { HEADER_TIMEOUT } else { IDLE_TIMEOUT };
        let read = tokio::time::timeout(timeout, read_headers(&mut stream, &mut buf)).await;
        let header_len = match read {
            Ok(Ok(Some(len))) => len,
            Ok(Ok(None)) => return Ok(()),
            Ok(Err(status)) => {
                let head = buf.starts_with(b"HEAD ");
                return write_response(&mut stream, &mut head_buf, head, None, error_response(status), false).await;
            }
            Err(_) => {
                if req_idx > 0 && buf.is_empty() {
                    return Ok(());
                }
                let head = buf.starts_with(b"HEAD ");
                return write_response(&mut stream, &mut head_buf, head, None, error_response(408), false).await;
            }
        };

        let keep_open = {
            let headers = &buf[..header_len];
            // Even a rejected HEAD carries the corresponding GET length, never a body.
            let head = headers.starts_with(b"HEAD ");
            let request = match parse_request(headers, endpoint) {
                Ok(request) => request,
                Err(status) => {
                    return write_response(&mut stream, &mut head_buf, head, None, error_response(status), false).await;
                }
            };
            let keep_alive = request.keep_alive && req_idx + 1 < MAX_KEEPALIVE_REQUESTS;
            let mut handled_stream = false;
            let mut stream_keep = keep_alive;
            if matches!(handler, Handler::Media) && request.path == "/seg" {
                match crate::media_range::open_stream_segment(
                    request.query,
                    request.range,
                    request.head,
                )
                .await
                {
                    crate::media_range::StreamDecision::Stream(segment) => {
                        let effective_keep_alive = keep_alive
                            && (request.head
                                || segment.content_length.is_some()
                                || segment.status == StatusCode::NO_CONTENT);
                        format_stream_head_into(
                            &mut head_buf,
                            &segment,
                            request.origin,
                            effective_keep_alive,
                        );
                        stream_keep = crate::media_range::pump_stream_segment(
                            &mut stream,
                            head_buf.as_bytes(),
                            segment,
                            request.head,
                            effective_keep_alive,
                        )
                        .await?;
                        handled_stream = true;
                    }
                    crate::media_range::StreamDecision::Buffered(response) => {
                        let write_res = tokio::time::timeout(
                            REQUEST_TIMEOUT,
                            write_response(
                                &mut stream,
                                &mut head_buf,
                                request.head,
                                request.origin,
                                response,
                                keep_alive,
                            ),
                        )
                        .await;
                        match write_res {
                            Ok(Ok(())) => {}
                            Ok(Err(err)) => return Err(err),
                            Err(_) => {
                                let _ = stream.shutdown().await;
                                return Ok(());
                            }
                        }
                        handled_stream = true;
                    }
                    crate::media_range::StreamDecision::FallbackToBuffered => {}
                }
            }
            if handled_stream {
                stream_keep
            } else {
                let write_res = tokio::time::timeout(REQUEST_TIMEOUT, async {
                    let response = handler.response(&request, &endpoint.origin).await;
                    write_response(&mut stream, &mut head_buf, request.head, request.origin, response, keep_alive).await
                })
                .await;
                match write_res {
                    Ok(Ok(())) => {}
                    Ok(Err(err)) => return Err(err),
                    Err(_) => {
                        let _ = stream.shutdown().await;
                        return Ok(());
                    }
                }
                keep_alive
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
    stream.shutdown().await
}

fn format_stream_head_into(
    headers: &mut String,
    segment: &crate::media_range::StreamedSegment,
    origin: Option<&str>,
    keep_alive: bool,
) {
    use std::fmt::Write as _;

    headers.clear();
    let no_body = segment.status == StatusCode::NO_CONTENT;
    let _ = write!(
        headers,
        "HTTP/1.1 {} {}\r\n",
        segment.status.as_u16(),
        segment.status.canonical_reason().unwrap_or("Response")
    );
    if let Some(len) = (!no_body).then_some(segment.content_length).flatten() {
        let _ = write!(headers, "Content-Length: {len}\r\n");
    }
    if keep_alive {
        headers.push_str("Connection: keep-alive\r\nKeep-Alive: timeout=20\r\nCache-Control: no-store\r\n");
    } else {
        headers.push_str("Connection: close\r\nCache-Control: no-store\r\n");
    }
    headers.push_str("content-type: ");
    headers.push_str(&segment.mime);
    headers.push_str("\r\naccess-control-expose-headers: Content-Length, Content-Type, Accept-Ranges, Content-Range\r\nx-content-type-options: nosniff\r\n");
    if segment.accept_ranges {
        headers.push_str("accept-ranges: bytes\r\n");
    }
    if let Some(ref cr) = segment.content_range {
        headers.push_str("content-range: ");
        headers.push_str(cr);
        headers.push_str("\r\n");
    }
    if let Some(origin) = origin {
        headers.push_str("Access-Control-Allow-Origin: ");
        headers.push_str(origin);
        headers.push_str("\r\nVary: Origin\r\n");
    }
    headers.push_str("\r\n");
}

async fn write_response(
    stream: &mut TcpStream,
    headers: &mut String,
    head: bool,
    origin: Option<&str>,
    response: Response<MediaBody>,
    keep_alive: bool,
) -> io::Result<()> {
    use std::fmt::Write as _;

    let (parts, body) = response.into_parts();
    let bytes = body.as_slice();
    let status = parts.status;
    let no_body = status == StatusCode::NO_CONTENT;
    headers.clear();
    let _ = write!(
        headers,
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("Response")
    );
    if !no_body {
        let _ = write!(headers, "Content-Length: {}\r\n", bytes.len());
    }
    if keep_alive {
        headers.push_str("Connection: keep-alive\r\nKeep-Alive: timeout=20\r\nCache-Control: no-store\r\n");
    } else {
        headers.push_str("Connection: close\r\nCache-Control: no-store\r\n");
    }
    for (name, value) in &parts.headers {
        if matches!(name.as_str(), "content-length" | "connection" | "keep-alive" | "transfer-encoding" | "cache-control" | "access-control-allow-origin" | "vary") {
            continue;
        }
        if let Ok(value) = value.to_str() {
            headers.push_str(name.as_str());
            headers.push_str(": ");
            headers.push_str(value);
            headers.push_str("\r\n");
        }
    }
    if let Some(origin) = origin {
        headers.push_str("Access-Control-Allow-Origin: ");
        headers.push_str(origin);
        headers.push_str("\r\nVary: Origin\r\n");
    }
    headers.push_str("\r\n");
    let body_slice = if !head && !no_body { bytes } else { &[] };
    crate::media_range::write_all_vectored(stream, headers.as_bytes(), body_slice).await?;
    if keep_alive {
        stream.flush().await
    } else {
        stream.shutdown().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Fixture {
        running: Running,
        calls: Arc<AtomicUsize>,
    }

    impl Fixture {
        async fn new() -> Self {
            let calls = Arc::new(AtomicUsize::new(0));
            let running = start(Handler::Fixture(calls.clone())).await.expect("fixture listener");
            Self { running, calls }
        }

        async fn request(&self, method: &str, route: &str, headers: &str) -> Reply {
            let endpoint = &self.running.endpoint;
            exchange(endpoint, &format!("{method} /{}{route} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n{headers}\r\n", endpoint.capability, endpoint.host)).await
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) { self.running.task.abort(); }
    }

    struct Reply {
        status: u16,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    async fn exchange(endpoint: &Endpoint, raw: &str) -> Reply {
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut stream = TcpStream::connect(&endpoint.host).await.expect("connect fixture");
            stream.write_all(raw.as_bytes()).await.expect("write request");
            let mut bytes = Vec::new();
            stream.read_to_end(&mut bytes).await.expect("read response");
            let split = bytes.windows(4).position(|part| part == b"\r\n\r\n").expect("HTTP headers");
            let text = std::str::from_utf8(&bytes[..split]).unwrap();
            let mut lines = text.split("\r\n");
            let status = lines.next().unwrap().split(' ').nth(1).unwrap().parse().unwrap();
            let headers = lines.map(|line| {
                let (key, value) = line.split_once(':').unwrap();
                (key.to_ascii_lowercase(), value.trim().to_owned())
            }).collect();
            Reply { status, headers, body: bytes[split + 4..].to_vec() }
        }).await.expect("socket request deadline")
    }

    #[tokio::test]
    async fn socket_rejects_bad_capabilities_paths_hosts_and_origins_before_media() {
        let fixture = Fixture::new().await;
        let endpoint = &fixture.running.endpoint;
        for route in ["/img?u=binary", "/other?u=binary", "/seg/extra?u=binary", "/../seg?u=binary"] {
            assert_eq!(fixture.request("GET", route, "").await.status, 404);
        }
        let wrong = format!("GET /wrong/seg?u=binary HTTP/1.1\r\nHost: {}\r\n\r\n", endpoint.host);
        assert_eq!(exchange(endpoint, &wrong).await.status, 404);
        for host in ["localhost:123", "attacker.example", "127.0.0.1"] {
            let request = format!("GET /{}/seg?u=binary HTTP/1.1\r\nHost: {host}\r\n\r\n", endpoint.capability);
            assert_eq!(exchange(endpoint, &request).await.status, 403);
        }
        assert_eq!(fixture.request("GET", "/seg?u=binary", &format!("Host: {}\r\n", endpoint.host)).await.status, 403);
        for headers in ["Origin: https://attacker.example\r\n", "Origin: null\r\n", "Origin: \r\n", "Origin: tauri://localhost\r\nOrigin: tauri://localhost\r\n"] {
            assert_eq!(fixture.request("GET", "/seg?u=binary", headers).await.status, 403);
        }
        assert_eq!(fixture.request("POST", "/seg?u=binary", "").await.status, 405);
        let rejected_head = fixture.request("HEAD", "/other?u=binary", "").await;
        assert_eq!(rejected_head.status, 404);
        assert!(rejected_head.body.is_empty());
        assert_eq!(rejected_head.headers["content-length"], "9");
        assert_eq!(fixture.calls.load(Ordering::SeqCst), 0);
        let native = fixture.request("GET", "/seg?u=binary", "").await;
        assert_eq!(native.status, 200);
        assert!(!native.headers.contains_key("access-control-allow-origin"));
        let app = fixture.request("GET", "/seg?u=binary", "Origin: tauri://localhost\r\n").await;
        assert_eq!(app.status, 200);
        assert_eq!(app.headers["access-control-allow-origin"], "tauri://localhost");
    }

    #[tokio::test]
    async fn socket_missing_u_uses_real_media_handler_without_upstream() {
        let running = start(Handler::Media).await.unwrap();
        for method in ["GET", "HEAD"] {
            let endpoint = &running.endpoint;
            let response = exchange(endpoint, &format!("{method} /{}/hls HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n", endpoint.capability, endpoint.host)).await;
            assert_eq!(response.status, 400);
            assert_eq!(response.headers["content-length"], "9");
            assert_eq!(response.body.as_slice(), if method == "HEAD" { b"".as_slice() } else { b"missing u".as_slice() });
        }
        running.task.abort();
    }

    #[tokio::test]
    async fn socket_range_head_and_conditional_requests_follow_media_semantics() {
        let fixture = Fixture::new().await;
        let partial = fixture.request("GET", "/seg?u=binary", "Range: bytes=2-5\r\n").await;
        assert_eq!(partial.status, 206);
        assert_eq!(partial.body, b"2345");
        assert_eq!(partial.headers["content-range"], "bytes 2-5/10");
        assert_eq!(partial.headers["content-length"], "4");
        for headers in ["Range: bytes=0-1\r\nIf-Range: \"etag\"\r\n", "Range: bytes=0-1\r\nRange: bytes=2-3\r\n", "Range: bytes=0-1,4-5\r\n", "Range: bytes=invalid\r\n"] {
            let full = fixture.request("GET", "/seg?u=binary", headers).await;
            assert_eq!(full.status, 200);
            assert_eq!(full.body, b"0123456789");
            assert!(!full.headers.contains_key("content-range"));
        }
        let head = fixture.request("HEAD", "/seg?u=binary", "Range: bytes=2-5\r\n").await;
        assert_eq!(head.status, 200);
        assert!(head.body.is_empty());
        assert_eq!(head.headers["content-length"], "10");
        assert!(!head.headers.contains_key("content-range"));
        let unsatisfiable = fixture.request("GET", "/seg?u=binary", "Range: bytes=20-\r\n").await;
        assert_eq!(unsatisfiable.status, 416);
        assert!(unsatisfiable.body.is_empty());
        assert_eq!(unsatisfiable.headers["content-range"], "bytes */10");
    }

    #[tokio::test]
    async fn socket_playlists_remain_complete_and_keep_capability_in_nested_urls() {
        let fixture = Fixture::new().await;
        let prefix = format!("{}/seg?u=", fixture.running.endpoint.origin);
        for route in ["/hls?u=playlist", "/seg?u=playlist", "/seg?u=nested"] {
            let full = fixture.request("GET", route, "Range: bytes=0-1\r\n").await;
            assert_eq!(full.status, 200);
            assert!(!full.headers.contains_key("content-range"));
            assert!(!full.headers.contains_key("accept-ranges"));
            let body = std::str::from_utf8(&full.body).unwrap();
            assert!(body.starts_with("#EXTM3U\n"));
            assert!(body.contains(&prefix));
            assert!(!body.contains("URI=\"audio.m3u8\""));
            assert_eq!(full.headers["content-length"], full.body.len().to_string());
            let head = fixture.request("HEAD", route, "Range: bytes=0-1\r\n").await;
            assert_eq!(head.status, 200);
            assert!(head.body.is_empty());
            assert_eq!(head.headers["content-length"], full.headers["content-length"]);
        }
    }

    #[tokio::test]
    async fn socket_rejects_oversized_and_ambiguous_headers() {
        let fixture = Fixture::new().await;
        let endpoint = &fixture.running.endpoint;
        // Hit the limit without leaving unread data that would reset the socket
        // on close and hide its 431 response on some operating systems.
        let mut oversized = format!("GET /{}/seg?u=binary HTTP/1.1\r\nHost: {}\r\nX-Long: ", endpoint.capability, endpoint.host);
        oversized.push_str(&"x".repeat(MAX_HEADER_BYTES - oversized.len()));
        assert_eq!(exchange(endpoint, &oversized).await.status, 431);
        let many = "X-Header: value\r\n".repeat(MAX_HEADERS);
        assert_eq!(fixture.request("GET", "/seg?u=binary", &many).await.status, 431);
        for headers in ["Transfer-Encoding: chunked\r\n", "Content-Length: 1\r\n", "Host : example\r\n", " folded: value\r\n"] {
            assert_eq!(fixture.request("GET", "/seg?u=binary", headers).await.status, 400);
        }
        assert_eq!(fixture.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn origin_is_shared_and_restarts_after_listener_exit() {
        let (first, simultaneous) = tokio::join!(origin(), origin());
        let first = first.unwrap();
        assert_eq!(first, simultaneous.unwrap());
        let old = SERVER.lock().await.take().unwrap();
        assert_eq!(old.endpoint.capability.len(), 64);
        old.task.abort();
        let _ = old.task.await;
        // Keep the finished listener in state to exercise the recovery branch.
        let finished = tokio::spawn(async {});
        while !finished.is_finished() { tokio::task::yield_now().await; }
        *SERVER.lock().await = Some(Running { endpoint: old.endpoint, task: finished });
        let second = origin().await.unwrap();
        assert_ne!(first, second);
        SERVER.lock().await.take().unwrap().task.abort();
    }
}
