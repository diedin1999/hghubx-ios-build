#!/usr/bin/env node
/**
 * 仅在 HarmonyOS CI 构建 job 中临时切换 Tauri OpenHarmony 依赖与能力配置。
 *
 * 为什么不直接写死在主线 Cargo.toml：
 *   Windows / macOS / Linux / Android / iOS 均使用官方 crates.io Tauri 2 稳定版及 Cargo.lock；
 *   OpenHarmony 目标（aarch64-unknown-linux-ohos）目前依赖社区 feat-openharmony 分支（Tauri 2.10.3），
 *   且不支持 `core:app:allow-exit` 能力项。此脚本仅在 CI 的 harmonyos job 工作目录临时改写，
 *   保持主线零分叉且不影响其余平台构建。
 */
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const cargoPath = path.join(root, "src-tauri", "Cargo.toml");
const lockPath = path.join(root, "src-tauri", "Cargo.lock");
const capPath = path.join(root, "src-tauri", "capabilities", "default.json");
const confPath = path.join(root, "src-tauri", "tauri.conf.json");

function replaceRequired(text, pattern, replacement, label) {
  if (!pattern.test(text)) {
    throw new Error(`[patch-ohos] 未匹配到预期段落：${label}`);
  }
  return text.replace(pattern, replacement);
}

let cargo = fs.readFileSync(cargoPath, "utf8");
if (!cargo.includes('git = "https://github.com/richerfu/tauri"')) {
  cargo = replaceRequired(
    cargo,
    /^tauri-build\s*=\s*\{[^}\n]*\}/m,
    'tauri-build = { git = "https://github.com/richerfu/tauri", branch = "feat-openharmony", features = [] }',
    "tauri-build",
  );
  cargo = replaceRequired(
    cargo,
    /^tauri\s*=\s*\{[^}\n]*\}/m,
    'tauri = { git = "https://github.com/richerfu/tauri", branch = "feat-openharmony", features = [] }',
    "tauri",
  );
  cargo = replaceRequired(
    cargo,
    /^tauri-plugin-opener\s*=\s*[^\n]+/m,
    'tauri-plugin-opener = { git = "https://github.com/richerfu/plugins-workspace", branch = "feat-openharmony" }',
    "tauri-plugin-opener",
  );
  cargo = replaceRequired(
    cargo,
    /^tauri-plugin-clipboard-manager\s*=\s*[^\n]+/m,
    'tauri-plugin-clipboard-manager = { git = "https://github.com/richerfu/plugins-workspace", branch = "feat-openharmony" }',
    "tauri-plugin-clipboard-manager",
  );
}

