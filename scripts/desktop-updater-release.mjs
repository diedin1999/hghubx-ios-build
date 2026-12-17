#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { appendFileSync, chmodSync, createReadStream, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const [action, mode, version, platform] = process.argv.slice(2);
const env = process.env;
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const UPDATE_BASE = "https://github.com/zxsos/HGhubX/releases/download/";
const artifactDir = resolve("artifacts");

function fail(message) {
  throw new Error(message);
}

function decodeBase64(value) {
  if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) fail("无效的 Minisign Base64");
  const buffer = Buffer.from(value, "base64");
  if (buffer.toString("base64") !== value) fail("Minisign Base64 格式不规范");
  return buffer;
}

function parsePublicKey(value) {
  const [comment, key, ...rest] = decodeBase64(value).toString("utf8").trimEnd().split(/\r?\n/);
  if (!comment.startsWith("untrusted comment: ") || rest.length) fail("无效的 Tauri 更新公钥");
  const data = decodeBase64(key);
  if (data.length !== 42 || data.toString("ascii", 0, 2) !== "Ed") fail("不支持的 Minisign 公钥");
  return {
    id: data.subarray(2, 10),
    key: createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: data.subarray(10).toString("base64url") }, format: "jwk" }),
  };
}

function fileNames(v) {
  return {
    "windows-x86_64-nsis": `HGhubX_${v}_x64-setup.exe`,
    "darwin-aarch64-app": `HGhubX_${v}_universal.app.tar.gz`,
    "darwin-x86_64-app": `HGhubX_${v}_universal.app.tar.gz`,
    "linux-x86_64-deb": `HGhubX_${v}_amd64.deb`,
    "linux-x86_64-rpm": `HGhubX_${v}_x86_64.rpm`,
  };
}

function tempPath(name) {
  if (!env.RUNNER_TEMP) fail("此步骤需要 GitHub Actions 临时目录");
  return join(env.RUNNER_TEMP, name);
}

function callSigner(entry, args, signerEnv, message) {
  const result = spawnSync(process.execPath, [entry, ...args], { env: signerEnv, stdio: "ignore" });
  if (result.status !== 0) fail(`${message}（退出码：${result.status ?? "未知"}）`);
}

const keyPath = () => tempPath("hghubx-ephemeral-updater/key");
const publicKeyPath = () => `${keyPath()}.pub`;

function prepare() {
  let publicKey = (env.TAURI_UPDATER_PUBLIC_KEY ?? "").trim();
  if (mode === "verify") {
    const path = keyPath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const generate = resolve("node_modules/@tauri-apps/cli/tauri.js");
    callSigner(generate, ["signer", "generate", "--ci", "--force", "--write-keys", path], env, "生成临时更新密钥失败");
    if (process.platform !== "win32") chmodSync(path, 0o600);
    publicKey = readFileSync(publicKeyPath(), "utf8").trim();
  }
  parsePublicKey(publicKey);
  if (!env.GITHUB_ENV) fail("缺少 Actions 环境输出");
  appendFileSync(env.GITHUB_ENV, `TAURI_UPDATER_PUBLIC_KEY=${publicKey}\n`);
}

// Tauri wraps the Minisign key and signature files in Base64. Verify both the
// BLAKE2b-prehashed artifact and the separate, signed trusted comment.
async function verifyArtifact(path, publicKey, expectedVersion) {
  const encoded = readFileSync(`${path}.sig`, "utf8").trim();
  const [outerComment, signedData, trustedLine, globalSignature, ...rest] =
    decodeBase64(encoded).toString("utf8").trimEnd().split(/\r?\n/);
  const trustedPrefix = "trusted comment: ";
  if (!outerComment.startsWith("untrusted comment: ") || !trustedLine?.startsWith(trustedPrefix) || rest.length) {
    fail(`无效的签名文件：${basename(path)}`);
  }
  const trusted = trustedLine.slice(trustedPrefix.length);
  const data = decodeBase64(signedData);
  const global = decodeBase64(globalSignature);
  if (data.length !== 74 || data.toString("ascii", 0, 2) !== "ED" || global.length !== 64 ||
      !publicKey.id.equals(data.subarray(2, 10))) fail(`签名与配置的更新公钥不匹配：${basename(path)}`);
  const signature = data.subarray(10);
  if (!verify(null, Buffer.concat([signature, Buffer.from(trusted)]), publicKey.key, global)) {
    fail(`签名受信注释校验失败：${basename(path)}`);
  }
  const fields = trusted.split("\t");
  const versions = fields.filter(field => field.startsWith("version:"));
  if (versions.length !== 1 || versions[0] !== `version:${expectedVersion}` || !fields.includes(`file:${basename(path)}`)) {
    fail(`产物文件名或版本未由签名绑定：${basename(path)}`);
  }
  const digest = createHash("blake2b512");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  if (!verify(null, digest.digest(), publicKey.key, signature)) fail(`更新产物签名校验失败：${basename(path)}`);
  return encoded;
}

