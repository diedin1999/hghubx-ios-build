//! Detect how the currently running program was installed without trusting a
//! WebView hint, file extension supplied by the caller, or distribution guess.

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    #[cfg(target_os = "windows")]
    Nsis,
    #[cfg(target_os = "macos")]
    App,
    #[cfg(target_os = "linux")]
    Deb,
    #[cfg(target_os = "linux")]
    Rpm,
}

impl Kind {
    pub(super) fn name(self) -> &'static str {
        match self {
            #[cfg(target_os = "windows")]
            Self::Nsis => "nsis",
            #[cfg(target_os = "macos")]
            Self::App => "app",
            #[cfg(target_os = "linux")]
            Self::Deb => "deb",
            #[cfg(target_os = "linux")]
            Self::Rpm => "rpm",
        }
    }

    pub(super) fn platform(self) -> &'static str {
        match self {
            #[cfg(target_os = "windows")]
            Self::Nsis => "windows-x86_64-nsis",
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            Self::App => "darwin-aarch64-app",
            #[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
            Self::App => "darwin-x86_64-app",
            #[cfg(target_os = "linux")]
            Self::Deb => "linux-x86_64-deb",
            #[cfg(target_os = "linux")]
            Self::Rpm => "linux-x86_64-rpm",
        }
    }

    pub(super) fn filename(self, version: &str) -> String {
        let suffix = match self {
            #[cfg(target_os = "windows")]
            Self::Nsis => "x64-setup.exe",
            #[cfg(target_os = "macos")]
            Self::App => "universal.app.tar.gz",
            #[cfg(target_os = "linux")]
            Self::Deb => "amd64.deb",
            #[cfg(target_os = "linux")]
            Self::Rpm => "x86_64.rpm",
        };
        format!("HGhubX_{version}_{suffix}")
    }
}

