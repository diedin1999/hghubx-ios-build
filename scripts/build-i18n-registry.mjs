#!/usr/bin/env node
// Build official i18n-packs Release artifacts deterministically:
//   - <locale>.<sha8>.json (byte-for-byte copy of i18n/packs/<locale>.json)
//   - registry.json (content-addressed asset names only; no arbitrary URLs)
//   - registry.json.sig (optional Ed25519 signature when I18N_PACKS_SIGNING_PRIVATE_KEY is set)
//   - template.json (translator reference with English copy, placeholders & source refs)
//   - SHA256SUMS.txt
// Also supports: node scripts/build-i18n-registry.mjs --keygen
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  extractPlaceholders,
  extractSourceKeysWithRefs,
  OFFICIAL_LOCALES,
  sha256Hex,
  validatePackBuffer,
} from "./check-i18n-packs.mjs";

const REGISTRY_SCHEMA = "hghubx-i18n-registry/v2";

function runKeygen() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  // Ed25519 SPKI DER is 44 bytes: 12-byte ASN.1 prefix + 32-byte raw public key.
  const rawPub = spkiDer.subarray(spkiDer.length - 32);
  const pubB64Url = rawPub.toString("base64url");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" });
  console.log("=== HGhubX i18n-packs Ed25519 Keypair ===");
  console.log("1) Commit this public key into src-tauri/src/i18n_packs/verify.rs (TRUSTED_KEYS):");
  console.log(`   ("k1", "${pubB64Url}")`);
  console.log("\n2) Store this private key PEM ONLY in GitHub Environment 'i18n-packs-publish' secret I18N_PACKS_SIGNING_PRIVATE_KEY:");
  console.log(privPem.trim());
  process.exit(0);
}

function parseArgs(argv) {
  const out = {
    outDir: path.resolve(process.cwd(), "dist-i18n-packs"),
    packsDir: path.resolve(process.cwd(), "i18n/packs"),
    prevRegistry: "",
    keyId: process.env.I18N_PACKS_SIGNING_KEY_ID || "k1",
    signKeyEnv: "I18N_PACKS_SIGNING_PRIVATE_KEY",
    githubOutput: process.env.GITHUB_OUTPUT || "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--keygen") runKeygen();
    else if (a === "--out") out.outDir = path.resolve(argv[++i] || "");
    else if (a === "--packs-dir") out.packsDir = path.resolve(argv[++i] || "");
    else if (a === "--prev-registry") out.prevRegistry = path.resolve(argv[++i] || "");
    else if (a === "--key-id") out.keyId = argv[++i] || "k1";
    else if (a === "--sign-key-env") out.signKeyEnv = argv[++i] || "I18N_PACKS_SIGNING_PRIVATE_KEY";
  }
  return out;
}

