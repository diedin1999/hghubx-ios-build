import { isLinuxWebKit, platform } from "../../shared/api/api";

/**
 * App-level loudness leveling for HTML video playback.
 *
 * Video sources can differ by 20 dB or more. The graph measures the source level
 * before processing, applies a slow RMS gain toward a fixed target, and uses a
 * limiter to keep peaks from clipping. The element's volume and mute state stay
 * authoritative: the gain target is compensated by the element volume, so
 * lowering the user volume still lowers the output.
 *
 * Safety boundary: MediaElementAudioSourceNode permanently routes a <video>'s
 * audio into Web Audio and outputs silence if the media element is CORS-opaque
 * (or on iOS native AVPlayer HLS). Only attach when the loaded source is a
 * readable blob:/data:/same-origin/CORS stream.
 */

type Chain = {
  ctx: AudioContext;
  video: HTMLVideoElement;
  source: MediaElementAudioSourceNode;
  agc: GainNode;
  limiter: DynamicsCompressorNode;
  inputAnalyser: AnalyserNode;
  outputAnalyser: AnalyserNode | null;
  dry: GainNode;
  wet: GainNode;
  inputBuffer: Float32Array<ArrayBuffer>;
  outputBuffer: Float32Array<ArrayBuffer> | null;
  timer: number;
  resetTimer: number;
  enabled: boolean;
  wetConnected: boolean;
  outputTapConnected: boolean;
  disposed: boolean;
  initialized: boolean;
  levelDb: number | null;
  lastGainDb: number;
  inputDb: number | null;
  outputDb: number | null;
  outputPeakDb: number | null;
  desiredDb: number;
  settleUntil: number;
  onPlay: () => void;
  onStop: () => void;
  onVolumeChange: () => void;
  onLoadStart: () => void;
};

export type BalanceVolumeMetrics = {
  state: "off" | "pending" | "on" | "unsupported";
  inputDb: number | null;
  outputDb: number | null;
  outputPeakDb: number | null;
  levelDb: number | null;
  desiredDb: number;
  gainDb: number;
  reductionDb: number;
};

const TARGET_RMS_DB = -19;
const GATE_DB = -55;
const MAX_BOOST_DB = 28;
const MAX_CUT_DB = -18;
const DEADBAND_DB = 0.5;
const LEVEL_RISE_ALPHA = 0.226;
const LEVEL_FALL_ALPHA = 0.116;
const AGC_INTERVAL_MS = 100;
const ATTACK_SECONDS = 0.4;
const RELEASE_SECONDS = 1.2;
const CROSSFADE_SECONDS = 0.2;
const LIMITER_CEIL_DB = -1.5;
const PEAK_MARGIN_DB = 1;
const VOLUME_SETTLE_MS = 180;

const chains = new WeakMap<HTMLVideoElement, Chain>();
const sourceNodes = new WeakMap<AudioContext, WeakMap<HTMLVideoElement, MediaElementAudioSourceNode>>();
const wanted = new WeakMap<HTMLVideoElement, boolean>();
const pending = new WeakMap<HTMLVideoElement, () => void>();
const pendingSource = new WeakMap<HTMLVideoElement, () => void>();
const attachedRefs: WeakRef<HTMLVideoElement>[] = [];
let sharedContext: AudioContext | null = null;
let suspendTimer = 0;
let outputMetricsRequested = false;

function shouldTapOutputAnalyser(): boolean {
  if (outputMetricsRequested) return true;
  if (typeof window === "undefined") return false;
  const w = window as unknown as { __balanceProbe?: unknown; __HG_BALANCE_METRICS__?: boolean };
  return Boolean(w.__balanceProbe || w.__HG_BALANCE_METRICS__);
}

