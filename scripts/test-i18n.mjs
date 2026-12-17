#!/usr/bin/env node
// Real Settings + App i18n regression in Chromium (mocked Tauri IPC, no upstream network):
//   1. Default locale is zh-CN (ignores navigator.language); zh-CN, zh-TW, and en are ALL built-in.
//   2. Appearance & General settings (#settings-title-general) switches zh-CN / zh-TW / en
//      instantly offline with zero downloads and zero remove buttons, persists hghubx_locale across reload.
//   3. Downloadable official community packs (e.g. ja) download, apply, persist, and remove cleanly back to zh-CN.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let executablePath = process.env.BROWSER_EXECUTABLE;
if (!executablePath) {
  for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
  }
}

let vite, browser;
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false, hmr: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce" });
  const external = [];
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  await context.addInitScript(installFixture, {
    theme: "dark",
    titles: ["示例剧一"],
    i18nExtraPacks: [
      {
        locale: "ja",
        name: "Japanese",
        nativeName: "日本語",
        htmlLang: "ja",
        dir: "ltr",
        tier: "community",
        packVersion: "2.0.0",
        author: "@community",
        translatedKeys: 1200,
        totalKeys: 1500,
        coverage: 80,
        sizeBytes: 52000,
        fileSha256: "c".repeat(64),
        asset: "ja.v2.cccccccc.json",
      },
    ],
  });
  await context.addInitScript(() => {
    localStorage.setItem("hghubx_usage_agreement", JSON.stringify({
      version: "2026-11-15-v1", accepted: true, acceptedAt: "2026-11-15T00:00:00.000Z",
    }));
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener() {} };
    window.__I18N_FIXTURE__ = {
      packPayloads: {
        ja: {
          schemaVersion: "hghubx-i18n-pack/v2",
          locale: "ja",
          name: "Japanese",
          nativeName: "日本語",
          htmlLang: "ja",
          dir: "ltr",
          packVersion: "2.0.0",
          author: "@community",
          messages: {
            "nav.settings": "設定（日本語）",
            "settings.language.title": "言語",
          },
        },
      },
    };
    const calls = [];
    window.__I18N_IPC_CALLS__ = calls;
    const origInvoke = window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
    window.__TAURI_INTERNALS__.invoke = (command, args = {}) => {
      if (typeof command === "string" && command.startsWith("i18n_")) {
        calls.push({ command, locale: args?.locale ?? null });
      }
      return origInvoke(command, args);
    };
  });

  const page = await context.newPage();
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator(".hg-launch").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});

  // 1. Default locale is zh-CN
  await page.getByRole("button", { name: "设置", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.lang), "zh-CN");
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), null);

  // Open Settings -> Appearance & General section (#settings-title-general)
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
  const langBtn = page.locator("#settings-title-general");
  const ensureLangOpen = async () => {
    await langBtn.waitFor();
    const expanded = await langBtn.getAttribute("aria-expanded");
    const current = await langBtn.getAttribute("aria-current");
    if (expanded !== "true" && current !== "location") await langBtn.click();
  };
  await ensureLangOpen();

  // 2. All 3 built-ins (zh-CN, zh-TW, en) appear immediately with zero Remove buttons and are excluded from Downloadable
  for (const code of ["zh-CN", "zh-TW", "en"]) {
    const btn = page.locator(`[data-locale="${code}"][data-locale-state="builtin"]`);
    await btn.waitFor();
    assert.equal(await page.locator(`[data-locale-remove="${code}"]`).count(), 0);
    assert.equal(await page.locator(`[data-locale="${code}"][data-locale-state="downloadable"]`).count(), 0);
  }

  // 3. Instant offline switch to 繁體中文 (zero download / read IPC calls)
  await page.locator('[data-locale="zh-TW"][data-locale-state="builtin"]').click();
  await page.waitForFunction(() => document.documentElement.lang === "zh-Hant");
  await page.getByRole("heading", { name: "設定", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), "zh-TW");
  const ipcAfterZhTw = await page.evaluate(() => window.__I18N_IPC_CALLS__);
  assert.equal(
    ipcAfterZhTw.filter((c) => c.command === "i18n_download_pack" || c.command === "i18n_read_pack").length,
    0,
    "Built-in zh-TW switch must not invoke i18n_download_pack or i18n_read_pack",
  );

  // Reload and verify 繁體中文 persists offline
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".hg-launch").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  await page.waitForFunction(() => document.documentElement.lang === "zh-Hant");
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await page.getByRole("heading", { name: "設定", exact: true }).waitFor();
  await ensureLangOpen();

  // 4. Instant offline switch to English
  await page.locator('[data-locale="en"][data-locale-state="builtin"]').click();
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), "en");
  const ipcAfterEn = await page.evaluate(() => window.__I18N_IPC_CALLS__);
  assert.equal(
    ipcAfterEn.filter((c) => c.command === "i18n_download_pack" || c.command === "i18n_read_pack").length,
    0,
    "Built-in en switch must not invoke i18n_download_pack or i18n_read_pack",
  );

  // Reload and verify English persists offline
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".hg-launch").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  await ensureLangOpen();

  // 5. Community pack (ja) downloads, falls back missing keys to English, applies, and removes cleanly back to zh-CN
  const jaBtn = page.locator('[data-locale="ja"][data-locale-state="downloadable"]');
  await jaBtn.waitFor();
  await jaBtn.click();
  await page.waitForFunction(() => document.documentElement.lang === "ja");
  await page.getByRole("heading", { name: "設定（日本語）", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), "ja");
  await page.locator('[data-locale="ja"][data-locale-state="installed"]').waitFor();

  await page.locator('[data-locale-remove="ja"]').click();
  const removeDialog = page.getByRole("dialog", { name: "Remove Language Pack" });
  await removeDialog.waitFor();
  await removeDialog.getByRole("button", { name: "Remove", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
  await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), "zh-CN");

  // 6. Instant built-in zh-TW -> zh-CN switch works offline
  await page.locator('[data-locale="zh-TW"][data-locale-state="builtin"]').click();
  await page.waitForFunction(() => document.documentElement.lang === "zh-Hant");
  await page.locator('[data-locale="zh-CN"][data-locale-state="builtin"]').click();
  await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
  await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), "zh-CN");
  assert.equal(external.length, 0, `Unexpected external requests: ${external.join(", ")}`);

  console.log("PASS: i18n defaults to zh-CN, switches built-in zh-CN/zh-TW/en instantly offline, and downloads/removes community packs cleanly");
  await context.close();
} finally {
  if (browser) await browser.close();
  if (vite) await vite.close();
}
