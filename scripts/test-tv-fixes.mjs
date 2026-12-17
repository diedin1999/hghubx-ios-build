#!/usr/bin/env node
// Focused 1-to-1 TV edition regression suite (mocked IPC, no upstream network, no ffmpeg):
//   1. TvApp removeDemoOffline catches error, shows in global .tv-notice while demoActive, clears on source change.
//   2. TvSourceSwitcher renders error + Retry button (no empty-state text) on load failure and recovers on Retry.
//   3. LibraryPage clear-history modal has Cancel initial focus, clears stale error on reopen, locks Escape/buttons while busy.
//   4. BrowsePage hides tag groups whose tags are all blocked and shows empty state when all groups are hidden.
//   5. HomePage source channel titled "推荐" uses stable ch-{idx}-{id} region/key and does not collide with built-in "home-推荐".
//   6. SettingsPage "network" group wires playback log toggle, limit tiers, clear action with freed size, and path readout.
//   7. TV locale switch (zh-CN -> en -> zh-TW -> zh-CN) updates UI immediately, persists across reload, and preserves canonical IDs.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installTvFixture } from "../tests/tv-remote-fixture.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const savedEdition = process.env.VITE_APP_EDITION;
let vite, browser, origin;
const external = [];
const consoleErrors = [];
const pageErrors = [];

const activate = async (page, key) => {
  const element = page.locator(`[data-tv-focus=${JSON.stringify(key)}]`).filter({ visible: true }).first();
  await page.waitForFunction((target) => {
    const el = [...document.querySelectorAll("[data-tv-focus]")].find(
      (item) => item.getAttribute("data-tv-focus") === target && item.getClientRects().length,
    );
    return !!el && !el.matches(":disabled");
  }, key);
  await element.focus();
  await page.keyboard.press("Enter");
};

function installOverrides(opts = {}) {
  const origInvoke = window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
  const state = {
    sourceStateQueue: Array.isArray(opts.sourceStateQueue) ? [...opts.sourceStateQueue] : [],
    sourceState: opts.sourceState ?? null,
    failSourceRemove: opts.failSourceRemove ?? "",
    tags: opts.tags ?? null,
    log: {
      enabled: false,
      path: "/data/hghubx/playback.log",
      error: null,
      limitMb: 4,
      unlimited: false,
      usedBytes: 512 * 1024,
      limitBytes: 4 * 1024 * 1024,
      ...(opts.log || {}),
    },
    unhandledRejections: [],
  };
  window.__tvFixState = state;
  window.addEventListener("unhandledrejection", (ev) => {
    state.unhandledRejections.push(String(ev.reason));
  });
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    if (command === "source_state") {
      window.__tvFixture.calls.push({ command, args });
      if (state.sourceStateQueue.length > 0) {
        const next = state.sourceStateQueue.shift();
        if (next && next.__throw) throw new Error(next.__throw);
        return next;
      }
      if (state.sourceState !== null) return state.sourceState;
    }
    if (command === "source_remove") {
      window.__tvFixture.calls.push({ command, args });
      if (state.failSourceRemove) throw new Error(state.failSourceRemove);
      state.sourceState = { activeSourceId: null, allowUntrusted: true, sources: [] };
      return state.sourceState;
    }
    if (command === "source_lan_push_start") {
      window.__tvFixture.calls.push({ command, args });
      return { url: "http://127.0.0.1:19999", ip: "127.0.0.1", port: 19999, code: "123456" };
    }
    if (command === "source_lan_push_stop") {
      window.__tvFixture.calls.push({ command, args });
      return null;
    }
    if (command === "api_tags" && state.tags !== null) {
      window.__tvFixture.calls.push({ command, args });
      return { categories: state.tags };
    }
    if (command === "playback_log_status") {
      window.__tvFixture.calls.push({ command, args });
      return { ...state.log };
    }
    if (command === "playback_log_set") {
      window.__tvFixture.calls.push({ command, args });
      state.log = { ...state.log, enabled: Boolean(args.enabled) };
      return { ...state.log };
    }
    if (command === "playback_log_set_limit") {
      window.__tvFixture.calls.push({ command, args });
      const mb = Number(args.limitMb) || 0;
      state.log = { ...state.log, limitMb: mb, unlimited: mb === 0, limitBytes: mb * 1024 * 1024 };
      return { ...state.log };
    }
    if (command === "playback_log_clear") {
      window.__tvFixture.calls.push({ command, args });
      const freedBytes = state.log.usedBytes;
      state.log = { ...state.log, usedBytes: 0 };
      return { freedBytes, remainingBytes: 0, status: { ...state.log } };
    }
    if (typeof command === "string" && command.startsWith("i18n_")) {
      window.__tvFixture.calls.push({ command, args });
    }
    return origInvoke(command, args);
  };
}

