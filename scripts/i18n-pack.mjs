#!/usr/bin/env node
// Translator CLI for HGhubX downloadable i18n packs (Node 22 + pnpm only; zero Rust required):
//   pnpm i18n:init <locale> --name "Thai" --native "ไทย" --author "@handle" [--html-lang th]
//   pnpm i18n:sync <locale> [--prune]
//   pnpm i18n:apply <locale> [--bump patch|minor|major]
//   pnpm i18n:format [locale]
//   pnpm i18n:check [locale]
//   pnpm i18n:preview <locale>
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractPlaceholders,
  extractSourceKeysWithRefs,
  LOCALE_RE,
  SCHEMA_VERSION,
} from "./check-i18n-packs.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packsDir = path.join(root, "i18n", "packs");
const todoDir = path.join(root, ".i18n-todo");

function usage() {
  console.error(`Usage:
  pnpm i18n:init <locale> --name "<English>" --native "<Native>" --author "<@handle>" [--html-lang <tag>]
  pnpm i18n:sync <locale> [--prune]
  pnpm i18n:apply <locale> [--bump patch|minor|major]
  pnpm i18n:format [locale]
  pnpm i18n:check [locale]
  pnpm i18n:preview <locale>`);
  process.exit(2);
}

function readJson(full) {
  return JSON.parse(fs.readFileSync(full, "utf8"));
}

function writeCanonicalPack(full, pack) {
  const sortedMessages = {};
  for (const key of Object.keys(pack.messages || {}).sort()) {
    sortedMessages[key] = pack.messages[key];
  }
  const canonical = {
    schemaVersion: pack.schemaVersion || SCHEMA_VERSION,
    locale: pack.locale,
    name: pack.name,
    nativeName: pack.nativeName,
    htmlLang: pack.htmlLang,
    dir: pack.dir || "ltr",
    packVersion: pack.packVersion || "1.0.0",
    author: pack.author,
    messages: sortedMessages,
  };
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, JSON.stringify(canonical, null, 2) + "\n", "utf8");
}

function loadPackMessages(locale) {
  const full = path.join(packsDir, `${locale}.json`);
  if (!fs.existsSync(full)) return {};
  try {
    return readJson(full).messages || {};
  } catch {
    return {};
  }
}

function writeMissingWorklist(locale, existingMessages, sourceInfo) {
  const zhRef = loadPackMessages("zh-CN");
  const enRef = loadPackMessages("en");
  const worklist = {};
  let count = 0;
  for (const key of sourceInfo.keys) {
    if (existingMessages[key] && typeof existingMessages[key] === "string" && existingMessages[key].trim()) {
      continue;
    }
    const zhText = zhRef[key] || "";
    const placeholders = extractPlaceholders(zhText);
    worklist[key] = {
      zhCN: zhText,
      en: enRef[key] || "",
      placeholders: placeholders ? placeholders.split(",") : [],
      refs: (sourceInfo.refsByKey.get(key) || []).slice(0, 4),
      translation: "",
    };
    count += 1;
  }
  fs.mkdirSync(todoDir, { recursive: true });
  const todoPath = path.join(todoDir, `${locale}.missing.json`);
  fs.writeFileSync(todoPath, JSON.stringify(worklist, null, 2) + "\n", "utf8");
  return { todoPath, count };
}

function parseFlags(rest) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--") continue;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = rest[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals };
}

