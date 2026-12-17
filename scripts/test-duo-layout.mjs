#!/usr/bin/env node
import assert from "node:assert/strict";
import { access, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../test-results/duo-layout/", import.meta.url);
await mkdir(output, { recursive: true });
const report = { environment: "Real App & Feed in Chromium with mocked Tauri IPC", checks: [], errors: [] };
let vite, browser;

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

function installDuoApiMock({ initialFeedEmpty = false, initialFeedError = false } = {}) {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  window.__DUO_FEED_EMPTY__ = initialFeedEmpty;
  window.__DUO_FEED_ERROR__ = initialFeedError;
  window.__RELATED_CALLS__ = 0;
  const videoCards = [
    {
      id: 1, title: "剧集甲", cover: "", tags: ["都市", "剧情"], score: 8.6,
      episode_count: 12, total_episodes: 12, hot: 12000, like_count: 120, collect_count: 36, comment_count: 8,
      is_finished: true, is_original: 0, description: "这是用于验证 Duo 布局与坐姿控制台的详情简介",
      author: { id: 7, name: "示例作者" },
    },
    {
      id: 2, title: "剧集乙", cover: "", tags: ["悬疑"], score: 8.1,
      episode_count: 6, total_episodes: 6, hot: 8000, like_count: 60, collect_count: 18, comment_count: 3,
      is_finished: true, is_original: 0, description: "第二条剧集",
      author: { id: 8, name: "作者乙" },
    },
  ];
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    if (command === "sync_ios_layout") return null;
    if (command === "api_feed") {
      if (window.__DUO_FEED_ERROR__) throw new Error("首页网络异常");
      const items = window.__DUO_FEED_EMPTY__ ? [] : videoCards;
      return { items, pagination: { page: args.page || 1, pages: 1, size: 30, total: items.length } };
    }
    if (command === "api_video") {
      const base = videoCards.find(c => c.id === args.id) || videoCards[0];
      return {
        ...base,
        counts: { like: base.like_count, collect: base.collect_count, comment: base.comment_count, hot: base.hot },
        episodes: [
          { ep_num: 1, title: "第 1 集" },
          { ep_num: 2, title: "第 2 集" },
        ],
      };
    }
    if (command === "api_post") {
      return {
        id: args.id || 101,
        title: "测试图文帖",
        cover: "",
        content: "<p>这是一段图文正文内容，用于验证浅色模式下坐姿控制台对比度。</p><blockquote>引用段落</blockquote>",
        tags: ["图文", "测试"],
        author: { id: 9, name: "图文作者" },
        hot: 320,
        counts: { like: 15, collect: 4, comment: 2 },
        video_url: "",
      };
    }
    if (command === "api_related") {
      window.__RELATED_CALLS__ += 1;
      return {
        items: [{
          id: 99, title: "相关推荐丙", cover: "", tags: ["科幻"], score: 9.0,
          episode_count: 4, total_episodes: 4, hot: 5000, like_count: 50, collect_count: 10, comment_count: 2,
          is_finished: true, is_original: 0, description: "相关推荐示例", author: { id: 10, name: "作者丙" },
        }],
      };
    }
    if (command === "api_comments" || command === "api_post_comments") {
      return {
        items: [{ id: 501, user_id: 11, nickname: "评论用户", text: "坐姿控制台评论测试", time: "2026-12-01 10:00:00", like_count: 3, reply_count: 0 }],
        pagination: { page: 1, pages: 1, total: 1 },
      };
    }
    if (command === "api_play") {
      return {
        video_url: "https://fixture.invalid/stream.mp4",
        streams: {
          main: "https://fixture.invalid/stream.mp4",
          hevc: "https://fixture.invalid/stream-hevc.mp4",
        },
      };
    }
    return invoke(command, args);
  };
}

