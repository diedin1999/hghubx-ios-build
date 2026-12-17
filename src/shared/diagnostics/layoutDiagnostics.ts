import { logLine, platform } from "../api/api";
import { resolveIosDuoLayout } from "../lib/iosDuo";
import { playbackLogEnabled, subscribePlaybackLog, tracePlayback } from "./playbackDiagnostics";

/* 只测量 iOS 视口几何；仅在开启播放诊断日志时采样，单次插入三探针并在同一布局周期内批量读取，不产生交错回流。 */
export function installLayoutDiagnostics() {
  if (platform !== "ios") return;
  const n = (value: number) => Math.round(value * 100) / 100;
  const rect = (selector: string) => {
    const r = document.querySelector(selector)?.getBoundingClientRect();
    return r ? { x: n(r.x), y: n(r.y), width: n(r.width), height: n(r.height) } : null;
  };
  let last = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sample = (reason: string) => {
    if (!playbackLogEnabled() || !document.body || document.visibilityState !== "visible") return;
    const fixedProbe = document.createElement("div");
    fixedProbe.style.cssText = "position:fixed;top:0;bottom:0;left:0;width:0;box-sizing:border-box;visibility:hidden;pointer-events:none;contain:strict;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
    const vhProbe = document.createElement("div");
    vhProbe.style.cssText = "position:fixed;top:0;left:0;width:0;height:100vh;visibility:hidden;pointer-events:none;contain:strict";
    const dvhProbe = document.createElement("div");
    dvhProbe.style.cssText = "position:fixed;top:0;left:0;width:0;height:100dvh;visibility:hidden;pointer-events:none;contain:strict";
    const fragment = document.createDocumentFragment();
    fragment.append(fixedProbe, vhProbe, dvhProbe);
    document.body.appendChild(fragment);
    try {
      const css = getComputedStyle(fixedProbe);
      const safeArea = { top: n(parseFloat(css.paddingTop)), right: n(parseFloat(css.paddingRight)), bottom: n(parseFloat(css.paddingBottom)), left: n(parseFloat(css.paddingLeft)) };
      const fixed = n(fixedProbe.getBoundingClientRect().height);
      const vh = n(vhProbe.getBoundingClientRect().height);
      const dvh = n(dvhProbe.getBoundingClientRect().height);
      const htmlRect = rect("html");
      const bodyRect = rect("body");
      const rootRect = rect("#root");
      const shellRect = rect(".plat-ios");
      const vv = window.visualViewport;
      const { pose, splitMode, hingeGap } = resolveIosDuoLayout(true);
      const data = {
        duo: { pose, split_mode: splitMode, hinge_gap: hingeGap },
        screen: { width: screen.width, height: screen.height, available_width: screen.availWidth, available_height: screen.availHeight, angle: screen.orientation?.angle ?? 0 },
        window: { width: innerWidth, height: innerHeight, outer_width: outerWidth, outer_height: outerHeight, dpr: devicePixelRatio, scroll_x: n(scrollX), scroll_y: n(scrollY) },
        visual_viewport: vv ? { width: n(vv.width), height: n(vv.height), offset_top: n(vv.offsetTop), offset_left: n(vv.offsetLeft), page_top: n(vv.pageTop), page_left: n(vv.pageLeft), scale: n(vv.scale) } : null,
        rects: { html: htmlRect, body: bodyRect, root: rootRect, shell: shellRect },
        safe_area: safeArea, probes: { fixed, vh, dvh },
      };
      const serialized = JSON.stringify(data);
      if (serialized === last) return;
      last = serialized;
      void logLine(`[layout] reason=${reason} ${serialized}`);
      tracePlayback("app.layout", { reason, ...data });
    } finally {
      fixedProbe.remove();
      vhProbe.remove();
      dvhProbe.remove();
    }
  };
  const schedule = (reason: string) => {
    if (!playbackLogEnabled()) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!playbackLogEnabled()) return;
      requestAnimationFrame(() => sample(reason));
    }, 80);
  };
  const scheduleIdleSample = (reason: string) => {
    if (!playbackLogEnabled()) return;
    const run = () => {
      if (!playbackLogEnabled()) return;
      requestAnimationFrame(() => sample(reason));
    };
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    };
    if (typeof win.requestIdleCallback === "function") {
      win.requestIdleCallback(run, { timeout: 600 });
    } else {
      window.setTimeout(run, 120);
    }
  };
  let startupObserved = false;
  const scheduleStartupSample = (reason: string) => {
    if (!playbackLogEnabled()) return;
    const root = document.documentElement;
    if (!root.hasAttribute("data-hg-launching")) {
      scheduleIdleSample(reason);
      return;
    }
    if (startupObserved) return;
    startupObserved = true;
    let settled = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let launchObserver: MutationObserver | null = null;
    const finishStartup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      launchObserver?.disconnect();
      scheduleIdleSample(reason);
    };
    if (typeof MutationObserver !== "undefined") {
      launchObserver = new MutationObserver(() => {
        if (!root.hasAttribute("data-hg-launching")) finishStartup();
      });
      launchObserver.observe(root, { attributes: true, attributeFilter: ["data-hg-launching"] });
    }
    fallbackTimer = setTimeout(finishStartup, 2400);
  };
  // Defer initial startup measurement until LaunchAnimation clears data-hg-launching and
  // playback diagnostics are actually enabled so normal runs never pay DOM probe reflows.
  if (playbackLogEnabled()) {
    scheduleStartupSample("startup");
  }
  subscribePlaybackLog(() => {
    if (playbackLogEnabled()) {
      scheduleStartupSample("log-enabled");
    } else {
      clearTimeout(timer);
      timer = undefined;
    }
  });
  window.addEventListener("resize", () => schedule("resize"));
  window.visualViewport?.addEventListener("resize", () => schedule("visualViewport.resize"));
  window.addEventListener("orientationchange", () => schedule("orientationchange"));
  window.addEventListener("hg:ios-duo-metrics", () => schedule("duo.metrics"));
  window.addEventListener("pageshow", () => schedule("pageshow"));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") schedule("visible");
  });
}
