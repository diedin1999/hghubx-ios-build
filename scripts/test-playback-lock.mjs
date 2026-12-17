import assert from "node:assert/strict";
import { access, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../test-results/playback-lock/", import.meta.url);
await mkdir(output, { recursive: true });
const report = {
  environment: "PlaybackLock regression harness in Chromium",
  checks: [],
  errors: [],
};
let vite, browser;

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/local/bin/chromium"]) {
      if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.on("pageerror", error => report.errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(origin).origin) return route.continue();
    return route.abort();
  });
  const cdp = await context.newCDPSession(page);

  await page.goto(new URL("/tests/playback-lock.html", origin).href, { waitUntil: "networkidle" });
  await page.locator("[data-playback-lock-shield]").waitFor();

  const snapshot = () => page.evaluate(() => window.playbackLockProbe?.snapshot());
  const setState = patch => page.evaluate(p => window.playbackLockProbe?.setState(p), patch);
  const resetCounts = () => page.evaluate(() => window.playbackLockProbe?.resetCounts());
  const unlock = page.locator("[data-playback-unlock]");
  const shield = page.locator("[data-playback-lock-shield]");

  const unlockStyle = () => unlock.evaluate(el => {
    const s = getComputedStyle(el);
    return {
      opacity: s.opacity,
      pointerEvents: s.pointerEvents,
      display: s.display,
      visibility: s.visibility,
      tabIndex: el.tabIndex,
      ariaHidden: el.getAttribute("aria-hidden"),
      nudged: el.classList.contains("is-nudged"),
    };
  });

  // Check (a): nudge clears after timeout despite continuous parent re-renders with fresh inline onBlocked
  await setState({ locked: true, active: true, hideUnlockUntilTapped: false, rerenderLoop: true });
  await resetCounts();
  const shieldBox = await shield.boundingBox();
  assert.ok(shieldBox, "shield bounding box required");
  const tickBefore = (await snapshot()).tick;
  await page.mouse.click(shieldBox.x + 40, shieldBox.y + 40);
  assert.equal((await snapshot()).blocked, 1, "desktop shield click increments blocked");
  assert.equal((await unlockStyle()).nudged, true, "desktop shield click sets .is-nudged");
  await page.waitForTimeout(1500);
  const snapA1 = await snapshot();
  assert.ok(snapA1.tick - tickBefore >= 5, `expected continuous parent re-renders (got ${snapA1.tick - tickBefore})`);
  assert.equal((await unlockStyle()).nudged, false, "desktop .is-nudged must clear after 1200ms despite parent re-renders");
  report.checks.push("desktop nudge clears under continuous parent re-renders");

  await setState({ locked: true, active: true, hideUnlockUntilTapped: true, rerenderLoop: true });
  await resetCounts();
  assert.equal(await unlock.count(), 0, "mobile clean mode keeps unlock unmounted when hidden");
  await page.mouse.click(shieldBox.x + 40, shieldBox.y + 40);
  await unlock.waitFor();
  assert.equal((await unlockStyle()).nudged, true, "mobile tap reveals nudged unlock button");
  await page.waitForTimeout(2500);
  assert.equal(await unlock.count(), 0, "mobile unlock button must hide after 2200ms despite parent re-renders");
  report.checks.push("mobile nudge clears under continuous parent re-renders");

  // Check (b): desktop idle hide keeps button mounted, blind tap does not unlock, Tab reveals without trap, mobile Tab/pulse works
  await setState({ locked: true, active: true, hideUnlockUntilTapped: false, rerenderLoop: false });
  await resetCounts();
  await page.mouse.move(10, 10);
  await page.waitForTimeout(2600);
  assert.equal(await unlock.count(), 1, "desktop unlock button must stay mounted after 2.2s idle hide");
  const idleHidden = await unlockStyle();
  assert.equal(idleHidden.opacity, "0", "desktop idle-hidden unlock must have opacity 0");
  assert.equal(idleHidden.pointerEvents, "none", "desktop idle-hidden unlock must have pointer-events none");
  assert.notEqual(idleHidden.display, "none", "must not use display: none");
  assert.notEqual(idleHidden.visibility, "hidden", "must not use visibility: hidden");
  assert.ok(idleHidden.tabIndex >= 0, "must stay in tab order (tabIndex >= 0)");
  assert.notEqual(idleHidden.ariaHidden, "true", "must not set aria-hidden=true");

  const hiddenBox = await unlock.boundingBox();
  assert.ok(hiddenBox && hiddenBox.width > 0 && hiddenBox.height > 0, "hidden unlock button keeps layout box");
  const cx = hiddenBox.x + hiddenBox.width / 2;
  const cy = hiddenBox.y + hiddenBox.height / 2;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: cx, y: cy, id: 1 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(100);
  const afterBlindTap = await snapshot();
  assert.equal(afterBlindTap.locked, true, "blind tap over hidden unlock coordinates must NOT unlock");
  assert.equal(afterBlindTap.blocked, 1, "blind tap over hidden unlock coordinates must trigger onBlocked pulse");

  // Synthetic blur during blind tap must NOT shorten the 2200ms reveal timeout to 1200ms
  await page.waitForTimeout(1500);
  assert.ok(parseFloat((await unlockStyle()).opacity) > 0.9, "blind tap reveal must keep full 2200ms lifetime past 1500ms");
  await page.waitForTimeout(1100);
  assert.equal((await unlockStyle()).opacity, "0", "unlock hides again after blind tap timeout");

  await page.locator("[data-before]").focus();
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-playback-unlock]") === true),
    true,
    "Tab from [data-before] must focus [data-playback-unlock] (skipping inert inner controls)",
  );
  await page.waitForFunction(() => {
    const el = document.querySelector("[data-playback-unlock]");
    if (!el) return false;
    const s = getComputedStyle(el);
    return parseFloat(s.opacity) > 0.9 && s.pointerEvents !== "none";
  }, { timeout: 1000 });

  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-after]") === true),
    true,
    "second Tab must move to [data-after] (no focus trap)",
  );

  await page.keyboard.press("Shift+Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-playback-unlock]") === true),
    true,
    "Shift+Tab returns focus to [data-playback-unlock]",
  );
  await page.waitForTimeout(1500);
  assert.ok(parseFloat((await unlockStyle()).opacity) > 0.9, "focused unlock must remain visible past idle timeout");
  await page.keyboard.press("Enter");
  const afterEnter = await snapshot();
  assert.equal(afterEnter.unlocked, 1, "Enter on focused unlock triggers onUnlock");
  assert.equal(afterEnter.locked, false, "Enter unlocks screen");
  assert.equal(await shield.count(), 0, "unlocking unmounts lock shield");

  // Mobile clean mode keeps unmounted when !showUnlock, but keyboard shortcut / pulse mounts & focuses cleanly
  await setState({ locked: true, active: true, hideUnlockUntilTapped: true, rerenderLoop: false });
  await resetCounts();
  assert.equal(await unlock.count(), 0, "mobile clean mode keeps unlock unmounted before interaction");
  await page.locator("[data-before]").focus();
  await page.keyboard.press("l");
  await unlock.waitFor();
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-playback-unlock]") === true),
    true,
    "mobile mode Tab reaches nudged [data-playback-unlock]",
  );
  await page.keyboard.press("Enter");
  assert.equal((await snapshot()).locked, false, "mobile mode Enter unlocks cleanly");
  report.checks.push("keyboard Tab reveals without trapping focus, blind tap blocked, mobile parity intact");

  // Check (c): Hover/focus separation & active=false reset
  await setState({ locked: true, active: true, hideUnlockUntilTapped: false, rerenderLoop: false });
  await resetCounts();
  await page.mouse.move(shieldBox.x + 40, shieldBox.y + 40);
  await page.waitForFunction(() => {
    const el = document.querySelector("[data-playback-unlock]");
    return !!el && parseFloat(getComputedStyle(el).opacity) > 0.9;
  });
  const btnBox = await unlock.boundingBox();
  assert.ok(btnBox);
  const bx = btnBox.x + btnBox.width / 2;
  const by = btnBox.y + btnBox.height / 2;

  // Hover + Focus, then pointerLeave while still focused -> must stay visible
  await page.mouse.move(bx, by);
  await unlock.focus();
  await page.mouse.move(10, 10);
  await page.waitForTimeout(1500);
  assert.ok(parseFloat((await unlockStyle()).opacity) > 0.9, "pointerLeave while focused must not hide unlock");
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-playback-unlock]") === true),
    true,
    "button remains focused",
  );
  // Blur -> hides after 1200ms + 200ms transition
  await page.keyboard.press("Tab");
  await page.waitForTimeout(1650);
  assert.equal((await unlockStyle()).opacity, "0", "hides after blur when not hovered");

  // Wake via shield move, hover + focus, then blur while still hovered -> must stay visible
  await page.mouse.move(shieldBox.x + 40, shieldBox.y + 40);
  await page.waitForFunction(() => {
    const el = document.querySelector("[data-playback-unlock]");
    return !!el && parseFloat(getComputedStyle(el).opacity) > 0.9;
  });
  await page.mouse.move(bx, by);
  await unlock.focus();
  await page.keyboard.press("Tab");
  await page.waitForTimeout(1500);
  assert.ok(parseFloat((await unlockStyle()).opacity) > 0.9, "onBlur while hovered must not hide unlock");
  await page.mouse.move(10, 10);
  await page.waitForTimeout(1650);
  assert.equal((await unlockStyle()).opacity, "0", "hides after pointerLeave when not focused");
  report.checks.push("hover and focus hold states stay independent");

  // active=false reset: hover + focus + nudge, then active=false -> active=true
  await page.mouse.move(shieldBox.x + 40, shieldBox.y + 40);
  await page.waitForFunction(() => {
    const el = document.querySelector("[data-playback-unlock]");
    return !!el && parseFloat(getComputedStyle(el).opacity) > 0.9;
  });
  await page.mouse.move(bx, by);
  await unlock.focus();
  await page.mouse.click(shieldBox.x + 40, shieldBox.y + 40);
  assert.equal((await unlockStyle()).nudged, true, "nudged before deactivation");
  await setState({ active: false });
  await page.mouse.move(10, 10);
  await page.locator("[data-before]").focus();
  await page.waitForTimeout(50);
  await setState({ active: true });
  assert.equal((await unlockStyle()).nudged, false, "active=false must clear nudge state");
  await page.waitForTimeout(2600);
  assert.equal((await unlockStyle()).opacity, "0", "active=false must reset stale hover/focus refs so unlock auto-hides after reactivation");
  report.checks.push("active=false resets nudge, timers, and hover/focus refs");

  // Check (d): Challenge 1 — shield drag-out pointerup & <50ms Tab do not block keyboard Tab focus
  await page.mouse.move(shieldBox.x + 40, shieldBox.y + 40);
  await page.waitForTimeout(2600);
  assert.equal((await unlockStyle()).opacity, "0", "desktop unlock hidden before drag-out");
  await page.mouse.down();
  await page.mouse.move(5, 5);
  await page.mouse.up();
  await page.waitForTimeout(300);
  await page.locator("[data-before]").focus();
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-playback-unlock]") === true),
    true,
    "Tab after off-shield pointerup must focus [data-playback-unlock]",
  );

  // Also test <50ms Tab immediately after clicking hidden shield
  await page.mouse.move(shieldBox.x + 40, shieldBox.y + 40);
  await page.locator("[data-before]").focus();
  await page.waitForTimeout(2600);
  assert.equal((await unlockStyle()).opacity, "0", "desktop unlock hidden before immediate Tab");
  await page.mouse.click(shieldBox.x + 40, shieldBox.y + 40);
  await page.evaluate(() => document.querySelector("[data-before]")?.focus());
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-playback-unlock]") === true),
    true,
    "Tab within <50ms of shield click must focus [data-playback-unlock]",
  );
  report.checks.push("off-shield drag-out and <50ms Tab keep [data-playback-unlock] focusable");

  // Check (e): Challenge 2 — dynamic hideUnlockUntilTapped toggle during nudge=true lets nudgeTimer finish
  await setState({ locked: true, active: true, hideUnlockUntilTapped: false, rerenderLoop: false });
  await page.locator("[data-before]").focus();
  await page.mouse.click(shieldBox.x + 40, shieldBox.y + 40);
  assert.equal((await unlockStyle()).nudged, true, "desktop nudged before flipping to mobile");
  await setState({ hideUnlockUntilTapped: true });
  await page.waitForTimeout(1500);
  assert.equal(await unlock.count(), 0, "nudge timer must finish and unmount mobile unlock after dynamic flip");

  await page.mouse.click(shieldBox.x + 40, shieldBox.y + 40);
  await unlock.waitFor();
  assert.equal((await unlockStyle()).nudged, true, "mobile nudged before flipping to desktop");
  await setState({ hideUnlockUntilTapped: false });
  await page.waitForTimeout(2500);
  assert.equal((await unlockStyle()).nudged, false, "nudge timer must clear .is-nudged after flipping to desktop");
  assert.equal((await unlockStyle()).opacity, "0", "desktop unlock hides after reveal timeout");
  report.checks.push("dynamic hideUnlockUntilTapped flip does not strand nudge timer");

  // Check (f): Challenge 3 — non-inert host (Player-like) setting active=false blurs/inerts unlock & Space unlocks on reactivation
  await resetCounts();
  await page.mouse.move(shieldBox.x + 40, shieldBox.y + 40);
  await unlock.focus();
  await page.waitForFunction(() => {
    const el = document.querySelector("[data-playback-unlock]");
    return !!el && parseFloat(getComputedStyle(el).opacity) > 0.9;
  }, { timeout: 1000 });
  await setState({ active: false });
  await page.waitForFunction(() => {
    const el = document.querySelector("[data-playback-lock-shield]");
    return !!el && el.hasAttribute("inert") && el.getAttribute("aria-hidden") === "true";
  }, { timeout: 1000 });
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-playback-unlock]") === true),
    false,
    "active=false must blur [data-playback-unlock]",
  );
  await page.waitForFunction(() => {
    const el = document.querySelector("[data-playback-unlock]");
    return !!el && getComputedStyle(el).opacity === "0";
  }, { timeout: 1000 });
  const inactiveStyle = await unlockStyle();
  assert.equal(inactiveStyle.opacity, "0", "inactive unlock must hide even on non-inert host");
  assert.equal(inactiveStyle.pointerEvents, "none", "inactive unlock must disable pointer-events");
  await page.evaluate(() => document.querySelector("[data-playback-unlock]")?.click());
  await page.mouse.click(bx, by);
  assert.equal((await snapshot()).unlocked, 0, "clicking inactive unlock must not trigger onUnlock");
  assert.equal((await snapshot()).locked, true, "inactive unlock click keeps locked state");

  await setState({ active: true });
  await page.waitForFunction(() => {
    const el = document.querySelector("[data-playback-lock-shield]");
    return !!el && !el.hasAttribute("inert") && el.getAttribute("aria-hidden") !== "true";
  }, { timeout: 1000 });
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-playback-unlock]") === true),
    false,
    "reactivated unlock does not carry stale DOM focus",
  );
  await page.locator("[data-before]").focus();
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches("[data-playback-unlock]") === true),
    true,
    "Tab focuses reactivated [data-playback-unlock]",
  );
  await page.keyboard.press("Space");
  const afterSpace = await snapshot();
  assert.equal(afterSpace.unlocked, 1, "Space on focused unlock triggers onUnlock");
  assert.equal(afterSpace.locked, false, "Space unlocks screen");
  report.checks.push("inactive PlaybackLock is inert, blurs focus, and reactivates with Space unlock");

  assert.deepEqual(report.errors, []);
  report.passed = true;
  console.log(`PASS: playback-lock (${report.checks.length} checks)`);
} catch (error) {
  report.failure = String(error?.stack || error);
  process.exitCode = 1;
  console.error(report.failure);
} finally {
  await writeFile(fileURLToPath(new URL("report.json", output)), JSON.stringify(report, null, 2));
  await browser?.close();
  await vite?.close();
}