async function openTv({ fixture = {}, overrides = {} } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    reducedMotion: "reduce",
    userAgent: "Mozilla/5.0 (Linux; Android 12; TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin || url.protocol === "blob:" || url.protocol === "data:") return route.continue();
    if (url.origin === "http://hg.localhost" && url.pathname === "/img") {
      return route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="360"><rect width="240" height="360" fill="#234960"/></svg>',
      });
    }
    external.push(url.href);
    return route.abort("blockedbyclient");
  });
  await page.addInitScript(installTvFixture, { accepted: true, ...fixture });
  await page.addInitScript(installOverrides, overrides);
  await page.goto(`${origin}/`);
  await page.locator('[data-tv-focus="nav-home"], [data-tv-focus="nav-settings"]').first().waitFor();
  return { context, page };
}

function makeSource(id, name, extra = {}) {
  return {
    id,
    name,
    version: "1.0.0",
    description: `${name} fixture`,
    author: "Fixture",
    apiVersion: "1",
    runtimeKind: "quickjs",
    origins: ["https://tv.fixture.invalid"],
    capabilities: {
      home: true,
      search: true,
      catalog: { categories: true, tags: true, rankings: true, authors: false },
      detail: { episodes: true, related: true, comments: true },
      playback: { hls: true, mp4: true, subtitles: false },
      posts: true,
      account: false,
      lines: true,
    },
    updateUrls: [],
    signature: { status: "unsigned", keyId: "", fingerprint: "" },
    installedAt: 0,
    active: true,
    ...extra,
  };
}