#[cfg(target_os = "windows")]
pub(super) fn detect() -> Option<Kind> {
    use std::path::{Path, PathBuf};
    use tauri::utils::{config::BundleType, platform::bundle_type};
    use winreg::{enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY}, RegKey};

    fn canonical_setting(value: String) -> Option<PathBuf> {
        let raw = value.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(&value);
        let path = Path::new(raw);
        (path.is_absolute() && !raw.contains('"')).then(|| path.canonicalize().ok()).flatten()
    }

    if !cfg!(target_arch = "x86_64") || bundle_type() != Some(BundleType::Nsis) { return None; }
    let current = std::env::current_exe().ok()?.canonicalize().ok()?;
    let folder = current.parent()?;
    let uninstaller = folder.join("uninstall.exe").canonicalize().ok()?;
    if !uninstaller.is_file() || uninstaller.parent() != Some(folder) { return None; }
    let key_path = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\HGhubX";
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
            let Ok(reg) = RegKey::predef(hive).open_subkey_with_flags(key_path, KEY_READ | view) else { continue };
            if reg.get_value::<String, _>("DisplayName").ok().as_deref() == Some("HGhubX")
                && reg.get_value::<String, _>("DisplayVersion").ok().as_deref() == Some(env!("CARGO_PKG_VERSION"))
                && reg.get_value::<String, _>("MainBinaryName").as_deref()
                    .is_ok_and(|filename| filename.eq_ignore_ascii_case("hghubx.exe"))
                && reg.get_value::<u32, _>("NoModify").ok() == Some(1)
                && reg.get_value::<u32, _>("NoRepair").ok() == Some(1)
                && reg.get_value::<String, _>("InstallLocation").ok().and_then(canonical_setting).as_deref() == Some(folder)
                && reg.get_value::<String, _>("DisplayIcon").ok().and_then(canonical_setting).as_deref() == Some(current.as_path())
                && reg.get_value::<String, _>("UninstallString").ok().and_then(canonical_setting).as_deref() == Some(uninstaller.as_path())
            {
                return Some(Kind::Nsis);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
pub(super) fn detect() -> Option<Kind> {
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    // Not a loose binary, a Gatekeeper-translocated copy, or the DMG copy.
    if macos.file_name()? != "MacOS" || contents.file_name()? != "Contents"
        || bundle.extension()? != "app" || bundle.starts_with("/Volumes")
        || bundle.components().any(|part| part.as_os_str() == "AppTranslocation")
    {
        return None;
    }
    let info = plist::Value::from_file(contents.join("Info.plist")).ok()?;
    let info = info.as_dictionary()?;
    if info.get("CFBundleIdentifier")?.as_string()? == "com.hghubx.app"
        && info.get("CFBundleExecutable")?.as_string()? == exe.file_name()?.to_str()?
        && info.get("CFBundleShortVersionString")?.as_string()? == env!("CARGO_PKG_VERSION")
    {
        Some(Kind::App)
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
const DPKG: &str = "/usr/bin/dpkg";
#[cfg(target_os = "linux")]
const DPKG_QUERY: &str = "/usr/bin/dpkg-query";
#[cfg(target_os = "linux")]
const RPM: &str = "/usr/bin/rpm";
#[cfg(target_os = "linux")]
const PKEXEC: &str = "/usr/bin/pkexec";

#[cfg(target_os = "linux")]
pub(super) fn detect() -> Option<Kind> {
    use std::{path::Path, process::Command};

    fn query(program: &str, args: &[&str]) -> Option<String> {
        let output = Command::new(program).args(args).env("LC_ALL", "C").output().ok()?;
        output.status.success().then(|| String::from_utf8(output.stdout).ok()).flatten()
    }

    if !cfg!(target_arch = "x86_64") || !Path::new(PKEXEC).is_file() { return None; }
    const EXECUTABLE: &str = "/usr/bin/hghubx";
    if std::env::current_exe().ok()?.canonicalize().ok()? != Path::new(EXECUTABLE).canonicalize().ok()? {
        return None;
    }
    let build_version = env!("CARGO_PKG_VERSION");
    let deb = Path::new(DPKG).is_file() && query(DPKG_QUERY, &["-S", EXECUTABLE])
        .is_some_and(|output| output.trim() == "h-ghub-x: /usr/bin/hghubx")
        && query(DPKG_QUERY, &["-W", "-f=${Status}\n${Version}\n${Architecture}\n", "h-ghub-x"])
        .is_some_and(|output| output.lines().eq(["install ok installed", build_version, "amd64"]));
    let rpm = query(RPM, &["-qf", "--qf", "%{NAME}\n%{VERSION}\n%{ARCH}\n", EXECUTABLE]).is_some_and(|output| {
        let mut lines = output.lines();
        lines.next().is_some_and(|name| name.eq_ignore_ascii_case("hghubx") || name == "h-ghub-x")
            && lines.eq([build_version, "x86_64"])
    });
    match (deb, rpm) {
        (true, false) => Some(Kind::Deb),
        (false, true) => Some(Kind::Rpm),
        _ => None,
    }
}

pub(super) fn install(
    kind: Kind,
    update: tauri_plugin_updater::Update,
    bytes: Vec<u8>,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        // Never use the plugin's Linux install fallback: it collects a sudo
        // password in app-managed subprocess pipes. polkit owns authorization.
        let _ = update;
        install_linux(kind, &bytes)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = kind;
        // Another installer may have replaced the on-disk bundle while this
        // process still runs its original Mach-O image.
        #[cfg(target_os = "macos")]
        if detect() != Some(Kind::App) {
            return Err(crate::i18n_err::key("error.updateInstallChanged"));
        }
        update
            .install(bytes)
            .map_err(|_| crate::i18n_err::key("error.updateSystemInstallIncomplete"))
    }
}

#[cfg(target_os = "linux")]
fn install_linux(kind: Kind, bytes: &[u8]) -> Result<(), String> {
    use std::{fs::File, io::Write, os::fd::{AsRawFd, FromRawFd}, process::{Command, Stdio}};

    let (program, options): (&str, &[&str]) = match kind {
        // The package database can change while polkit awaits authorization.
        Kind::Deb => (DPKG, &["--refuse-downgrade", "--install"]),
        // rpm --upgrade rejects an older EVR unless explicitly overridden.
        Kind::Rpm => (RPM, &["--upgrade"]),
    };
    // A sealed anonymous file ensures the system package manager sees the
    // verified bytes, even across the authorization prompt or a path race.
    let raw = unsafe { libc::memfd_create(c"hghubx-update".as_ptr(), libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING) };
    if raw < 0 { return Err(crate::i18n_err::key("error.updateLinuxPrepareFailed")); }
    // SAFETY: ownership of the newly allocated fd is transferred exactly once.
    let mut payload = unsafe { File::from_raw_fd(raw) };
    payload.write_all(bytes).map_err(|_| crate::i18n_err::key("error.updateLinuxPrepareFailed"))?;
    let seals = libc::F_SEAL_SEAL | libc::F_SEAL_SHRINK | libc::F_SEAL_GROW | libc::F_SEAL_WRITE;
    if unsafe { libc::fcntl(payload.as_raw_fd(), libc::F_ADD_SEALS, seals) } < 0 {
        return Err(crate::i18n_err::key("error.updateLinuxPrepareFailed"));
    }
    let path = format!("/proc/{}/fd/{}", std::process::id(), payload.as_raw_fd());
    let status = Command::new(PKEXEC).args(["--disable-internal-agent", program])
        .args(options).args(["--", &path])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .status().map_err(|_| crate::i18n_err::key("error.updateLinuxAuthDialogFailed"))?;
    if status.success() {
        Ok(())
    } else if matches!(status.code(), Some(126 | 127)) {
        Err(crate::i18n_err::key("error.updateLinuxAuthDenied"))
    } else {
        Err(crate::i18n_err::key("error.updateLinuxInstallFailed"))
    }
}
