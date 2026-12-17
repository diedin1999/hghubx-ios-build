//! Linux single-instance Wayland activation token forwarding and window focus.
//!
//! `tauri-plugin-single-instance` only forwards `(argv, cwd)` over session D-Bus
//! (`org.SingleInstance.DBus.ExecuteCallback`), dropping the `XDG_ACTIVATION_TOKEN` /
//! `DESKTOP_STARTUP_ID` passed by `xdg-desktop-portal` (`OpenURI`) or `gio-launch-desktop`
//! to the ephemeral second process. On GNOME/KDE Wayland, calling `gtk_window_present()`
//! without that token is blocked by focus-stealing prevention.
//!
//! This module forwards the sanitized activation token alongside CLI arguments before GTK
//! or Tauri initializes, and applies it to the primary `"main"` GTK window via
//! `gtk_window_set_startup_id()` right before `present()` on the GTK main thread.

use tauri::Manager;

const SINGLE_INSTANCE_DBUS_NAME: &str = "com.hghubx.app.SingleInstance";
const SINGLE_INSTANCE_DBUS_PATH: &str = "/com/hghubx/app/SingleInstance";
const SINGLE_INSTANCE_DBUS_INTERFACE: &str = "org.SingleInstance.DBus";
const SINGLE_INSTANCE_DBUS_METHOD: &str = "ExecuteCallback";
const ACTIVATION_TOKEN_ARG_PREFIX: &str = "--hg-activation-token=";
const MAX_ACTIVATION_TOKEN_BYTES: usize = 256;

fn sanitize_activation_token(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_ACTIVATION_TOKEN_BYTES
        || !trimmed.bytes().all(|b| (0x20..=0x7e).contains(&b))
    {
        return None;
    }
    Some(trimmed)
}

fn current_env_activation_token() -> Option<String> {
    for key in ["XDG_ACTIVATION_TOKEN", "DESKTOP_STARTUP_ID"] {
        if let Ok(value) = std::env::var(key) {
            if let Some(clean) = sanitize_activation_token(&value) {
                return Some(clean.to_owned());
            }
        }
    }
    None
}

fn build_forwarded_argv(
    raw_args: impl IntoIterator<Item = String>,
    token: Option<&str>,
) -> Vec<String> {
    let mut iter = raw_args.into_iter();
    let mut forwarded = Vec::new();
    if let Some(bin) = iter.next() {
        forwarded.push(bin);
    }
    for arg in iter {
        if !arg.starts_with(ACTIVATION_TOKEN_ARG_PREFIX) {
            forwarded.push(arg);
        }
    }
    if let Some(clean) = token.and_then(sanitize_activation_token) {
        forwarded.push(format!("{ACTIVATION_TOKEN_ARG_PREFIX}{clean}"));
    }
    forwarded
}

/// Strips any internal activation-token flag from `argv[1..]` and returns the
/// sanitized token alongside the remaining user/OS arguments.
pub(crate) fn extract_activation_token(argv: &[String]) -> (Option<String>, Vec<&str>) {
    let mut token = None;
    let mut clean_args = Vec::with_capacity(argv.len().saturating_sub(1));
    for arg in argv.iter().skip(1) {
        if let Some(raw_token) = arg.strip_prefix(ACTIVATION_TOKEN_ARG_PREFIX) {
            if let Some(clean) = sanitize_activation_token(raw_token) {
                token = Some(clean.to_owned());
            }
        } else {
            clean_args.push(arg.as_str());
        }
    }
    (token, clean_args)
}

/// Attempts to forward CLI arguments (plus any Wayland/X11 startup activation token)
/// directly to an already-running primary HGhubX instance over session D-Bus.
///
/// Returns `true` only when the primary instance accepted the call, allowing the
/// ephemeral second process to exit immediately without initializing GPU probes or GTK.
pub fn try_forward_to_running_instance() -> bool {
    let Ok(connection) = zbus::blocking::Connection::session() else {
        return false;
    };
    let token = current_env_activation_token();
    let argv = build_forwarded_argv(
        std::env::args_os().map(|arg| arg.to_string_lossy().into_owned()),
        token.as_deref(),
    );
    let cwd = std::env::current_dir()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();

    connection
        .call_method(
            Some(SINGLE_INSTANCE_DBUS_NAME),
            SINGLE_INSTANCE_DBUS_PATH,
            Some(SINGLE_INSTANCE_DBUS_INTERFACE),
            SINGLE_INSTANCE_DBUS_METHOD,
            &(argv, cwd),
        )
        .is_ok()
}

/// Raises and focuses the `"main"` GTK window on the main thread, supplying the
/// forwarded Wayland `XDG_ACTIVATION_TOKEN` / `DESKTOP_STARTUP_ID` when present.
pub(crate) fn focus_main_window(app: &tauri::AppHandle, activation_token: Option<String>) {
    let handle = app.clone();
    let fallback_handle = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        let Some(win) = handle.get_webview_window("main") else {
            return;
        };
        let _ = win.unminimize();
        let _ = win.show();
        if let Ok(gtk_win) = win.gtk_window() {
            use gtk::prelude::{GtkWindowExt, WidgetExt};
            gtk_win.deiconify();
            gtk_win.show();
            if let Some(token) = activation_token
                .as_deref()
                .and_then(sanitize_activation_token)
            {
                gtk_win.set_startup_id(token);
                gtk_win.present();
                return;
            }
            gtk_win.present();
            if !gtk_win.is_active() {
                let _ = win.request_user_attention(Some(tauri::UserAttentionType::Informational));
            }
            return;
        }
        let _ = win.set_focus();
        if activation_token.is_none() && !win.is_focused().unwrap_or(false) {
            let _ = win.request_user_attention(Some(tauri::UserAttentionType::Informational));
        }
    });
    if scheduled.is_err() {
        if let Some(win) = fallback_handle.get_webview_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}
