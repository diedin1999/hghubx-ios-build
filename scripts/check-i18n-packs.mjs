#!/usr/bin/env node
// Validate i18n/packs/*.json against the hghubx-i18n-pack/v2 semantic-key security,
// schema, placeholder, brand/license, incremental-key, and coverage rules, and
// optionally emit a structured maintainer review summary to GITHUB_STEP_SUMMARY.
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const SCHEMA_VERSION = "hghubx-i18n-pack/v2";
export const MAX_PACK_BYTES = 512 * 1024;
export const OFFICIAL_LOCALES = new Set(["zh-CN", "zh-TW", "en"]);
export const MIN_NEW_PACK_COVERAGE = 30;
export const MAX_LEGACY_EXTRA_KEYS = 300;
export const SEMANTIC_KEY_RE = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;
export const MAX_SEMANTIC_KEY_LEN = 96;
export const ALLOWED_TOP_LEVEL_KEYS = [
  "schemaVersion",
  "locale",
  "name",
  "nativeName",
  "htmlLang",
  "dir",
  "packVersion",
  "author",
  "messages",
];
const ALLOWED_TOP_LEVEL_SET = new Set(ALLOWED_TOP_LEVEL_KEYS);
const FORBIDDEN_MESSAGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const LOCALE_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const BIDI_CHAR_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
const INJECTION_RE = /(?:<\/?script\b|javascript\s*:|data\s*:\s*text\/html|vbscript\s*:|\bon[a-z]+\s*=)/i;
const SCHEME_OR_HOST_RE = /(?:https?:\/\/|hghubx:\/\/|tg:\/\/|mailto:|www\.|\b(?:t\.me|github\.com|githubusercontent\.com|gitlab\.com|bit\.ly|tinyurl\.com|discord\.gg|telegram\.me)\b)/i;
const BARE_DOMAIN_RE = /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|dev|app|me|cn|cc|tv|xyz|top|gg|co|info|biz|site|online|vip|icu|pro|ai|uk|jp|kr|th|tw|hk|sg|ru|de|fr)\b/gi;
const SAFE_DOMAIN_LITERALS = new Set(["e.g", "i.e"]);

function walkTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Extract all tr()/N_() source keys and file:line references across src/. */
export function extractSourceKeysWithRefs(root = process.cwd()) {
  const srcDir = path.join(root, "src");
  const refsByKey = new Map();
  const agreementKeys = new Set();
  const files = walkTsFiles(srcDir).filter(
    (f) => !f.includes(`${path.sep}i18n${path.sep}locales${path.sep}`),
  );
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/\b(?:tr|N_)\s*\(/.test(text)) continue;
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const isAgreement = rel === "src/shared/ui/UsageAgreement.tsx";
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (node.expression.text === "tr" || node.expression.text === "N_") &&
        node.arguments.length >= 1
      ) {
        const first = node.arguments[0];
        if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
          const key = first.text;
          const line = sf.getLineAndCharacterOfPosition(first.getStart(sf)).line + 1;
          let list = refsByKey.get(key);
          if (!list) {
            list = [];
            refsByKey.set(key, list);
          }
          const loc = `${rel}:${line}`;
          if (!list.includes(loc)) list.push(loc);
          if (isAgreement) agreementKeys.add(key);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  const keys = [...refsByKey.keys()].sort();
  let baseMessages = {};
  const zhCnPath = path.join(root, "i18n", "packs", "zh-CN.json");
  if (fs.existsSync(zhCnPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(zhCnPath, "utf8"));
      if (parsed && typeof parsed.messages === "object" && !Array.isArray(parsed.messages)) {
        baseMessages = parsed.messages;
      }
    } catch {
      baseMessages = {};
    }
  }
  return { keys, keySet: new Set(keys), refsByKey, agreementKeys, baseMessages };
}

export function extractPlaceholders(str) {
  return [...new Set([...str.matchAll(/\{\d+\}/g)].map((m) => m[0]))].sort().join(",");
}

function hasStrayBraces(str) {
  const stripped = str.replace(/\{\d+\}/g, "");
  return stripped.includes("{") || stripped.includes("}");
}