function ensureOutputAnalyser(chain: Chain): AnalyserNode {
  if (!chain.outputAnalyser) {
    const outputAnalyser = chain.ctx.createAnalyser();
    outputAnalyser.fftSize = 2048;
    outputAnalyser.smoothingTimeConstant = 0;
    chain.outputAnalyser = outputAnalyser;
  }
  if (chain.wetConnected && !chain.outputTapConnected && !chain.disposed) {
    chain.limiter.connect(chain.outputAnalyser);
    chain.outputTapConnected = true;
  }
  return chain.outputAnalyser;
}

function audioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  return window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    ?? null;
}

/** True when the runtime supports MSE + Web Audio leveling (excludes iOS native AVPlayer and Linux WebKitGTK). */
export function isBalanceVolumeSupported(): boolean {
  return Boolean(audioContextCtor()) && platform !== "ios" && !isLinuxWebKit
    && typeof window !== "undefined" && Boolean(window.MediaSource || "ManagedMediaSource" in window);
}

function createContext(): AudioContext | null {
  const Ctor = audioContextCtor();
  if (!Ctor) return null;
  try { return new Ctor({ latencyHint: "playback" }); }
  catch {
    try { return new Ctor(); }
    catch { return null; }
  }
}

function getContext(): AudioContext | null {
  if (sharedContext?.state === "closed") sharedContext = null;
  if (!sharedContext) sharedContext = createContext();
  return sharedContext;
}

function setState(video: HTMLVideoElement, state: BalanceVolumeMetrics["state"]) {
  video.dataset.balanceVolume = state;
}

function canSampleElementAudio(video: HTMLVideoElement): "ready" | "empty" | "opaque" {
  const current = video.currentSrc || video.src;
  if (!current) return "empty";
  if (current.startsWith("blob:") || current.startsWith("data:")) return "ready";
  try {
    const url = new URL(current, location.href);
    return (url.origin !== "null" && url.origin === location.origin) || Boolean(video.crossOrigin) ? "ready" : "opaque";
  } catch {
    return "opaque";
  }
}

function isAudiblyPlaying(video: HTMLVideoElement): boolean {
  return video.isConnected && !video.paused && !video.ended && !video.muted && video.volume > 0;
}

function anyAttachedVideoPlaying(): boolean {
  for (let i = attachedRefs.length - 1; i >= 0; i -= 1) {
    const el = attachedRefs[i].deref();
    if (!el) {
      attachedRefs.splice(i, 1);
      continue;
    }
    if (isAudiblyPlaying(el)) return true;
  }
  return false;
}

function scheduleContextIdleCheck(ctx: AudioContext) {
  if (suspendTimer) window.clearTimeout(suspendTimer);
  suspendTimer = window.setTimeout(() => {
    suspendTimer = 0;
    if (ctx.state === "running" && !anyAttachedVideoPlaying()) {
      void ctx.suspend().catch(() => {});
    }
  }, 320);
}

function ramp(param: AudioParam, value: number, ctx: AudioContext) {
  const now = ctx.currentTime;
  param.cancelScheduledValues(now);
  param.setValueAtTime(param.value, now);
  param.linearRampToValueAtTime(value, now + CROSSFADE_SECONDS);
}

function stopTimer(chain: Chain) {
  if (chain.timer) {
    window.clearInterval(chain.timer);
    chain.timer = 0;
  }
}

function levelsFromBuffer(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>) {
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const sample = buffer[i];
    sum += sample * sample;
    const magnitude = Math.abs(sample);
    if (magnitude > peak) peak = magnitude;
  }
  return {
    rmsDb: 20 * Math.log10(Math.sqrt(sum / buffer.length) + 1e-7),
    peakDb: 20 * Math.log10(peak + 1e-7),
  };
}

function deferAnalysis(chain: Chain) {
  chain.settleUntil = performance.now() + VOLUME_SETTLE_MS;
}

function resetAnalysis(chain: Chain, resetGain = false) {
  chain.initialized = false;
  chain.levelDb = null;
  chain.lastGainDb = 0;
  chain.inputDb = null;
  chain.outputDb = null;
  chain.outputPeakDb = null;
  chain.desiredDb = 0;
  if (resetGain) {
    const now = chain.ctx.currentTime;
    chain.agc.gain.cancelScheduledValues(now);
    chain.agc.gain.setValueAtTime(1, now);
  }
}

