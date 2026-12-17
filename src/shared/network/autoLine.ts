/* Automatic line selection uses the real content API and keeps the current line
 * when every candidate is unavailable. */
import { api, hostOf, logLine, setNetObserver } from "../api/api";
import { tracePlayback } from "../diagnostics/playbackDiagnostics";
import { extractSourceChangedSnapshot } from "../lib/sourceEvents";
import { readStorage, STORAGE_KEYS } from "../storage/storage";

const HEALTH_STEPS = [60_000, 120_000, 300_000];
const DOWN_RETRY_STEPS = [10_000, 20_000, 40_000, 80_000, 160_000, 300_000];
const RECHECK_MS = 4_000;
const OFFLINE_RETRY_MS = 30_000;
const PICK_COOLDOWN_MS = 15_000;
const VISIBLE_CHECK_DEBOUNCE_MS = 300;
const VISIBLE_CHECK_COOLDOWN_MS = 5_000;
let enabledOverride: boolean | null = null;

export const autoLineEnabled = (): boolean => {
  return enabledOverride ?? readStorage(STORAGE_KEYS.autoLine) !== "off";
};

let started = false;
let attached = false;
let linesSupported = true;
let picking = false;
let checking = false;
let pendingOnlinePick = false;
let pendingPick: Promise<boolean> | null = null;
let timer = 0;
let visibleCheckTimer = 0;
let step = 0;
let downStreak = 0;
let allDownStreak = 0;
let failStreak = 0;
let lastPickAt: number | null = null;
let lastVisibleCheckAt = 0;
let cancellation: Promise<void> = Promise.resolve();

export function waitForPendingLinePick(): Promise<void> {
  return pendingPick ? pendingPick.then(() => undefined, () => undefined) : Promise.resolve();
}

function clearVisibleCheckTimer() {
  window.clearTimeout(visibleCheckTimer);
  visibleCheckTimer = 0;
}

function stopTimer() {
  window.clearTimeout(timer);
  timer = 0;
}

function isPageHidden(): boolean {
  return typeof document !== "undefined" && (document.hidden || document.visibilityState !== "visible");
}

function schedule(delay: number) {
  stopTimer();
  if (!linesSupported || !autoLineEnabled() || isPageHidden()) return;
  timer = window.setTimeout(() => {
    timer = 0;
    if (!linesSupported || !autoLineEnabled() || isPageHidden()) return;
    if (navigator.onLine === false) {
      schedule(OFFLINE_RETRY_MS);
    } else {
      void check("timer");
    }
  }, delay);
}

export function setAutoLineSupported(supported: boolean): void {
  if (linesSupported === supported) return;
  linesSupported = supported;
  if (!supported) {
    stopTimer();
    clearVisibleCheckTimer();
    pendingOnlinePick = false;
    failStreak = 0;
    downStreak = 0;
    allDownStreak = 0;
    step = 0;
    return;
  }
  if (started && autoLineEnabled()) {
    if (!attached) attach();
    failStreak = 0;
    downStreak = 0;
    allDownStreak = 0;
    step = 0;
    lastPickAt = null;
    void pickLine("source-changed", true);
  }
}

export const setAutoLine = (on: boolean): Promise<void> => {
  enabledOverride = on;
  try { localStorage.setItem(STORAGE_KEYS.autoLine, on ? "on" : "off"); } catch { /* storage can be unavailable */ }
  if (!on) {
    stopTimer();
    clearVisibleCheckTimer();
    pendingOnlinePick = false;
    const pending = cancellation.then(() => api.lineCancel());
    cancellation = pending.catch((error) => {
      logLine(`[line] cancel failed: ${(error as Error).message}`);
    });
    window.dispatchEvent(new Event("hg:auto-line-changed"));
    return pending;
  }
  if (started && !attached) attach();
  allDownStreak = 0;
  if (started && linesSupported) void pickLine("manual", true);
  window.dispatchEvent(new Event("hg:auto-line-changed"));
  return Promise.resolve();
};