function findSuspiciousDomains(str) {
  const norm = str.normalize("NFKC");
  const hits = new Set();
  if (SCHEME_OR_HOST_RE.test(norm)) {
    const m = norm.match(SCHEME_OR_HOST_RE);
    if (m) hits.add(m[0].toLowerCase());
  }
  for (const match of norm.matchAll(BARE_DOMAIN_RE)) {
    const token = match[0].toLowerCase();
    if (SAFE_DOMAIN_LITERALS.has(token)) continue;
    // Ignore IPv4-like or version-like dotted numbers (already excluded by TLD list, extra guard).
    if (/^\d+\./.test(token)) continue;
    hits.add(token);
  }
  return hits;
}

/** Parse JSON using TypeScript's JSON AST so duplicate keys are caught reliably. */
function parseJsonStrictNoDuplicates(rawText, filename) {
  const sf = ts.parseJsonText(filename, rawText);
  if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) {
    const first = sf.parseDiagnostics[0];
    const msg = ts.flattenDiagnosticMessageText(first.messageText, " ");
    return { error: `JSON 语法错误：${msg}` };
  }
  const duplicates = [];
  const checkObject = (node, prefix) => {
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Set();
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const name = ts.isStringLiteral(prop.name) ? prop.name.text : null;
        if (name !== null) {
          if (seen.has(name)) duplicates.push(prefix ? `${prefix}.${name}` : name);
          seen.add(name);
          checkObject(prop.initializer, prefix ? `${prefix}.${name}` : name);
        }
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const el of node.elements) checkObject(el, prefix);
    }
  };
  if (sf.statements.length === 1 && ts.isExpressionStatement(sf.statements[0])) {
    checkObject(sf.statements[0].expression, "");
  }
  if (duplicates.length > 0) {
    return { error: `存在重复 JSON 键（${duplicates.length} 处）：${duplicates.slice(0, 5).join(", ")}` };
  }
  try {
    return { value: JSON.parse(rawText) };
  } catch (err) {
    return { error: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

function readBasePack(root, baseRef, locale) {
  if (!baseRef) return null;
  const res = spawnSync("git", ["show", `${baseRef}:i18n/packs/${locale}.json`], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

/** Validate one raw pack buffer against all schema, security, and coverage rules. */
export function validatePackBuffer({
  filename,
  buffer,
  sourceInfo,
  basePack = null,
  isNewPack = false,
}) {
  const errors = [];
  const warnings = [];
  const rawText = buffer.toString("utf8");

  if (buffer.length === 0) {
    errors.push("文件为空");
    return { ok: false, errors, warnings, stats: null };
  }
  if (buffer.length > MAX_PACK_BYTES) {
    errors.push(`文件体积 ${buffer.length} B 超过上限 ${MAX_PACK_BYTES} B（512 KB）`);
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    errors.push("文件禁止包含 UTF-8 BOM");
  }

  const parsed = parseJsonStrictNoDuplicates(rawText, filename);
  if (parsed.error) {
    errors.push(parsed.error);
    return { ok: false, errors, warnings, stats: null };
  }
  const data = parsed.value;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    errors.push("顶层必须为 JSON 对象");
    return { ok: false, errors, warnings, stats: null };
  }

  const topKeys = Object.keys(data);
  const unknownTop = topKeys.filter((k) => !ALLOWED_TOP_LEVEL_SET.has(k));
  const missingTop = ALLOWED_TOP_LEVEL_KEYS.filter((k) => !(k in data));
  if (unknownTop.length) errors.push(`禁止包含未知或派生顶层字段：${unknownTop.join(", ")}`);
  if (missingTop.length) errors.push(`缺少必填顶层字段：${missingTop.join(", ")}`);

  const expectedLocale = path.basename(filename, ".json");
  if (data.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion 必须为 "${SCHEMA_VERSION}"`);
  }
  if (typeof data.locale !== "string" || !LOCALE_RE.test(data.locale) || data.locale.length > 16) {
    errors.push(`locale "${String(data.locale)}" 不是合法 BCP-47 标识（如 en、zh-TW、th、ja）`);
  } else {
    if (data.locale !== expectedLocale) errors.push(`locale "${data.locale}" 与文件名 "${expectedLocale}.json" 不一致`);
  }

  for (const field of ["name", "nativeName", "author"]) {
    const val = data[field];
    if (typeof val !== "string" || val.trim().length < 1 || val.length > 64) {
      errors.push(`${field} 必须为 1–64 字符非空字符串`);
    } else {
      if (CONTROL_CHAR_RE.test(val) || BIDI_CHAR_RE.test(val) || INJECTION_RE.test(val) || /[<>]/.test(val)) {
        errors.push(`${field} 包含非法控制字符、BiDi 字符或 HTML 标记`);
      }
      if (findSuspiciousDomains(val).size > 0) {
        errors.push(`${field} 禁止包含 URL 或域名`);
      }
      if (field === "name" && !/^[A-Za-z][A-Za-z0-9 ()',/-]*$/.test(val.trim())) {
        errors.push(`name 必须为以英文字母开头的英文语言名（便于 A–Z 排序与跨语言识别，如 "Japanese"、"Chinese (Traditional)"）`);
      }
    }
  }

  if (typeof data.htmlLang !== "string" || !LOCALE_RE.test(data.htmlLang) || data.htmlLang.length > 16) {
    errors.push(`htmlLang "${String(data.htmlLang)}" 不是合法 BCP-47 标签`);
  }
  if (data.dir !== "ltr") {
    errors.push(`dir 当前仅支持 "ltr"（收到 "${String(data.dir)}"；RTL 布局适配尚未开放）`);
  }
  if (typeof data.packVersion !== "string" || !SEMVER_RE.test(data.packVersion)) {
    errors.push(`packVersion 必须为严格 SemVer（如 "1.0.0"）`);
  }

  if (!data.messages || typeof data.messages !== "object" || Array.isArray(data.messages)) {
    errors.push("messages 必须为键值对对象");
    return { ok: false, errors, warnings, stats: null };
  }

  const messages = data.messages;
  const msgKeys = Object.keys(messages);
  const baseMessages =
    basePack && basePack.messages && typeof basePack.messages === "object" ? basePack.messages : null;

  let translatedKeys = 0;
  const extraKeys = [];
  const newlyAddedExtraKeys = [];
  const badKeyNames = [];
  const badPlaceholders = [];
  const injectionHits = [];
  const domainHits = [];
  const brandHits = [];
  const lengthHits = [];
  const valueErrors = [];
  const zhCnRef = data.locale === "zh-CN" ? messages : (sourceInfo.baseMessages || {});

  for (const key of msgKeys) {
    if (FORBIDDEN_MESSAGE_KEYS.has(key)) {
      errors.push(`messages 禁止包含保留键 "${key}"`);
      continue;
    }
    if (key.length > MAX_SEMANTIC_KEY_LEN || !SEMANTIC_KEY_RE.test(key)) {
      badKeyNames.push(key);
      continue;
    }
    const val = messages[key];
    if (typeof val !== "string" || val.trim().length === 0) {
      valueErrors.push(key);
      continue;
    }
    if (CONTROL_CHAR_RE.test(val) || BIDI_CHAR_RE.test(val) || INJECTION_RE.test(val)) {
      injectionHits.push(key);
    }

    const srcText = typeof zhCnRef[key] === "string" ? zhCnRef[key] : "";
    const srcDomains = findSuspiciousDomains(srcText);
    const valDomains = findSuspiciousDomains(val);
    for (const d of valDomains) {
      if (!srcDomains.has(d)) {
        domainHits.push(`${key} -> ${d}`);
        break;
      }
    }

    if (srcText.includes("HGhubX") && !val.includes("HGhubX")) {
      brandHits.push(`${key}（缺少 HGhubX）`);
    }
    if (srcText.includes("PolyForm Noncommercial 1.0.0") && !val.includes("PolyForm Noncommercial 1.0.0")) {
      brandHits.push(`${key}（缺少 PolyForm Noncommercial 1.0.0）`);
    }

    const maxLen = Math.min(Math.max((srcText.length || key.length) * 8 + 40, 80), 1500);
    if (val.length > maxLen) {
      lengthHits.push(`${key}（${val.length} > ${maxLen}）`);
    }

    if (sourceInfo.keySet.has(key)) {
      translatedKeys += 1;
      if (srcText && (extractPlaceholders(srcText) !== extractPlaceholders(val) || (!hasStrayBraces(srcText) && hasStrayBraces(val)))) {
        badPlaceholders.push(key);
      }
    } else {
      extraKeys.push(key);
      if (isNewPack || (baseMessages && !Object.prototype.hasOwnProperty.call(baseMessages, key))) {
        newlyAddedExtraKeys.push(key);
      }
    }
  }

  if (badKeyNames.length) errors.push(`存在 ${badKeyNames.length} 条非法语义键名（须为点分英文驼峰，如 settings.language.title；示例：${badKeyNames.slice(0, 5).join(", ")}）`);
  if (valueErrors.length) errors.push(`存在 ${valueErrors.length} 条非字符串或空值词条（示例：${valueErrors.slice(0, 5).join(", ")}）`);
  if (badPlaceholders.length) errors.push(`占位符不匹配（${badPlaceholders.length} 条，示例：${badPlaceholders.slice(0, 5).join(", ")}）`);
  if (injectionHits.length) errors.push(`检测到非法控制字符、BiDi 或脚本注入片段（${injectionHits.length} 条，示例：${injectionHits.slice(0, 5).join(", ")}）`);
  if (domainHits.length) errors.push(`译文引入了源键不存在的 URL/域名（${domainHits.length} 条，示例：${domainHits.slice(0, 5).join("; ")}）`);
  if (brandHits.length) errors.push(`品牌或开源许可护栏未保留原文（${brandHits.length} 条，示例：${brandHits.slice(0, 5).join("; ")}）`);
  if (lengthHits.length) errors.push(`单条译文长度超出安全上限（${lengthHits.length} 条，示例：${lengthHits.slice(0, 5).join("; ")}）`);

  if (newlyAddedExtraKeys.length > 0) {
    errors.push(
      `禁止新增源码中不存在的未知键（${newlyAddedExtraKeys.length} 条，示例：${newlyAddedExtraKeys.slice(0, 5).join(", ")}）`,
    );
  }
  if (extraKeys.length > MAX_LEGACY_EXTRA_KEYS) {
    errors.push(`历史残留 extraKeys 数量 ${extraKeys.length} 超出上限 ${MAX_LEGACY_EXTRA_KEYS}，请运行 pnpm i18n:sync <locale> --prune 清理`);
  } else if (extraKeys.length > 0) {
    warnings.push(`存在 ${extraKeys.length} 条历史 extraKeys（可保留以兼容旧客户端，或用 --prune 清理）`);
  }

  const totalKeys = sourceInfo.keys.length;
  const coverage = totalKeys > 0 ? Math.floor((translatedKeys / totalKeys) * 100) : 100;
  const missingCount = totalKeys - translatedKeys;
  if (isNewPack && coverage < MIN_NEW_PACK_COVERAGE) {
    errors.push(`新语言包覆盖率 ${coverage}%（${translatedKeys}/${totalKeys}）低于最低门槛 ${MIN_NEW_PACK_COVERAGE}%`);
  } else if (missingCount > 0) {
    const fallbackLabel = data.locale.split("-")[0]?.toLowerCase() === "zh" ? "简体中文" : "英语";
    warnings.push(`缺失 ${missingCount} 条源文案（当前覆盖率 ${coverage}%，运行期自动回退${fallbackLabel}）`);
  }

  // Soft formatting / sort advisory (non-blocking for web-UI contributors).
  const sortedKeys = [...msgKeys].sort();
  let unsorted = false;
  for (let i = 0; i < msgKeys.length; i += 1) {
    if (msgKeys[i] !== sortedKeys[i]) {
      unsorted = true;
      break;
    }
  }
  if (unsorted) {
    warnings.push("messages 键序未按码点排序（非阻断；本地可执行 pnpm i18n:format 规范化）");
  }

  // Diff stats & sensitive string changes vs basePack for maintainer 30s review card.
  let added = 0;
  let modified = 0;
  let removed = 0;
  const sensitiveChanges = [];
  const isSensitiveKey = (k) => {
    const srcText = typeof zhCnRef[k] === "string" ? zhCnRef[k] : "";
    return sourceInfo.agreementKeys.has(k) || srcText.includes("HGhubX");
  };
  const labelForKey = (k) => {
    const srcText = typeof zhCnRef[k] === "string" ? zhCnRef[k] : "";
    return srcText ? `\`${k}\` (${srcText.slice(0, 36)})` : `\`${k}\``;
  };
  if (baseMessages) {
    for (const k of msgKeys) {
      if (!Object.prototype.hasOwnProperty.call(baseMessages, k)) {
        added += 1;
        if (isSensitiveKey(k)) {
          sensitiveChanges.push({ kind: sourceInfo.agreementKeys.has(k) ? "协议" : "品牌", key: labelForKey(k), prev: null, next: messages[k] });
        }
      } else if (baseMessages[k] !== messages[k]) {
        modified += 1;
        if (isSensitiveKey(k)) {
          sensitiveChanges.push({ kind: sourceInfo.agreementKeys.has(k) ? "协议" : "品牌", key: labelForKey(k), prev: baseMessages[k], next: messages[k] });
        }
      }
    }
    for (const k of Object.keys(baseMessages)) {
      if (!Object.prototype.hasOwnProperty.call(messages, k)) {
        removed += 1;
        if (isSensitiveKey(k)) {
          sensitiveChanges.push({ kind: sourceInfo.agreementKeys.has(k) ? "协议" : "品牌", key: labelForKey(k), prev: baseMessages[k], next: null });
        }
      }
    }
  } else {
    added = msgKeys.length;
    for (const k of msgKeys) {
      if (isSensitiveKey(k)) {
        sensitiveChanges.push({ kind: sourceInfo.agreementKeys.has(k) ? "协议" : "品牌", key: labelForKey(k), prev: null, next: messages[k] });
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      locale: data.locale,
      name: data.name,
      nativeName: data.nativeName,
      htmlLang: data.htmlLang,
      dir: data.dir,
      tier: OFFICIAL_LOCALES.has(data.locale) ? "official" : "community",
      packVersion: data.packVersion,
      prevVersion: basePack?.packVersion ?? null,
      author: data.author,
      sizeBytes: buffer.length,
      fileSha256: sha256Hex(buffer),
      translatedKeys,
      totalKeys,
      coverage,
      missingCount,
      extraCount: extraKeys.length,
      added,
      modified,
      removed,
      sensitiveChanges,
    },
  };
}

function escapeMdCell(s) {
  return String(s ?? "—").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function writeReviewSummary(summaryPath, results, baseRef) {
  const lines = [
    "## 语言包 PR 30 秒审阅卡",
    "",
    "| 语言 | 名称 | 分级 | 版本 | 作者 | 体积 | 覆盖率 | 变更（+ / ~ / -） | 状态 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const r of results) {
    const s = r.stats;
    if (!s) {
      lines.push(`| \`${escapeMdCell(r.file)}\` | — | — | — | — | — | — | — | ❌ 校验失败 |`);
      continue;
    }
    const ver = s.prevVersion && s.prevVersion !== s.packVersion ? `${s.prevVersion} → ${s.packVersion}` : s.packVersion;
    const kb = `${(s.sizeBytes / 1024).toFixed(1)} KB`;
    const status = r.ok ? (r.warnings.length ? "⚠️ 通过（有提示）" : "✅ 通过") : "❌ 阻断";
    lines.push(
      `| \`${escapeMdCell(s.locale)}\` | ${escapeMdCell(s.nativeName)} | ${s.tier} | \`${escapeMdCell(ver)}\` | ${escapeMdCell(s.author)} | ${kb} | ${s.coverage}% (${s.translatedKeys}/${s.totalKeys}) | +${s.added} / ~${s.modified} / -${s.removed} | ${status} |`,
    );
  }

  for (const r of results) {
    if (r.errors.length) {
      lines.push("", `### ❌ ${r.file} 阻断项`);
      for (const e of r.errors) lines.push(`- ${e}`);
    }
    if (r.warnings.length) {
      lines.push("", `### ⚠️ ${r.file} 提示`);
      for (const w of r.warnings) lines.push(`- ${w}`);
    }
    if (baseRef && r.stats && r.stats.sensitiveChanges.length > 0) {
      lines.push("", `### 🔎 ${r.stats.locale} 高敏词条对照（使用协议 / 品牌，共 ${r.stats.sensitiveChanges.length} 条）`, "");
      lines.push("| 类别 | 中文源键 | 原译文 | 新译文 |");
      lines.push("| --- | --- | --- | --- |");
      for (const item of r.stats.sensitiveChanges) {
        lines.push(`| ${item.kind} | ${escapeMdCell(item.key)} | ${escapeMdCell(item.prev ?? "（新增）")} | ${escapeMdCell(item.next ?? "（已删）")} |`);
      }
    }
  }
  fs.appendFileSync(summaryPath, lines.join("\n") + "\n", "utf8");
}

function main() {
  const args = process.argv.slice(2);
  let packsDir = path.resolve(process.cwd(), "i18n/packs");
  let baseRef = "";
  let filterLocale = "";
  let summaryPath = process.env.GITHUB_STEP_SUMMARY || "";
  let strictOfficial = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--dir") packsDir = path.resolve(args[++i] || "");
    else if (arg === "--base-ref") baseRef = args[++i] || "";
    else if (arg === "--locale") filterLocale = args[++i] || "";
    else if (arg === "--summary") summaryPath = args[++i] || "";
    else if (arg === "--strict-official") strictOfficial = true;
    else if (arg === "--no-summary") summaryPath = "";
    else if (!arg.startsWith("-")) filterLocale = arg;
  }

  if (!fs.existsSync(packsDir)) {
    console.error(`i18n-packs: directory not found: ${packsDir}`);
    process.exit(1);
  }

  const allEntries = fs
    .readdirSync(packsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => e.name)
    .sort();

  // Case-insensitive collision guard (macOS/Windows checkout safety).
  const lowerSeen = new Map();
  let failed = false;
  for (const name of allEntries) {
    const low = name.toLowerCase();
    if (lowerSeen.has(low)) {
      console.error(`i18n-packs: case-insensitive filename collision: ${lowerSeen.get(low)} vs ${name}`);
      failed = true;
    }
    lowerSeen.set(low, name);
  }

  const targetFiles = filterLocale
    ? allEntries.filter((n) => n === `${filterLocale}.json`)
    : allEntries;

  if (filterLocale && targetFiles.length === 0) {
    console.error(`i18n-packs: pack not found for locale "${filterLocale}" in ${packsDir}`);
    process.exit(1);
  }

  const sourceInfo = extractSourceKeysWithRefs(process.cwd());
  const results = [];

  for (const file of targetFiles) {
    const full = path.join(packsDir, file);
    const buffer = fs.readFileSync(full);
    const locale = path.basename(file, ".json");
    const basePack = baseRef ? readBasePack(process.cwd(), baseRef, locale) : null;
    const isNewPack = Boolean(baseRef) && !basePack;
    const res = validatePackBuffer({ filename: file, buffer, sourceInfo, basePack, isNewPack });

    if (strictOfficial && OFFICIAL_LOCALES.has(locale) && res.stats && res.stats.missingCount > 0) {
      res.ok = false;
      res.errors.push(`官方语言包缺失 ${res.stats.missingCount} 条源文案（--strict-official）`);
    }

    results.push({ file, ...res });
    if (!res.ok) {
      failed = true;
      console.error(`FAIL i18n-packs(${file}):`);
      for (const err of res.errors) console.error(`  - ${err}`);
    } else if (res.stats) {
      const s = res.stats;
      console.log(`PASS i18n-packs(${s.locale}): ${s.coverage}% (${s.translatedKeys}/${s.totalKeys}), ${(s.sizeBytes / 1024).toFixed(1)} KB, v${s.packVersion}`);
    }
    for (const warn of res.warnings) {
      console.warn(`WARN i18n-packs(${file}): ${warn}`);
    }
  }

  if (summaryPath) {
    writeReviewSummary(summaryPath, results, baseRef);
  }

  if (failed) process.exit(1);
  console.log(`i18n-packs: ok ${results.length} pack(s) verified against ${sourceInfo.keys.length} source keys`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
