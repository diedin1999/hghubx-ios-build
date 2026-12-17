fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").ok();
    if target_os.as_deref() == Some("ios") {
        println!("cargo:rerun-if-changed=src/ios_duo_fold.m");
        println!("cargo:rerun-if-changed=src/ios_file_open.m");
        println!("cargo:rerun-if-changed=src/ios_media_session.m");
        println!("cargo:rerun-if-changed=src/ios_browser_fetch.m");
        cc::Build::new()
            .file("src/ios_duo_fold.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_duo_fold");
        cc::Build::new()
            .file("src/ios_file_open.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_file_open");
        cc::Build::new()
            .file("src/ios_media_session.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_media_session");
        cc::Build::new()
            .file("src/ios_browser_fetch.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_browser_fetch");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=AVFAudio");
        println!("cargo:rustc-link-lib=framework=WebKit");
    } else if target_os.as_deref() == Some("macos") {
        println!("cargo:rerun-if-changed=src/macos_browser_fetch.m");
        cc::Build::new()
            .file("src/macos_browser_fetch.m")
            .flag("-fobjc-arc")
            .compile("hghubx_macos_browser_fetch");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
    tauri_build::build()
}
