import assert from "node:assert/strict";
import { access, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../test-results/account-sync-empty-state/", import.meta.url);
await mkdir(output, { recursive: true });
const report = { environment: "Real App in Chromium with delayed mocked Tauri IPC", checks: [], errors: [] };
let vite, browser;

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath });

  const openProfile = async ({
    loggedIn = true,
    favoriteIds = [],
    delaySync = false,
    rejectFirstSync = false,
    rejectHistory = false,
    omitFavorites = false,
    rejectWith401 = false,
    seedCredential = false,
    credentialPassword = "fixture-pass",
    firstEpisodeCount,
    holdFirstCollect = false,
    sourceAccount = null,
    rejectFirstCaptchaLogin = false,
  } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.addInitScript(installFixture, { theme: "light", titles: ["城市与晚风", "重逢在夏日以后", "星河旅人"] });
    await context.addInitScript(options => {
      localStorage.setItem("hghubx_usage_agreement", JSON.stringify({
        version: "2026-11-15-v1", accepted: true, acceptedAt: "2026-11-15T00:00:00.000Z",
      }));
      const original = window.__TAURI_INTERNALS__.invoke;
      const user = {
        id: 9, username: "fixture", nickname: "示例用户", avatar: "", avatar_color: "#63748b",
        counts: { like: 2, collect: options.favoriteIds.length, following: 4 },
      };
      let activeUser = options.loggedIn ? user : null;
      window.__ALLOW_SYNC_SUCCESS__ = !(options.rejectFirstSync || options.rejectWith401);
      window.__API_ME_CALLS__ = 0;
      window.__API_LOGIN_CALLS__ = 0;
      window.__API_LOGIN_PAYLOADS__ = [];
      window.__API_REGISTER_PAYLOADS__ = [];
      window.__API_SEND_CODE_CALLS__ = [];
      window.__API_CAPTCHA_CALLS__ = [];
      window.__API_HISTORY_CALLS__ = 0;
      window.__COLLECT_CALLS__ = [];
      window.__FAVORITE_EPISODE_COUNT__ = options.firstEpisodeCount;
      if (options.seedCredential) localStorage.setItem("hghubx_credential_v1", JSON.stringify({
        username: "fixture", password: options.credentialPassword, userId: user.id, origin: "https://fixture.invalid",
      }));
      window.__ACCOUNT_SYNC_GATE__ = options.delaySync
        ? new Promise(resolve => { window.__releaseAccountSync__ = resolve; })
        : Promise.resolve();
      window.__switchAccount__ = () => {
        activeUser = {
          id: 10, username: "fixture-next", nickname: "切换后的用户", avatar: "", avatar_color: "#63748b",
          counts: { like: 0, collect: options.favoriteIds.length, following: 0 },
        };
        window.dispatchEvent(new Event("hg:line-changed"));
      };
      let firstCollectHeld = false;
      let captchaLoginAttempt = 0;
      const samplePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
      window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
        if (command === "source_state" && options.sourceAccount) {
          const snap = await original(command, args);
          return {
            ...snap,
            sources: snap.sources.map((src, index) => (index === 0 ? { ...src, account: options.sourceAccount } : src)),
          };
        }
        if (command === "app_boot") return { user: activeUser, logged_in: Boolean(activeUser), base: "https://fixture.invalid", strict_security: true };
        if (command === "api_video" && args.id === 1 && window.__FAVORITE_EPISODE_COUNT__) {
          const count = window.__FAVORITE_EPISODE_COUNT__;
          return { ...await original(command, args), is_finished: false, episode_count: count, total_episodes: count,
            episodes: Array.from({ length: count }, (_, index) => ({ id: index + 1, ep_num: index + 1 })) };
        }
        if (command === "api_me") {
          await window.__ACCOUNT_SYNC_GATE__;
          window.__API_ME_CALLS__ += 1;
          if (!window.__ALLOW_SYNC_SUCCESS__) throw options.rejectWith401 ? "401" : new Error("模拟账号同步失败");
          return { user: activeUser, interactions: options.omitFavorites ? {} : { favorite_video_ids: options.favoriteIds }, origin: "https://fixture.invalid" };
        }
        if (command === "api_auth_send_code") {
          window.__API_SEND_CODE_CALLS__.push(args);
          return { ok: true, cooldownSecs: 45, message: "验证码已发至邮箱" };
        }
        if (command === "api_auth_captcha") {
          window.__API_CAPTCHA_CALLS__.push(args);
          const seq = window.__API_CAPTCHA_CALLS__.length;
          return { challengeId: `cid-${seq}`, image: samplePng, expiresInSecs: 120 };
        }
        if (command === "api_register") {
          window.__API_REGISTER_PAYLOADS__.push(args);
          activeUser = { ...user, username: args.username || "registered", nickname: "新注册用户" };
          return { user: activeUser, origin: "https://fixture.invalid" };
        }
        if (command === "api_login") {
          window.__API_LOGIN_CALLS__ += 1;
          window.__API_LOGIN_PAYLOADS__.push(args);
          if (args.expectedUserId !== undefined) {
            if (args.expectedUserId !== activeUser?.id || args.expectedOrigin !== "https://fixture.invalid"
              || args.credentialOrigin !== "https://fixture.invalid") throw new Error("自动登录必须绑定账号与线路");
            if (args.password === "fixture-pass") {
              window.__ALLOW_SYNC_SUCCESS__ = true;
              return { user: activeUser, origin: "https://fixture.invalid" };
            }
            throw "账号或密码不正确";
          }
          captchaLoginAttempt += 1;
          if (options.rejectFirstCaptchaLogin && captchaLoginAttempt === 1) {
            throw "图形验证码错误";
          }
          activeUser = { ...user, username: args.username || "fixture", nickname: "验证码登录用户" };
          return { user: activeUser, origin: "https://fixture.invalid" };
        }
        if (command === "api_collect") {
          window.__COLLECT_CALLS__.push({
            id: args.id, on: args.on, expectedUserId: args.expectedUserId, expectedOrigin: args.expectedOrigin,
          });
          if (options.holdFirstCollect && !args.on && !firstCollectHeld) {
            firstCollectHeld = true;
            await new Promise(resolve => { window.__releaseFirstCollect__ = resolve; });
          }
          return { ok: true };
        }
        if (command === "api_account_history") {
          window.__API_HISTORY_CALLS__ += 1;
          await window.__ACCOUNT_SYNC_GATE__;
          if (options.rejectHistory) throw "模拟历史读取失败";
          if (options.rejectWith401 && !window.__ALLOW_SYNC_SUCCESS__) throw "401";
          return { items: [], pagination: { page: 1, pages: 1, size: 100, total: 0 } };
        }
        return original(command, args);
      };
    }, { loggedIn, favoriteIds, delaySync, rejectFirstSync, rejectHistory, omitFavorites, rejectWith401, seedCredential, credentialPassword, firstEpisodeCount, holdFirstCollect, sourceAccount, rejectFirstCaptchaLogin });
    const page = await context.newPage();
    page.on("pageerror", error => report.errors.push(error.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(origin).origin) return route.continue();
      return route.abort();
    });
    await page.goto(origin);
    await page.getByRole("navigation", { name: "主导航" }).waitFor();
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
    await page.getByRole("heading", { name: "我的", exact: true }).waitFor();
    return { context, page };
  };

  {
    const { context, page } = await openProfile({ favoriteIds: [1], delaySync: true });
    const syncing = page.getByRole("status", { name: "正在同步收藏", exact: true });
    await syncing.waitFor();
    assert.equal(await page.getByText("还没有收藏", { exact: true }).count(), 0,
      "A delayed first account sync must not show the confirmed-empty state");
    await page.evaluate(() => window.__releaseAccountSync__());
    await page.getByRole("button").filter({ hasText: "城市与晚风" }).first().waitFor();
    assert.equal(await syncing.count(), 0, "Sync state clears after the favorite content arrives");
    report.checks.push("delayed sync shows progress instead of an empty state, then renders the favorite card");
    await context.close();
  }

  {
    const { context, page } = await openProfile({ delaySync: true });
    const syncing = page.getByRole("status", { name: "正在同步收藏", exact: true });
    await syncing.waitFor();
    assert.equal(await page.getByText("还没有收藏", { exact: true }).count(), 0,
      "Unknown favorites are not reported as confirmed empty while syncing");
    await page.evaluate(() => window.__releaseAccountSync__());
    await page.getByText("还没有收藏", { exact: true }).waitFor();
    assert.equal(await syncing.count(), 0);
    report.checks.push("after a successful empty sync, the confirmed empty state is shown");
    await context.close();
  }

  {
    const { context, page } = await openProfile({ rejectFirstSync: true });
    const unknown = page.getByText("收藏状态未知", { exact: true });
    await unknown.waitFor();
    assert.equal(await page.getByText("还没有收藏", { exact: true }).count(), 0,
      "A failed first sync must not present favorites as confirmed empty");
    const callsBeforeRetry = await page.evaluate(() => window.__API_ME_CALLS__);
    await page.evaluate(() => { window.__ALLOW_SYNC_SUCCESS__ = true; });
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await page.getByText("还没有收藏", { exact: true }).waitFor();
    assert.equal(await unknown.count(), 0, "Successful retry replaces the unknown state");
    assert.equal(await page.evaluate(calls => window.__API_ME_CALLS__ > calls, callsBeforeRetry), true,
      "Retry invokes account synchronization again");
    report.checks.push("failed first sync shows unknown with retry, then a successful retry confirms the empty state");
    await context.close();
  }

  {
    const { context, page } = await openProfile({ rejectHistory: true });
    await page.getByText("还没有收藏", { exact: true }).waitFor();
    assert.equal(await page.getByText("收藏状态未知", { exact: true }).count(), 0,
      "An unrelated history failure must not invalidate a successfully loaded empty favorites snapshot");
    assert.equal(await page.getByRole("status", { name: "正在同步收藏", exact: true }).count(), 0);
    report.checks.push("successful favorites remain known even when history synchronization fails");
    await context.close();
  }

  {
    const { context, page } = await openProfile({ omitFavorites: true });
    await page.getByText("收藏状态未知", { exact: true }).waitFor();
    assert.equal(await page.getByText("还没有收藏", { exact: true }).count(), 0,
      "A successful profile without favorite ids must not confirm that favorites are empty");
    report.checks.push("missing favorites data stays unknown instead of becoming a confirmed empty collection");
    await context.close();
  }

  {
    const { context, page } = await openProfile({ rejectWith401: true, seedCredential: true });
    await page.getByText("还没有收藏", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__API_LOGIN_CALLS__), 1,
      "A 401 sync must silently re-login once on the current line");
    assert.equal(await page.getByRole("alert").count(), 0,
      "A successful silent re-login must not surface a sync error");
    report.checks.push("account 401 triggers one silent re-login and the retried sync confirms favorites");
    await context.close();
  }

  {
    const { context, page } = await openProfile({ rejectWith401: true, seedCredential: true, credentialPassword: "stale-pass" });
    const alert = page.getByRole("alert");
    await alert.waitFor();
    const text = await alert.innerText();
    assert.match(text, /自动重新登录失败/, "Failed silent re-login must explain itself instead of a raw 401");
    assert.match(text, /重新登录/, "The error must tell the user to re-login on this line");
    assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_credential_v1")), null,
      "A rejected credential must not be kept for further automatic logins");
    assert.equal(await page.getByRole("button", { name: "重试同步" }).count(), 1,
      "The session stays usable and manual retry remains available");
    const loginCalls = await page.evaluate(() => window.__API_LOGIN_CALLS__);
    const meBefore = await page.evaluate(() => window.__API_ME_CALLS__);
    await page.getByRole("button", { name: "重试同步" }).click();
    await page.waitForFunction(calls => window.__API_ME_CALLS__ > calls, meBefore);
    assert.equal(await page.evaluate(() => window.__API_LOGIN_CALLS__), loginCalls,
      "Manual retry must not loop silent re-login after a rejected credential");
    report.checks.push("failed silent re-login keeps the session, clears the stale credential and reports an actionable error");
    await context.close();
  }

  {
    const { context, page } = await openProfile({ favoriteIds: [1], firstEpisodeCount: 12 });
    const card = page.getByRole("button").filter({ hasText: "城市与晚风" }).first();
    await card.getByText("更新至 12 集", { exact: true }).waitFor();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("hghubx_accounts_v1") || "{}")
      .accounts?.[JSON.stringify(["https://fixture.invalid", 9])]?.favEpCounts?.[1] === 12);
    const nav = page.getByRole("navigation", { name: "主导航" });
    await nav.getByRole("button", { name: "分类", exact: true }).click();
    await page.getByRole("heading", { name: "我的", exact: true }).waitFor({ state: "hidden" });
    await page.evaluate(() => { window.__FAVORITE_EPISODE_COUNT__ = 13; });
    await nav.getByRole("button", { name: "我的", exact: true }).click();
    await card.getByText("更新至 12 集", { exact: true }).waitFor();
    report.checks.push("returning to cached favorites keeps the cached episode count");

    const refreshBtn = page.locator("[data-favorite-refresh-button]");
    await refreshBtn.waitFor({ state: "visible" });
    await refreshBtn.click();
    await page.waitForFunction(() => {
      const el = document.querySelector("[data-favorite-refresh-button]");
      return Boolean(el) && !el.hasAttribute("disabled") && el.getAttribute("aria-busy") !== "true";
    });
    await card.getByText("更新至 13 集", { exact: true }).waitFor();
    report.checks.push("desktop refresh button picks up the newly added episode");
    await context.close();
  }

  {
    const { context, page } = await openProfile({ favoriteIds: [1, 2], holdFirstCollect: true });
    const firstCard = page.getByRole("button", { name: "城市与晚风", exact: true });
    const secondCard = page.getByRole("button", { name: "选择重逢在夏日以后", exact: true });
    await firstCard.waitFor();
    await firstCard.click({ button: "right" });
    await secondCard.waitFor();
    await secondCard.click({ button: "right" });
    await page.getByRole("region", { name: "批量管理" }).getByText("已选 2 项", { exact: true }).waitFor();
    await page.getByRole("region", { name: "批量管理" }).getByRole("button", { name: "移除", exact: true }).click();
    await page.getByRole("dialog", { name: "批量移除" }).getByRole("button", { name: "确认移除", exact: true }).click();
    await page.waitForFunction(() => window.__COLLECT_CALLS__.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__COLLECT_CALLS__), [{
      id: 1, on: false, expectedUserId: 9, expectedOrigin: "https://fixture.invalid",
    }], "The first batch removal is pending on the initiating account");

    await page.evaluate(() => window.__switchAccount__());
    await page.locator(".ios-account-card").getByText("切换后的用户", { exact: true }).waitFor();
    await page.getByRole("button", { name: "城市与晚风", exact: true }).waitFor();
    await page.getByRole("button", { name: "重逢在夏日以后", exact: true }).waitFor();
    await page.waitForFunction(() => {
      const accounts = JSON.parse(localStorage.getItem("hghubx_accounts_v1") || "{}").accounts || {};
      return JSON.stringify(accounts[JSON.stringify(["https://fixture.invalid", 10])]?.favs || []) === "[1,2]";
    });

    await page.evaluate(() => window.__releaseFirstCollect__());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await page.evaluate(() => window.__COLLECT_CALLS__), [{
      id: 1, on: false, expectedUserId: 9, expectedOrigin: "https://fixture.invalid",
    }], "Switching accounts while the first request is pending must stop the remaining batch items");
    assert.deepEqual(await page.evaluate(() => {
      const accounts = JSON.parse(localStorage.getItem("hghubx_accounts_v1") || "{}").accounts || {};
      return accounts[JSON.stringify(["https://fixture.invalid", 10])]?.favs || [];
    }), [1, 2], "The new account keeps its server-synced favorites after the old request settles");
    assert.equal(await page.getByText("已取消收藏 2 项", { exact: true }).count(), 0,
      "The old batch must not report success after its account has changed");
    report.checks.push("batch favorite removal stops after account switch while its first request is in flight");
    await context.close();
  }

  // Scenario A: email + OTP + confirmPassword + inviteCode registration strips password on sendCode and passes custom fields
  {
    const { context, page } = await openProfile({
      loggedIn: false,
      sourceAccount: {
        login: {
          fields: [
            { name: "email", type: "email", label: "邮箱" },
            { name: "tenantCode", type: "text", label: "租户码" },
            { name: "password", type: "password", label: "密码" },
          ],
        },
        register: {
          enabled: true,
          notice: "请使用邮箱接收验证码完成注册",
          fields: [
            { name: "email", type: "email", label: "邮箱" },
            { name: "emailCode", type: "code", label: "邮箱验证码", targetField: "email", purpose: "register", cooldownSecs: 45 },
            { name: "password", type: "password", label: "密码", minLength: 6 },
            { name: "confirmPassword", type: "password", label: "确认密码", confirmOf: "password" },
            { name: "inviteCode", type: "text", label: "邀请码", required: false },
          ],
        },
      },
    });
    await page.locator(".ios-account-card").click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "注册", exact: true }).click();
    await dialog.getByText("请使用邮箱接收验证码完成注册", { exact: true }).waitFor();

    await dialog.locator('input[name="email"]').fill("user@example.com");
    await dialog.locator('input[name="password"]').fill("Secret!123");
    await dialog.locator('input[name="confirmPassword"]').fill("Secret!123");
    await dialog.locator('input[name="inviteCode"]').fill("INV-88");

    const sendBtn = dialog.locator('[data-auth-send-code="emailCode"]');
    await sendBtn.click();
    await page.waitForFunction(() => window.__API_SEND_CODE_CALLS__.length === 1);
    const sent = await page.evaluate(() => window.__API_SEND_CODE_CALLS__[0]);
    assert.equal(sent.mode, "register");
    assert.equal(sent.field, "emailCode");
    assert.equal(sent.target, "user@example.com");
    assert.equal(sent.purpose, "register");
    assert.equal(sent.fields?.password, undefined, "sendCode must strip password fields");
    assert.equal(sent.fields?.confirmPassword, undefined, "sendCode must strip confirmPassword fields");
    assert.equal(await sendBtn.isDisabled(), true, "sendCode button enters cooldown disabled state");
    assert.match(await sendBtn.innerText(), /\d+s 后重发/);

    await dialog.locator('input[name="emailCode"]').fill("654321");
    await dialog.locator('button[type="submit"]').click();
    await dialog.waitFor({ state: "hidden" });
    await page.locator(".ios-account-card").getByText("新注册用户", { exact: true }).waitFor();
    const regPayload = await page.evaluate(() => window.__API_REGISTER_PAYLOADS__[0]);
    assert.equal(regPayload.fields.email, "user@example.com");
    assert.equal(regPayload.fields.emailCode, "654321");
    assert.equal(regPayload.fields.inviteCode, "INV-88");
    assert.equal(regPayload.password, "Secret!123");
    assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_credential_v1")), null,
      "Registration must not fabricate missing required login fields (tenantCode) into saved credentials");
    report.checks.push("email OTP registration strips passwords from sendCode, starts cooldown, submits custom fields, and avoids fabricating missing login fields");
    await context.close();
  }

  // Scenario B: graphic captcha login auto-loads, refreshes on login failure, passes challengeId, and disables silent relogin
  {
    const { context, page } = await openProfile({
      loggedIn: false,
      rejectFirstCaptchaLogin: true,
      rejectWith401: true,
      sourceAccount: {
        login: {
          fields: [
            { name: "email", type: "email", label: "邮箱" },
            { name: "password", type: "password", label: "密码" },
            { name: "captcha", type: "captcha", label: "图形验证码", purpose: "login" },
          ],
        },
      },
    });
    await page.locator(".ios-account-card").click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.locator("img.ios-auth-captcha-img").waitFor();
    const initialCaptchaCalls = await page.evaluate(() => window.__API_CAPTCHA_CALLS__.length);
    assert.ok(initialCaptchaCalls >= 1, "Opening a captcha login form must auto-fetch captcha");

    // Dispatch hg:line-changed while captcha modal is open: captcha must clear stale input and recover (not stay permanently disabled loading)
    await dialog.locator('input[name="captcha"]').fill("STALE");
    await page.evaluate(() => { window.dispatchEvent(new Event("hg:line-changed")); });
    await page.waitForFunction(prev => window.__API_CAPTCHA_CALLS__.length > prev, initialCaptchaCalls);
    await dialog.locator("img.ios-auth-captcha-img").waitFor();
    assert.equal(await dialog.locator('[data-auth-captcha-refresh="captcha"]').isDisabled(), false,
      "Captcha refresh button must recover to enabled state after hg:line-changed");
    assert.equal(await dialog.locator('input[name="captcha"]').inputValue(), "",
      "hg:line-changed must clear stale captcha input");
    const afterLineCaptchaCalls = await page.evaluate(() => window.__API_CAPTCHA_CALLS__.length);

    await dialog.locator('input[name="email"]').fill("cap@example.com");
    await dialog.locator('input[name="password"]').fill("fixture-pass");
    await dialog.locator('input[name="captcha"]').fill("BAD1");
    await dialog.locator('button[type="submit"]').click();
    await dialog.getByRole("alert").filter({ hasText: "图形验证码错误" }).waitFor();
    await page.waitForFunction(prev => window.__API_CAPTCHA_CALLS__.length > prev, afterLineCaptchaCalls);
    const refreshedCaptchaCalls = await page.evaluate(() => window.__API_CAPTCHA_CALLS__.length);
    assert.equal(await dialog.locator('input[name="captcha"]').inputValue(), "",
      "Failed login must clear stale captcha input and auto-refresh");

    await dialog.locator('input[name="captcha"]').fill("GOOD");
    await dialog.locator('button[type="submit"]').click();
    await dialog.waitFor({ state: "hidden" });
    await page.locator(".ios-account-card").getByText("验证码登录用户", { exact: true }).waitFor();
    const loginPayload = await page.evaluate(() => window.__API_LOGIN_PAYLOADS__[1]);
    assert.equal(loginPayload.challenges?.captcha, `cid-${refreshedCaptchaCalls}`);
    assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_credential_v1")), null,
      "Captcha-protected login source must not persist reusable credentials");

    // Even if a stale credential exists, 401 must NOT trigger silent relogin on a captcha source.
    await page.getByRole("alert").getByRole("button", { name: "重新登录", exact: true }).waitFor();
    const meCallsBefore = await page.evaluate(() => {
      localStorage.setItem("hghubx_credential_v1", JSON.stringify({
        username: "cap@example.com", password: "fixture-pass", userId: 9, origin: "https://fixture.invalid",
      }));
      return window.__API_ME_CALLS__;
    });
    await page.getByRole("button", { name: "重试同步", exact: true }).click();
    await page.waitForFunction(calls => window.__API_ME_CALLS__ > calls, meCallsBefore);
    assert.equal(await page.evaluate(() => window.__API_LOGIN_CALLS__), 2,
      "401 on captcha login source must skip silent relogin and prompt manual sign-in");
    report.checks.push("captcha login auto-refreshes on failure, submits challengeId, and disables silent relogin");
    await context.close();
  }

  // Scenario C: register.enabled=false hides register tab and required turnstile blocks submit
  {
    const { context, page } = await openProfile({
      loggedIn: false,
      sourceAccount: {
        login: {
          fields: [
            { name: "username", type: "text", label: "账号" },
            { name: "password", type: "password", label: "密码" },
            { name: "cfToken", type: "turnstile", label: "安全验证", required: true, siteKey: "0x4AAAAAAA_demo" },
          ],
        },
        register: { enabled: false },
      },
    });
    await page.locator(".ios-account-card").click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    assert.equal(await dialog.getByRole("button", { name: "注册", exact: true }).count(), 0,
      "register.enabled=false must hide the register tab");
    await dialog.getByText(/暂不支持 Cloudflare 人机验证/).waitFor();
    assert.equal(await dialog.locator('button[type="submit"]').isDisabled(), true,
      "Required reserved turnstile field must disable form submission");
    report.checks.push("register.enabled=false hides register tab and required turnstile blocks submission");
    await context.close();
  }

  // Scenario D: features.favorites/history/following/profile=false avoids false unknown state and hides unsupported links
  {
    const { context, page } = await openProfile({
      omitFavorites: true,
      sourceAccount: {
        features: { favorites: false, history: false, following: false, profile: false },
      },
    });
    await page.getByText("还没有收藏", { exact: true }).waitFor();
    assert.equal(await page.getByText("收藏状态未知", { exact: true }).count(), 0,
      "features.favorites=false must not report unknown cloud favorites");
    assert.equal(await page.getByRole("alert").count(), 0,
      "features.favorites=false must not emit missing-favorites sync error");
    assert.equal(await page.evaluate(() => window.__API_HISTORY_CALLS__), 0,
      "features.history=false must skip remote history sync");
    assert.equal(await page.getByRole("button", { name: "我的关注", exact: true }).count(), 0,
      "features.following=false must hide following entry");
    assert.equal(await page.getByRole("button", { name: "我的主页", exact: true }).count(), 0,
      "features.profile=false must hide profile entry");

    // Seed a local history item for this account and verify clear-history confirm says local-only (not cloud)
    await page.evaluate(() => {
      const key = JSON.stringify(["https://fixture.invalid", 9]);
      localStorage.setItem("hghubx_accounts_v1", JSON.stringify({
        version: 1,
        accounts: {
          [key]: { likes: [], favs: [], follows: [], history: [{ id: 1, ep: 1, t: 30, dur: 120, at: Date.now() }], postLikes: [], postFavs: [], dirtyHistory: {}, localHistory: [1] },
        },
      }));
    });
    await page.reload();
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
    await page.getByRole("button", { name: /观看历史/ }).click();
    await page.getByRole("button", { name: "清空", exact: true }).click();
    const clearDialog = page.getByRole("dialog", { name: "清空观看历史" });
    await clearDialog.waitFor();
    const clearCopy = await clearDialog.innerText();
    assert.match(clearCopy, /只会修改本机记录/, "features.history=false clear dialog must report local-only modification");
    assert.doesNotMatch(clearCopy, /云端数据/, "features.history=false clear dialog must not claim cloud deletion");
    await clearDialog.getByRole("button", { name: "取消", exact: true }).click();

    // Navigate to Authors -> Creator profile and verify follow board and + 关注 button are hidden when features.following=false
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "分类", exact: true }).click();
    await page.getByRole("button", { name: /作者/ }).first().click();
    await page.getByRole("heading", { name: "作者", exact: true }).waitFor();
    assert.equal(await page.locator("[data-followed-board]").count(), 0,
      "features.following=false must hide the followed-authors board on AuthorsPage");
    await page.locator("[data-author-id]").first().click();
    await page.getByText("示例作者", { exact: true }).first().waitFor();
    assert.equal(await page.getByRole("button", { name: "+ 关注", exact: true }).count(), 0,
      "features.following=false must hide follow button on UserPage");

    report.checks.push("account sub-capabilities gate local-only favorites/history, local-only delete copy, and hide unsupported follow/profile controls");
    await context.close();
  }

  // Scenario E: multi-source account, credential, bucket, and favorite snapshot isolation (same user.id across sources)
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.addInitScript(installFixture, { theme: "light", titles: ["城市与晚风", "重逢在夏日以后", "星河旅人"] });
    await context.addInitScript(() => {
      localStorage.setItem("hghubx_usage_agreement", JSON.stringify({
        version: "2026-11-15-v1", accepted: true, acceptedAt: "2026-11-15T00:00:00.000Z",
      }));
      const original = window.__TAURI_INTERNALS__.invoke;
      let activeSourceId = "src-a";
      const sourceMeta = {
        "src-a": { origin: "https://a.invalid", name: "源甲", nickname: "源甲账号", favs: [1], pass: "pass-a", user: null, failMe401: false },
        "src-b": { origin: "https://b.invalid", name: "源乙", nickname: "源乙账号", favs: [2], pass: "pass-b", user: null, failMe401: false },
      };
      window.__MULTI_LOGIN_PAYLOADS__ = [];
      window.__MULTI_ME_PAYLOADS__ = [];
      window.__MULTI_LOGOUT_PAYLOADS__ = [];
      window.__MULTI_ME_SUCCESS_COUNTS__ = { "src-a": 0, "src-b": 0 };
      window.__setMultiSource401__ = (id, on) => { sourceMeta[id].failMe401 = Boolean(on); };
      window.__switchMultiSource__ = async (id, { alsoLineChanged = false } = {}) => {
        await window.__TAURI_INTERNALS__.invoke("source_activate", { id });
        if (alsoLineChanged) window.dispatchEvent(new Event("hg:line-changed"));
        window.dispatchEvent(new Event("hg:source-changed"));
      };
      const buildSourceSnapshot = async () => {
        const baseSnap = await original("source_state", {});
        const template = baseSnap.sources[0];
        return {
          activeSourceId,
          allowUntrusted: true,
          sources: ["src-a", "src-b"].map((id) => ({
            ...template,
            id,
            name: sourceMeta[id].name,
            origins: [sourceMeta[id].origin],
            capabilities: { ...template.capabilities, account: true },
            active: activeSourceId === id,
          })),
        };
      };
      window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
        if (command === "source_state") return buildSourceSnapshot();
        if (command === "source_activate") {
          activeSourceId = args.id;
          return buildSourceSnapshot();
        }
        if (command === "app_boot") {
          const meta = sourceMeta[activeSourceId];
          return { user: meta.user, logged_in: Boolean(meta.user), base: meta.origin, strict_security: true };
        }
        if (command === "api_login") {
          window.__MULTI_LOGIN_PAYLOADS__.push({ ...args });
          if (args.sourceId && args.sourceId !== activeSourceId) throw "error.accountOrLineChanged";
          const meta = sourceMeta[activeSourceId];
          if (args.expectedUserId !== undefined) {
            if (
              args.expectedUserId !== 9 ||
              args.expectedOrigin !== meta.origin ||
              args.expectedSourceId !== activeSourceId ||
              args.sourceId !== activeSourceId ||
              args.credentialOrigin !== meta.origin
            ) {
              throw new Error("静默重登必须绑定当前视频源、账号与线路");
            }
            if (args.password !== meta.pass) throw "账号或密码不正确";
            meta.failMe401 = false;
            return { user: meta.user, origin: meta.origin };
          }
          if (args.password !== meta.pass) throw "账号或密码不正确";
          meta.user = {
            id: 9,
            username: args.username,
            nickname: meta.nickname,
            avatar: "",
            avatar_color: "#63748b",
            counts: { like: 0, collect: meta.favs.length, following: 0 },
          };
          return { user: meta.user, origin: meta.origin };
        }
        if (command === "api_me") {
          window.__MULTI_ME_PAYLOADS__.push({ ...args, activeSourceId });
          if (args.expectedSourceId && args.expectedSourceId !== activeSourceId) throw "error.accountOrLineChanged";
          const meta = sourceMeta[activeSourceId];
          if (!meta.user || meta.failMe401) throw "401";
          window.__MULTI_ME_SUCCESS_COUNTS__[activeSourceId] += 1;
          return { user: meta.user, interactions: { favorite_video_ids: meta.favs }, origin: meta.origin };
        }
        if (command === "api_logout") {
          window.__MULTI_LOGOUT_PAYLOADS__.push({ ...args, activeSourceId });
          if (args.expectedSourceId && args.expectedSourceId !== activeSourceId) throw "error.accountOrLineChanged";
          sourceMeta[activeSourceId].user = null;
          return { ok: true };
        }
        if (command === "api_account_history") {
          if (args.expectedSourceId && args.expectedSourceId !== activeSourceId) throw "error.accountOrLineChanged";
          const meta = sourceMeta[activeSourceId];
          if (!meta.user || meta.failMe401) throw "401";
          return { items: [], pagination: { page: 1, pages: 1, size: 100, total: 0 } };
        }
        return original(command, args);
      };
    });
    const page = await context.newPage();
    page.on("pageerror", error => report.errors.push(error.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(origin).origin) return route.continue();
      return route.abort();
    });
    await page.goto(origin);
    await page.getByRole("navigation", { name: "主导航" }).waitFor();
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
    await page.getByRole("heading", { name: "我的", exact: true }).waitFor();
    await page.locator(".ios-account-card").getByText("未登录", { exact: true }).waitFor();

    // 1. Sign in on src-a (user.id = 9, favorite [1])
    await page.locator(".ios-account-card").click();
    const loginDialogA = page.getByRole("dialog");
    await loginDialogA.waitFor();
    await loginDialogA.getByRole("textbox", { name: "账号", exact: true }).fill("alice-a");
    await loginDialogA.getByPlaceholder("输入密码").fill("pass-a");
    await loginDialogA.locator('button[type="submit"]').click();
    await loginDialogA.waitFor({ state: "hidden" });
    await page.locator(".ios-account-card").getByText("源甲账号", { exact: true }).waitFor();
    await page.getByRole("button").filter({ hasText: "城市与晚风" }).first().waitFor();
    await page.waitForFunction(() => {
      const snap = JSON.parse(localStorage.getItem("hghubx_favorite_details_v1") || "null");
      const acc = JSON.parse(localStorage.getItem("hghubx_accounts_v1") || "{}").accounts || {};
      return Boolean(snap?.buckets?.["src-a:user:9"]?.videos?.["1"])
        && JSON.stringify(acc[JSON.stringify(["https://a.invalid", 9])]?.favs || []) === "[1]";
    });
    const credAfterA = await page.evaluate(() => JSON.parse(localStorage.getItem("hghubx_credential_v1") || "null"));
    assert.equal(credAfterA?.version, 2, "Per-source login must persist hghubx_credential_v1 v2");
    assert.equal(credAfterA?.bySource?.["src-a"]?.username, "alice-a");
    assert.equal(credAfterA?.bySource?.["src-a"]?.origin, "https://a.invalid");
    assert.equal(await page.evaluate(() => window.__MULTI_LOGIN_PAYLOADS__[0]?.sourceId), "src-a",
      "Interactive login must pass active sourceId to api_login");

    // 2. Switch to src-b: active session view must reset immediately before src-b login
    await page.evaluate(() => window.__switchMultiSource__("src-b"));
    await page.locator(".ios-account-card").getByText("未登录", { exact: true }).waitFor();

    // 3. Sign in on src-b with the SAME user.id = 9 (favorite [2])
    await page.locator(".ios-account-card").click();
    const loginDialogB = page.getByRole("dialog");
    await loginDialogB.waitFor();
    await loginDialogB.getByRole("textbox", { name: "账号", exact: true }).fill("bob-b");
    await loginDialogB.getByPlaceholder("输入密码").fill("pass-b");
    await loginDialogB.locator('button[type="submit"]').click();
    await loginDialogB.waitFor({ state: "hidden" });
    await page.locator(".ios-account-card").getByText("源乙账号", { exact: true }).waitFor();
    await page.getByRole("button").filter({ hasText: "重逢在夏日以后" }).first().waitFor();
    await page.waitForFunction(() => {
      const snap = JSON.parse(localStorage.getItem("hghubx_favorite_details_v1") || "null");
      const acc = JSON.parse(localStorage.getItem("hghubx_accounts_v1") || "{}").accounts || {};
      return Boolean(snap?.buckets?.["src-b:user:9"]?.videos?.["2"])
        && JSON.stringify(acc[JSON.stringify(["https://b.invalid", 9])]?.favs || []) === "[2]";
    });

    // 4. Sign out of src-b: src-a bucket, credential, and favorite snapshot must remain intact
    await page.getByRole("button", { name: "退出登录" }).click();
    await page.getByRole("button", { name: "确认退出" }).click();
    await page.locator(".ios-account-card").getByText("未登录", { exact: true }).waitFor();
    const afterLogoutB = await page.evaluate(() => ({
      accounts: JSON.parse(localStorage.getItem("hghubx_accounts_v1") || "{}").accounts || {},
      cred: JSON.parse(localStorage.getItem("hghubx_credential_v1") || "null"),
      favSnap: JSON.parse(localStorage.getItem("hghubx_favorite_details_v1") || "null"),
      logoutPayload: window.__MULTI_LOGOUT_PAYLOADS__[0] || null,
    }));
    assert.equal(afterLogoutB.logoutPayload?.expectedSourceId, "src-b",
      "Logout must bind expectedSourceId to the logged-out source");
    assert.deepEqual(afterLogoutB.accounts[JSON.stringify(["https://a.invalid", 9])]?.favs, [1],
      "Logging in/out of src-b with the same user.id must keep src-a account bucket intact");
    assert.equal(afterLogoutB.cred?.version, 2);
    assert.equal(afterLogoutB.cred?.bySource?.["src-b"], undefined,
      "Logging out of src-b must remove src-b credential");
    assert.equal(afterLogoutB.cred?.bySource?.["src-a"]?.username, "alice-a",
      "Logging out of src-b must preserve src-a credential");
    assert.equal(afterLogoutB.favSnap?.buckets?.["src-b:user:9"], undefined,
      "Logging out of src-b must clear src-b favorite snapshot");
    assert.ok(afterLogoutB.favSnap?.buckets?.["src-a:user:9"]?.videos?.["1"],
      "Logging out of src-b must preserve src-a favorite snapshot for the same user.id");

    // 5. Switch back to src-a (with hg:line-changed + hg:source-changed like SourceManager) and trigger 401
    await page.evaluate(() => {
      window.__setMultiSource401__("src-a", true);
      return window.__switchMultiSource__("src-a", { alsoLineChanged: true });
    });
    await page.locator(".ios-account-card").getByText("源甲账号", { exact: true }).waitFor();
    await page.waitForFunction(() => window.__MULTI_LOGIN_PAYLOADS__.length === 3 && window.__MULTI_ME_SUCCESS_COUNTS__["src-a"] >= 2);
    await page.getByRole("button").filter({ hasText: "城市与晚风" }).first().waitFor();
    assert.equal(await page.getByRole("alert").count(), 0,
      "Silent re-login on src-a must recover cleanly without sync error");
    const relogin = await page.evaluate(() => ({
      login: window.__MULTI_LOGIN_PAYLOADS__[2],
      lastMe: window.__MULTI_ME_PAYLOADS__[window.__MULTI_ME_PAYLOADS__.length - 1],
    }));
    assert.equal(relogin.login?.username, "alice-a");
    assert.equal(relogin.login?.sourceId, "src-a", "Silent re-login must send sourceId");
    assert.equal(relogin.login?.expectedSourceId, "src-a", "Silent re-login must send expectedSourceId");
    assert.equal(relogin.login?.expectedUserId, 9);
    assert.equal(relogin.login?.expectedOrigin, "https://a.invalid");
    assert.equal(relogin.login?.credentialOrigin, "https://a.invalid");
    assert.equal(relogin.lastMe?.expectedSourceId, "src-a", "Retried api_me must send expectedSourceId");
    report.checks.push("multi-source isolation preserves per-source credentials, account buckets, favorite snapshots, and silent re-login across same user.id switches");
    await context.close();
  }

  report.passed = true;
} catch (error) {
  report.failure = String(error?.stack || error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await vite?.close();
  await writeFile(new URL("report.json", output), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(fileURLToPath(output));
}
