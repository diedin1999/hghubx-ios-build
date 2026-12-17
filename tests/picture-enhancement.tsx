import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { isPictureEnhanceSupported } from "../src/shared/api/api";
import { AppProvider } from "../src/shared/model/store";
import { PictureEnhanceSetting } from "../src/features/playback/PictureEnhanceSetting";
import PictureEnhancementCanvas, { type PictureEnhancementSession } from "../src/features/playback/PictureEnhancementCanvas";
import SuperResolutionCanvas from "../src/features/playback/SuperResolutionCanvas";

if (!(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
  Object.assign(window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        if (cmd === "app_boot") return { user: null, logged_in: false, strict_security: true, base: "https://fixture.invalid" };
        if (cmd === "source_state") return { activeSourceId: null, allowUntrusted: true, sources: [] };
        return null;
      },
    },
  });
}

const params = new URLSearchParams(location.search);
const mode = params.get("mode") || "settings";

function makeColorPattern(w: number, h: number, seed = 0) {
  const buf = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      buf[idx] = ((x * 3 + seed * 29) % 220) + 25;
      buf[idx + 1] = ((y * 5 + seed * 17) % 220) + 25;
      buf[idx + 2] = (((x + y) * 2 + seed * 43) % 220) + 25;
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

const patternA = makeColorPattern(320, 180, 1);
const patternB = makeColorPattern(320, 180, 7);
let patternFlip = false;

function installWebglVideoShim(onShaderSource?: (source: string) => void, onLoseContext?: () => void) {
  let pollMode: "signal" | "timeout" = "signal";
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  const patchedContexts = new WeakSet<object>();

  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
    const ctx = origGetContext.apply(this, [type, ...args] as Parameters<HTMLCanvasElement["getContext"]>);
    if (ctx && (type === "webgl2" || type === "webgl") && !patchedContexts.has(ctx)) {
      patchedContexts.add(ctx);
      const gl = ctx as WebGL2RenderingContext;
      const origTexImage2D = gl.texImage2D.bind(gl);
      const origTexSubImage2D = gl.texSubImage2D.bind(gl);
      gl.texImage2D = function (...texArgs: unknown[]) {
        const last = texArgs[texArgs.length - 1];
        if (last instanceof HTMLVideoElement) {
          const pixels = patternFlip ? patternB : patternA;
          return origTexImage2D(texArgs[0] as number, texArgs[1] as number, texArgs[2] as number, 320, 180, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        }
        return (origTexImage2D as (...a: unknown[]) => void)(...texArgs);
      } as WebGL2RenderingContext["texImage2D"];
      gl.texSubImage2D = function (...texArgs: unknown[]) {
        const last = texArgs[texArgs.length - 1];
        if (last instanceof HTMLVideoElement) {
          const pixels = patternFlip ? patternB : patternA;
          return origTexSubImage2D(texArgs[0] as number, texArgs[1] as number, 0, 0, 320, 180, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        }
        return (origTexSubImage2D as (...a: unknown[]) => void)(...texArgs);
      } as WebGL2RenderingContext["texSubImage2D"];

      if (onShaderSource) {
        const origShaderSource = gl.shaderSource.bind(gl);
        gl.shaderSource = (shader, source) => {
          onShaderSource(source);
          return origShaderSource(shader, source);
        };
      }
      if ("clientWaitSync" in gl) {
        gl.clientWaitSync = () => (pollMode === "timeout" ? gl.TIMEOUT_EXPIRED : gl.ALREADY_SIGNALED);
      }
      const origGetExtension = gl.getExtension.bind(gl);
      gl.getExtension = ((name: string) => {
        const ext = origGetExtension(name);
        if (name === "WEBGL_lose_context" && ext && onLoseContext) {
          const origLose = ext.loseContext.bind(ext);
          return {
            ...ext,
            loseContext() {
              onLoseContext();
              return origLose();
            },
          };
        }
        return ext;
      }) as WebGL2RenderingContext["getExtension"];
    }
    return ctx;
  } as typeof HTMLCanvasElement.prototype.getContext;

  return {
    setPollMode: (next: "signal" | "timeout") => { pollMode = next; },
  };
}

function SettingsProbe() {
  useEffect(() => {
    Object.assign(window, {
      peFixture: {
        supported: isPictureEnhanceSupported(),
      },
    });
  }, []);
  return <AppProvider><PictureEnhanceSetting /></AppProvider>;
}

function PictureEnhancementProbe() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<PictureEnhancementSession>({ key: "probe", enabled: true, bypass: false });
  const statusesRef = useRef<Record<string, unknown>[]>([]);
  const [ready, setReady] = useState(false);
  const [mounted, setMounted] = useState(true);
  const [hiddenState, setHiddenState] = useState(false);

  useEffect(() => {
    const video = videoRef.current!;
    const statuses = statusesRef.current;
    const shaderSources: string[] = [];
    let loseContextCalls = 0;
    const shim = installWebglVideoShim(
      src => shaderSources.push(src),
      () => { loseContextCalls += 1; },
    );

    const mediaState = {
      videoWidth: 320,
      videoHeight: 180,
      readyState: 4,
      paused: false,
      ended: false,
      seeking: false,
      currentTime: 0,
      playbackRate: 1,
    };
    Object.defineProperties(video, {
      videoWidth: { get: () => mediaState.videoWidth },
      videoHeight: { get: () => mediaState.videoHeight },
      readyState: { get: () => mediaState.readyState },
      paused: { get: () => mediaState.paused },
      ended: { get: () => mediaState.ended },
      seeking: { get: () => mediaState.seeking },
      currentTime: { get: () => mediaState.currentTime, set: (v: number) => { mediaState.currentTime = v; } },
      playbackRate: { get: () => mediaState.playbackRate, set: (v: number) => { mediaState.playbackRate = v; } },
    });

    const rvfcCallbacks = new Map<number, VideoFrameRequestCallback>();
    let nextRvfcId = 1;
    if (params.has("no-rvfc")) {
      video.requestVideoFrameCallback = undefined as unknown as HTMLVideoElement["requestVideoFrameCallback"];
      video.cancelVideoFrameCallback = undefined as unknown as HTMLVideoElement["cancelVideoFrameCallback"];
    } else {
      video.requestVideoFrameCallback = ((cb: VideoFrameRequestCallback) => {
        const id = nextRvfcId++;
        rvfcCallbacks.set(id, cb);
        return id;
      }) as HTMLVideoElement["requestVideoFrameCallback"];
      video.cancelVideoFrameCallback = ((id: number) => {
        rvfcCallbacks.delete(id);
      }) as HTMLVideoElement["cancelVideoFrameCallback"];
    }

    let perfOffset = 0;
    const origPerfNow = performance.now.bind(performance);
    performance.now = () => origPerfNow() + perfOffset;

    const activeIntervals = new Set<string>();
    const origSetInterval = window.setInterval.bind(window);
    const origClearInterval = window.clearInterval.bind(window);
    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    window.setInterval = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      const id = origSetInterval(fn, delay, ...args);
      if (delay === 50) activeIntervals.add(`i:${id}`);
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: number) => {
      if (id !== undefined) activeIntervals.delete(`i:${id}`);
      return origClearInterval(id);
    }) as typeof window.clearInterval;
    window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      const isWatchdog = typeof fn === "function" && typeof delay === "number" && delay >= 50 && delay <= 400;
      if (!isWatchdog) return origSetTimeout(fn, delay, ...args);
      let id = 0;
      id = origSetTimeout((...cbArgs: unknown[]) => {
        activeIntervals.delete(`t:${id}`);
        (fn as (...a: unknown[]) => void)(...cbArgs);
      }, delay, ...args);
      activeIntervals.add(`t:${id}`);
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id?: number) => {
      if (id !== undefined) activeIntervals.delete(`t:${id}`);
      return origClearTimeout(id);
    }) as typeof window.clearTimeout;

    let docHidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => docHidden });

    Object.assign(window, {
      peFixture: {
        statuses,
        shaderSources,
        loseContextCalls: () => loseContextCalls,
        activeIntervals: () => activeIntervals.size,
        activeRvfc: () => rvfcCallbacks.size,
        setPollMode: shim.setPollMode,
        advanceTime(ms: number) { perfOffset += ms; },
        setCurrentTime(time: number) { mediaState.currentTime = time; },
        setReadyState(state: number) { mediaState.readyState = state; },
        dispatchEvent(type: string) { video.dispatchEvent(new Event(type)); },
        pumpFrame(mediaTime: number, presentedFrames: number) {
          mediaState.currentTime = mediaTime;
          const entries = [...rvfcCallbacks.entries()];
          rvfcCallbacks.clear();
          const now = performance.now();
          for (const [, cb] of entries) {
            cb(now, {
              presentationTime: now,
              expectedDisplayTime: now,
              width: mediaState.videoWidth,
              height: mediaState.videoHeight,
              mediaTime,
              presentedFrames,
              processingDuration: 0.001,
            });
          }
        },
        setPaused(paused: boolean) {
          mediaState.paused = paused;
          video.dispatchEvent(new Event(paused ? "pause" : "play"));
        },
        setEnded(ended: boolean) {
          mediaState.ended = ended;
          if (ended) video.dispatchEvent(new Event("ended"));
        },
        setRate(rate: number) {
          mediaState.playbackRate = rate;
          video.dispatchEvent(new Event("ratechange"));
        },
        seek(time: number) {
          mediaState.seeking = true;
          video.dispatchEvent(new Event("seeking"));
          mediaState.currentTime = time;
          patternFlip = !patternFlip;
          mediaState.seeking = false;
          video.dispatchEvent(new Event("seeked"));
        },
        setHidden(hidden: boolean) {
          docHidden = hidden;
          setHiddenState(hidden);
          document.dispatchEvent(new Event("visibilitychange"));
        },
        setZeroSize(zero: boolean) {
          if (!stageRef.current) return;
          stageRef.current.style.width = zero ? "0px" : "640px";
          stageRef.current.style.height = zero ? "0px" : "360px";
          video.dispatchEvent(new Event("resize"));
        },
        unmount() { setMounted(false); },
        canvasInfo() {
          const canvas = document.querySelector<HTMLCanvasElement>(".hg-super-resolution-canvas");
          return {
            exists: Boolean(canvas),
            mode: canvas?.dataset.pictureEnhancement ?? null,
            frames: Number(canvas?.dataset.frames || 0),
            display: canvas ? getComputedStyle(canvas).display : null,
            width: canvas?.width ?? -1,
            height: canvas?.height ?? -1,
            sessionBypass: sessionRef.current.bypass,
            statuses,
          };
        },
      },
    });
    setReady(true);
  }, []);

  return (
    <div ref={stageRef} data-hidden-state={String(hiddenState)} style={{ position: "relative", width: 640, height: 360 }}>
      <video ref={videoRef} style={{ width: "100%", height: "100%", display: "block" }} />
      {ready && mounted && (
        <PictureEnhancementCanvas
          videoRef={videoRef}
          fit="contain"
          strength="standard"
          session={sessionRef.current}
          onStatus={s => statusesRef.current.push(s)}
        />
      )}
    </div>
  );
}