function bumpSemver(version, kind) {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(String(version || "1.0.0"));
  if (!m) return "1.0.0";
  let [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (kind === "major") { major += 1; minor = 0; patch = 0; }
  else if (kind === "minor") { minor += 1; patch = 0; }
  else { patch += 1; }
  return `${major}.${minor}.${patch}`;
}

async function runPreview(locale) {
  const packPath = path.join(packsDir, `${locale}.json`);
  if (!fs.existsSync(packPath)) {
    console.error(`Pack not found: ${path.relative(root, packPath)}`);
    process.exit(1);
  }
  const { createServer } = await import("vite");
  const server = await createServer({
    root,
    server: { host: "127.0.0.1", port: 5179 },
    plugins: [
      {
        name: "hghubx-i18n-pack-dev-preview",
        configureServer(viteServer) {
          viteServer.middlewares.use("/__i18n-preview/", (req, res, next) => {
            const name = path.basename((req.url || "").split("?")[0]);
            if (!/^[a-zA-Z0-9-]+\.json$/.test(name)) { next(); return; }
            const full = path.join(packsDir, name);
            if (!fs.existsSync(full)) { res.statusCode = 404; res.end("Not Found"); return; }
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.end(fs.readFileSync(full, "utf8"));
          });
        },
      },
    ],
  });
  await server.listen();
  const base = server.resolvedUrls?.local?.[0] || "http://127.0.0.1:5179/";
  console.log(`\nHGhubX i18n local preview ready for "${locale}" (dev-only; never bundled):`);
  console.log(`  App URL:  ${base}?i18nPreview=${encodeURIComponent(locale)}`);
  console.log(`  Pack JSON: ${base}__i18n-preview/${locale}.json`);
  console.log("  Press Ctrl+C to stop.\n");
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd) usage();
const { flags, positionals } = parseFlags(rest);
const locale = positionals[0] || "";

if (cmd === "init") {
  if (!locale || !LOCALE_RE.test(locale) || locale === "zh-CN") {
    console.error(`Invalid locale "${locale}". Expected BCP-47 code (e.g. th, ja, ko, pt-BR) and not zh-CN.`);
    process.exit(2);
  }
  const packPath = path.join(packsDir, `${locale}.json`);
  if (fs.existsSync(packPath)) {
    console.error(`Pack already exists: ${path.relative(root, packPath)}. Use "pnpm i18n:sync ${locale}" instead.`);
    process.exit(1);
  }
  const name = typeof flags.name === "string" && flags.name.trim() ? flags.name.trim() : locale;
  const nativeName = typeof flags.native === "string" && flags.native.trim() ? flags.native.trim() : name;
  const author = typeof flags.author === "string" && flags.author.trim() ? flags.author.trim() : "@contributor";
  const htmlLang = typeof flags["html-lang"] === "string" && flags["html-lang"].trim() ? flags["html-lang"].trim() : locale;
  const pack = {
    schemaVersion: SCHEMA_VERSION,
    locale,
    name,
    nativeName,
    htmlLang,
    dir: "ltr",
    packVersion: "1.0.0",
    author,
    messages: {},
  };
  writeCanonicalPack(packPath, pack);
  const sourceInfo = extractSourceKeysWithRefs(root);
  const { todoPath, count } = writeMissingWorklist(locale, pack.messages, sourceInfo);
  console.log(`Created ${path.relative(root, packPath)}`);
  console.log(`Exported ${count} semantic keys with Simplified Chinese & English references to ${path.relative(root, todoPath)}`);
  console.log(`Next: fill "translation" fields, then run "pnpm i18n:apply ${locale}" and "pnpm i18n:check ${locale}".`);
} else if (cmd === "sync") {
  if (!locale) usage();
  const packPath = path.join(packsDir, `${locale}.json`);
  if (!fs.existsSync(packPath)) {
    console.error(`Pack not found: ${path.relative(root, packPath)}`);
    process.exit(1);
  }
  const pack = readJson(packPath);
  const sourceInfo = extractSourceKeysWithRefs(root);
  const extraKeys = Object.keys(pack.messages || {}).filter((k) => !sourceInfo.keySet.has(k));
  if (flags.prune && extraKeys.length > 0) {
    for (const k of extraKeys) delete pack.messages[k];
    writeCanonicalPack(packPath, pack);
    console.log(`Pruned ${extraKeys.length} legacy extra key(s) from ${path.relative(root, packPath)}`);
  } else if (extraKeys.length > 0) {
    console.log(`Note: ${extraKeys.length} legacy extra key(s) kept for older clients (pass --prune to remove).`);
  }
  const { todoPath, count } = writeMissingWorklist(locale, pack.messages || {}, sourceInfo);
  console.log(`Synced ${locale}: ${sourceInfo.keys.length - count}/${sourceInfo.keys.length} translated, ${count} missing -> ${path.relative(root, todoPath)}`);
} else if (cmd === "apply") {
  if (!locale) usage();
  const packPath = path.join(packsDir, `${locale}.json`);
  const todoPath = path.join(todoDir, `${locale}.missing.json`);
  if (!fs.existsSync(packPath)) { console.error(`Pack not found: ${path.relative(root, packPath)}`); process.exit(1); }
  if (!fs.existsSync(todoPath)) { console.error(`Worklist not found: ${path.relative(root, todoPath)}. Run "pnpm i18n:sync ${locale}" first.`); process.exit(1); }
  const pack = readJson(packPath);
  const todo = readJson(todoPath);
  pack.messages = pack.messages || {};
  let applied = 0;
  for (const [key, entry] of Object.entries(todo)) {
    const text = typeof entry === "string" ? entry : entry?.translation;
    if (typeof text === "string" && text.trim().length > 0) {
      pack.messages[key] = text;
      applied += 1;
    }
  }
  if (typeof flags.bump === "string" && ["patch", "minor", "major"].includes(flags.bump)) {
    pack.packVersion = bumpSemver(pack.packVersion, flags.bump);
  }
  writeCanonicalPack(packPath, pack);
  console.log(`Applied ${applied} translation(s) into ${path.relative(root, packPath)} (v${pack.packVersion})`);
} else if (cmd === "format") {
  const files = locale
    ? [`${locale}.json`]
    : fs.readdirSync(packsDir).filter((n) => n.endsWith(".json")).sort();
  for (const file of files) {
    const full = path.join(packsDir, file);
    if (!fs.existsSync(full)) { console.error(`Not found: ${path.relative(root, full)}`); process.exit(1); }
    writeCanonicalPack(full, readJson(full));
    console.log(`Formatted ${path.relative(root, full)}`);
  }
} else if (cmd === "check") {
  const checkArgs = [path.join(root, "scripts", "check-i18n-packs.mjs"), "--no-summary"];
  if (locale) checkArgs.push("--locale", locale);
  const res = spawnSync(process.execPath, checkArgs, { cwd: root, stdio: "inherit" });
  process.exit(res.status ?? 1);
} else if (cmd === "preview") {
  if (!locale) usage();
  await runPreview(locale);
} else {
  usage();
}