// Cargo 解析锁文件时会求值全部 target 依赖；桌面端 deep-link / single-instance / updater
// 会引入 crates.io 的 Tauri，与 OpenHarmony 分支的 Tauri 触发 native links = "Tauri" 冲突。
cargo = cargo.replace(
  /\n?\[target\.'cfg\(not\(any\(target_os = "android", target_os = "ios", target_env = "ohos"\)\)\)'\.dependencies\][\s\S]*?(?=\n\[)/,
  "",
);

// 只剥离 updater 这一项，不删除同一个 target 段的其他依赖。
cargo = cargo.replace(/^[ \t]*tauri-plugin-updater[ \t]*=[^\r\n]*(?:\r?\n|$)/gm, "");

if (!cargo.includes('[target.\'cfg(target_env = "ohos")\'.dependencies]')) {
  // 锁定全套 ohos-*-binding 与传递依赖的 ohos-*-sys 精确版本（传递依赖用 default-features = false
  // 避免额外开启高 API 级别特性），防止 crates.io 发布 0.1.x/0.0.x 新版（如 ohos-arkui-sys 0.1.8
  // 将 ohos-udmf-sys 从 0.0.5 升至 0.0.6）时因 Cargo 0.0.x 视为破坏性版本而在同一依赖图中引入双份
  // sys crate，引发 ohos-arkui-binding E0308 同名类型冲突。
  const ohosDeps = `[target.'cfg(target_env = "ohos")'.dependencies]
napi-ohos = "1.2"
napi-derive-ohos = "1.2"
ohos-accessibility-binding = "=0.2.0"
ohos-arkui-binding = "=0.6.2"
ohos-arkui-input-binding = "=0.2.0"
ohos-image-native-binding = "=0.0.8"
ohos-ime-binding = "=0.4.0"
ohos-pasteboard-binding = "=0.0.8"
ohos-udmf-binding = "=0.0.8"
ohos-web-binding = "=0.3.2"
ohos-window-manager-binding = "=0.1.2"
ohos-xcomponent-binding = "=0.6.1"
ohos-accessibility-sys = { version = "=0.0.7", default-features = false }
ohos-arkui-input-sys = { version = "=0.1.5", default-features = false }
ohos-arkui-sys = { version = "=0.1.7", default-features = false }
ohos-device-binding = { version = "=0.1.0", default-features = false }
ohos-device-sys = { version = "=0.1.0", default-features = false }
ohos-display-binding = { version = "=0.1.6", default-features = false }
ohos-display-sys = { version = "=0.1.4", default-features = false }
ohos-drawing-binding = { version = "=0.2.10", default-features = false }
ohos-enum-derive = { version = "=0.1.3", default-features = false }
ohos-fileuri-binding = { version = "=0.1.0", default-features = false }
ohos-fileuri-sys = { version = "=0.1.0", default-features = false }
ohos-hilog-binding = { version = "=0.2.6", default-features = false }
ohos-hilogs-sys = { version = "=0.1.4", default-features = false }
ohos-image-binding = { version = "=0.1.5", default-features = false }
ohos-image-native-sys = { version = "=0.0.5", default-features = false }
ohos-image-sys = { version = "=0.0.5", default-features = false }
ohos-init-binding = { version = "=0.1.4", default-features = false }
ohos-init-sys = { version = "=0.1.4", default-features = false }
ohos-input-method-sys = { version = "=0.2.4", default-features = false }
ohos-multi-modal-input-sys = { version = "=0.1.3", default-features = false }
ohos-native-buffer-binding = { version = "=0.2.8", default-features = false }
ohos-native-buffer-sys = { version = "=0.1.4", default-features = false }
ohos-native-drawing-sys = { version = "=0.2.4", default-features = false }
ohos-native-pasteboard-sys = { version = "=0.1.5", default-features = false }
ohos-native-vsync-sys = { version = "=0.1.4", default-features = false }
ohos-native-window-manager-sys = { version = "=0.1.2", default-features = false }
ohos-native-window-sys = { version = "=0.1.4", default-features = false }
ohos-resource-manager-binding = { version = "=0.3.7", default-features = false }
ohos-resource-manager-sys = { version = "=0.3.4", default-features = false }
ohos-udmf-sys = { version = "=0.0.5", default-features = false }
ohos-vsync-binding = { version = "=0.3.2", default-features = false }
ohos-web-sys = { version = "=0.1.4", default-features = false }
ohos-xcomponent-sys = { version = "=0.1.7", default-features = false }
openharmony-ability = { git = "https://github.com/harmony-contrib/openharmony-ability", branch = "codex/complete-platform-capabilities" }

[profile.release]`;
  cargo = replaceRequired(cargo, /^\[profile\.release\]/m, ohosDeps, "[profile.release]");
}
fs.writeFileSync(cargoPath, cargo);

const cap = JSON.parse(fs.readFileSync(capPath, "utf8"));
if (Array.isArray(cap.permissions)) {
  cap.permissions = cap.permissions.filter((p) => p !== "core:app:allow-exit");
  fs.writeFileSync(capPath, JSON.stringify(cap, null, 2) + "\n");
}
const desktopCapPath = path.join(root, "src-tauri", "capabilities", "desktop.json");
if (fs.existsSync(desktopCapPath)) {
  fs.rmSync(desktopCapPath);
}

const conf = JSON.parse(fs.readFileSync(confPath, "utf8"));
let confChanged = false;
if (conf.plugins && typeof conf.plugins === "object" &&
    ("deep-link" in conf.plugins || "updater" in conf.plugins)) {
  delete conf.plugins["deep-link"];
  delete conf.plugins.updater;
  if (Object.keys(conf.plugins).length === 0) delete conf.plugins;
  confChanged = true;
}
// ArkWeb/Chromium 忽略非 HTTP 自定义协议（hg://）上的 206/Content-Range，
// 鸿蒙原生直链 <video> 复用与 iOS 相同的进程内随机端口 capability 回环 HTTP 服务（media_http_origin），
// 仅对鸿蒙构建的 media-src 按 tauri.ios.conf.json 同口径放行 http://127.0.0.1:*。
function allowLoopbackMediaSrc(csp, label) {
  if (typeof csp !== "string") {
    throw new Error(`[patch-ohos] tauri.conf.json 缺少 ${label}`);
  }
  const match = csp.match(/(media-src\s+[^;]+)(;|$)/);
  if (!match) {
    throw new Error(`[patch-ohos] ${label} 缺少 media-src 指令`);
  }
  if (match[1].includes("http://127.0.0.1:*")) {
    return csp;
  }
  return csp.replace(match[0], `${match[1]} http://127.0.0.1:*${match[2]}`);
}
if (conf.app?.security) {
  const nextCsp = allowLoopbackMediaSrc(conf.app.security.csp, "app.security.csp");
  const nextDevCsp = allowLoopbackMediaSrc(conf.app.security.devCsp, "app.security.devCsp");
  if (nextCsp !== conf.app.security.csp || nextDevCsp !== conf.app.security.devCsp) {
    conf.app.security.csp = nextCsp;
    conf.app.security.devCsp = nextDevCsp;
    confChanged = true;
  }
}
if (confChanged) {
  fs.writeFileSync(confPath, JSON.stringify(conf, null, 2) + "\n");
}

if (fs.existsSync(lockPath)) {
  fs.rmSync(lockPath);
}

console.log("[patch-ohos] 已切换 Cargo.toml / capabilities / tauri.conf.json 至 OpenHarmony 构建配置");