function SuperResolutionProbe() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const video = videoRef.current!;
    installWebglVideoShim();
    const mediaState = {
      videoWidth: 320,
      videoHeight: 180,
      readyState: 4,
      paused: false,
      seeking: false,
      currentTime: 1,
      playbackRate: 1,
    };
    Object.defineProperties(video, {
      videoWidth: { get: () => mediaState.videoWidth },
      videoHeight: { get: () => mediaState.videoHeight },
      readyState: { get: () => mediaState.readyState },
      paused: { get: () => mediaState.paused },
      seeking: { get: () => mediaState.seeking },
      currentTime: { get: () => mediaState.currentTime, set: (v: number) => { mediaState.currentTime = v; } },
      playbackRate: { get: () => mediaState.playbackRate, set: (v: number) => { mediaState.playbackRate = v; } },
    });
    video.requestVideoFrameCallback = undefined as unknown as HTMLVideoElement["requestVideoFrameCallback"];
    video.cancelVideoFrameCallback = undefined as unknown as HTMLVideoElement["cancelVideoFrameCallback"];

    Object.assign(window, {
      srFixture: {
        ready: () => {
          video.dispatchEvent(new Event("loadeddata"));
        },
        pauseAndSeek(time: number) {
          mediaState.paused = true;
          mediaState.seeking = true;
          video.dispatchEvent(new Event("seeking"));
          mediaState.currentTime = time;
          patternFlip = !patternFlip;
          mediaState.seeking = false;
          video.dispatchEvent(new Event("seeked"));
        },
      },
    });
    setReady(true);
  }, []);

  return (
    <div style={{ position: "relative", width: 640, height: 360 }}>
      <video ref={videoRef} style={{ width: "100%", height: "100%", display: "block", visibility: "hidden" }} />
      {ready && <SuperResolutionCanvas videoRef={videoRef} fit="contain" active variant="fsr" />}
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
if (mode === "pe") root.render(<PictureEnhancementProbe />);
else if (mode === "sr") root.render(<SuperResolutionProbe />);
else root.render(<SettingsProbe />);
