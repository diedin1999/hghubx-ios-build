import assert from "node:assert/strict";
import { access, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

// #386 / PR #389 回归：「我的-收藏」详情快照。
// 场景 A：无快照冷启动精确 1 轮（6 次 api_video）拉全量，按 (sourceId, accountKey) 分桶落盘且仅存 ep_nums。
// 场景 B：修改服务端返回后热启动，扣住响应时先渲染旧快照（0 个响应，且标题/筛选计数均为旧值）；
//         放行响应后精确 1 轮重验覆盖旧快照、更新 UI 与筛选计数并写回磁盘，再重载即见新快照。
// 场景 C：完整应用 `/` 验证账号隔离（游客裁剪不删已登录分桶）、退出登录清账号分桶、
//         设置「清理缓存」清空全部快照且保留收藏与观看记录。
// 场景 D：模块级单测（keep 顺序淘汰 >600 条、pagehide/visibilitychange 同步补写、旧 episodes 兼容读取）。
const SNAPSHOT_KEY = "hghubx_favorite_details_v1";
const SOURCE_LIBRARY_KEY = "hghubx_source_library_v1";
const FAV_IDS = [1, 2, 3, 4, 5, 6];
const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../test-results/favorite-cache/", import.meta.url);
await mkdir(output, { recursive: true });

const makeRow = ([id, title, is_finished, updated_at, totalOverride]) => {
  const total = totalOverride ?? (id === 2 ? 10 : 12);
  return {
    id, title, is_finished, updated_at,
    cover: `https://fixture.invalid/poster/${id}`,
    cover_fallbacks: [`https://fixture.invalid/poster-alt/${id}`],
    tags: ["都市", "剧情"], score: 8.1,
    episode_count: total, total_episodes: total, hot: 1000,
    counts: { collect: 1, comment: 1, hot: 1, like: 1 },
    author: { id: 1, name: "作者" }, description: "fixture",
    video_url: `https://fixture.invalid/play/${id}.m3u8`,
    episodes: Array.from({ length: total }, (_, i) => ({ ep_num: i + 1, title: `第${i + 1}集`, duration: 180, status: 1 })),
  };
};

const baseRows = [
  [1, "更新一", false, "2026-11-23T10:00:00Z"],
  [2, "完结二", true, "2026-11-22T10:00:00Z"],
  [3, "更新三", false, "2026-11-21T10:00:00Z"],
  [4, "完结四", true, "2026-11-20T10:00:00Z"],
  [5, "更新五", false, "2026-11-19T10:00:00Z"],
  [6, "完结六", true, "2026-11-18T10:00:00Z"],
].map(makeRow);

const updatedRows = [
  [1, "更新一（新集）", false, "2026-11-24T10:00:00Z", 13],
  [2, "完结二", true, "2026-11-22T10:00:00Z", 10],
  [3, "更新三·完结", true, "2026-11-25T10:00:00Z", 14],
  [4, "完结四", true, "2026-11-20T10:00:00Z", 12],
  [5, "更新五", false, "2026-11-19T10:00:00Z", 12],
  [6, "完结六", true, "2026-11-18T10:00:00Z", 12],
].map(makeRow);

let vite, browser;
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  for (const candidate of ["/opt/browser/chrome", "/usr/local/bin/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium"]) {
    if (!executablePath && await access(candidate).then(() => true, () => false)) executablePath = candidate;
  }
  browser = await chromium.launch({ headless: true, executablePath });

  // ── 场景 A & B：ui-feedback 独立页验证冷启动单轮拉取、快照先行与重验覆盖 ──
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
  });
  await context.addInitScript(installFixture, { theme: "dark", titles: baseRows.map(r => r.title) });
  // 与 test-favorite-status-counts.mjs 相同的可预测进度：未看完 2（id1/id2）、已看完 4。
  await context.addInitScript(() => {
    const raw = JSON.parse(localStorage.getItem("hghubx_app_v1") || "{}");
    raw.favEpCounts = { 1: 10, 3: 12, 5: 12 };
    raw.history = [
      { id: 1, ep: 3, t: 55, dur: 180, at: 1 }, { id: 2, ep: 2, t: 10, dur: 180, at: 2 },
      { id: 3, ep: 12, t: 180, dur: 180, at: 3 }, { id: 4, ep: 12, t: 180, dur: 180, at: 4 },
      { id: 5, ep: 12, t: 180, dur: 180, at: 5 }, { id: 6, ep: 12, t: 180, dur: 180, at: 6 },
    ];
    localStorage.setItem("hghubx_app_v1", JSON.stringify(raw));
  });
  await context.addInitScript((details) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__videoCalls = [];
    window.__videoResponses = 0;
    const overrideRaw = localStorage.getItem("__test_video_overrides");
    const activeRows = overrideRaw ? JSON.parse(overrideRaw) : details;
    const hold = localStorage.getItem("__test_hold_video_responses") === "1";
    let released = !hold;
    const pending = [];
    window.__releaseVideoResponses = () => {
      released = true;
      for (const resolve of pending.splice(0)) resolve();
    };
    window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (command === "api_video") {
        window.__videoCalls.push(args.id);
        const row = activeRows.find(item => item.id === args.id);
        if (row) {
          if (!released) await new Promise(resolve => pending.push(resolve));
          window.__videoResponses += 1;
          return row;
        }
      }
      return invoke(command, args);
    };
  }, baseRows);

  const page = await context.newPage();
  await page.route("**/*", route => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());

  const normalize = async locator => (await locator.innerText()).replace(/\s+/g, " ").trim();
  const waitCards = count => page.waitForFunction(n => document.querySelectorAll(".ios-poster-title").length === n, count);
  const filterButton = page.locator("[data-favorite-filter-trigger]");
  const filterMenu = page.getByRole("menu", { name: "收藏筛选" });
  const filterOption = (axis, value) => page.locator(`[data-favorite-${axis}-filter-option="${value}"]`);
  const openFilter = async () => {
    if (!(await filterMenu.count())) await filterButton.click();
    await filterMenu.waitFor();
  };
  const closeFilter = async () => {
    await page.getByRole("button", { name: "完成" }).click();
    await filterMenu.waitFor({ state: "detached" });
  };
  const readSnapshot = () => page.evaluate(key => {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, SNAPSHOT_KEY);
  const videoCallIds = () => page.evaluate(() => window.__videoCalls.slice());

  const assertSingleRoundHydration = (ids, stage) => {
    assert.equal(ids.length, FAV_IDS.length,
      `${stage}: expected exact ${FAV_IDS.length} api_video calls (1 round), got ${ids.length} (${ids.join(",")})`);
    assert.deepEqual([...ids].sort((a, b) => a - b), FAV_IDS,
      `${stage}: api_video calls must cover exactly the favorite ids`);
  };

  const assertCompactBucket = (snapshot, expectedRows, stage, bucketKey = "fixture-source:guest") => {
    assert.ok(snapshot, `${stage}: localStorage ${SNAPSHOT_KEY} snapshot must exist (#386)`);
    assert.equal(snapshot.version, 2, `${stage}: snapshot version must be 2`);
    const bucket = snapshot.buckets?.[bucketKey];
    assert.ok(bucket, `${stage}: snapshot must bucket details under buckets["${bucketKey}"]`);
    const expectedIds = expectedRows.map(r => r.id).sort((a, b) => a - b);
    assert.deepEqual(Object.keys(bucket.videos).map(Number).sort((a, b) => a - b), expectedIds,
      `${stage}: snapshot must contain exact expected ids`);
    for (const row of expectedRows) {
      const entry = bucket.videos[String(row.id)];
      assert.equal(entry.id, row.id);
      assert.equal(entry.title, row.title, `${stage}: snapshot entry ${row.id} keeps title`);
      assert.equal(entry.episode_count, row.episode_count, `${stage}: snapshot entry ${row.id} keeps episode_count`);
      assert.equal(entry.is_finished, row.is_finished, `${stage}: snapshot entry ${row.id} keeps is_finished`);
      assert.equal(entry.updated_at, row.updated_at, `${stage}: snapshot entry ${row.id} keeps updated_at`);
      assert.ok(!("episodes" in entry), `${stage}: disk snapshot entry ${row.id} must NOT store bloated episodes`);
      assert.ok(Array.isArray(entry.ep_nums), `${stage}: disk snapshot entry ${row.id} must store compact ep_nums`);
      assert.deepEqual(entry.ep_nums, row.episodes.map(ep => ep.ep_num), `${stage}: ep_nums must match episode numbers`);
      for (const field of ["video_url", "description", "author"]) {
        assert.ok(!(field in entry), `${stage}: snapshot entry ${row.id} must not persist ${field}`);
      }
    }
  };

  // 场景 A：冷启动无快照 —— 精确 1 轮重验 6 条收藏，并落盘紧凑 v2 分桶快照。
  await page.goto(new URL("/tests/ui-feedback.html", origin).href, { waitUntil: "networkidle" });
  await page.locator(".ios-page-body").waitFor();
  await waitCards(6);
  assertSingleRoundHydration(await videoCallIds(), "cold start");
  await page.waitForFunction(key => localStorage.getItem(key) !== null, SNAPSHOT_KEY, { timeout: 5000 });
  assertCompactBucket(await readSnapshot(), baseRows, "cold start");
  await page.screenshot({ path: fileURLToPath(new URL("01-cold-start.png", output)), animations: "disabled" });

  // 场景 B：改写服务端 rows 后热启动（扣住全部 api_video 响应）：
  // 0 个响应时 6 张卡仍须展示旧快照标题与旧筛选计数，不能提前出现新标题。
  await page.evaluate((nextRows) => {
    localStorage.setItem("__test_hold_video_responses", "1");
    localStorage.setItem("__test_video_overrides", JSON.stringify(nextRows));
  }, updatedRows);
  await page.reload({ waitUntil: "commit" });
  await page.waitForFunction(() => document.querySelectorAll(".ios-poster-title").length === 6, null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => window.__videoResponses), 0,
    "warm start snapshot cards must render before any api_video response arrives");
  assert.deepEqual(await page.locator(".ios-poster-title").allInnerTexts(), baseRows.map(r => r.title),
    "warm start before revalidation must display old snapshot titles");
  await page.screenshot({ path: fileURLToPath(new URL("02-warm-first-cards.png", output)), animations: "disabled" });

  await openFilter();
  assert.equal(await normalize(filterOption("watch", "all")), "不限 6");
  assert.equal(await normalize(filterOption("watch", "watching")), "未看完 2");
  assert.equal(await normalize(filterOption("watch", "watched")), "已看完 4");
  assert.equal(await normalize(filterOption("series", "all")), "不限 6");
  assert.equal(await normalize(filterOption("series", "ongoing")), "连载中 3");
  assert.equal(await normalize(filterOption("series", "finished")), "已完结 3");
  await page.screenshot({ path: fileURLToPath(new URL("03-warm-filter-counts.png", output)), animations: "disabled" });
  await closeFilter();
  assert.equal(await page.evaluate(() => window.__videoResponses), 0,
    "filter counts must come from snapshot, not revalidation");

  // 放行响应：精确 1 轮重验须覆盖旧标题、更新筛选计数并持久化新快照。
  await page.evaluate(() => window.__releaseVideoResponses());
  await page.waitForFunction((n) => window.__videoResponses >= n, FAV_IDS.length, { timeout: 15000 });
  assertSingleRoundHydration(await videoCallIds(), "warm start background revalidation");
  await page.waitForFunction(() => {
    const titles = [...document.querySelectorAll(".ios-poster-title")].map(el => el.textContent);
    return titles.includes("更新一（新集）") && titles.includes("更新三·完结");
  }, null, { timeout: 5000 });
  await openFilter();
  assert.equal(await normalize(filterOption("watch", "watching")), "未看完 3");
  assert.equal(await normalize(filterOption("watch", "watched")), "已看完 3");
  assert.equal(await normalize(filterOption("series", "ongoing")), "连载中 2");
  assert.equal(await normalize(filterOption("series", "finished")), "已完结 4");
  await closeFilter();

  await page.waitForFunction(({ key, bucketKey }) => {
    const raw = localStorage.getItem(key);
    if (!raw) return false;
    const snap = JSON.parse(raw);
    return snap?.buckets?.[bucketKey]?.videos?.["1"]?.title === "更新一（新集）"
      && snap?.buckets?.[bucketKey]?.videos?.["3"]?.title === "更新三·完结";
  }, { key: SNAPSHOT_KEY, bucketKey: "fixture-source:guest" }, { timeout: 5000 });
  assertCompactBucket(await readSnapshot(), updatedRows, "after revalidation");

  // 再次热重载且仍扣住响应：新快照必须在 0 响应时直接渲染更新后的标题。
  await page.reload({ waitUntil: "commit" });
  await page.waitForFunction(() => document.querySelectorAll(".ios-poster-title").length === 6, null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => window.__videoResponses), 0);
  assert.deepEqual(await page.locator(".ios-poster-title").allInnerTexts(), updatedRows.map(r => r.title),
    "subsequent warm reload must render persisted revalidated snapshot titles");
  await page.screenshot({ path: fileURLToPath(new URL("04-revalidated.png", output)), animations: "disabled" });
  await context.close();

  // ── 场景 C：完整应用 `/` 验证账号分桶隔离、退出登录清桶、清理缓存 ──
  const appContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
  });
  await appContext.addInitScript(installFixture, { theme: "dark", titles: baseRows.map(r => r.title) });
  await appContext.addInitScript((details) => {
    localStorage.setItem("hghubx_usage_agreement", JSON.stringify({
      version: "2026-11-15-v1", accepted: true, acceptedAt: "2026-11-15T00:00:00.000Z",
    }));
    if (!localStorage.getItem("__test_seeded_isolation")) {
      localStorage.setItem("__test_seeded_isolation", "1");
      const rawApp = JSON.parse(localStorage.getItem("hghubx_app_v1") || "{}");
      rawApp.favs = [3, 4];
      rawApp.history = [{ id: 3, ep: 1, t: 30, dur: 180, at: 10 }];
      localStorage.setItem("hghubx_app_v1", JSON.stringify(rawApp));
      localStorage.setItem("hghubx_favorite_details_v1", JSON.stringify({
        version: 2,
        buckets: {
          "fixture-source:user:9": {
            videos: {
              1: {
                id: 1, title: "账号专属一", cover: "", tags: ["都市"], score: 8,
                episode_count: 12, total_episodes: 12, ep_nums: [1, 2], is_finished: false, is_original: 0,
              },
            },
            posts: {},
          },
        },
      }));
    }
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (command === "api_video") {
        const row = details.find(item => item.id === args.id);
        if (row) return row;
      }
      if (command === "api_me") {
        return {
          user: { id: 9, username: "fixture", nickname: "示例用户", avatar: "", avatar_color: "#63748b", counts: { like: 0, collect: 2, following: 0 } },
          interactions: { favorite_video_ids: [1, 2] },
          origin: "https://fixture.invalid",
        };
      }
      if (command === "api_account_history") {
        return { items: [], pagination: { page: 1, pages: 1, size: 100, total: 0 } };
      }
      return invoke(command, args);
    };
  }, baseRows);

  const appPage = await appContext.newPage();
  await appPage.route("**/*", route => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());
  await appPage.goto(origin, { waitUntil: "networkidle" });
  await appPage.getByRole("navigation", { name: "主导航" }).waitFor();
  await appPage.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
  await appPage.getByRole("heading", { name: "我的", exact: true }).waitFor();
  await appPage.waitForFunction(() => document.querySelectorAll(".ios-poster-title").length === 2, null, { timeout: 10000 });
  await appPage.waitForFunction((key) => {
    const raw = localStorage.getItem(key);
    const snap = raw ? JSON.parse(raw) : null;
    return snap?.buckets?.["fixture-source:guest"]?.videos?.["3"]?.title === "更新三"
      && snap?.buckets?.["fixture-source:user:9"]?.videos?.["1"]?.title === "账号专属一";
  }, SNAPSHOT_KEY, { timeout: 5000 });

  // 登录 user:9 -> user:9 快照独立保存，guest 分桶保留
  await appPage.getByRole("button", { name: /未登录/ }).click();
  await appPage.getByRole("textbox", { name: "账号", exact: true }).fill("profile-fixture");
  await appPage.getByPlaceholder("输入密码").fill("fixture-pass");
  await appPage.locator("button.ios-auth-submit").click();
  await appPage.locator(".ios-account-card").getByText("示例用户", { exact: true }).waitFor();
  await appPage.waitForFunction((key) => {
    const raw = localStorage.getItem(key);
    const snap = raw ? JSON.parse(raw) : null;
    return snap?.buckets?.["fixture-source:user:9"]?.videos?.["2"]?.title === "完结二"
      && snap?.buckets?.["fixture-source:guest"]?.videos?.["3"]?.title === "更新三";
  }, SNAPSHOT_KEY, { timeout: 5000 });

  // 退出登录：清理 user:9 快照分桶，同时保留 guest 快照分桶
  await appPage.getByRole("button", { name: "退出登录" }).click();
  await appPage.getByRole("button", { name: "确认退出" }).click();
  await appPage.locator(".ios-account-card").getByText("未登录", { exact: true }).waitFor();
  await appPage.waitForFunction((key) => {
    const raw = localStorage.getItem(key);
    const snap = raw ? JSON.parse(raw) : null;
    return !snap?.buckets?.["fixture-source:user:9"]
      && snap?.buckets?.["fixture-source:guest"]?.videos?.["3"]?.title === "更新三";
  }, SNAPSHOT_KEY, { timeout: 5000 });

  // 设置「清理缓存」：彻底清空 hghubx_favorite_details_v1，同时保留收藏与观看记录
  await appPage.getByRole("button", { name: "设置" }).click();
  await appPage.locator("#settings-storage .ios-settings-trigger").click();
  await appPage.getByRole("button", { name: /清理缓存/ }).click();
  await appPage.getByRole("button", { name: "确定清理" }).click();
  await appPage.getByRole("dialog", { name: "清理缓存" }).waitFor({ state: "detached" });
  const afterClear = await appPage.evaluate(({ snapshotKey, libraryKey }) => ({
    snapshot: localStorage.getItem(snapshotKey),
    library: JSON.parse(localStorage.getItem(libraryKey) || "null"),
  }), { snapshotKey: SNAPSHOT_KEY, libraryKey: SOURCE_LIBRARY_KEY });
  assert.equal(afterClear.snapshot, null, "Settings clearCache must clear hghubx_favorite_details_v1");
  assert.deepEqual(afterClear.library?.buckets?.["fixture-source"]?.favs, [3, 4], "clearCache must preserve favs");
  assert.equal(afterClear.library?.buckets?.["fixture-source"]?.history?.[0]?.id, 3, "clearCache must preserve history");
  await appContext.close();

  // ── 场景 D：模块级单测（keep 顺序淘汰、pagehide/visibilitychange 补写、旧 episodes 兼容读取） ──
  const unitContext = await browser.newContext();
  const unitPage = await unitContext.newPage();
  await unitPage.route("**/*", route => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());
  await unitPage.goto(new URL("/tests/ui-feedback.html", origin).href, { waitUntil: "domcontentloaded" });

  const unitResult = await unitPage.evaluate(async (snapshotKey) => {
    const cache = await import("/src/shared/model/favoriteDetailCache.ts");
    cache.clearFavoriteSnapshots();

    // 1. keep 顺序淘汰 (>600 条)：把小 ID 1..5 放在 keep 最前，11..660 放在后面，必须保留 1..5 并淘汰尾部。
    const patchVideos = {};
    const keepIds = [];
    for (let id = 1; id <= 5; id++) {
      keepIds.push(id);
      patchVideos[id] = {
        id, title: `置顶-${id}`, cover: "", tags: [], score: 0,
        episode_count: 1, total_episodes: 1, episodes: [{ ep_num: 1, title: "", duration: 0, status: 0 }],
        is_finished: false, is_original: 0,
      };
    }
    for (let id = 100; id < 710; id++) {
      keepIds.push(id);
      patchVideos[id] = {
        id, title: `普通-${id}`, cover: "", tags: [], score: 0,
        episode_count: 1, total_episodes: 1, episodes: [{ ep_num: 1, title: "", duration: 0, status: 0 }],
        is_finished: false, is_original: 0,
      };
    }
    const scope = { sourceId: "unit-source", userId: null };
    cache.saveFavoriteSnapshot(scope, { videos: patchVideos }, { videoIds: keepIds, postIds: [] });
    const capped = cache.readFavoriteSnapshot(scope);
    const keptKeys = Object.keys(capped.videos).map(Number);

    // 2. pagehide 同步补写挂起的 flushTimer
    cache.clearFavoriteSnapshots();
    cache.saveFavoriteSnapshot(scope, {
      videos: { 1: { ...patchVideos[1], title: "立即写入" } },
    }, { videoIds: [1], postIds: [] });
    // 紧接在 150ms 窗口内二次写入，会进入 flushTimer
    cache.saveFavoriteSnapshot(scope, {
      videos: { 1: { ...patchVideos[1], title: "pagehide补写" } },
    }, { videoIds: [1], postIds: [] });
    const beforePagehide = JSON.parse(localStorage.getItem(snapshotKey) || "{}")?.buckets?.["unit-source:guest"]?.videos?.["1"]?.title;
    window.dispatchEvent(new Event("pagehide"));
    const afterPagehide = JSON.parse(localStorage.getItem(snapshotKey) || "{}")?.buckets?.["unit-source:guest"]?.videos?.["1"]?.title;

    // 3. visibilitychange (hidden) 同步补写挂起的 flushTimer
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    cache.saveFavoriteSnapshot(scope, {
      videos: { 1: { ...patchVideos[1], title: "visibility补写" } },
    }, { videoIds: [1], postIds: [] });
    const beforeHidden = JSON.parse(localStorage.getItem(snapshotKey) || "{}")?.buckets?.["unit-source:guest"]?.videos?.["1"]?.title;
    document.dispatchEvent(new Event("visibilitychange"));
    const afterHidden = JSON.parse(localStorage.getItem(snapshotKey) || "{}")?.buckets?.["unit-source:guest"]?.videos?.["1"]?.title;

    return {
      keptCount: keptKeys.length,
      hasLowPriorityFrontIds: [1, 2, 3, 4, 5].every(id => Boolean(capped.videos[id])),
      droppedTailId: capped.videos[709] === undefined,
      beforePagehide,
      afterPagehide,
      beforeHidden,
      afterHidden,
    };
  }, SNAPSHOT_KEY);

  assert.equal(unitResult.keptCount, 600, "capBucket must retain exactly 600 entries");
  assert.equal(unitResult.hasLowPriorityFrontIds, true, "keep-ordered eviction must retain front low numeric IDs");
  assert.equal(unitResult.droppedTailId, true, "keep-ordered eviction must drop tail IDs past 600");
  assert.equal(unitResult.beforePagehide, "立即写入", "second rapid write within 150ms should wait in flushTimer");
  assert.equal(unitResult.afterPagehide, "pagehide补写", "pagehide must flush pending flushTimer synchronously");
  assert.equal(unitResult.beforeHidden, "pagehide补写", "rapid write before hidden should wait in flushTimer");
  assert.equal(unitResult.afterHidden, "visibility补写", "visibilitychange=hidden must flush pending flushTimer synchronously");

  // 4. 重载后验证旧 episodes 对象数组兼容读取 + v1 未隔离快照忽略
  await unitPage.evaluate((snapshotKey) => {
    localStorage.setItem(snapshotKey, JSON.stringify({
      version: 2,
      buckets: {
        "compat-source:guest": {
          videos: {
            77: {
              id: 77, title: "旧格式条目", cover: "", tags: [], score: 7,
              episode_count: 2, total_episodes: 2,
              episodes: [{ ep_num: 1 }, { ep_num: 2 }],
              is_finished: false, is_original: 0,
            },
          },
          posts: {},
        },
      },
    }));
  }, SNAPSHOT_KEY);
  await unitPage.reload({ waitUntil: "domcontentloaded" });
  const compatLoaded = await unitPage.evaluate(async () => {
    const cache = await import("/src/shared/model/favoriteDetailCache.ts");
    return cache.readFavoriteSnapshot({ sourceId: "compat-source", userId: null }).videos[77]?.episodes;
  });
  assert.deepEqual(compatLoaded, [
    { ep_num: 1, title: "", duration: 0, status: 0 },
    { ep_num: 2, title: "", duration: 0, status: 0 },
  ], "legacy episodes array on disk must load back into Episode[]");

  await unitPage.evaluate((snapshotKey) => {
    localStorage.setItem(snapshotKey, JSON.stringify({
      version: 1,
      sources: { "fixture-source": { videos: { 1: { id: 1, title: "旧v1跨账号泄露" } }, posts: {} } },
    }));
  }, SNAPSHOT_KEY);
  await unitPage.reload({ waitUntil: "domcontentloaded" });
  const v1Ignored = await unitPage.evaluate(async () => {
    const cache = await import("/src/shared/model/favoriteDetailCache.ts");
    return cache.readFavoriteSnapshot({ sourceId: "fixture-source", userId: null }).videos;
  });
  assert.deepEqual(v1Ignored, {}, "legacy unscoped version 1 store must be ignored");
  await unitContext.close();

  console.log("PASS: favorite details snapshot isolation, 1-round cold start, revalidation overwrite, logout/clearCache cleanup, and unit checks");
} catch (error) {
  console.error(error); process.exitCode = 1;
} finally {
  await browser?.close(); await vite?.close();
}