function stableFingerprint(registry) {
  return sha256Hex(
    JSON.stringify({
      schemaVersion: registry.schemaVersion,
      sourceKeyCount: registry.sourceKeyCount,
      sourceKeysSha256: registry.sourceKeysSha256,
      packs: registry.packs,
    }),
  );
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sourceInfo = extractSourceKeysWithRefs(process.cwd());
  const sourceKeysSha256 = sha256Hex(JSON.stringify(sourceInfo.keys));

  const files = fs
    .readdirSync(opts.packsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => e.name)
    .sort();

  let prevRegistry = null;
  if (opts.prevRegistry && fs.existsSync(opts.prevRegistry)) {
    try {
      prevRegistry = JSON.parse(fs.readFileSync(opts.prevRegistry, "utf8"));
    } catch {
      prevRegistry = null;
    }
  }

  fs.rmSync(opts.outDir, { recursive: true, force: true });
  fs.mkdirSync(opts.outDir, { recursive: true });

  const entries = [];
  const checksums = [];
  let zhCnMessages = {};
  let enMessages = {};

  for (const file of files) {
    const full = path.join(opts.packsDir, file);
    const buffer = fs.readFileSync(full);
    const check = validatePackBuffer({ filename: file, buffer, sourceInfo });
    if (!check.ok || !check.stats) {
      console.error(`build-i18n-registry: pack "${file}" failed validation:`);
      for (const e of check.errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    const s = check.stats;
    if (s.locale === "zh-CN") {
      zhCnMessages = JSON.parse(buffer.toString("utf8")).messages || {};
      // Base template zh-CN is always compiled into the client; not published as a downloadable pack.
      continue;
    }
    if (s.locale === "en") {
      enMessages = JSON.parse(buffer.toString("utf8")).messages || {};
    }
    const sha8 = s.fileSha256.slice(0, 8);
    const asset = `${s.locale}.v2.${sha8}.json`;
    // Copy exact source bytes so Git and Release hashes match 1:1.
    fs.writeFileSync(path.join(opts.outDir, asset), buffer);
    checksums.push(`${s.fileSha256}  ${asset}`);
    entries.push({
      locale: s.locale,
      name: s.name,
      nativeName: s.nativeName,
      htmlLang: s.htmlLang,
      dir: s.dir,
      tier: OFFICIAL_LOCALES.has(s.locale) ? "official" : "community",
      packVersion: s.packVersion,
      author: s.author,
      translatedKeys: s.translatedKeys,
      totalKeys: s.totalKeys,
      coverage: s.coverage,
      sizeBytes: s.sizeBytes,
      fileSha256: s.fileSha256,
      asset,
    });
  }

  // Sort packs alphabetically A–Z by English name (tie-breaking by locale code).
  entries.sort((a, b) => {
    const cmp = a.name.localeCompare(b.name, "en", { sensitivity: "base" });
    return cmp !== 0 ? cmp : a.locale.localeCompare(b.locale, "en");
  });

  const prevRevision = Number.isInteger(prevRegistry?.revision) && prevRegistry.revision > 0 ? prevRegistry.revision : 0;
  const candidate = {
    schemaVersion: REGISTRY_SCHEMA,
    revision: prevRevision + 1,
    generatedAt: new Date().toISOString(),
    sourceKeyCount: sourceInfo.keys.length,
    sourceKeysSha256,
    packs: entries,
  };

  const prevFp = prevRegistry ? stableFingerprint(prevRegistry) : "";
  const nextFp = stableFingerprint(candidate);
  const changed = !prevRegistry || prevFp !== nextFp;

  const registryJson = JSON.stringify(candidate, null, 2) + "\n";
  const registryBuf = Buffer.from(registryJson, "utf8");
  fs.writeFileSync(path.join(opts.outDir, "registry.v2.json"), registryBuf);
  checksums.push(`${sha256Hex(registryBuf)}  registry.v2.json`);

  let signed = false;
  const rawPriv = (process.env[opts.signKeyEnv] || "").trim();
  const privPem = rawPriv && !rawPriv.includes("\n") ? rawPriv.replace(/\\n/g, "\n") : rawPriv;
  if (privPem) {
    const keyObj = crypto.createPrivateKey(privPem);
    const sig = crypto.sign(null, registryBuf, keyObj).toString("base64url");
    const sigDoc = JSON.stringify({ keyId: opts.keyId, algorithm: "ed25519", signature: sig }, null, 2) + "\n";
    const sigBuf = Buffer.from(sigDoc, "utf8");
    fs.writeFileSync(path.join(opts.outDir, "registry.v2.json.sig"), sigBuf);
    checksums.push(`${sha256Hex(sigBuf)}  registry.v2.json.sig`);
    signed = true;
  }

  // Build translator template.v2.json with Simplified Chinese + English copy + source refs + placeholders.
  const templateMessages = {};
  for (const key of sourceInfo.keys) {
    const zhText = zhCnMessages[key] || sourceInfo.baseMessages?.[key] || "";
    const ph = extractPlaceholders(zhText);
    templateMessages[key] = {
      zhCN: zhText,
      en: enMessages[key] || "",
      missingEnRef: !enMessages[key],
      placeholders: ph ? ph.split(",") : [],
      refs: (sourceInfo.refsByKey.get(key) || []).slice(0, 4),
      translation: "",
    };
  }
  const templateBuf = Buffer.from(
    JSON.stringify(
      {
        schemaVersion: "hghubx-i18n-template/v2",
        sourceKeyCount: sourceInfo.keys.length,
        sourceKeysSha256,
        messages: templateMessages,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  fs.writeFileSync(path.join(opts.outDir, "template.v2.json"), templateBuf);
  checksums.push(`${sha256Hex(templateBuf)}  template.v2.json`);

  checksums.sort();
  fs.writeFileSync(path.join(opts.outDir, "SHA256SUMS.v2.txt"), checksums.join("\n") + "\n", "utf8");

  if (opts.githubOutput) {
    fs.appendFileSync(
      opts.githubOutput,
      `changed=${changed}\nrevision=${candidate.revision}\nsigned=${signed}\npack_count=${entries.length}\n`,
    );
  }
  console.log(
    `build-i18n-registry: ${entries.length} pack(s), revision=${candidate.revision}, changed=${changed}, signed=${signed} -> ${opts.outDir}`,
  );
}

main();