function tick(chain: Chain) {
  if (!chain.enabled || chain.ctx.state !== "running" || chain.video.paused || chain.video.seeking || chain.video.readyState < 3) return;
  if (chain.video.muted || chain.video.volume <= 0) return;
  if (performance.now() < chain.settleUntil) return;

  const volumeDb = 20 * Math.log10(chain.video.volume);
  const input = levelsFromBuffer(chain.inputAnalyser, chain.inputBuffer);
  /* Remove the element-volume gain before comparing sources. The target then stays
     relative to the user's volume instead of boosting quiet playback back up. */
  const contentDb = input.rmsDb - volumeDb;
  const contentPeakDb = input.peakDb - volumeDb;
  if (contentDb < GATE_DB) {
    chain.inputDb = null;
    return;
  }

  if (chain.levelDb === null) chain.levelDb = contentDb;
  else {
    const alpha = contentDb > chain.levelDb ? LEVEL_RISE_ALPHA : LEVEL_FALL_ALPHA;
    chain.levelDb += alpha * (contentDb - chain.levelDb);
  }

  /* Keep boosted peaks below the limiter ceiling so quiet, high-crest sources
     do not turn into clipped distortion. */
  const peakCapDb = LIMITER_CEIL_DB - PEAK_MARGIN_DB - contentPeakDb;
  const desiredGainDb = Math.max(
    MAX_CUT_DB,
    Math.min(MAX_BOOST_DB, TARGET_RMS_DB - chain.levelDb, peakCapDb),
  );
  chain.desiredDb = desiredGainDb;
  const now = chain.ctx.currentTime;
  if (!chain.initialized) {
    chain.agc.gain.cancelScheduledValues(now);
    chain.agc.gain.setValueAtTime(10 ** (desiredGainDb / 20), now);
    chain.lastGainDb = desiredGainDb;
    chain.initialized = true;
  } else if (Math.abs(desiredGainDb - chain.lastGainDb) >= DEADBAND_DB) {
    const attack = desiredGainDb < chain.lastGainDb;
    chain.agc.gain.cancelScheduledValues(now);
    chain.agc.gain.setTargetAtTime(
      10 ** (desiredGainDb / 20),
      now,
      attack ? ATTACK_SECONDS : RELEASE_SECONDS,
    );
    chain.lastGainDb = desiredGainDb;
  }

  chain.inputDb = contentDb;
}

function startTimer(chain: Chain) {
  if (chain.timer || chain.disposed) return;
  chain.timer = window.setInterval(() => tick(chain), AGC_INTERVAL_MS);
}

function connectWetBranch(chain: Chain) {
  if (chain.wetConnected || chain.disposed) return;
  chain.wetConnected = true;
  chain.source.connect(chain.inputAnalyser);
  chain.source.connect(chain.agc);
  chain.wet.connect(chain.ctx.destination);
  if ((chain.outputAnalyser || shouldTapOutputAnalyser()) && !chain.outputTapConnected) {
    ensureOutputAnalyser(chain);
  }
}

function disconnectWetBranch(chain: Chain) {
  if (!chain.wetConnected) return;
  chain.wetConnected = false;
  try { chain.source.disconnect(chain.inputAnalyser); } catch { /* ignore */ }
  try { chain.source.disconnect(chain.agc); } catch { /* ignore */ }
  try { chain.wet.disconnect(chain.ctx.destination); } catch { /* ignore */ }
  if (chain.outputAnalyser && chain.outputTapConnected) {
    chain.outputTapConnected = false;
    try { chain.limiter.disconnect(chain.outputAnalyser); } catch { /* ignore */ }
  }
}

