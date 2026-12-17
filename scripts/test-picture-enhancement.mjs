// Smoke regression for PictureEnhancementCanvas, SuperResolutionCanvas, and Linux WebKitGTK guard.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let vite, browser;

async function assertCanvasNonBlack(page, selector, label) {
  const png = await page.locator(selector).screenshot();
  const stats = await page.evaluate(dataUrl => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const probe = document.createElement("canvas");
      probe.width = img.width;
      probe.height = img.height;
      const ctx = probe.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, probe.width, probe.height);
      let nonBlack = 0;
      const colors = new Set();
      const stride = Math.max(1, Math.floor((probe.width * probe.height) / 3000));
      for (let i = 0; i < probe.width * probe.height; i += stride) {
        const idx = i * 4;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2], a = data[idx + 3];
        if (a > 0 && (r > 12 || g > 12 || b > 12)) nonBlack += 1;
        colors.add(`${r >> 4},${g >> 4},${b >> 4}`);
      }
      resolve({ width: probe.width, height: probe.height, nonBlack, distinctColors: colors.size });
    };
    img.onerror = () => reject(new Error("Failed to decode screenshot"));
    img.src = dataUrl;
  }), `data:image/png;base64,${png.toString("base64")}`);
  assert.ok(stats.width > 0 && stats.height > 0, `${label} must be visible: ${JSON.stringify(stats)}`);
  assert.ok(stats.nonBlack > 0, `${label} must render non-black pixels: ${JSON.stringify(stats)}`);
  assert.ok(stats.distinctColors > 1, `${label} must render patterned pixels: ${JSON.stringify(stats)}`);
  return stats;
}

