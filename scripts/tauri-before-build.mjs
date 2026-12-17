#!/usr/bin/env node
// Platform-aware Tauri beforeBuildCommand:
// - Runs `pnpm run build:web` when HGHUBX_SKIP_TYPECHECK=1, else full `pnpm run build`.
// - Runs only the mobile icon/splash scripts needed for TAURI_ENV_PLATFORM
//   (Tauri 2 sets `windows`, `darwin`, `linux`, `android`, `androideabi` for armv7, `ios`; `macos` is also accepted).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP_PLATFORMS = new Set(["windows", "macos", "darwin", "linux"]);
const ANDROID_PLATFORMS = new Set(["android", "androideabi"]);
const ALL_MOBILE_SCRIPTS = [
  "generate-ios-icons.mjs",
  "sync-android-icons.mjs",
  "sync-ios-icons.mjs",
  "patch-android-splash.mjs",
];
const IOS_SCRIPTS = ["generate-ios-icons.mjs", "sync-ios-icons.mjs"];
const ANDROID_SCRIPTS = ["sync-android-icons.mjs", "patch-android-splash.mjs"];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: process.env,
    stdio: "inherit",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`[before-build] ${command} terminated by ${result.signal}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function runPnpm(args) {
  // pnpm invokes the Tauri CLI with npm_execpath pointing at its JavaScript entry.
  // Calling that entry with Node avoids Windows' execFile/spawn pnpm.cmd EINVAL.
  const packageManager = process.env.npm_execpath;
  if (packageManager && existsSync(packageManager) && /\.(?:[cm]?js)$/i.test(packageManager)) {
    run(process.execPath, [packageManager, ...args]);
  } else if (process.platform === "win32") {
    // Fixed arguments only: let cmd.exe resolve the package-manager shim.
    run("pnpm.cmd", args, { shell: true });
  } else {
    run("pnpm", args);
  }
}

const skipTypecheck = process.env.HGHUBX_SKIP_TYPECHECK === "1";
const skipIosIcons = process.env.HGHUBX_SKIP_IOS_ICONS === "1";
const platform = (process.env.TAURI_ENV_PLATFORM ?? "").trim().toLowerCase();

runPnpm(["run", skipTypecheck ? "build:web" : "build"]);

let mobileScripts;
if (platform === "ios") {
  mobileScripts = skipIosIcons ? [] : IOS_SCRIPTS;
} else if (ANDROID_PLATFORMS.has(platform)) {
  mobileScripts = ANDROID_SCRIPTS;
} else if (DESKTOP_PLATFORMS.has(platform)) {
  mobileScripts = [];
} else {
  mobileScripts = skipIosIcons ? ANDROID_SCRIPTS : ALL_MOBILE_SCRIPTS;
}

if (mobileScripts.length === 0) {
  const reason = platform === "ios" && skipIosIcons
    ? "HGHUBX_SKIP_IOS_ICONS=1"
    : `desktop platform ${platform}`;
  console.log(`[before-build] skipping mobile icon/splash scripts (${reason})`);
} else {
  for (const script of mobileScripts) {
    run(process.execPath, [join(root, "scripts", script)]);
  }
}
