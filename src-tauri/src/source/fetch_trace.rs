//! Opt-in source call and browser read stages. Only fixed labels and derived scalars.

use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn next_id() -> u64 {
    NEXT_ID.fetch_add(1, Ordering::Relaxed)
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Call {
    id: u64,
    operation: &'static str,
    mode: &'static str,
    interactive_allowed: bool,
    page_class: Option<&'static str>,
}

impl Call {
    pub(super) fn start(
        method: &str,
        input: &Value,
        browser_mode: bool,
        interactive_allowed: bool,
    ) -> Option<Self> {
        if !crate::playback_log::enabled() {
            return None;
        }
        let operation = match method {
            "home" => "home",
            "detail" => "detail",
            "playback" => "playback",
            "originalVideos" => "original_videos",
            "categories" => "categories",
            "category" => "category",
            "topics" => "topics",
            "topic" => "topic",
            "tagVideos" => "tag_videos",
            "rank" => "rank",
            "search" => "search",
            "searchHot" => "search_hot",
            "related" => "related",
            "postPlayback" => "post_playback",
            _ => return None,
        };
        let page_class =
            (operation == "home").then(|| match input.get("page").and_then(Value::as_u64) {
                Some(1) => "first",
                Some(2..) => "later",
                _ => "unknown",
            });
        Some(Self {
            id: next_id(),
            operation,
            mode: if browser_mode { "browser" } else { "http" },
            interactive_allowed,
            page_class,
        })
    }

    pub(super) fn new_read(self) -> Read {
        Read::new(Some(self))
    }

    fn fields(self, data: &mut Value) {
        data["call_id"] = self.id.into();
        data["operation"] = self.operation.into();
    }

    pub(super) fn finish(self, started: Instant, result: &Result<Value, String>) {
        let mut data = json!({
            "stage": "finish",
            "mode": self.mode,
            "interactive_allowed": self.interactive_allowed,
            "elapsed_ms": started.elapsed().as_millis() as u64,
            "outcome": outcome(result),
        });
        if let Some(page_class) = self.page_class {
            data["page_class"] = page_class.into();
        }
        if let Some(items) = result
            .as_ref()
            .ok()
            .and_then(|v| v.get("items"))
            .and_then(Value::as_array)
        {
            data["item_count"] = items.len().into();
        }
        self.fields(&mut data);
        crate::playback_log::record("source.call", data);
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Read {
    call: Option<Call>,
    id: u64,
    execution_id: Option<u64>,
}

impl Read {
    fn new(call: Option<Call>) -> Self {
        Self {
            call,
            id: next_id(),
            execution_id: None,
        }
    }

    pub(super) fn for_request(call: Option<Call>) -> Option<Self> {
        crate::playback_log::enabled().then(|| Self::new(call))
    }

    pub(super) fn begin_execution(read: Option<Self>) -> Option<Self> {
        let mut read = read.or_else(|| Self::for_request(None))?;
        read.execution_id = Some(next_id());
        Some(read)
    }

    pub(super) fn id(self) -> u64 {
        self.id
    }
}

pub(super) enum Stage {
    Http,
    Queue,
    CoalesceJoin,
    CoalesceShared,
    Fast,
    Navigation,
    FirstNormal,
    FullPage,
    VerificationShown,
    ManualCapture,
    HttpUpgrade,
    Finish,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Queue => "queue",
            Self::CoalesceJoin => "coalesce_join",
            Self::CoalesceShared => "coalesce_shared",
            Self::Fast => "fast",
            Self::Navigation => "navigation",
            Self::FirstNormal => "first_normal",
            Self::FullPage => "full_page",
            Self::VerificationShown => "verification_shown",
            Self::ManualCapture => "manual_capture",
            Self::HttpUpgrade => "http_upgrade",
            Self::Finish => "finish",
        }
    }
}

pub(super) fn record(read: Option<Read>, stage: Stage, details: impl FnOnce() -> Value) {
    if !crate::playback_log::enabled() {
        return;
    }
    let Some(read) = read else {
        return;
    };
    let mut data = details();
    if let Some(call) = read.call {
        call.fields(&mut data);
    }
    data["stage"] = stage.label().into();
    data["read_id"] = read.id.into();
    if let Some(execution_id) = read.execution_id {
        data["execution_id"] = execution_id.into();
    }
    crate::playback_log::record("source.read", data);
}

pub(super) fn outcome<T>(result: &Result<T, String>) -> &'static str {
    match result {
        Ok(_) => "ok",
        Err(err) => error_outcome(err),
    }
}

pub(super) fn error_outcome(err: &str) -> &'static str {
    match err.split_once(':').map_or(err, |(code, _)| code) {
        "SRC_COOKIE_REQUIRED"
        | "SRC_SITE_VERIFY"
        | "error.sourceBrowserFetchNeedsVerification"
        | "error.sourceBrowserFetchInteractiveUnsupportedTv" => "site_access",
        "SRC_CANCELLED" | "error.sourceBrowserFetchCancelled" => "cancelled",
        "NET_TIMEOUT" | "SRC_TIMEOUT" | "error.sourceBrowserFetchTimeout" => "timeout",
        "SRC_PARSE_BODY_LIMIT" => "body_limit",
        _ => "error",
    }
}
