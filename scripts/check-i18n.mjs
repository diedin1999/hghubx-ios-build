#!/usr/bin/env node
// Verify that every static tr()/N_() call across standard and TV editions references
// a valid semantic key defined in the canonical template i18n/packs/zh-CN.json,
// that zh-CN.json has zero orphan/unused keys, and that official built-in packs
// (zh-TW.json, en.json) pass v2 schema and {0}/{1} placeholder parity checks.
// Missing keys in zh-TW/en emit non-blocking advisory warnings only.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { SCHEMA_VERSION, SEMANTIC_KEY_RE } from "./check-i18n-packs.mjs";

const root = process.cwd();
const srcDir = path.join(root, "src");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function extractKeys() {
  const keys = new Set();
  const files = walk(srcDir);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/\b(?:tr|N_)\s*\(/.test(text)) continue;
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
          keys.add(first.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...keys].sort();
}

const placeholders = (s) => [...new Set([...String(s).matchAll(/\{\d+\}/g)].map((m) => m[0]))].sort().join(",");
const inActions = process.env.GITHUB_ACTIONS === "true";

function warnAdvisory(name, message) {
  console.warn(`WARN i18n(${name}): ${message}`);
  if (inActions) {
    console.log(`::warning title=i18n(${name})::${message}`);
  }
}

const srcKeys = extractKeys();
if (process.argv.includes("--dump-keys")) {
  process.stdout.write(JSON.stringify(srcKeys, null, 2) + "\n");
  process.exit(0);
}

const srcKeySet = new Set(srcKeys);
let failed = false;
let totalWarnings = 0;

// 1. Validate canonical base template i18n/packs/zh-CN.json (strict 1:1 with src/ keys)
const zhCnPath = path.join(root, "i18n", "packs", "zh-CN.json");
if (!fs.existsSync(zhCnPath)) {
  console.error("i18n(zh-CN): canonical base template missing: i18n/packs/zh-CN.json");
  process.exit(1);
}
let zhCnPack;
try {
  zhCnPack = JSON.parse(fs.readFileSync(zhCnPath, "utf8"));
} catch (err) {
  console.error(`i18n(zh-CN): invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
if (zhCnPack.schemaVersion !== SCHEMA_VERSION || !zhCnPack.messages || typeof zhCnPack.messages !== "object") {
  console.error(`i18n(zh-CN): expected schemaVersion "${SCHEMA_VERSION}" with messages object`);
  process.exit(1);
}

const zhCnMessages = zhCnPack.messages;
const badSrcKeys = srcKeys.filter((k) => !SEMANTIC_KEY_RE.test(k));
const missingInBase = srcKeys.filter((k) => !Object.prototype.hasOwnProperty.call(zhCnMessages, k));
const unusedInBase = Object.keys(zhCnMessages).filter((k) => !srcKeySet.has(k));
const invalidBaseValues = srcKeys.filter(
  (k) => Object.prototype.hasOwnProperty.call(zhCnMessages, k) && (typeof zhCnMessages[k] !== "string" || !zhCnMessages[k].trim()),
);

if (badSrcKeys.length) {
  failed = true;
  console.error(`i18n(src): ${badSrcKeys.length} non-semantic key(s) in tr()/N_() (use semantic keys, not raw text):`);
  for (const k of badSrcKeys.slice(0, 10)) console.error(`  - ${JSON.stringify(k)}`);
}
if (missingInBase.length) {
  failed = true;
  console.error(`i18n(zh-CN): ${missingInBase.length} key(s) referenced in src/ are missing from i18n/packs/zh-CN.json:`);
  for (const k of missingInBase.slice(0, 10)) console.error(`  - ${k}`);
}
if (unusedInBase.length) {
  failed = true;
  console.error(`i18n(zh-CN): ${unusedInBase.length} unused orphan key(s) in i18n/packs/zh-CN.json not referenced in src/:`);
  for (const k of unusedInBase.slice(0, 10)) console.error(`  - ${k}`);
}
if (invalidBaseValues.length) {
  failed = true;
  console.error(`i18n(zh-CN): ${invalidBaseValues.length} empty or non-string value(s) in i18n/packs/zh-CN.json`);
}

// 2. Validate official built-in translations (zh-TW, en) against zh-CN base template
for (const name of ["zh-TW", "en"]) {
  const rel = path.join("i18n", "packs", `${name}.json`);
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) {
    failed = true;
    console.error(`i18n(${name}): official pack missing: ${rel}`);
    continue;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(full, "utf8"));
  } catch (err) {
    failed = true;
    console.error(`i18n(${name}): invalid JSON in ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    continue;
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION || !parsed.messages || typeof parsed.messages !== "object" || Array.isArray(parsed.messages)) {
    failed = true;
    console.error(`i18n(${name}): expected schemaVersion "${SCHEMA_VERSION}" with messages object in ${rel}`);
    continue;
  }

  const messages = parsed.messages;
  const msgKeys = Object.keys(messages);
  const invalidValues = [];
  const badPlaceholders = [];
  const missing = [];
  const extra = [];

  for (const key of srcKeys) {
    if (!Object.prototype.hasOwnProperty.call(messages, key)) {
      missing.push(key);
      continue;
    }
    const val = messages[key];
    if (typeof val !== "string" || !val.trim()) {
      invalidValues.push(key);
      continue;
    }
    const baseText = zhCnMessages[key];
    if (typeof baseText === "string" && placeholders(baseText) !== placeholders(val)) {
      badPlaceholders.push(key);
    }
  }
  for (const key of msgKeys) {
    if (!srcKeySet.has(key)) extra.push(key);
  }

  if (invalidValues.length || badPlaceholders.length) {
    failed = true;
    if (invalidValues.length) {
      console.error(`i18n(${name}): ${invalidValues.length} empty or non-string value(s):`);
      for (const k of invalidValues.slice(0, 10)) console.error(`  - ${k}`);
    }
    if (badPlaceholders.length) {
      console.error(`i18n(${name}): ${badPlaceholders.length} placeholder mismatch(es) vs zh-CN:`);
      for (const k of badPlaceholders.slice(0, 10)) console.error(`  - ${k} (zh-CN: ${JSON.stringify(zhCnMessages[k])} -> ${JSON.stringify(messages[k])})`);
    }
  }

  if (missing.length) {
    totalWarnings += 1;
    const sample = missing.slice(0, 5).join(", ");
    warnAdvisory(name, `${missing.length} missing key(s) in ${rel} (advisory only; runtime falls back to zh-CN): ${sample}`);
  }
  if (extra.length) {
    totalWarnings += 1;
    const sample = extra.slice(0, 5).join(", ");
    warnAdvisory(name, `${extra.length} extra key(s) in ${rel} not present in src/: ${sample}`);
  }
}

if (failed) process.exit(1);
console.log(
  `i18n: ok ${srcKeys.length} semantic keys verified across unified template zh-CN and official packs zh-TW/en${totalWarnings ? ` (${totalWarnings} advisory warning(s))` : ""}`,
);
