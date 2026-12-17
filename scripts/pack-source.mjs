#!/usr/bin/env node
// Pack and Ed25519-sign a HGhubX source plugin directory into:
//   1) single-file JSON (<id>-v<version>.json) for static/mirror URL hosting
//   2) Legado-style clipboard share code (hghubx-src://<gzip+base64url>)
//
// Usage:
//   node scripts/pack-source.mjs <source-dir> --check
//   node scripts/pack-source.mjs --check-package <package.json>
//   node scripts/pack-source.mjs <source-dir> [--out-dir /tmp/out] [--print-code]
//   node scripts/pack-source.mjs <source-dir> [--key-file <pem>] [--key-id <id>] [--out-dir /tmp/out]

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { checkSourceScriptSyntax, validateSourcePackage } from "./lib/source-preflight.mjs";

const DEFAULT_KEY_ID = "custom";
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function canonicalPayload(pkg) {
  const m = pkg.manifest;
  const net = m.network || {};
  const media = m.media || {};
  const d = media.imageDecrypt;
  const imgdec = d ? `${d.algorithm}:${d.key ?? ""}:${d.iv ?? ""}` : "";
  const u = media.hlsUnwrap;
  const lines = [
    "hghubx-source-v1",
    `id=${m.id}`,
    `version=${m.version}`,
    `api=${m.apiVersion}`,
    `runtime=${m.runtime.kind}`,
    `origins=${(net.origins || []).join(",")}`,
    `media=${(net.mediaOrigins || []).join(",")}`,
    `publish=${(net.publishOrigins || []).join(",")}`,
    `updates=${(pkg.updateUrls || []).join(",")}`,
    `imgdec=${imgdec}`,
    `code_sha256=${sha256Hex(pkg.code)}`,
  ];
  if (u) {
    lines.push(`hlsunwrap=${u.kind}:${u.chunk ?? ""}:${u.encoding ?? ""}`);
  }
  if (typeof net.mode === "string" && net.mode.trim().toLowerCase() === "browser") {
    lines.push("netmode=browser");
  }
  if (d) {
    const opts = [];
    if (d.keyEncoding !== undefined && d.keyEncoding !== null) opts.push(`enc=${d.keyEncoding}`);
    if (d.offset !== undefined && d.offset !== null) opts.push(`offset=${d.offset}`);
    if (d.limit !== undefined && d.limit !== null) opts.push(`limit=${d.limit}`);
    if (d.stripBytes !== undefined && d.stripBytes !== null) opts.push(`strip=${d.stripBytes}`);
    if (d.maxScanBytes !== undefined && d.maxScanBytes !== null) opts.push(`scan=${d.maxScanBytes}`);
    if (opts.length) lines.push(`imgdec_opts=${opts.join(",")}`);
  }
  if (u) {
    const opts = [];
    if (u.stripBytes !== undefined && u.stripBytes !== null) opts.push(`strip=${u.stripBytes}`);
    if (u.maxScanBytes !== undefined && u.maxScanBytes !== null) opts.push(`scan=${u.maxScanBytes}`);
    if (u.allowFmp4 !== undefined && u.allowFmp4 !== null) opts.push(`fmp4=${u.allowFmp4 ? 1 : 0}`);
    if (opts.length) lines.push(`hlsunwrap_opts=${opts.join(",")}`);
  }
  if (Array.isArray(media.imageHosts) && media.imageHosts.length > 0) {
    lines.push(`imghosts=${media.imageHosts.join(",")}`);
  }
  if (media.imageHeaders && typeof media.imageHeaders === "object" && !Array.isArray(media.imageHeaders)) {
    const entries = Object.entries(media.imageHeaders)
      .map(([k, v]) => [k.trim().toLowerCase(), k, typeof v === "string" ? v.trim() : ""])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    for (const [lowerKey, , val] of entries) {
      lines.push(`imgheader.${lowerKey}=${val}`);
    }
  }
  lines.push("");
  return Buffer.from(lines.join("\n"), "utf8");
}

function encodeShareCode(pkg) {
  const raw = Buffer.from(JSON.stringify(pkg), "utf8");
  const gz = zlib.gzipSync(raw, { level: zlib.constants.Z_BEST_COMPRESSION });
  return `hghubx-src://${gz.toString("base64url")}`;
}

function parseArgs(argv) {
  const args = { dir: "", outDir: "", keyFile: "", keyId: "", printCode: false, check: false, packageFile: "", help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--print-code") args.printCode = true;
    else if (a === "--check") args.check = true;
    else if (["--out-dir", "--key-file", "--key-id", "--check-package"].includes(a)) {
      const field = { "--out-dir": "outDir", "--key-file": "keyFile", "--key-id": "keyId", "--check-package": "packageFile" }[a];
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`${a} 缺少参数`);
      args[field] = value;
    } else if (!a.startsWith("-") && !args.dir) args.dir = a;
    else throw new Error("存在未知或多余参数；请查阅 --help");
  }
  if (!args.help && !args.dir && !args.packageFile) throw new Error("缺少源目录或 --check-package 参数");
  if (args.packageFile && (args.dir || args.check)) throw new Error("--check-package 应单独使用");
  if ((args.check || args.packageFile) && (args.outDir || args.keyFile || args.keyId || args.printCode)) {
    throw new Error("预检不打包或签名；请另行执行打包命令");
  }
  return args;
}

function readJson(file, label, maxBytes) {
  let text;
  try {
    if (fs.statSync(file).size > maxBytes) throw new Error("oversize");
    text = fs.readFileSync(file, "utf8").trim();
  } catch {
    throw new Error(`${label} 读取失败或超过体积上限`);
  }
  try {
    return { value: JSON.parse(text), text };
  } catch {
    throw new Error(`${label} 不是有效的 JSON`);
  }
}