try {
  process.env.VITE_APP_EDITION = "tv";
  vite = await createServer({
    root,
    cacheDir: join(root, "node_modules/.vite-tv-fixes"),
    optimizeDeps: { include: ["pinyin-pro"] },
    server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false, hmr: false, open: false },
  });
  await vite.listen();
  origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath: executablePath || chromium.executablePath() });

  // 1. TvApp removeDemoOffline error banner + clear on activeSource change
  {
    const demoSource = makeSource("com.hghubx.demo-offline", "离线示例源");
    const { context, page } = await openTv({
      overrides: {
        sourceState: { activeSourceId: demoSource.id, allowUntrusted: true, sources: [demoSource] },
        failSourceRemove: "fixture demo remove failed",
      },
    });
    await page.locator('[data-tv-focus="demo-remove"]').waitFor();
    await activate(page, "demo-remove");
    await page.locator('.tv-notice[role="alert"]').filter({ hasText: "fixture demo remove failed" }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__tvFixState.unhandledRejections), []);
    await page.evaluate(() => { window.__tvFixState.failSourceRemove = ""; });
    await activate(page, "demo-remove");
    await page.locator(".tv-source-empty").waitFor();
    assert.equal(await page.locator(".tv-notice").count(), 0, "demoErr must clear once activeSource changes");
    await context.close();
    console.log("PASS tv-fix 1/7 demo-remove-failure-banner");
  }

  // 2. TvSourceSwitcher error + Retry button (no empty-state text, Invariant #1)
  {
    const srcA = makeSource("src-a", "Source A");
    const { context, page } = await openTv({
      overrides: {
        sourceStateQueue: [
          { activeSourceId: null, allowUntrusted: true, sources: [] },
          { __throw: "fixture switcher load error" },
          { activeSourceId: srcA.id, allowUntrusted: true, sources: [srcA] },
        ],
        sourceState: { activeSourceId: srcA.id, allowUntrusted: true, sources: [srcA] },
      },
    });
    const navHome = page.locator('[data-tv-focus="nav-home"]');
    await navHome.focus();
    await page.keyboard.press("F2");
    const modal = page.locator('[data-tv-modal="tv-source-switcher"]');
    await modal.waitFor();
    await modal.locator('[role="alert"]').filter({ hasText: "fixture switcher load error" }).waitFor();
    await modal.locator('[data-tv-focus="switch-src-retry"]').waitFor();
    assert.equal(await modal.getByText("暂无已安装视频源").count(), 0, "Must not render empty-state text on load error");
    await activate(page, "switch-src-retry");
    await modal.locator('[data-tv-focus="switch-src-src-a"]').waitFor();
    assert.equal(await modal.locator('[role="alert"]').count(), 0);
    await context.close();
    console.log("PASS tv-fix 2/7 source-switcher-error-retry-no-empty");
  }

  // 3. LibraryPage clear-history Cancel + stale error reset + busy lock
  {
    const { context, page } = await openTv({
      fixture: { legacy: { history: [{ id: 1, ep: 1, t: 10, dur: 60, at: 100 }] } },
    });
    await activate(page, "nav-library");
    await activate(page, "history");
    await page.locator('[data-tv-focus="clear-history"]').waitFor();
    await activate(page, "clear-history");
    const modal = page.locator('[data-tv-modal="clear-history"]');
    await modal.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-tv-focus")), "cancel-clear-history");
    await page.keyboard.press("Enter");
    await modal.waitFor({ state: "detached" });
    assert.equal(await page.locator('[data-tv-region="library-grid"] [data-tv-focus="video:1"]').count(), 1);

    // Inject one failure, confirm error appears, close & reopen -> error must reset
    await page.evaluate(() => {
      const origTx = IDBDatabase.prototype.transaction;
      window.__origIdbTx = origTx;
      IDBDatabase.prototype.transaction = function (names, mode) {
        if (names === "library" && mode === "readwrite") {
          const fakeTx = {
            oncomplete: null,
            onabort: null,
            onerror: null,
            error: new Error("fixture clear history failed"),
            objectStore() {
              return {
                openCursor() {
                  setTimeout(() => fakeTx.onabort?.(), 10);
                  return {};
                },
              };
            },
          };
          return fakeTx;
        }
        return origTx.call(this, names, mode);
      };
    });
    await activate(page, "clear-history");
    await modal.waitFor();
    await activate(page, "confirm-clear-history");
    await modal.locator('[role="alert"]').filter({ hasText: "fixture clear history failed" }).waitFor();
    await activate(page, "cancel-clear-history");
    await modal.waitFor({ state: "detached" });
    await activate(page, "clear-history");
    await modal.waitFor();
    assert.equal(await modal.locator('[role="alert"]').count(), 0, "Stale clear-history error must reset on close/reopen");

    // Hold clearHistory in-flight -> busy disables buttons, shows busy label, and locks Escape/close
    await page.evaluate(() => {
      const origTx = window.__origIdbTx;
      IDBDatabase.prototype.transaction = function (names, mode) {
        if (names === "library" && mode === "readwrite") {
          const fakeTx = {
            oncomplete: null,
            onabort: null,
            onerror: null,
            error: null,
            objectStore() {
              return { openCursor() { return {}; } };
            },
          };
          window.__releaseClearHistory = () => {
            IDBDatabase.prototype.transaction = origTx;
            fakeTx.oncomplete?.();
          };
          return fakeTx;
        }
        return origTx.call(this, names, mode);
      };
    });
    await activate(page, "confirm-clear-history");
    await modal.getByRole("button", { name: "清空中…" }).waitFor();
    assert(await modal.locator('[data-tv-focus="cancel-clear-history"]').isDisabled());
    assert(await modal.locator('[data-tv-focus="confirm-clear-history"]').isDisabled());
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    assert.equal(await modal.count(), 1, "Escape must not close clear-history modal while busy");
    await modal.locator('[data-tv-focus="clear-history-close"]').click();
    assert.equal(await modal.count(), 1, "Close button must not close clear-history modal while busy");
    await page.evaluate(() => window.__releaseClearHistory());
    await modal.waitFor({ state: "detached" });
    await context.close();
    console.log("PASS tv-fix 3/7 library-clear-history-cancel-and-busy-lock");
  }

  // 4. BrowsePage hides all-blocked tag groups
  {
    const { context, page } = await openTv({
      fixture: { contentPreferences: { blockedTags: ["都市"], paused: false, hideUntagged: false } },
      overrides: {
        tags: [
          { name: "全屏蔽组", tags: [{ id: 101, name: "都市", slug: "dushi" }] },
          { name: "可见组", tags: [{ id: 102, name: "都市", slug: "dushi" }, { id: 103, name: "科幻", slug: "scifi" }] },
        ],
      },
    });
    await activate(page, "nav-browse");
    await activate(page, "channel-tags");
    await page.locator('[data-tv-focus="tag-103"]').waitFor();
    assert.equal(await page.getByRole("heading", { name: "全屏蔽组" }).count(), 0, "All-blocked tag group heading must not render");
    assert.equal(await page.getByRole("heading", { name: "可见组" }).count(), 1);
    assert.equal(await page.locator('[data-tv-focus="tag-102"]').count(), 0);
    await context.close();

    // All groups blocked -> shows empty state and zero group headings
    const { context: ctx2, page: page2 } = await openTv({
      fixture: { contentPreferences: { blockedTags: ["都市", "科幻"], paused: false, hideUntagged: false } },
      overrides: {
        tags: [
          { name: "全屏蔽组", tags: [{ id: 101, name: "都市", slug: "dushi" }] },
          { name: "第二屏蔽组", tags: [{ id: 103, name: "科幻", slug: "scifi" }] },
        ],
      },
    });
    await activate(page2, "nav-browse");
    await activate(page2, "channel-tags");
    await page2.getByText("当前页暂无可展示内容").waitFor();
    assert.equal(await page2.locator(".tv-tags").count(), 0);
    assert.equal(await page2.getByRole("heading", { name: "全屏蔽组" }).count(), 0);
    await ctx2.close();
    console.log("PASS tv-fix 4/7 browse-hides-all-blocked-tag-groups");
  }

  // 5. HomePage source channel titled "推荐" does not collide with built-in "home-推荐"
  {
    const errStart = consoleErrors.length;
    const srcWithCollision = makeSource("src-collision", "Collision Source", {
      catalog: { channels: [{ id: "rec-ch", label: "推荐", kind: "video" }] },
    });
    const { context, page } = await openTv({
      overrides: {
        sourceState: { activeSourceId: srcWithCollision.id, allowUntrusted: true, sources: [srcWithCollision] },
      },
    });
    await page.locator('[data-tv-region="home-推荐"] .tv-card').first().waitFor();
    await page.locator('[data-tv-region="home-ch-0-rec-ch"] .tv-card').first().waitFor();
    assert.equal(await page.locator('[data-tv-region="home-推荐"]').count(), 1);
    assert.equal(await page.locator('[data-tv-region="home-ch-0-rec-ch"]').count(), 1);
    assert.deepEqual(consoleErrors.slice(errStart), [], "No React duplicate key console errors");
    await context.close();
    console.log("PASS tv-fix 5/7 home-channel-title-no-collision");
  }

  // 6. SettingsPage Log-Limit/Cleanup parity
  {
    const { context, page } = await openTv();
    await activate(page, "nav-settings");
    await activate(page, "settings-network");
    await page.locator('[data-tv-focus="log-enabled"]').waitFor();
    await page.getByText("/data/hghubx/playback.log").waitFor();
    assert.equal(await page.locator('[data-tv-focus="log-enabled"]').getAttribute("aria-checked"), "false");
    await activate(page, "log-enabled");
    await page.waitForFunction(() => document.querySelector('[data-tv-focus="log-enabled"]')?.getAttribute("aria-checked") === "true");
    await activate(page, "log-limit-16");
    await page.waitForFunction(() => document.querySelector('[data-tv-focus="log-limit-16"]')?.getAttribute("aria-checked") === "true");
    await activate(page, "clear-log");
    await page.getByText(/512 KB/).waitFor();
    await context.close();
    console.log("PASS tv-fix 6/7 settings-log-limit-and-cleanup");
  }

  // 7. TV built-in locale switch (zh-CN -> en -> persist -> zh-TW -> zh-CN, zero download) + canonical IDs preserved
  {
    const { context, page } = await openTv();
    assert.equal(await page.evaluate(() => document.documentElement.lang), "zh-CN");
    await page.locator('[data-tv-region="home-推荐"] .tv-card').first().waitFor();
    await activate(page, "nav-settings");
    await activate(page, "settings-general");
    // Built-in zh-CN, zh-TW, and en cannot be removed
    for (const code of ["zh-CN", "zh-TW", "en"]) {
      assert.equal(await page.locator(`[data-tv-focus="locale-rm-${code}"]`).count(), 0);
    }
    // Instant offline switch to English in 1 click (zero download/read IPC)
    await activate(page, "locale-en");
    await page.waitForFunction(() => document.documentElement.lang === "en");
    await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
    await page.getByRole("heading", { name: "General & Security", exact: true }).waitFor();
    assert.equal(
      await page.evaluate(() => window.__tvFixture.calls.filter((c) => c.command === "i18n_download_pack" || c.command === "i18n_read_pack").length),
      0,
      "Built-in TV en switch must not call i18n_download_pack or i18n_read_pack",
    );
    // Canonical 6-group settings-* focus IDs stay invariant in English
    for (const id of ["playback", "sources", "sync", "general", "network", "about"]) {
      assert.equal(await page.locator(`[data-tv-focus="settings-${id}"]`).count(), 1);
    }
    await activate(page, "nav-home");
    await page.getByRole("heading", { name: "Home", exact: true }).waitFor();
    await page.getByRole("heading", { name: "Recommended", exact: true }).waitFor();
    assert.equal(await page.locator('[data-tv-region="home-推荐"]').count(), 1, "Canonical home-推荐 region must stay invariant in English");

    // Reload and verify English persists offline from built-in chunk
    await page.reload();
    await page.locator('[data-tv-focus="nav-home"]').waitFor();
    await page.waitForFunction(() => document.documentElement.lang === "en");
    await page.getByRole("heading", { name: "Home", exact: true }).waitFor();

    // Instant switch to zh-TW, verify en still has no remove button, then switch back to zh-CN
    await activate(page, "nav-settings");
    await activate(page, "settings-general");
    await activate(page, "locale-zh-TW");
    await page.waitForFunction(() => document.documentElement.lang === "zh-Hant");
    await page.getByRole("heading", { name: "設定", exact: true }).waitFor();
    assert.equal(await page.locator('[data-tv-focus="locale-rm-en"]').count(), 0);
    await activate(page, "locale-zh-CN");
    await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
    await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
    assert.equal(
      await page.evaluate(() => window.__tvFixture.calls.filter((c) => c.command === "i18n_download_pack" || c.command === "i18n_read_pack").length),
      0,
      "Built-in TV zh-TW/zh-CN switches must not call i18n_download_pack or i18n_read_pack",
    );
    await context.close();
    console.log("PASS tv-fix 7/7 tv-locale-switch-and-canonical-ids");
  }

  assert.deepEqual(external, [], `Unexpected external requests: ${external.join(", ")}`);
  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
  assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
  console.log("tv-fixes: ok (7/7 scenarios passed)");
} finally {
  await browser?.close();
  await vite?.close();
  if (savedEdition === undefined) delete process.env.VITE_APP_EDITION;
  else process.env.VITE_APP_EDITION = savedEdition;
}
