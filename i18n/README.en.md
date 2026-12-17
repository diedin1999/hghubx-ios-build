# HGhubX Language Pack Contribution Guide

> 简体中文指南：[README.md](README.md)

HGhubX uses a **semantic-key reference + unified canonical template** architecture: all UI strings reference dot-separated semantic keys (such as `nav.home`, `settings.language.title`) backed by [`i18n/packs/zh-CN.json`](packs/zh-CN.json) with compile-time TypeScript `MessageKey` validation. Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`), and English (`en`) are bundled out of the box directly from [`i18n/packs/`](packs/) as the single source of truth. Additional community UI locales live as standalone JSON packs under [`i18n/packs/`](packs/), are reviewed and merged via Pull Request, and are automatically published by official workflows so users can download and verify them inside the app.

**HGhubX intentionally does not support third-party local or external URL pack imports.** Only language packs reviewed and merged into this repository are offered for download.

---

## PR Rules (Enforced Automatically by CI)

1. **Touch only your target `i18n/packs/<locale>.json`**: Community translation PRs must not modify the canonical base template `i18n/packs/zh-CN.json` or touch `src/`, `src-tauri/`, `.github/`, `scripts/`, docs, or any other file. PRs touching outside paths are rejected immediately.
2. **One file per locale**: File name must match the canonical BCP-47 `locale` field (e.g. `th.json`, `ja.json`, `ko.json`, `fr.json`).
3. **Exact 9-field schema (`hghubx-i18n-pack/v2`)**: Use the semantic keys defined in [`i18n/packs/zh-CN.json`](packs/zh-CN.json) (`<namespace>.<camelCaseSlug>`). Never add derived fields like `sha256`, `tier`, `coverage`, or `downloadUrl`—the official publish workflow computes them automatically:

```json
{
  "schemaVersion": "hghubx-i18n-pack/v2",
  "locale": "th",
  "name": "Thai",
  "nativeName": "ไทย",
  "htmlLang": "th",
  "dir": "ltr",
  "packVersion": "1.0.0",
  "author": "@your-github-handle",
  "messages": {
    "agreement.agreementVersion": "เวอร์ชันข้อตกลง {0}",
    "nav.home": "หน้าแรก",
    "nav.settings": "การตั้งค่า"
  }
}
```

4. **Safety & quality checks**:
   - UTF-8 without BOM, `<= 512 KB`, no duplicate JSON keys.
   - Every key in `messages` must match the dot-separated semantic key format and exist in `i18n/packs/zh-CN.json`.
   - Placeholder sets (`{0}`, `{1}`, …) must match the canonical `zh-CN.json` base string exactly.
   - Do not introduce URLs, domains, HTML/script snippets, or control/BiDi spoofing characters absent from the canonical base string.
   - Strings mentioning `HGhubX` or `PolyForm Noncommercial 1.0.0` must preserve those identifiers verbatim.
   - New packs require at least `30%` coverage; untranslated keys should simply be omitted (non-Chinese packs fall back to English automatically; Chinese variants fall back to Simplified Chinese). Unknown keys not present in `zh-CN.json` / `src/` are rejected.
   - `name` must be an ASCII English language name starting with a Latin letter (e.g. `Chinese (Traditional)`, `Japanese`, `Thai`) for cross-language identification and A–Z sorting.
   - `dir` currently accepts `"ltr"` only.

---

## Option 1: Lightweight Local CLI (Node 22 + pnpm only; No Rust Needed)

```sh
pnpm install --frozen-lockfile

# 1. Start a new language (exports missing semantic keys with zh-CN/en copy & source refs to .i18n-todo/)
pnpm i18n:init th --name "Thai" --native "ไทย" --author "@your-handle"

# 2. Or sync newly added semantic keys for an existing pack
pnpm i18n:sync th

# 3. Fill "translation" entries in .i18n-todo/th.missing.json, then apply them back
pnpm i18n:apply th --bump patch

# 4. Run the exact CI validator locally (< 1 second)
pnpm i18n:check th

# 5. Optional: preview live desktop/mobile/TV layouts in your browser without compiling Rust
pnpm i18n:preview th
```

> `.i18n-todo/` is gitignored. Commit only `i18n/packs/<locale>.json` in your PR.

---

## Option 2: GitHub Web UI (Zero Local Setup)

- **Quick fixes / partial updates**: Edit `i18n/packs/<locale>.json` directly in GitHub's web editor and open a PR (key sorting is advisory-only and will not block web edits).
- **New language**: Download the latest `template.v2.json` from the official `i18n-packs` Release (or reference [`i18n/packs/zh-CN.json`](packs/zh-CN.json) & [`i18n/packs/en.json`](packs/en.json) directly), convert translated entries into the flat 9-field `hghubx-i18n-pack/v2` JSON pack above, and create `i18n/packs/<locale>.json` via PR.