export async function pickLine(reason: string, force = false): Promise<boolean> {
  if (!linesSupported || !autoLineEnabled() || picking || (!force && document.visibilityState !== "visible")) return false;
  if (!force && lastPickAt !== null && Date.now() - lastPickAt < PICK_COOLDOWN_MS) return false;
  picking = true;
  const run = (async (): Promise<boolean> => {
    let down = false;
    let nextDownDelay = DOWN_RETRY_STEPS[0];
    try {
      await cancellation;
      if (!linesSupported || !autoLineEnabled()) return false;
      const result = await api.lineAuto();
      if (result.cancelled || !linesSupported || !autoLineEnabled()) return false;
      lastPickAt = Date.now();
      downStreak = 0;
      failStreak = 0;
      step = 0;
      const candidates = result.pick.candidates
        .map((candidate) => `${candidate.tier}:${candidate.ok ? "ok" : candidate.reachable ? "reachable" : "down"}/${candidate.ms}ms`)
        .join(",");
      if (result.pick.reason === "no-source") {
        allDownStreak = 0;
        return false;
      }
      if (result.pick.reason === "all-down") {
        down = true;
        nextDownDelay = DOWN_RETRY_STEPS[Math.min(allDownStreak, DOWN_RETRY_STEPS.length - 1)];
        allDownStreak = Math.min(allDownStreak + 1, DOWN_RETRY_STEPS.length - 1);
        logLine(`[line] auto(${reason}) all-down, keep ${hostOf(result.base)} | ${candidates}`);
        tracePlayback("line.allDown", { reason, line: hostOf(result.base), candidates });
        window.dispatchEvent(new Event("hg:line-down"));
        return false;
      }
      allDownStreak = 0;
      logLine(`[line] auto(${reason}) ${hostOf(result.base)} tier=${result.pick.tier} ms=${result.pick.ms} switched=${result.switched} | ${candidates}`);
      tracePlayback("line.pick", { reason, line: hostOf(result.base), tier: result.pick.tier, ms: result.pick.ms, switched: result.switched, candidates });
      if (result.switched) {
        window.dispatchEvent(new CustomEvent("hg:line", {
          detail: { region: result.pick.tier === "main" ? "intl" : "cn", host: hostOf(result.base), ms: result.pick.ms },
        }));
        window.dispatchEvent(new Event("hg:line-changed"));
      }
      return result.switched;
    } catch (error) {
      logLine(`[line] auto(${reason}) failed: ${(error as Error).message}`);
      tracePlayback("line.fail", { where: "auto", reason, err: (error as Error).message });
      return false;
    } finally {
      picking = false;
      if (started) schedule(down ? nextDownDelay : HEALTH_STEPS[0]);
    }
  })();
  pendingPick = run;
  try { return await run; } finally { if (pendingPick === run) pendingPick = null; }
}

async function tryMain(reason: string): Promise<void> {
  if (!linesSupported || !autoLineEnabled() || picking) return;
  picking = true;
  try {
    await cancellation;
    if (!linesSupported || !autoLineEnabled()) return;
    const result = await api.lineTryMain();
    if (result.cancelled || !linesSupported || !autoLineEnabled()) return;
    logLine(`[line] main(${reason}) ok=${result.probe.ok} ms=${result.probe.ms} switched=${result.switched}`);
    if (result.switched) {
      window.dispatchEvent(new CustomEvent("hg:line", {
        detail: { region: "intl", host: hostOf(result.base), ms: result.probe.ms },
      }));
      window.dispatchEvent(new Event("hg:line-changed"));
    }
  } catch (error) {
    logLine(`[line] main(${reason}) failed: ${(error as Error).message}`);
  } finally {
    picking = false;
  }
}

async function check(reason: string): Promise<void> {
  if (!linesSupported || !autoLineEnabled() || checking) return;
  if (picking) {
    schedule(HEALTH_STEPS[step]);
    return;
  }
  checking = true;
  try {
    const health = await api.lineHealth();
    if (!health) {
      schedule(HEALTH_STEPS[step]);
      return;
    }
    if (!health.base) {
      return;
    }
    if (health.ok) {
      downStreak = 0;
      allDownStreak = 0;
      step = Math.min(step + 1, HEALTH_STEPS.length - 1);
      const ls = await api.lineState().catch(() => null);
      if (ls?.default && health.base && hostOf(health.base) !== hostOf(ls.default)) await tryMain(reason);
      schedule(HEALTH_STEPS[step]);
      return;
    }
    downStreak += 1;
    logLine(`[line] health(${reason}) down=${downStreak} base=${hostOf(health.base)} ms=${health.ms}`);
    tracePlayback("line.health", { reason, line: hostOf(health.base), down: downStreak, ms: health.ms, status: health.status });
    if (downStreak < 2) {
      schedule(RECHECK_MS);
      return;
    }
    downStreak = 0;
    step = 0;
    await pickLine(reason, true);
  } catch (error) {
    logLine(`[line] health(${reason}) failed: ${(error as Error).message}`);
    schedule(HEALTH_STEPS[step]);
  } finally {
    checking = false;
  }
}