function enableChain(chain: Chain) {
  if (chain.disposed) return;
  chain.enabled = true;
  if (suspendTimer) {
    window.clearTimeout(suspendTimer);
    suspendTimer = 0;
  }
  if (chain.resetTimer) {
    window.clearTimeout(chain.resetTimer);
    chain.resetTimer = 0;
  }
  connectWetBranch(chain);
  resetAnalysis(chain);
  deferAnalysis(chain);
  ramp(chain.dry.gain, 0, chain.ctx);
  ramp(chain.wet.gain, 1, chain.ctx);
  setState(chain.video, "on");
  if (isAudiblyPlaying(chain.video)) {
    startTimer(chain);
    void chain.ctx.resume().catch(() => {});
  } else {
    stopTimer(chain);
    scheduleContextIdleCheck(chain.ctx);
  }
}

function disableChain(chain: Chain) {
  chain.enabled = false;
  ramp(chain.dry.gain, 1, chain.ctx);
  ramp(chain.wet.gain, 0, chain.ctx);
  setState(chain.video, "off");
  stopTimer(chain);
  if (chain.resetTimer) window.clearTimeout(chain.resetTimer);
  chain.resetTimer = window.setTimeout(() => {
    chain.resetTimer = 0;
    if (chain.disposed || chain.enabled) return;
    disconnectWetBranch(chain);
    resetAnalysis(chain, true);
    scheduleContextIdleCheck(chain.ctx);
  }, 240);
}

function clearPending(video: HTMLVideoElement) {
  const cleanup = pending.get(video);
  if (cleanup) {
    cleanup();
    pending.delete(video);
  }
  const sourceCleanup = pendingSource.get(video);
  if (sourceCleanup) {
    sourceCleanup();
    pendingSource.delete(video);
  }
}

function waitForReadableSource(video: HTMLVideoElement, ctx: AudioContext) {
  if (pendingSource.has(video)) return;
  const onSource = () => {
    cleanup();
    if (wanted.get(video)) attach(video, ctx);
  };
  const cleanup = () => {
    video.removeEventListener("loadedmetadata", onSource);
    video.removeEventListener("play", onSource);
    pendingSource.delete(video);
  };
  video.addEventListener("loadedmetadata", onSource, { once: true });
  video.addEventListener("play", onSource, { once: true });
  pendingSource.set(video, cleanup);
  scheduleContextIdleCheck(ctx);
}

function waitForGesture(video: HTMLVideoElement, ctx: AudioContext) {
  if (pending.has(video)) return;
  let done = false;
  const events = ["pointerdown", "click", "keydown", "touchend"] as const;
  const cleanup = () => {
    done = true;
    for (const event of events) document.removeEventListener(event, unlock, true);
    pending.delete(video);
  };
  const onUnlocked = () => {
    if (done || ctx.state !== "running") return;
    cleanup();
    if (wanted.get(video)) attach(video, ctx);
  };
  const unlock = () => {
    if (done || !wanted.get(video)) { cleanup(); return; }
    if (ctx.state === "running") { onUnlocked(); return; }
    void ctx.resume().then(onUnlocked).catch(() => { /* Keep listening for a valid gesture. */ });
  };
  for (const event of events) document.addEventListener(event, unlock, true);
  pending.set(video, cleanup);
}