function buildPackage(dir) {
  const root = path.resolve(dir);
  const { value: manifest } = readJson(path.join(root, "manifest.json"), "manifest.json", MAX_INPUT_BYTES);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("manifest.json 必须是对象");
  }
  if (manifest.runtime !== undefined &&
      (!manifest.runtime || typeof manifest.runtime !== "object" || Array.isArray(manifest.runtime))) {
    throw new Error("manifest.runtime 必须是对象");
  }
  const entry = manifest.runtime?.entry;
  const entryFile = entry === undefined || entry === "inline" ? "source.js" : entry;
  if (typeof entryFile !== "string" || !entryFile || path.isAbsolute(entryFile) || path.win32.isAbsolute(entryFile) || entryFile.includes("..")) {
    throw new Error("manifest.runtime.entry 必须是源目录内的相对路径");
  }
  let code;
  try {
    const sourceRoot = fs.realpathSync(root);
    const entryPath = fs.realpathSync(path.resolve(sourceRoot, entryFile));
    const relative = path.relative(sourceRoot, entryPath);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("outside");
    if (fs.statSync(entryPath).size > MAX_INPUT_BYTES) throw new Error("oversize");
    code = fs.readFileSync(entryPath, "utf8");
  } catch {
    throw new Error("入口文件读取失败、不在源目录内或超过 2 MiB");
  }
  const metadata = { ...manifest };
  const updateUrls = manifest.updateUrls === undefined ? [] : manifest.updateUrls;
  delete metadata.updateUrls;
  delete metadata.$schema;
  return {
    schemaVersion: 1,
    manifest: { ...metadata, runtime: { kind: manifest.runtime?.kind === undefined ? "quickjs" : manifest.runtime.kind, entry: "inline" } },
    code,
    updateUrls,
  };
}

function verifyIncludedSignature(pkg) {
  const publicKey = pkg.signature?.publicKey?.trim();
  if (!publicKey) return "未附公钥，未验证签名";
  const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, "base64url")]);
  let valid = false;
  try {
    valid = crypto.verify(null, canonicalPayload(pkg),
      crypto.createPublicKey({ key: der, format: "der", type: "spki" }),
      Buffer.from(pkg.signature.sig.trim(), "base64url"));
  } catch { /* 主动隐藏底层库输入细节。 */ }
  if (!valid) throw new Error("signature：附带公钥的 Ed25519 签名不匹配");
  return "附带公钥的 Ed25519 签名匹配";
}

function checkOutputSizes(jsonText, shareCode) {
  if (Buffer.byteLength(jsonText) > MAX_INPUT_BYTES) throw new Error("输出 JSON 超过 2 MiB");
  if (Buffer.byteLength(shareCode) > MAX_INPUT_BYTES) throw new Error("分享口令超过 2 MiB");
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log("用法：node scripts/pack-source.mjs <源目录> --check");
    console.log("      node scripts/pack-source.mjs --check-package <包.json>");
    console.log("      node scripts/pack-source.mjs <源目录> [--out-dir <目录>] [--key-file <PEM>] [--key-id <ID>] [--print-code]");
    return;
  }
  const input = args.packageFile ? readJson(args.packageFile, "视频源包", MAX_INPUT_BYTES) : null;
  const pkg = input ? input.value : buildPackage(args.dir);
  validateSourcePackage(pkg);
  if (args.check || input) {
    checkSourceScriptSyntax(pkg.code);
    const jsonText = input?.text ?? JSON.stringify(pkg, null, 2);
    checkOutputSizes(jsonText, encodeShareCode(pkg));
    const signing = input ? verifyIncludedSignature(pkg) : "未签名";
    console.log(`视频源预检通过：JSON 与脚本语法已检查；${signing}`);
    return;
  }

  if (args.keyFile) {
    let privateKey;
    try {
      privateKey = crypto.createPrivateKey(fs.readFileSync(args.keyFile, "utf8"));
    } catch {
      throw new Error("--key-file 读取失败或不是可用的私钥");
    }
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("--key-file 必须是 Ed25519 私钥");
    const publicKey = crypto.createPublicKey(privateKey);
    const spki = publicKey.export({ type: "spki", format: "der" });
    const rawPub = spki.subarray(spki.length - 32);
    const sig = crypto.sign(null, canonicalPayload(pkg), privateKey);
    pkg.signature = {
      algorithm: "ed25519",
      keyId: args.keyId || DEFAULT_KEY_ID,
      publicKey: rawPub.toString("base64url"),
      sig: sig.toString("base64url"),
    };
  }

  const shareCode = encodeShareCode(pkg);
  const jsonText = JSON.stringify(pkg, null, 2);
  checkOutputSizes(args.outDir ? `${jsonText}\n` : jsonText, shareCode);

  if (args.outDir) {
    fs.mkdirSync(args.outDir, { recursive: true });
    const baseName = `${pkg.manifest.id}-v${pkg.manifest.version}`;
    fs.writeFileSync(path.join(args.outDir, `${baseName}.json`), `${jsonText}\n`);
    fs.writeFileSync(path.join(args.outDir, `${baseName}.share.txt`), `${shareCode}\n`);
    console.error(`Packed ${baseName}: json=${Buffer.byteLength(jsonText)}B, shareCode=${shareCode.length} chars`);
  }

  if (args.printCode || !args.outDir) {
    console.log(shareCode);
  }
}
try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`视频源工具失败：${error.message}`);
  process.exitCode = 1;
}
