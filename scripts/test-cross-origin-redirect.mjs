#!/usr/bin/env node
// Regression test for PR #390 (#377):
//   1. classifyApiError() strips JS stacks & URLs before matching and evaluates
//      cross-origin redirect / security-policy / redirect-failure regexes before
//      transport regexes, returning single-source-of-truth reasonCode + message.
//   2. formatNetDiag() formats cross_origin_redirect & redirected_origin.
//   3. SourceManager + useSourceChecks persist reasonCode (omitting APP_ERROR),
//      re-translate across locale switches & reloads, and stay backward-compatible
//      with legacy reason-only hghubx_source_checks_v1 entries.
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
    if (await access(candidate).then(() => true, () => false)) {
      executablePath = candidate;
      break;
    }
  }
}

let vite;
let browser;
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false, hmr: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce" });
  const external = [];
  const pageErrors = [];
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });

  await context.addInitScript(installFixture, { theme: "dark", titles: ["示例剧一"] });
  await context.addInitScript(() => {
    localStorage.setItem("hghubx_usage_agreement", JSON.stringify({
      version: "2026-11-15-v1",
      accepted: true,
      acceptedAt: "2026-11-15T00:00:00.000Z",
    }));
    if (!localStorage.getItem("hghubx_source_checks_v1")) {
      localStorage.setItem("hghubx_source_checks_v1", JSON.stringify({
        version: 1,
        results: {
          "legacy-source": {
            version: "1.0.0",
            installedAt: 100,
            checkedAt: Date.now() - 5000,
            result: "unreachable",
            ms: 120,
            itemCount: 0,
            reason: "请求超时，请检查网络或切换线路（NET_TIMEOUT）",
          },
        },
      }));
    }
    const baseInvoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (command === "source_state") {
        return {
          activeSourceId: "redirect-source",
          allowUntrusted: true,
          sources: [
            {
              id: "redirect-source",
              name: "Redirect Source",
              version: "1.0.0",
              description: "Redirect fixture",
              author: "Fixture",
              apiVersion: "1",
              runtimeKind: "quickjs",
              origins: ["https://fixture.invalid"],
              capabilities: {
                home: true,
                search: true,
                catalog: { categories: true, tags: true, rankings: true, authors: true },
                detail: { episodes: true, related: true, comments: true },
                playback: { hls: true, mp4: true, subtitles: true },
                posts: true,
                account: true,
                lines: true,
              },
              updateUrls: [],
              signature: { status: "unsigned", keyId: "", fingerprint: "" },
              installedAt: 200,
              active: true,
            },
            {
              id: "legacy-source",
              name: "Legacy Source",
              version: "1.0.0",
              description: "Legacy check entry fixture",
              author: "Fixture",
              apiVersion: "1",
              runtimeKind: "quickjs",
              origins: ["https://legacy.invalid"],
              capabilities: {
                home: true,
                search: false,
                catalog: { categories: false, tags: false, rankings: false, authors: false },
                detail: { episodes: false, related: false, comments: false },
                playback: { hls: true, mp4: false, subtitles: false },
                posts: false,
                account: false,
                lines: false,
              },
              updateUrls: [],
              signature: { status: "unsigned", keyId: "", fingerprint: "" },
              installedAt: 100,
              active: false,
            },
          ],
        };
      }
      if (command === "source_test") {
        if (args.id === "redirect-source") {
          return {
            ok: false,
            ms: 42,
            method: "home",
            itemCount: 0,
            sampleTitle: null,
            error: "重定向目标不在 manifest.network 白名单内：https://timeout-dns.ssl-proxy.example",
          };
        }
        return {
          ok: false,
          ms: 15,
          method: "home",
          itemCount: 0,
          sampleTitle: null,
          error: "自定义业务提示",
        };
      }
      return baseInvoke(command, args);
    };
  });

  const page = await context.newPage();
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator(".hg-launch").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});

  // 1. Direct module checks for classifyApiError, formatApiErrorReason, and formatNetDiag
  const moduleCheck = await page.evaluate(async () => {
    const { classifyApiError, formatApiErrorReason } = await import("/src/shared/api/errorFormat.ts");
    const { formatNetDiag } = await import("/src/shared/diagnostics/netDiagReport.ts");
    const { downloadAndApplyLocale, setLocale } = await import("/src/shared/i18n/index.ts");

    const crossOrigin = classifyApiError(
      "重定向目标不在 manifest.network 白名单内：https://timeout-dns.ssl-proxy.example",
    );
    const wrappedCrossOrigin = classifyApiError(
      "视频源执行失败：Error: 重定向目标不在 manifest.network 白名单内：https://timeout-dns.ssl-proxy.example at unwrap (eval_script:7:30)",
    );
    const secPolicy = classifyApiError(
      "禁止访问普通内网、回环或保留地址（仅放行 FakeIP 198.18.0.0/15）：http://proxy.timeout-dns.ssl.example",
    );
    const redirectLoop = classifyApiError(
      "重定向次数超出上限（https://timeout.dns.ssl.proxy.example）",
    );
    const realTimeout = classifyApiError(
      "error sending request for url (https://proxy-dns.example/): operation timed out",
    );
    const appErr = classifyApiError("自定义业务提示 https://example.invalid/a");
    const diagText = formatNetDiag({
      verdict: "cross_origin_redirect",
      summary: "当前线路跳转到外部域名（https://external.example，HTTP 302），视频源请求会被拦截",
      http: {
        status: 302,
        cross_origin_redirect: true,
        redirected_origin: "https://external.example",
      },
    });
    await downloadAndApplyLocale("en");
    const enRedirectMsg = formatApiErrorReason("NET_REDIRECT_CROSS_ORIGIN");
    await setLocale("zh-CN");
    return {
      crossOrigin,
      wrappedCrossOrigin,
      secPolicy,
      redirectLoop,
      realTimeout,
      appErr,
      diagText,
      enRedirectMsg,
    };
  });

  assert.equal(moduleCheck.crossOrigin.code, "NET_REDIRECT");
  assert.equal(moduleCheck.crossOrigin.reasonCode, "NET_REDIRECT_CROSS_ORIGIN");
  assert.equal(moduleCheck.crossOrigin.networkish, false);
  assert.equal(moduleCheck.crossOrigin.logSummary, "重定向目标不在 manifest.network 白名单内：[url]");

  assert.equal(moduleCheck.wrappedCrossOrigin.code, "NET_REDIRECT");
  assert.equal(moduleCheck.wrappedCrossOrigin.reasonCode, "NET_REDIRECT_CROSS_ORIGIN");
  assert.equal(moduleCheck.wrappedCrossOrigin.networkish, false);

  assert.equal(moduleCheck.secPolicy.code, "SEC_POLICY");
  assert.equal(moduleCheck.secPolicy.reasonCode, "SEC_POLICY_PRIVATE_ADDR");
  assert.equal(moduleCheck.secPolicy.networkish, false);

  assert.equal(moduleCheck.redirectLoop.code, "NET_REDIRECT");
  assert.equal(moduleCheck.redirectLoop.reasonCode, "NET_REDIRECT");
  assert.equal(moduleCheck.redirectLoop.networkish, false);

  assert.equal(moduleCheck.realTimeout.code, "NET_TIMEOUT");
  assert.equal(moduleCheck.realTimeout.reasonCode, "NET_TIMEOUT");
  assert.equal(moduleCheck.realTimeout.networkish, true);

  assert.equal(moduleCheck.appErr.code, "APP_ERROR");
  assert.equal(moduleCheck.appErr.reasonCode, "APP_ERROR");

  assert(moduleCheck.diagText.includes("线路跳转到外部域名"));
  assert(moduleCheck.diagText.includes("跳转目标      https://external.example"));
  assert.equal(
    moduleCheck.enRedirectMsg,
    "Source redirected to an unauthorized external domain; it may be expired, moved, or hijacked. Switch or update the source (NET_REDIRECT)",
  );

  // 2. Real Settings -> inline desktop SourceManager UI persistence & cross-locale re-translation
  const openSourcesPane = async () => {
    const btn = page.locator("#settings-title-sources");
    await btn.waitFor();
    if ((await btn.getAttribute("aria-current")) !== "location" && (await btn.getAttribute("aria-expanded")) !== "true") {
      await btn.click();
    }
    const panel = page.locator("#settings-panel-sources");
    await panel.waitFor({ state: "visible" });
    return panel;
  };
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
  const sourcesPanel = await openSourcesPane();

  // Pre-seeded legacy entry renders without error
  await sourcesPanel.getByText("请求超时，请检查网络或切换线路（NET_TIMEOUT）", { exact: true }).waitFor();

  // Run source test on Redirect Source
  const redirectCard = sourcesPanel.locator("div", { hasText: "Redirect Source" }).filter({
    has: page.getByRole("button", { name: "测试", exact: true }),
  }).last();
  await redirectCard.getByRole("button", { name: "测试", exact: true }).click();

  await sourcesPanel.getByText("本次检测未通过", { exact: true }).waitFor();
  const zhReason = "视频源跳转到未授权的外部域名，可能已失效、换域或被劫持，请更换或更新视频源（NET_REDIRECT）";
  await sourcesPanel.getByText(zhReason, { exact: true }).waitFor();

  // Verify persisted localStorage contains reasonCode for redirect-source and preserves legacy entry
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("hghubx_source_checks_v1") || "{}"));
  assert.equal(stored.results?.["redirect-source"]?.reasonCode, "NET_REDIRECT_CROSS_ORIGIN");
  assert.equal(stored.results?.["redirect-source"]?.reason, zhReason);
  assert.equal(stored.results?.["legacy-source"]?.reason, "请求超时，请检查网络或切换线路（NET_TIMEOUT）");
  assert.equal(stored.results?.["legacy-source"]?.reasonCode, undefined);

  // Switch locale to English, switch back to Sources pane -> re-translates immediately
  const langBtn = page.locator("#settings-title-general");
  if ((await langBtn.getAttribute("aria-current")) !== "location" && (await langBtn.getAttribute("aria-expanded")) !== "true") {
    await langBtn.click();
  }
  await page.locator('[data-locale="en"]').click();
  await page.waitForFunction(() => document.documentElement.lang === "en");

  const sourcesPanelEn = await openSourcesPane();
  const enReason = "Source redirected to an unauthorized external domain; it may be expired, moved, or hijacked. Switch or update the source (NET_REDIRECT)";
  await sourcesPanelEn.getByText(enReason, { exact: true }).waitFor();
  await sourcesPanelEn.getByText("请求超时，请检查网络或切换线路（NET_TIMEOUT）", { exact: true }).waitFor();

  // Reload in English and verify translated reason still renders cleanly
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".hg-launch").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const sourcesPanelReload = await openSourcesPane();
  await sourcesPanelReload.getByText(enReason, { exact: true }).waitFor();
  await sourcesPanelReload.getByText("请求超时，请检查网络或切换线路（NET_TIMEOUT）", { exact: true }).waitFor();

  // Verify APP_ERROR persists reason without reasonCode
  const legacyCardEn = sourcesPanelReload.locator("div", { hasText: "Legacy Source" }).filter({
    has: page.getByRole("button", { name: "Test", exact: true }),
  }).last();
  await legacyCardEn.getByRole("button", { name: "Test", exact: true }).click();
  await sourcesPanelReload.getByText("自定义业务提示", { exact: true }).waitFor();
  const storedAfterAppErr = await page.evaluate(() => JSON.parse(localStorage.getItem("hghubx_source_checks_v1") || "{}"));
  assert.equal(storedAfterAppErr.results?.["legacy-source"]?.reason, "自定义业务提示");
  assert.equal(storedAfterAppErr.results?.["legacy-source"]?.reasonCode, undefined);

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
  assert.deepEqual(external, [], `Unexpected external requests: ${external.join(", ")}`);
  console.log("PASS: cross-origin redirect classification, netDiag formatting, and cross-locale source check persistence");
  await context.close();
} finally {
  if (browser) await browser.close();
  if (vite) await vite.close();
}
