import assert from "node:assert/strict";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let vite;
let browser;

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    return route.abort();
  });

  await page.addInitScript(() => {
    const debugLogs = [];
    const playbackWrites = [];
    let statusCalls = 0;
    window.__DIAG_CAPTURE__ = { debugLogs, playbackWrites, getStatusCalls: () => statusCalls };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => 1,
      unregisterCallback: () => {},
      async invoke(command, args = {}) {
        if (command === "debug_log") {
          debugLogs.push(String(args.msg || ""));
          return null;
        }
        if (command === "playback_log_status") {
          statusCalls += 1;
          return { enabled: true, path: "/fixture/playback.log", error: null, limitMb: 4, unlimited: false, usedBytes: 0, limitBytes: 4194304 };
        }
        if (command === "playback_log_write") {
          if (Array.isArray(args.entries)) playbackWrites.push(...args.entries);
          return null;
        }
        return null;
      },
    };
  });

  await page.goto(`${origin}tests/error-boundary.html`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="healthy-child"]');

  // 1. Boot diagnostics & global error/rejection listeners (idempotent + secret redaction)
  await page.evaluate(async () => {
    const probe = window.errorBoundaryProbe;
    probe.installGlobalErrorListeners();
    probe.installGlobalErrorListeners();
    probe.scheduleBootDiagnostics({ layout: false });
    probe.scheduleBootDiagnostics({ layout: false });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 30));

    window.dispatchEvent(new ErrorEvent("error", {
      message: "Uncaught https://user:pass@fixture.invalid/play?token=xyz Bearer tok123",
      filename: "https://user:pass@fixture.invalid/assets/chunk.js?token=abc",
      lineno: 42,
      colno: 7,
    }));

    const emitRejection = (reason) =>
      window.dispatchEvent(new PromiseRejectionEvent("unhandledrejection", { promise: Promise.resolve(), reason }));

    emitRejection(new Error("Reject https://user:pass@fixture.invalid/api?token=xyz auth_key=abc"));
    emitRejection(Object.create(null));
    emitRejection({ toString() { throw new Error("boom-tostring"); } });
    const badErr = new Error("hidden");
    Object.defineProperty(badErr, "message", { get() { throw new Error("boom-getter"); } });
    emitRejection(badErr);
    emitRejection(
      'Authorization: Bearer 中文token cookie="sessionid123" auth_key="a\\"b" {"token":"secret123","api_key": "key456"}',
    );

    await probe.flushPlaybackLog();
  });

  const diag = await page.evaluate(() => {
    const s = window.errorBoundaryProbe.sanitizeDiagnosticText;
    return {
      debugLogs: window.__DIAG_CAPTURE__.debugLogs,
      playbackWrites: window.__DIAG_CAPTURE__.playbackWrites,
      statusCalls: window.__DIAG_CAPTURE__.getStatusCalls(),
      direct: {
        nullProto: s(Object.create(null)),
        throwingToString: s({ toString() { throw new Error("boom"); } }),
        authBasic: s("Authorization: Basic dXNlcjpwYXNz next=ok"),
        authDigest: s('Authorization: Digest username="alice", response="secret_hash" next=ok'),
        cookieHeader: s("Set-Cookie: sid=secret_cookie; Path=/; HttpOnly"),
        jsonEscaped: s('{\\"token\\": \\"secret_val\\", \\"next\\": \\"ok\\"}'),
        emptyBearerBoundary: s('{"note": "Bearer ", "password": "my_secret_password"}'),
        emptyTokenBoundary: s('{"note": "token=", "password": "my_secret_password"}'),
        newlineBoundary: s("token:\nnext=ok"),
        ipv6Url: s("https://user:p@ss@[::1%25eth0]:7897/p?sig=secret#frag next=ok"),
        bearerQuoted: s('Bearer "quoted_jwt" next=ok'),
        nonOverredact: s('{"password": "{foo", "other": "bar"}'),
      },
    };
  });

  assert.equal(diag.statusCalls, 1, `scheduleBootDiagnostics should init playback log once, got ${diag.statusCalls}`);
  assert.equal(diag.debugLogs.filter((l) => l.startsWith("[env] ")).length, 1);
  assert.equal(diag.debugLogs.filter((l) => l.startsWith("[error] ")).length, 1);
  assert.equal(diag.debugLogs.filter((l) => l.startsWith("[reject] ")).length, 5);
  assert.equal(diag.playbackWrites.filter((e) => e.event === "app.env").length, 1);
  assert.equal(diag.playbackWrites.filter((e) => e.event === "app.error").length, 1);
  assert.equal(diag.playbackWrites.filter((e) => e.event === "app.reject").length, 5);

  assert.equal(diag.direct.nullProto, "[object Object]");
  assert.equal(diag.direct.throwingToString, "[object Object]");
  assert.equal(diag.direct.authBasic, "Authorization:[redacted] next=ok");
  assert.equal(diag.direct.authDigest, "Authorization:[redacted] next=ok");
  assert.equal(diag.direct.cookieHeader, "Set-Cookie:[redacted]");
  assert.equal(diag.direct.jsonEscaped, '{\\"token\\":[redacted], \\"next\\": \\"ok\\"}');
  assert.equal(diag.direct.emptyBearerBoundary, '{"note": "Bearer ", "password":[redacted]}');
  assert.equal(diag.direct.emptyTokenBoundary, '{"note": "token=", "password":[redacted]}');
  assert.equal(diag.direct.newlineBoundary, "token: next=ok");
  assert.equal(diag.direct.ipv6Url, "[url] next=ok");
  assert.equal(diag.direct.bearerQuoted, "Bearer [redacted] next=ok");
  assert.equal(diag.direct.nonOverredact, '{"password":[redacted], "other": "bar"}');

  const errLog = diag.debugLogs.find((l) => l.startsWith("[error] "));
  assert.ok(errLog.includes("chunk.js:42:7"), `expected sanitized basename location in: ${errLog}`);
  for (const text of [...diag.debugLogs, JSON.stringify(diag.playbackWrites)]) {
    for (const secret of ["user:pass", "token=xyz", "token=abc", "tok123", "auth_key=abc", "fixture.invalid", "中文token", "sessionid123", 'a\\"b', "secret123", "key456"]) {
      assert.ok(!text.includes(secret), `secret "${secret}" leaked in: ${text}`);
    }
  }

  // 2. Standard ErrorBoundary: catches render crash, redacts logs, hides raw error from DOM, recovers via Retry / Home / resetKeys
  await page.click('[data-testid="trigger-crash"]');
  await page.waitForSelector('[role="alert"]');
  const stdAlertText = await page.textContent('[role="alert"]');
  assert.ok(stdAlertText.includes("页面出现异常"), `unexpected fallback title: ${stdAlertText}`);
  assert.ok(!stdAlertText.includes("secret123") && !stdAlertText.includes("jwt-secret") && !stdAlertText.includes("fixture.invalid"), "DOM must not expose raw error or URLs");

  await page.evaluate(() => window.errorBoundaryProbe.flushPlaybackLog());
  const boundaryCapture = await page.evaluate(() => ({
    debugLogs: window.__DIAG_CAPTURE__.debugLogs.filter((l) => l.startsWith("[error-boundary]")),
    events: window.__DIAG_CAPTURE__.playbackWrites.filter((e) => e.event === "app.error-boundary"),
  }));
  assert.equal(boundaryCapture.debugLogs.length, 1);
  assert.equal(boundaryCapture.events.length, 1);
  for (const s of [...boundaryCapture.debugLogs, JSON.stringify(boundaryCapture.events)]) {
    assert.ok(!s.includes("secret123") && !s.includes("jwt-secret") && !s.includes("user:pass") && !s.includes("fixture.invalid"), `secret leaked in boundary log: ${s}`);
  }

  await page.click('[role="alert"] button:has-text("重试")');
  await page.waitForSelector('[data-testid="healthy-child"]');
  assert.equal(await page.getAttribute('[data-testid="counters"]', "data-reset"), "1");

  await page.click('[data-testid="trigger-crash"]');
  await page.waitForSelector('[role="alert"]');
  await page.click('[role="alert"] button:has-text("返回首页")');
  await page.waitForSelector('[data-testid="healthy-child"]');
  assert.equal(await page.getAttribute('[data-testid="counters"]', "data-home"), "1");

  await page.click('[data-testid="trigger-crash"]');
  await page.waitForSelector('[role="alert"]');
  await page.click('[data-testid="bump-reset"]');
  await page.waitForSelector('[data-testid="healthy-child"]');

  // 3. TvErrorBoundary: focus trap on modal fallback, D-pad navigation, Enter recovery & Escape Back recovery
  await page.click('[data-testid="mode-tv"]');
  await page.waitForSelector('[data-testid="healthy-child"]');
  await page.click('[data-testid="trigger-crash"]');
  await page.waitForSelector('[data-tv-modal="error-tv-detail"]');

  await page.waitForFunction(() => document.activeElement?.getAttribute("data-tv-focus") === "error-retry");
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-tv-focus") === "error-retry");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-tv-focus") === "error-back");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-tv-focus") === "error-home");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-tv-focus") === "error-retry");
  await page.keyboard.press("Enter");
  await page.waitForSelector('[data-testid="healthy-child"]');

  await page.click('[data-testid="trigger-crash"]');
  await page.waitForSelector('[data-tv-modal="error-tv-detail"]');
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-tv-focus") === "error-retry");
  await page.keyboard.press("Escape");
  await page.waitForSelector('[data-testid="healthy-child"]');
  assert.equal(await page.getAttribute('[data-testid="counters"]', "data-back"), "1");

  assert.equal(pageErrors.length, 0, `unexpected uncaught pageerrors: ${pageErrors.join("; ")}`);
  console.log("PASS error-boundary");
} finally {
  if (browser) await browser.close();
  if (vite) await vite.close();
}