function attach(video: HTMLVideoElement, ctx: AudioContext) {
  if (!wanted.get(video)) return;
  const existing = chains.get(video);
  if (existing) { clearPending(video); enableChain(existing); return; }

  const eligibility = canSampleElementAudio(video);
  if (eligibility === "empty") {
    waitForReadableSource(video, ctx);
    return;
  }
  if (eligibility === "opaque") {
    clearPending(video);
    setState(video, "unsupported");
    scheduleContextIdleCheck(ctx);
    return;
  }
  clearPending(video);

  try {
    let ctxSources = sourceNodes.get(ctx);
    if (!ctxSources) {
      ctxSources = new WeakMap<HTMLVideoElement, MediaElementAudioSourceNode>();
      sourceNodes.set(ctx, ctxSources);
    }
    let source = ctxSources.get(video);
    if (!source) {
      source = ctx.createMediaElementSource(video);
      ctxSources.set(video, source);
    }

    /* Measure the source before applying gain so the level target is stable. */
    const inputAnalyser = ctx.createAnalyser();
    inputAnalyser.fftSize = 2048;
    inputAnalyser.smoothingTimeConstant = 0;
    source.connect(inputAnalyser);

    const agc = ctx.createGain();
    agc.gain.value = 1;

    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -1.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0;
    limiter.release.value = 0.15;

    const dry = ctx.createGain();
    dry.gain.value = 1;
    const wet = ctx.createGain();
    wet.gain.value = 0;

    source.connect(dry);
    dry.connect(ctx.destination);
    source.connect(agc);
    agc.connect(limiter);
    limiter.connect(wet);
    wet.connect(ctx.destination);

    const onPlay = () => {
      if (chain.disposed) return;
      if (!isAudiblyPlaying(video)) {
        stopTimer(chain);
        scheduleContextIdleCheck(ctx);
        return;
      }
      if (suspendTimer) {
        window.clearTimeout(suspendTimer);
        suspendTimer = 0;
      }
      void ctx.resume().catch(() => {});
      if (chain.enabled) startTimer(chain);
    };
    const onStop = () => {
      stopTimer(chain);
      scheduleContextIdleCheck(ctx);
    };
    const onVolumeChange = () => {
      deferAnalysis(chain);
      if (chain.disposed) return;
      if (!isAudiblyPlaying(video)) {
        stopTimer(chain);
        scheduleContextIdleCheck(ctx);
        return;
      }
      if (suspendTimer) {
        window.clearTimeout(suspendTimer);
        suspendTimer = 0;
      }
      void ctx.resume().catch(() => {});
      if (chain.enabled) startTimer(chain);
    };
    const onLoadStart = () => {
      resetAnalysis(chain, true);
      deferAnalysis(chain);
    };
    const chain: Chain = {
      ctx, video, source, agc, limiter, inputAnalyser, outputAnalyser: null, dry, wet,
      inputBuffer: new Float32Array(inputAnalyser.fftSize),
      outputBuffer: null,
      timer: 0, resetTimer: 0, enabled: false, wetConnected: true, outputTapConnected: false, disposed: false, initialized: false,
      levelDb: null, lastGainDb: 0, inputDb: null, outputDb: null, outputPeakDb: null, desiredDb: 0,
      settleUntil: 0, onPlay, onStop, onVolumeChange, onLoadStart,
    };
    if (shouldTapOutputAnalyser()) ensureOutputAnalyser(chain);
    chains.set(video, chain);
    attachedRefs.push(new WeakRef(video));
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onStop);
    video.addEventListener("ended", onStop);
    video.addEventListener("volumechange", onVolumeChange);
    video.addEventListener("loadstart", onLoadStart);
    enableChain(chain);
  } catch {
    setState(video, "unsupported");
  }
}

function destroyChain(video: HTMLVideoElement) {
  for (let i = attachedRefs.length - 1; i >= 0; i -= 1) {
    const el = attachedRefs[i].deref();
    if (!el || el === video) attachedRefs.splice(i, 1);
  }
  const chain = chains.get(video);
  if (!chain) return;
  chains.delete(video);
  chain.disposed = true;
  chain.enabled = false;
  chain.wetConnected = false;
  chain.outputTapConnected = false;
  stopTimer(chain);
  if (chain.resetTimer) {
    window.clearTimeout(chain.resetTimer);
    chain.resetTimer = 0;
  }
  video.removeEventListener("play", chain.onPlay);
  video.removeEventListener("pause", chain.onStop);
  video.removeEventListener("ended", chain.onStop);
  video.removeEventListener("volumechange", chain.onVolumeChange);
  video.removeEventListener("loadstart", chain.onLoadStart);
  for (const node of [
    chain.source, chain.dry, chain.inputAnalyser, chain.agc, chain.limiter, chain.outputAnalyser, chain.wet,
  ]) {
    if (!node) continue;
    try { node.disconnect(); } catch { /* ignore */ }
  }
  scheduleContextIdleCheck(chain.ctx);
}