function attachRoutes(page, origin) {
  page.on("pageerror", error => report.errors.push(error.message));
  return page.route("**/*", route => {
    const url = route.request().url();
    if (new URL(url).origin === new URL(origin).origin) return route.continue();
    return route.abort();
  });
}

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
  browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  // 1. Light-mode non-Duo TabBar isolation (standard mobile)
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: ANDROID_UA,
      isMobile: true,
      hasTouch: true,
    });
    await context.addInitScript(installFixture, { theme: "light", titles: ["首页甲"] });
    await context.addInitScript(installDuoApiMock, { initialFeedEmpty: true });
    const page = await context.newPage();
    await attachRoutes(page, origin);
    await page.goto(new URL("/tests/duo-layout.html?mode=app", origin).href, { waitUntil: "networkidle" });
    await page.locator(".hg-tabbar").waitFor();
    await page.locator(".hg-tabbar .ios-mobile-nav-item").filter({ hasText: "我的" }).click();
    await page.waitForFunction(() => document.querySelector(".hg-tabbar")?.getAttribute("data-over-video") === "false");
    const navStyles = await page.evaluate(() => {
      const btn = document.querySelector('.hg-tabbar .ios-mobile-nav-item[aria-current="page"]');
      if (!btn) return null;
      const cs = getComputedStyle(btn);
      return {
        bgImage: cs.backgroundImage,
        boxShadow: cs.boxShadow,
        borderTopWidth: cs.borderTopWidth,
        barEdge: document.documentElement.dataset.iosDuoBarEdge ?? null,
      };
    });
    assert.ok(navStyles, "Active TabBar button should exist on Profile");
    assert.equal(navStyles.barEdge, null);
    assert.equal(navStyles.bgImage, "none", `Light-mode non-Duo TabBar leaked Duo pill backgroundImage: ${navStyles.bgImage}`);
    assert.equal(navStyles.boxShadow, "none", `Light-mode non-Duo TabBar leaked Duo pill boxShadow: ${navStyles.boxShadow}`);
    assert.equal(navStyles.borderTopWidth, "0px", `Light-mode non-Duo TabBar leaked Duo pill border: ${navStyles.borderTopWidth}`);
    report.checks.push("light-mode non-Duo TabBar does not leak Duo pill styles");
    await context.close();
  }

  // 2. App/Home inner-seated empty vs mounted TabBar + DuoSeatedDeck light contrast + Comments no X + related API
  {
    const context = await browser.newContext({
      viewport: { width: 924, height: 650 },
      userAgent: IPHONE_UA,
      isMobile: true,
      hasTouch: true,
    });
    await context.addInitScript(installFixture, { theme: "light", titles: ["剧集甲", "剧集乙"] });
    await context.addInitScript(installDuoApiMock, { initialFeedEmpty: true, initialFeedError: true });
    await context.addInitScript(() => {
      window.__HG_IOS_DUO__ = {
        winW: 924, winH: 650, winX: 0, screenW: 924, screenH: 650,
        topInset: 0, bottomInset: 0, leftInset: 0, rightInset: 0, verticalBarEdge: null,
      };
      window.__HG_IOS_DUO_FOLD__ = { axis: "horizontal", before: 0.49, after: 0.51 };
    });
    const page = await context.newPage();
    await attachRoutes(page, origin);
    await page.goto(new URL("/tests/duo-layout.html?mode=app", origin).href, { waitUntil: "networkidle" });

    // Error & empty Home in inner-seated must still show TabBar so user is not trapped
    await page.getByText("首页加载失败").waitFor();
    assert.equal(await page.locator("nav.hg-tabbar").count(), 1, "TabBar must remain visible on inner-seated Home error state");
    await page.evaluate(() => { window.__DUO_FEED_ERROR__ = false; });
    await page.getByRole("button", { name: "重试" }).click();
    await page.getByText("暂无视频").waitFor();
    assert.equal(await page.locator("nav.hg-tabbar").count(), 1, "TabBar must remain visible on inner-seated Home empty state");

    // Refresh Home with playable items -> DuoSeatedDeck mounts -> TabBar hides
    await page.evaluate(() => { window.__DUO_FEED_EMPTY__ = false; });
    await page.getByRole("button", { name: "刷新" }).click();
    await page.locator("[data-duo-seated-deck]").waitFor();
    await page.waitForFunction(() => document.querySelectorAll("nav.hg-tabbar").length === 0);
    assert.equal(await page.locator("nav.hg-tabbar").count(), 0, "TabBar must hide when inner-seated Home Feed mounts DuoSeatedDeck");

    // Light-mode .duo-seated-deck must retain dark tokens & readable text
    const deckColors = await page.evaluate(() => {
      const deck = document.querySelector("[data-duo-seated-deck]");
      if (!deck) return null;
      const cs = getComputedStyle(deck);
      return {
        colorScheme: cs.colorScheme,
        pOn: cs.getPropertyValue("--p-on").trim(),
        pMut: cs.getPropertyValue("--p-mut").trim(),
        glassCardBg: cs.getPropertyValue("--glass-card-bg").trim(),
        color: cs.color,
      };
    });
    assert.ok(deckColors);
    assert.equal(deckColors.colorScheme, "dark");
    assert.notEqual(deckColors.pOn, "#25241f", "Light-mode dark ink --p-on leaked into .duo-seated-deck");
    assert.notEqual(deckColors.pMut, "#625f58", "Light-mode dark mut --p-mut leaked into .duo-seated-deck");
    assert.ok(!deckColors.glassCardBg.includes("247"), `Light-mode near-white --glass-card-bg leaked into .duo-seated-deck: ${deckColors.glassCardBg}`);

    // CommentsPanel inside DuoSeatedDeck must NOT render an ineffective close X button
    const deck = page.locator("[data-duo-seated-deck]");
    await deck.getByRole("button", { name: "评论", exact: true }).click();
    await page.getByText("坐姿控制台评论测试").waitFor();
    assert.equal(await deck.locator('[aria-label="关闭"]').count(), 0, "CommentsPanel inside DuoSeatedDeck must not render a dead close button");

    // Switching to 详情 tab inside DuoSeatedDeck must trigger api.related(curId)
    const relatedBefore = await page.evaluate(() => window.__RELATED_CALLS__);
    await deck.getByRole("button", { name: "详情", exact: true }).click();
    await page.waitForFunction((prev) => window.__RELATED_CALLS__ > prev, relatedBefore);
    await deck.getByText("相关推荐丙").waitFor();
    report.checks.push("inner-seated Home TabBar gating, light-mode deck tokens, CommentsPanel bare, and api.related");
    await context.close();
  }

  // 3. Article post in inner-seated + theme-light .article-body + normal mobile bottom "图文详情"
  {
    const context = await browser.newContext({
      viewport: { width: 924, height: 650 },
      userAgent: IPHONE_UA,
      isMobile: true,
      hasTouch: true,
    });
    await context.addInitScript(installFixture, { theme: "light", titles: ["剧集甲"] });
    await context.addInitScript(installDuoApiMock);
    await context.addInitScript(() => {
      window.__HG_IOS_DUO__ = {
        winW: 924, winH: 650, winX: 0, screenW: 924, screenH: 650,
        topInset: 0, bottomInset: 0, leftInset: 0, rightInset: 0, verticalBarEdge: null,
      };
      window.__HG_IOS_DUO_FOLD__ = { axis: "horizontal", before: 0.49, after: 0.51 };
    });
    const page = await context.newPage();
    await attachRoutes(page, origin);
    await page.goto(new URL("/tests/duo-layout.html?mode=post-feed", origin).href, { waitUntil: "networkidle" });
    await page.locator("[data-duo-seated-deck]").waitFor();
    const deck = page.locator("[data-duo-seated-deck]");
    assert.equal(await deck.locator("[data-seek-bar]").count(), 0, "Article post in DuoSeatedDeck must not render seek bar");
    // Switch away to 评论, then tap "查看图文详情" on stage to verify requestedTab routing
    await deck.getByRole("button", { name: "评论", exact: true }).click();
    await page.getByText("坐姿控制台评论测试").waitFor();
    await page.getByRole("button", { name: "查看图文详情" }).click();
    await deck.locator(".article-body").waitFor();
    assert.equal(await deck.locator('[aria-label="关闭"]').count(), 0, "ArticlePanel inside DuoSeatedDeck must not render a dead close button");
    const articleColor = await deck.locator(".article-body").evaluate((el) => getComputedStyle(el).color);
    const rgb = articleColor.match(/\d+/g)?.map(Number) || [0, 0, 0];
    assert.ok(rgb[0] > 180 && rgb[1] > 180 && rgb[2] > 180, `Light-mode .duo-seated-deck .article-body must remain bright text, got ${articleColor}`);

    // Now unfold back to non-Duo normal mobile (390x844) and test bottom dock "图文详情" -> ArticlePanel
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      window.__HG_IOS_DUO_FOLD__ = null;
      window.__HG_IOS_DUO__ = {
        winW: 390, winH: 844, winX: 0, screenW: 390, screenH: 844,
        topInset: 47, bottomInset: 34, leftInset: 0, rightInset: 0, verticalBarEdge: null,
      };
      window.dispatchEvent(new Event("hg:ios-duo-metrics"));
    });
    await page.locator(".mobile-playback-episodes").waitFor();
    await page.locator(".mobile-playback-episodes").click();
    await page.locator(".feed-article-sheet .article-body").waitFor();
    report.checks.push("article post in inner-seated & normal mobile bottom dock open ArticlePanel with bright light-mode text");
    await context.close();
  }

  // 4. Vertical TabBar search highlight, outer-land coarse pointer sizing, docked top-tools & --sar, Split View right-half
  {
    const context = await browser.newContext({
      viewport: { width: 470, height: 650 },
      userAgent: IPHONE_UA,
      isMobile: true,
      hasTouch: true,
    });
    await context.addInitScript(installFixture, { theme: "dark", titles: ["剧集甲", "剧集乙"] });
    await context.addInitScript(installDuoApiMock, { initialFeedEmpty: false });
    await context.addInitScript(() => {
      window.__HG_IOS_DUO__ = {
        winW: 470, winH: 650, winX: 0, screenW: 470, screenH: 650,
        topInset: 16, bottomInset: 16, leftInset: 0, rightInset: 76, verticalBarEdge: "right",
      };
      window.__HG_IOS_DUO_FOLD__ = null;
    });
    const page = await context.newPage();
    await attachRoutes(page, origin);
    await page.goto(new URL("/tests/duo-layout.html?mode=app", origin).href, { waitUntil: "networkidle" });
    await page.locator(".ios-duo-search-orb").waitFor();

    // Vertical TabBar search orb -> Home icon must NOT remain solid IHomeF
    await page.locator(".ios-duo-search-orb").click();
    await page.waitForFunction(() => document.querySelector(".ios-duo-search-orb")?.getAttribute("aria-current") === "page");
    const homeFill = await page.locator(".hg-tabbar .ios-mobile-nav-item").filter({ hasText: "首页" }).locator("svg").getAttribute("fill");
    assert.equal(homeFill, "none", `Home icon in vertical TabBar must not stay filled (IHomeF) when search is active, got fill=${homeFill}`);

    // Switch to outer-land (650x470) while on search tab, then return to Home so outer-land stays non-fullscreen
    await page.setViewportSize({ width: 650, height: 470 });
    await page.evaluate(() => {
      window.__HG_IOS_DUO__ = {
        winW: 650, winH: 470, winX: 0, screenW: 650, screenH: 470,
        topInset: 16, bottomInset: 16, leftInset: 0, rightInset: 76, verticalBarEdge: "right",
      };
      window.dispatchEvent(new Event("hg:ios-duo-metrics"));
    });
    await page.waitForFunction(() => document.documentElement.dataset.iosDuoPose === "outer-land");
    await page.locator(".hg-tabbar .ios-mobile-nav-item").filter({ hasText: "首页" }).click();
    await page.locator(".mobile-video-action-rail").waitFor();
    const outerSizes = await page.evaluate(() => {
      const nav = document.querySelector(".ios-mobile-nav-item")?.getBoundingClientRect();
      const orb = document.querySelector(".ios-duo-search-orb")?.getBoundingClientRect();
      const rail = document.querySelector(".mobile-video-action-rail > .ios-button")?.getBoundingClientRect();
      return {
        navW: nav ? Math.round(nav.width) : 0, navH: nav ? Math.round(nav.height) : 0,
        orbW: orb ? Math.round(orb.width) : 0, orbH: orb ? Math.round(orb.height) : 0,
        railW: rail ? Math.round(rail.width) : 0, railH: rail ? Math.round(rail.height) : 0,
      };
    });
    assert.deepEqual(outerSizes, { navW: 36, navH: 36, orbW: 40, orbH: 40, railW: 36, railH: 36 }, `outer-land coarse-pointer sizes overridden: ${JSON.stringify(outerSizes)}`);

    // inner-open (924x650, rightInset: 76) -> open docked panel -> check .feed-mobile-top-tools & non-double --sar
    await page.setViewportSize({ width: 924, height: 650 });
    await page.evaluate(() => {
      window.__HG_IOS_DUO__ = {
        winW: 924, winH: 650, winX: 0, screenW: 924, screenH: 650,
        topInset: 16, bottomInset: 16, leftInset: 0, rightInset: 76, verticalBarEdge: "right",
      };
      window.dispatchEvent(new Event("hg:ios-duo-metrics"));
    });
    await page.waitForFunction(() => document.documentElement.dataset.iosDuoPose === "inner-open");
    await page.locator(".mobile-playback-episodes").click();
    await page.waitForFunction(() => document.querySelector('.player-root[data-duo-docked="true"]') !== null);
    await page.locator(".duo-dock-panel.is-open").waitFor();
    await page.waitForTimeout(300);

    const dockedGeom = await page.evaluate(() => {
      const tools = document.querySelector(".feed-mobile-top-tools")?.getBoundingClientRect();
      const dock = document.querySelector(".duo-dock-panel")?.getBoundingClientRect();
      const dockInner = document.querySelector(".duo-dock-inner");
      const seekBar = document.querySelector("[data-seek-bar]");
      const playbackDock = document.querySelector(".mobile-playback-dock");
      const metaCopy = document.querySelector(".mobile-video-meta-copy");
      return {
        toolsRight: tools ? Math.round(tools.right) : 0,
        dockLeft: dock ? Math.round(dock.left) : 0,
        dockPaddingRight: dockInner ? parseFloat(getComputedStyle(dockInner).paddingRight) : 0,
        seekMarginRight: seekBar ? parseFloat(getComputedStyle(seekBar).marginRight) : -1,
        dockMarginRight: playbackDock ? parseFloat(getComputedStyle(playbackDock).marginRight) : -1,
        metaPaddingRight: metaCopy ? parseFloat(getComputedStyle(metaCopy).paddingRight) : -1,
      };
    });
    assert.ok(dockedGeom.toolsRight > 0 && dockedGeom.toolsRight <= dockedGeom.dockLeft, `Docked .feed-mobile-top-tools (${dockedGeom.toolsRight}) must stay inside left stage before .duo-dock-panel (${dockedGeom.dockLeft})`);
    assert.ok(dockedGeom.dockPaddingRight >= 74, `.duo-dock-inner must keep --sar padding (>= 74), got ${dockedGeom.dockPaddingRight}`);
    assert.equal(dockedGeom.seekMarginRight, 16, `Docked left-stage seek bar must not double-deduct --sar (expected 16, got ${dockedGeom.seekMarginRight})`);
    assert.equal(dockedGeom.dockMarginRight, 12, `Docked left-stage playback dock must not double-deduct --sar (expected 12, got ${dockedGeom.dockMarginRight})`);
    assert.equal(dockedGeom.metaPaddingRight, 96, `Docked left-stage meta copy must not double-deduct --sar (expected 96, got ${dockedGeom.metaPaddingRight})`);

    // inner-book docked (with hingeGap): .feed-mobile-top-tools must clear both dock panel and hinge gap
    await page.evaluate(() => {
      window.__HG_IOS_DUO_FOLD__ = { axis: "vertical", before: 0.49, after: 0.51 };
      window.dispatchEvent(new Event("hg:ios-duo-metrics"));
    });
    await page.waitForFunction(() => document.documentElement.dataset.iosDuoPose === "inner-book");
    await page.waitForTimeout(300);
    const bookGeom = await page.evaluate(() => {
      const tools = document.querySelector(".feed-mobile-top-tools")?.getBoundingClientRect();
      const dock = document.querySelector(".duo-dock-panel")?.getBoundingClientRect();
      const gap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--duo-hinge-gap")) || 0;
      return { toolsRight: tools ? Math.round(tools.right) : 0, dockLeft: dock ? Math.round(dock.left) : 0, gap };
    });
    assert.ok(bookGeom.gap > 0, `inner-book hingeGap must be > 0, got ${bookGeom.gap}`);
    assert.ok(bookGeom.toolsRight > 0 && bookGeom.toolsRight <= bookGeom.dockLeft - bookGeom.gap, `inner-book .feed-mobile-top-tools (${bookGeom.toolsRight}) must stay left of dock (${bookGeom.dockLeft}) - hingeGap (${bookGeom.gap})`);

    // Split View right-half resolution (including 75% width and missing winX fallback)
    await page.setViewportSize({ width: 450, height: 650 });
    const splitChecks = await page.evaluate(() => {
      const resolve = window.__DUO_LAYOUT_TEST__.resolveIosDuoLayout;
      window.__HG_IOS_DUO_FOLD__ = null;
      window.__HG_IOS_DUO__ = {
        winW: 450, winH: 650, winX: 474, screenW: 924, screenH: 650,
        topInset: 0, bottomInset: 0, leftInset: 0, rightInset: 0, verticalBarEdge: null,
      };
      const halfRight = resolve(true);
      window.__HG_IOS_DUO__ = {
        winW: 680, winH: 650, winX: 244, screenW: 924, screenH: 650,
        topInset: 0, bottomInset: 0, leftInset: 0, rightInset: 0, verticalBarEdge: null,
      };
      const threeQuarterRight = resolve(true);
      window.__HG_IOS_DUO__ = {
        winW: 450, winH: 650, screenW: 924, screenH: 650,
        topInset: 0, bottomInset: 0, leftInset: 0, rightInset: 76, verticalBarEdge: null,
      };
      const missingWinXRight = resolve(true);
      return { halfRight, threeQuarterRight, missingWinXRight };
    });
    assert.equal(splitChecks.halfRight.pose, "outer-port");
    assert.equal(splitChecks.halfRight.barEdge, "right");
    assert.equal(splitChecks.threeQuarterRight.pose, "outer-port");
    assert.equal(splitChecks.threeQuarterRight.barEdge, "right");
    assert.equal(splitChecks.missingWinXRight.pose, "outer-port");
    assert.equal(splitChecks.missingWinXRight.barEdge, "right");
    report.checks.push("vertical TabBar search icon, outer-land coarse pointer, docked top-tools/sar, and Split View right-half");
    await context.close();
  }

  assert.deepEqual(report.errors, []);
  report.passed = true;
  console.log(`PASS: duo-layout (${report.checks.length} check groups)`);
} catch (error) {
  report.failure = String(error?.stack || error);
  process.exitCode = 1;
  console.error(report.failure);
} finally {
  await writeFile(fileURLToPath(new URL("report.json", output)), JSON.stringify(report, null, 2));
  await browser?.close();
  await vite?.close();
}