async function sign() {
  const publicKey = parsePublicKey((env.TAURI_UPDATER_PUBLIC_KEY ?? "").trim());
  const groups = { windows: "windows-", macos: "darwin-", linux: "linux-" };
  const files = new Set(Object.entries(fileNames(version)).filter(([name]) =>
    mode === "release" || name.startsWith(groups[platform])).map(([, file]) => file));
  if (!files.size) fail("未指定有效的更新平台");
  const signerEnv = { ...env };
  if (mode === "verify") {
    delete signerEnv.TAURI_SIGNING_PRIVATE_KEY;
    signerEnv.TAURI_SIGNING_PRIVATE_KEY_PATH = keyPath();
    signerEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "";
  } else {
    delete signerEnv.TAURI_SIGNING_PRIVATE_KEY_PATH;
    if (!signerEnv.TAURI_SIGNING_PRIVATE_KEY?.trim()) fail("正式版更新签名环境缺少私钥");
  }
  try {
    const signer = tempPath("hghubx-updater-signer/node_modules/@tauri-apps/cli/tauri.js");
    for (const file of files) {
      const path = join(artifactDir, file);
      if (statSync(path).size === 0) fail(`更新产物为空：${file}`);
      callSigner(signer, ["signer", "sign", "--app-version", version, path], signerEnv, `更新产物签名失败：${file}`);
      await verifyArtifact(path, publicKey, version);
      console.log(`[desktop-updater] 已校验 ${file}（${version}）`);
    }
    if (mode === "verify") {
      // Keep just the public key with verification output. The aggregation job uses it to
      // reproduce the formal manifest contract without ever moving a private key.
      writeFileSync(join(artifactDir, `desktop-update-${platform}.pub`), env.TAURI_UPDATER_PUBLIC_KEY.trim() + "\n");
    }
  } finally {
    if (mode === "verify") {
      rmSync(keyPath(), { force: true });
      rmSync(publicKeyPath(), { force: true });
    }
  }
}

async function manifest() {
  const tag = `v${version}`;
  const keys = mode === "release"
    ? { release: parsePublicKey((env.TAURI_UPDATER_PUBLIC_KEY ?? "").trim()) }
    : Object.fromEntries(["windows", "macos", "linux"].map(platform => [platform,
      parsePublicKey(readFileSync(join(artifactDir, `desktop-update-${platform}.pub`), "utf8").trim())]));
  const platforms = {};
  const signatures = new Map();
  for (const [name, file] of Object.entries(fileNames(version))) {
    const group = name.startsWith("darwin-") ? "macos" : name.split("-")[0];
    if (!signatures.has(file)) {
      signatures.set(file, await verifyArtifact(join(artifactDir, file), keys.release ?? keys[group], version));
    }
    platforms[name] = { url: `${UPDATE_BASE}${tag}/${file}`, signature: signatures.get(file) };
  }
  const name = mode === "release" ? "latest.json" : "desktop-updater-verification.json";
  writeFileSync(join(artifactDir, name), JSON.stringify({ version, platforms }, null, 2) + "\n", { flag: "wx" });
  console.log(`[desktop-updater] ${name}：${Object.keys(platforms).length} 个桌面目标，tag ${tag}`);
}

try {
  if (mode !== "release" && mode !== "verify") fail("无效的桌面更新模式");
  if (action === "prepare") prepare();
  else if (!STABLE_VERSION.test(version ?? "")) fail("桌面更新产物须使用稳定版本号");
  else if (action === "sign") await sign();
  else if (action === "manifest") await manifest();
  else fail("无效的桌面更新步骤");
} catch (error) {
  console.error(`[desktop-updater] ${error.message}`);
  process.exitCode = 1;
}