function attach() {
  if (attached) return;
  attached = true;
  setNetObserver((result) => {
    if (!linesSupported || !autoLineEnabled()) return;
    if (!result.cmd.startsWith("api_")) return;
    if (result.ok) { failStreak = 0; return; }
    if (!result.networkish || ++failStreak < 2) return;
    failStreak = 0;
    void check("api-fail");
  });
  window.addEventListener("online", () => {
    if (!linesSupported || !autoLineEnabled()) return;
    failStreak = 0;
    downStreak = 0;
    allDownStreak = 0;
    step = 0;
    lastPickAt = null;
    if (!isPageHidden()) {
      pendingOnlinePick = false;
      void pickLine("online", true);
    } else {
      pendingOnlinePick = true;
    }
  });
  window.addEventListener("offline", () => {
    if (!linesSupported || isPageHidden()) {
      stopTimer();
      return;
    }
    schedule(OFFLINE_RETRY_MS);
  });
  window.addEventListener("hg:proxy-changed", () => {
    if (!linesSupported) return;
    // Backend invalidates outstanding selections on save. Keep the selected
    // line and let a fresh health check evaluate the new route after settling.
    failStreak = 0;
    downStreak = 0;
    allDownStreak = 0;
    step = 0;
    lastPickAt = null;
    schedule(RECHECK_MS);
  });
  window.addEventListener("hg:source-changed", (event: Event) => {
    const snapshot = extractSourceChangedSnapshot(event);
    if (snapshot) {
      const active =
        snapshot.sources.find((s) => s.active) ??
        (snapshot.activeSourceId
          ? snapshot.sources.find((s) => s.id === snapshot.activeSourceId) ?? null
          : null);
      const nextSupported = Boolean(active?.capabilities.lines);
      linesSupported = nextSupported;
      if (!nextSupported) {
        stopTimer();
        clearVisibleCheckTimer();
        pendingOnlinePick = false;
        failStreak = 0;
        downStreak = 0;
        allDownStreak = 0;
        step = 0;
        return;
      }
    }
    if (!linesSupported || !autoLineEnabled()) return;
    failStreak = 0;
    downStreak = 0;
    allDownStreak = 0;
    step = 0;
    lastPickAt = null;
    void pickLine("source-changed", true);
  });
  document.addEventListener("visibilitychange", () => {
    clearVisibleCheckTimer();
    if (!linesSupported || isPageHidden()) {
      stopTimer();
      return;
    }
    if (pendingOnlinePick) {
      pendingOnlinePick = false;
      downStreak = 0;
      allDownStreak = 0;
      failStreak = 0;
      step = 0;
      void pickLine("online-resume", true);
      return;
    }
    if (navigator.onLine === false) {
      schedule(OFFLINE_RETRY_MS);
      return;
    }
    visibleCheckTimer = window.setTimeout(() => {
      visibleCheckTimer = 0;
      if (!linesSupported || !autoLineEnabled() || isPageHidden()) return;
      const now = Date.now();
      if (now - lastVisibleCheckAt < VISIBLE_CHECK_COOLDOWN_MS) {
        if (!timer) schedule(HEALTH_STEPS[step]);
        return;
      }
      lastVisibleCheckAt = now;
      downStreak = 0;
      step = 0;
      void check("visible");
    }, VISIBLE_CHECK_DEBOUNCE_MS);
  });
  schedule(HEALTH_STEPS[0]);
}

export function initAutoLine(): void {
  if (started) return;
  started = true;
  if (!autoLineEnabled()) return;
  attach();
  void pickLine("boot");
}