try {
  vite = await createServer({ root, cacheDir: join(root, "node_modules/.vite-picture-enhancement"), server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath });

  // 1. Linux WebKitGTK hides PictureEnhanceSetting; Chromium/Windows shows it.
  {
    const wkContext = await browser.newContext({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15" });
    const wkPage = await wkContext.newPage();
    await wkPage.goto(`${origin}tests/picture-enhancement.html?mode=settings`, { waitUntil: "networkidle" });
    await wkPage.waitForFunction(() => window.peFixture);
    assert.equal(await wkPage.evaluate(() => window.peFixture.supported), false);
    assert.equal(await wkPage.getByRole("switch", { name: "画面增强" }).count(), 0, "Linux WebKitGTK must hide PictureEnhanceSetting");
    await wkContext.close();

    const winContext = await browser.newContext({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36" });
    const winPage = await winContext.newPage();
    await winPage.goto(`${origin}tests/picture-enhancement.html?mode=settings`, { waitUntil: "networkidle" });
    await winPage.waitForFunction(() => window.peFixture);
    assert.equal(await winPage.evaluate(() => window.peFixture.supported), true);
    assert.equal(await winPage.getByRole("switch", { name: "画面增强" }).count(), 1, "Supported platforms must show PictureEnhanceSetting");
    await winContext.close();
  }

  // 2. PictureEnhancementCanvas state machine, watchdog poll(), !ended, ratechange/pause/seek, idle timers, cleanup.
  {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(`${origin}tests/picture-enhancement.html?mode=pe`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.peFixture);

    // Calibrate frameMs (~66.7ms for 15fps) over 650ms, warm-up, then 1450ms probe.
    await page.evaluate(() => {
      const f = window.peFixture;
      let frameNo = 1;
      let media = 0.066;
      f.pumpFrame(media, frameNo);
      for (let i = 0; i < 10; i += 1) {
        f.advanceTime(66.7);
        media += 0.0667;
        frameNo += 1;
        f.pumpFrame(media, frameNo);
      }
      // Warm-up + firstProbeFrame
      f.advanceTime(66.7); media += 0.0667; frameNo += 1; f.pumpFrame(media, frameNo);
      f.advanceTime(66.7); media += 0.0667; frameNo += 1; f.pumpFrame(media, frameNo);
      // 22 probe frames (~1467ms)
      for (let i = 0; i < 22; i += 1) {
        f.advanceTime(66.7);
        media += 0.0667;
        frameNo += 1;
        f.pumpFrame(media, frameNo);
      }
      window.__peState = { frameNo, media };
    });

    const enhanced = await page.evaluate(() => window.peFixture.canvasInfo());
    assert.equal(enhanced.mode, "enhanced", `Expected enhanced mode: ${JSON.stringify(enhanced)}`);
    assert.equal(enhanced.display, "block");
    assert.ok(enhanced.frames > 0);
    assert.ok(await page.evaluate(() => window.peFixture.shaderSources.some(s => s.includes("GL_FRAGMENT_PRECISION_HIGH") && s.includes("precision highp float"))),
      "Fragment shader must request highp when supported");

    // Non-consecutive late frames: 2 TIMEOUT_EXPIRED, then 1 signal (resets late=0), then 2 TIMEOUT_EXPIRED must NOT bypass.
    await page.evaluate(() => {
      const f = window.peFixture;
      f.setPollMode("timeout");
      for (let i = 0; i < 2; i += 1) {
        f.advanceTime(66.7); window.__peState.media += 0.0667; window.__peState.frameNo += 1;
        f.pumpFrame(window.__peState.media, window.__peState.frameNo);
      }
      f.setPollMode("signal");
      f.advanceTime(66.7); window.__peState.media += 0.0667; window.__peState.frameNo += 1;
      f.pumpFrame(window.__peState.media, window.__peState.frameNo);
      f.setPollMode("timeout");
      for (let i = 0; i < 2; i += 1) {
        f.advanceTime(66.7); window.__peState.media += 0.0667; window.__peState.frameNo += 1;
        f.pumpFrame(window.__peState.media, window.__peState.frameNo);
      }
      f.setPollMode("signal");
    });
    assert.equal((await page.evaluate(() => window.peFixture.canvasInfo())).mode, "enhanced", "late counter must reset on successful poll");

    // Watchdog poll() rescue: advance >90ms with pending frame completed on GPU, let interval tick.
    await page.evaluate(() => {
      const f = window.peFixture;
      f.advanceTime(120);
    });
    await page.waitForTimeout(80);
    assert.equal((await page.evaluate(() => window.peFixture.canvasInfo())).mode, "enhanced", "Watchdog must poll() GPU completion before bypassing");

    // ratechange must keep enhanced without 2s re-probe.
    const framesBeforeRate = (await page.evaluate(() => window.peFixture.canvasInfo())).frames;
    await page.evaluate(() => {
      const f = window.peFixture;
      f.setRate(2);
      f.advanceTime(33.3); window.__peState.media += 0.0667; window.__peState.frameNo += 1;
      f.pumpFrame(window.__peState.media, window.__peState.frameNo);
      f.advanceTime(33.3); window.__peState.media += 0.0667; window.__peState.frameNo += 1;
      f.pumpFrame(window.__peState.media, window.__peState.frameNo);
    });
    const afterRate = await page.evaluate(() => window.peFixture.canvasInfo());
    assert.equal(afterRate.mode, "enhanced");
    assert.equal(afterRate.display, "block");
    assert.ok(afterRate.frames > framesBeforeRate, "ratechange must keep advancing enhanced frames");

    // pause + seek + seeked must stop idle timers while paused and redraw in rAF after seeked.
    await page.evaluate(() => window.peFixture.setPaused(true));
    assert.equal(await page.evaluate(() => window.peFixture.activeIntervals()), 0, "Paused state must stop watchdog interval");
    assert.equal(await page.evaluate(() => window.peFixture.activeRvfc()), 0, "Paused state must cancel rVFC");
    const framesBeforePauseSeek = (await page.evaluate(() => window.peFixture.canvasInfo())).frames;
    await page.evaluate(() => window.peFixture.seek(3.5));
    await page.waitForFunction(prev => window.peFixture.canvasInfo().frames > prev, framesBeforePauseSeek);
    const afterPauseSeek = await page.evaluate(() => window.peFixture.canvasInfo());
    assert.equal(afterPauseSeek.mode, "enhanced");
    assert.equal(afterPauseSeek.display, "block");

    // Paused seeked at readyState=1 followed by readyState=4 + canplay must redraw canvas.
    const framesBeforeDeferredReady = afterPauseSeek.frames;
    await page.evaluate(() => {
      window.peFixture.setReadyState(1);
      window.peFixture.seek(4.2);
    });
    assert.equal((await page.evaluate(() => window.peFixture.canvasInfo())).display, "none", "Paused seek at readyState=1 keeps canvas hidden until data arrives");
    await page.evaluate(() => {
      window.peFixture.setReadyState(4);
      window.peFixture.dispatchEvent("canplay");
    });
    await page.waitForFunction(prev => window.peFixture.canvasInfo().frames > prev, framesBeforeDeferredReady);
    const afterDeferredReady = await page.evaluate(() => window.peFixture.canvasInfo());
    assert.equal(afterDeferredReady.mode, "enhanced");
    assert.equal(afterDeferredReady.display, "block");

    // Resume, then test visibilitychange and zero-size idle timer shutdown, then ended, then unmount cleanup.
    await page.evaluate(() => window.peFixture.setPaused(false));
    assert.equal(await page.evaluate(() => window.peFixture.activeIntervals()), 1);
    await page.evaluate(() => window.peFixture.setHidden(true));
    assert.equal(await page.evaluate(() => window.peFixture.activeIntervals()), 0, "Hidden state must stop watchdog interval");
    assert.equal(await page.evaluate(() => window.peFixture.activeRvfc()), 0, "Hidden state must cancel rVFC");
    await page.evaluate(() => window.peFixture.setHidden(false));
    assert.equal(await page.evaluate(() => window.peFixture.activeIntervals()), 1);

    await page.evaluate(() => window.peFixture.setZeroSize(true));
    assert.equal(await page.evaluate(() => window.peFixture.activeIntervals()), 0, "Zero-sized host must stop watchdog interval");
    await page.evaluate(() => window.peFixture.setZeroSize(false));
    assert.equal(await page.evaluate(() => window.peFixture.activeIntervals()), 1);

    await page.evaluate(() => {
      window.peFixture.advanceTime(500);
      window.peFixture.setEnded(true);
    });
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => window.peFixture.activeIntervals()), 0, "Ended state must stop watchdog interval");
    assert.equal((await page.evaluate(() => window.peFixture.canvasInfo())).mode, "enhanced", "video.ended must not trigger false bypass");

    await page.evaluate(() => window.peFixture.unmount());
    await page.waitForFunction(() => !document.querySelector(".hg-super-resolution-canvas"));
    assert.equal(await page.evaluate(() => window.peFixture.loseContextCalls()), 1, "Unmount must call WEBGL_lose_context.loseContext()");
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 2b. Missing requestVideoFrameCallback cleanly bypasses without TDZ crash and zeroes canvas.
  {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(`${origin}tests/picture-enhancement.html?mode=pe&no-rvfc=1`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.peFixture?.canvasInfo().sessionBypass);
    const info = await page.evaluate(() => window.peFixture.canvasInfo());
    assert.equal(info.mode, "original");
    assert.equal(info.display, "none");
    assert.equal(info.width, 0);
    assert.equal(info.height, 0);
    assert.equal(info.statuses[0]?.reason, "frame-callback-unavailable");
    assert.deepEqual(errors, [], "Missing rVFC must not throw TDZ ReferenceError");
    await context.close();
  }

  // 2c. 15fps @ 0.5x jittered RAW_SAMPLE_MS stays enhanced; 60fps single 95ms rVFC gap stays enhanced.
  {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(`${origin}tests/picture-enhancement.html?mode=pe`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.peFixture);
    await page.evaluate(() => {
      const f = window.peFixture;
      f.setRate(0.5);
      let frameNo = 1;
      let media = 0.0667;
      f.pumpFrame(media, frameNo);
      // 7 frames over 0.40s mediaTime (~650ms wall time -> raw frameMs ~114.3ms < 133.3ms).
      for (let i = 0; i < 7; i += 1) {
        f.advanceTime(93);
        media += 0.4 / 7;
        frameNo += 1;
        f.pumpFrame(media, frameNo);
      }
      // Warm-up + firstProbeFrame at steady 133.33ms.
      f.advanceTime(133.33); media += 0.0667; frameNo += 1; f.pumpFrame(media, frameNo);
      f.advanceTime(133.33); media += 0.0667; frameNo += 1; f.pumpFrame(media, frameNo);
      // 11 steady probe frames (~1467ms).
      for (let i = 0; i < 11; i += 1) {
        f.advanceTime(133.33);
        media += 0.0667;
        frameNo += 1;
        f.pumpFrame(media, frameNo);
      }
    });
    const halfSpeedInfo = await page.evaluate(() => window.peFixture.canvasInfo());
    assert.equal(halfSpeedInfo.mode, "enhanced", `15fps @ 0.5x jittered RAW_SAMPLE_MS must stay enhanced: ${JSON.stringify(halfSpeedInfo)}`);
    assert.equal(halfSpeedInfo.display, "block");
    assert.equal(halfSpeedInfo.sessionBypass, false);
    assert.deepEqual(errors, []);
    await context.close();
  }

  {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(`${origin}tests/picture-enhancement.html?mode=pe`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.peFixture);
    await page.evaluate(() => {
      const f = window.peFixture;
      let frameNo = 1;
      let media = 1 / 60;
      f.pumpFrame(media, frameNo);
      for (let i = 0; i < 40; i += 1) {
        f.advanceTime(16.67); media += 1 / 60; frameNo += 1; f.pumpFrame(media, frameNo);
      }
      // Warm-up + firstProbeFrame + 86 probe frames (~1433ms).
      for (let i = 0; i < 88; i += 1) {
        f.advanceTime(16.67); media += 1 / 60; frameNo += 1; f.pumpFrame(media, frameNo);
      }
      window.__pe60 = { frameNo, media };
    });
    assert.equal((await page.evaluate(() => window.peFixture.canvasInfo())).mode, "enhanced");
    await page.evaluate(() => {
      const f = window.peFixture;
      f.advanceTime(95);
      window.__pe60.media += 0.095;
      f.setCurrentTime(window.__pe60.media);
    });
    await page.waitForTimeout(80);
    const afterHitch = await page.evaluate(() => window.peFixture.canvasInfo());
    assert.equal(afterHitch.mode, "enhanced", `Single 95ms rVFC gap at 60fps must not bypass: ${JSON.stringify(afterHitch)}`);
    assert.equal(afterHitch.sessionBypass, false);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 3. SuperResolutionCanvas redraws non-black pixels on paused seek under preserveDrawingBuffer: false.
  {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(`${origin}tests/picture-enhancement.html?mode=sr&sr=fsr`, { waitUntil: "networkidle" });
    await page.evaluate(() => window.srFixture.ready());
    await page.waitForFunction(() => Number(document.querySelector(".hg-super-resolution-canvas")?.dataset.frames || 0) > 0);
    await page.evaluate(() => window.srFixture.pauseAndSeek(5));
    await page.waitForFunction(() => {
      const canvas = document.querySelector(".hg-super-resolution-canvas");
      return canvas && canvas.dataset.active === "on" && getComputedStyle(canvas).display === "block" && Number(canvas.dataset.frames || 0) >= 2;
    });
    await page.waitForTimeout(100);
    const stats = await assertCanvasNonBlack(page, ".hg-super-resolution-canvas", "SuperResolutionCanvas paused seek redraw");
    assert.deepEqual(errors, []);
    console.log("PASS picture-enhancement:", { stats });
    await context.close();
  }
} finally {
  await browser?.close();
  await vite?.close();
}
