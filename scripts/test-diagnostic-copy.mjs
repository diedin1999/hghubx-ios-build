import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "test-results", "diagnostic-copy", new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });
const report = { environment: "Real Settings and clipboard helper; mocked Tauri IPC; not native iOS verification", passed: [], external: [] };
let vite, browser, page;
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  page = await browser.newPage({ viewport: { width: 390, height: 844 }, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1_1 like Mac OS X) AppleWebKit/605.1.15 Version/17.1 Mobile/15E148 Safari/604.1" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    report.external.push(route.request().url());
    return route.abort();
  });
  await page.addInitScript(() => {
    const fixture = {
      delay: 0, failDiag: false, failCopy: false, emptyLog: false, failExport: false, failShare: false,
      failLimit: false, failClear: false,
      logEnabled: false, logLimitMb: 4, logUsedBytes: 256 * 1024,
      limitCalls: [], clearCalls: 0, exportCalls: [],
      diagCalls: 0, nativeCopies: [], webCopies: 0, calls: [],
    };
    const logStatus = () => ({
      enabled: fixture.logEnabled,
      path: "playback.log",
      error: null,
      limitMb: fixture.logLimitMb,
      unlimited: fixture.logLimitMb === 0,
      usedBytes: fixture.logUsedBytes,
      limitBytes: fixture.logLimitMb * 1024 * 1024,
    });
    Object.assign(window, {
      isTauri: true,
      diagnosticCopyFixture: fixture,
      __TAURI_INTERNALS__: { async invoke(command, args = {}) {
        fixture.calls.push(command);
        if (command === "app_boot") return { strict_security: true, base: "https://fixture.invalid" };
        if (command === "line_state") return { base: "https://fixture.invalid", fixed: [] };
        if (command === "proxy_state") return { mode: "custom", url: "http://127.0.0.1:7897", effective: "http://127.0.0.1:7897" };
        if (command === "playback_log_status") return logStatus();
        if (command === "playback_log_set") {
          fixture.logEnabled = Boolean(args.enabled);
          return logStatus();
        }
        if (command === "playback_log_set_limit") {
          fixture.limitCalls.push(args.limitMb);
          if (fixture.failLimit) throw new Error("fixture: limit save failed");
          fixture.logLimitMb = args.limitMb;
          if (args.limitMb > 0 && fixture.logUsedBytes > args.limitMb * 1024 * 1024) {
            fixture.logUsedBytes = args.limitMb * 1024 * 1024;
          }
          return logStatus();
        }
        if (command === "playback_log_clear") {
          fixture.clearCalls++;
          if (fixture.failClear) throw new Error("fixture: clear failed");
          const freedBytes = fixture.logUsedBytes;
          fixture.logUsedBytes = 0;
          return { freedBytes, remainingBytes: 0, status: logStatus() };
        }
        if (command === "playback_log_write" || command === "debug_log" || command === "lan_session_stop" || command === "lan_update_local_snapshot") return;
        if (command === "lan_list_peers" || command === "tv_peer_list" || command === "lan_discover_refresh" || command === "source_cookie_list_all") return [];
        if (command === "lan_get_config") return { deviceId: "diag-fixture", deviceName: "Fixture Device", allowBackground: false };
        if (command === "net_diag") {
          fixture.diagCalls++;
          await new Promise(done => setTimeout(done, fixture.delay));
          if (fixture.failDiag) throw "fixture: diagnostic unavailable";
          return { verdict: "ok_proxy", summary: "应用 HTTP 请求已成功", host: "fixture.invalid", base: "https://fixture.invalid", dns: { count: 1 }, tcp: { ok: false, timeout: true, proxy_bypassed: true, family: "IPv6" }, http: { status: 200, proxy_configured: true }, env: { app_proxy_mode: "custom", app_proxy: "http://127.0.0.1:7897" }, runtime: { os: "linux", ver: "fixture" } };
        }
        if (command === "playback_log_export_full") {
          await new Promise(done => setTimeout(done, 30));
          fixture.exportCalls.push(args);
          if (fixture.failExport) throw new Error("fixture: log unavailable");
          const content = fixture.emptyLog ? "" : '{"event":"fixture.playback","data":{"unicode":"诊断日志"}}\n';
          return {
            filename: "hghubx-logs-fixture.jsonl.txt",
            path: content ? "/private/cache/hghubx-logs-fixture.jsonl.txt" : null,
            content,
            bytes: new TextEncoder().encode(content).length,
            lineCount: content ? 1 : 0,
            truncated: false,
            nativeOpened: !fixture.failShare,
            nativeOutcome: fixture.failShare ? "failed" : "shared",
            nativeError: fixture.failShare ? "" : null,
          };
        }
        if (command === "plugin:clipboard-manager|write_text") {
          if (fixture.failCopy) throw "fixture: clipboard unavailable";
          fixture.nativeCopies.push(args.text);
          return;
        }
        throw new Error(`Unexpected IPC: ${command}`);
      } },
    });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async () => { fixture.webCopies++; throw new DOMException("The request is not allowed by the user agent", "NotAllowedError"); },
    } });
  });
  const load = async () => {
    await page.goto(`${origin}tests/diagnostic-copy.html`);
    await page.waitForFunction(() => document.querySelector('[aria-label="播放诊断日志"]')?.disabled === false);
    const trigger = page.locator("#settings-title-storage");
    assert.equal(await trigger.getAttribute("aria-expanded"), "false");
    await trigger.click();
    assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  };
  const networkButton = () => page.getByRole("button").filter({ has: page.getByText("网络诊断", { exact: true }) });

  await load();
  await page.evaluate(() => { window.diagnosticCopyFixture.delay = 5500; });
  await networkButton().click();
  await page.waitForFunction(() => window.diagnosticCopyFixture.nativeCopies.length === 1);
  const first = await page.evaluate(() => window.diagnosticCopyFixture);
  assert.equal(first.webCopies, 0);
  assert(first.nativeCopies[0].includes("【HGhubX 网络诊断】") && first.nativeCopies[0].includes('"status": 200'));
  assert(first.nativeCopies[0].includes("直连探测（绕过应用 HTTP 代理） · IPv6 · 超时"));
  assert(first.nativeCopies[0].includes("检测到匹配的应用 HTTP 代理配置"));
  assert(first.nativeCopies[0].includes("── 应用代理") && first.nativeCopies[0].includes("自定义代理"));
  await page.getByText(/诊断已复制/).waitFor();
  report.passed.push("After 5.5 seconds of async diagnostics, copy the complete report through native IPC while web clipboard writes reject");

  await load();
  await page.evaluate(() => { window.diagnosticCopyFixture.failCopy = true; });
  await networkButton().click();
  const saved = page.getByRole("textbox", { name: "网络诊断报告" });
  await saved.waitFor();
  assert((await saved.inputValue()).includes("应用 HTTP 请求已成功"));
  assert.equal(await page.getByText(/网络诊断失败：/).count(), 0);
  await page.screenshot({ path: join(output, "report-fallback.png"), fullPage: true, animations: "disabled" });
  await page.evaluate(() => { window.diagnosticCopyFixture.failCopy = false; });
  await page.getByRole("button", { name: "复制报告", exact: true }).click();
  await page.waitForFunction(() => window.diagnosticCopyFixture.nativeCopies.length === 1);
  assert.equal(await page.evaluate(() => window.diagnosticCopyFixture.diagCalls), 1);
  await page.getByText("网络诊断报告已复制", { exact: true }).waitFor();
  report.passed.push("Clipboard failure retains the report; retry copies it without running diagnostics again");

  await load();
  await page.evaluate(() => { window.diagnosticCopyFixture.failDiag = true; });
  await networkButton().click();
  await page.getByText("网络诊断失败：fixture: diagnostic unavailable", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.diagnosticCopyFixture.nativeCopies.length), 0);
  assert.equal(await page.getByRole("textbox", { name: "网络诊断报告" }).count(), 0);
  report.passed.push("Diagnostic failure is distinct from clipboard failure and never reports a successful copy");

  await load();
  assert.equal(await page.getByText("复制播放诊断日志", { exact: true }).count(), 0);
  const exportButton = () => page.getByRole("button").filter({ has: page.getByText("导出诊断日志", { exact: true }) });
  await exportButton().click();
  await page.getByText(/已调起分享（/).waitFor();
  assert.equal(await page.evaluate(() => window.diagnosticCopyFixture.exportCalls.length), 1);
  assert.equal(await page.evaluate(() => window.diagnosticCopyFixture.exportCalls[0].reveal), true);
  assert.equal(await page.evaluate(() => window.diagnosticCopyFixture.nativeCopies.length), 0);
  report.passed.push("Playback logs export via playback_log_export_full without the removed clipboard copy entry");

  for (const failure of ["emptyLog", "failExport"]) {
    await load();
    await page.evaluate(key => { window.diagnosticCopyFixture[key] = true; }, failure);
    await exportButton().click();
    await page.getByText(failure === "emptyLog" ? "尚无诊断日志，请开启后复现问题" : "fixture: log unavailable", { exact: true }).waitFor();
    assert.equal(await page.getByText(/已调起分享（/).count(), 0);
  }
  report.passed.push("Empty or unreadable logs report an error instead of claiming a successful export");

  await load();
  await page.evaluate(() => { window.diagnosticCopyFixture.failShare = true; });
  await exportButton().click();
  await page.getByText("导出日志失败", { exact: true }).waitFor();
  assert.equal(await page.getByText(/已调起分享（/).count(), 0);
  report.passed.push("Native playback log export failure displays failure rather than a success message");

  await load();
  await page.evaluate(() => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }); });
  await networkButton().click();
  await page.waitForFunction(() => window.diagnosticCopyFixture.nativeCopies.length === 1);
  const unsupported = await page.evaluate(async () => {
    window.isTauri = false;
    try { await window.copyFixtureText("unavailable"); return "unexpected success"; }
    catch (error) { return error.message; }
  });
  assert.equal(unsupported, "当前环境不支持复制，请在应用中重试");
  report.passed.push("Native copy works without navigator.clipboard; browser-only absence rejects instead of claiming success");

  // Log limit selector: switch tiers, switch to unlimited, and keep previous tier on save failure.
  await load();
  const limitGroup = page.locator('[aria-label="日志上限"]');
  await limitGroup.waitFor();
  assert.equal(await limitGroup.getByRole("button", { name: "4 MB", exact: true }).getAttribute("aria-pressed"), "true");
  await limitGroup.getByRole("button", { name: "16 MB", exact: true }).click();
  await page.getByText("日志上限已设为 16 MB", { exact: true }).waitFor();
  assert.equal(await limitGroup.getByRole("button", { name: "16 MB", exact: true }).getAttribute("aria-pressed"), "true");
  await limitGroup.getByRole("button", { name: "无上限", exact: true }).click();
  await page.getByText("日志上限已设为无上限", { exact: true }).waitFor();
  assert.equal(await limitGroup.getByRole("button", { name: "无上限", exact: true }).getAttribute("aria-pressed"), "true");
  await page.getByText("当前已占用 256 KB · 无上限", { exact: true }).waitFor();
  await page.evaluate(() => { window.diagnosticCopyFixture.failLimit = true; });
  await limitGroup.getByRole("button", { name: "8 MB", exact: true }).click();
  await page.getByText("fixture: limit save failed", { exact: true }).waitFor();
  assert.equal(await limitGroup.getByRole("button", { name: "无上限", exact: true }).getAttribute("aria-pressed"), "true");
  assert.deepEqual(await page.evaluate(() => window.diagnosticCopyFixture.limitCalls), [16, 0, 8]);
  report.passed.push("Log limit tiers persist via playback_log_set_limit, support unlimited, and preserve previous tier on failure");

  // Log cleanup modal: cancel does not clear, failure stays in modal, confirm frees usage while preserving toggle & limit.
  await load();
  await page.getByRole("switch", { name: "播放诊断日志" }).click();
  await page.getByText("已开启播放诊断，请复现问题", { exact: true }).waitFor();
  const clearRow = page.getByRole("button").filter({ has: page.getByText("清理日志", { exact: true }) });
  await clearRow.click();
  const clearModal = page.getByRole("dialog", { name: "清理日志" });
  await clearModal.waitFor();
  await clearModal.getByRole("button", { name: "取消", exact: true }).click();
  await clearModal.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.diagnosticCopyFixture.clearCalls), 0);

  await page.evaluate(() => { window.diagnosticCopyFixture.failClear = true; });
  await clearRow.click();
  await clearModal.waitFor();
  await clearModal.getByRole("button", { name: "确定清理", exact: true }).click();
  await clearModal.getByRole("alert").getByText("fixture: clear failed", { exact: true }).waitFor();
  await page.evaluate(() => { window.diagnosticCopyFixture.failClear = false; });
  await clearModal.getByRole("button", { name: "确定清理", exact: true }).click();
  await clearModal.waitFor({ state: "hidden" });
  await page.getByText("日志已清理，释放 256 KB", { exact: true }).waitFor();
  await page.getByText("当前无日志占用 · 上限 4 MB", { exact: true }).waitFor();
  assert.equal(await page.getByRole("switch", { name: "播放诊断日志" }).getAttribute("aria-checked"), "true");
  assert.equal(await page.evaluate(() => window.diagnosticCopyFixture.clearCalls), 2);
  report.passed.push("Log cleanup requires confirmation, surfaces failure inline, frees bytes, and preserves toggle and limit");

  assert.deepEqual(errors, []);
  assert.deepEqual(report.external, []);
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.error = String(error.stack || error);
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser?.close();
  await vite?.close();
  console.log(`Artifacts: ${output}`);
}