/** Permanently detach all audio nodes, listeners, and timers once the element leaves the DOM. */
export function disposeBalanceVolume(video: HTMLVideoElement | null) {
  if (!video) return;
  wanted.delete(video);
  clearPending(video);
  if (!video.isConnected) {
    destroyChain(video);
    if (sharedContext && sharedContext.state === "running") {
      scheduleContextIdleCheck(sharedContext);
    }
    return;
  }
  // Under React StrictMode simulated cleanup, the <video> remains connected and will be reused;
  // keep the dry route wired unless the element actually detaches from the document.
  const chain = chains.get(video);
  if (chain) disableChain(chain);
  queueMicrotask(() => {
    if (!video.isConnected && !wanted.get(video)) destroyChain(video);
  });
}

/** Apply the persisted preference to a video element. Creating the source node is lazy. */
export function setBalanceVolume(video: HTMLVideoElement | null, enabled: boolean) {
  if (!video) return;
  wanted.set(video, enabled);
  if (!enabled) {
    clearPending(video);
    const chain = chains.get(video);
    if (chain) disableChain(chain);
    else {
      setState(video, "off");
      if (sharedContext && sharedContext.state === "running") {
        scheduleContextIdleCheck(sharedContext);
      }
    }
    return;
  }

  if (!isBalanceVolumeSupported()) {
    clearPending(video);
    setState(video, "unsupported");
    return;
  }

  const eligibility = canSampleElementAudio(video);
  if (eligibility === "opaque") {
    clearPending(video);
    setState(video, "unsupported");
    if (sharedContext && sharedContext.state === "running") {
      scheduleContextIdleCheck(sharedContext);
    }
    return;
  }

  const ctx = getContext();
  if (!ctx) { setState(video, "unsupported"); return; }
  setState(video, "pending");
  if (ctx.state === "running") {
    attach(video, ctx);
    return;
  }
  const activate = () => {
    if (wanted.get(video) && ctx.state === "running") attach(video, ctx);
  };
  waitForGesture(video, ctx);
  void ctx.resume().then(activate).catch(() => { /* Wait for the next explicit gesture. */ });
}

/** Test-only observability for the live audio graph. */
export function getBalanceVolumeMetrics(video: HTMLVideoElement | null): BalanceVolumeMetrics | null {
  outputMetricsRequested = true;
  if (!video) return null;
  const chain = chains.get(video);
  if (!chain) {
    return {
      state: (video.dataset.balanceVolume as BalanceVolumeMetrics["state"]) ?? "off",
      inputDb: null, outputDb: null, outputPeakDb: null, levelDb: null, desiredDb: 0, gainDb: 0,
      reductionDb: 0,
    };
  }
  let outputDb = chain.outputDb;
  let outputPeakDb = chain.outputPeakDb;
  if (chain.enabled && chain.wetConnected && chain.ctx.state === "running" && !chain.video.paused) {
    const outputAnalyser = ensureOutputAnalyser(chain);
    if (!chain.outputBuffer) chain.outputBuffer = new Float32Array(outputAnalyser.fftSize);
    const output = levelsFromBuffer(outputAnalyser, chain.outputBuffer);
    outputDb = output.rmsDb;
    outputPeakDb = output.peakDb;
  }
  return {
    state: (video.dataset.balanceVolume as BalanceVolumeMetrics["state"]) ?? "off",
    inputDb: chain.inputDb,
    outputDb,
    outputPeakDb,
    levelDb: chain.levelDb,
    desiredDb: chain.desiredDb,
    gainDb: 20 * Math.log10(chain.agc.gain.value + 1e-7),
    reductionDb: chain.limiter.reduction,
  };
}
