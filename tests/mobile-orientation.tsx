import { StrictMode, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import { useFeedViewport, type FeedPanel, type PinchState } from "../src/features/feed/useFeedViewport";
import { useInlinePlayerFullscreen, type VideoHandle } from "../src/features/playback";
import { useIosDuoLayout, useIosDuoRootSync, type IosDuoLayout } from "../src/shared/lib/iosDuo";

type ProbeApi = {
  setDuoEnabled: (enabled: boolean) => void;
  setSecondaryDuoEnabled: (enabled: boolean) => void;
  getDuoSnapshot: () => IosDuoLayout;
  getDuoRenderCount: () => number;
  mountFeed: (mount: boolean) => void;
  setFeedActive: (active: boolean) => void;
  setFeedPaused: (paused: boolean) => void;
  setFeedDuoEnabled: (enabled: boolean) => void;
  setFeedFs: (fs: boolean) => void;
  setFeedPanel: (panel: FeedPanel) => void;
  feedEnterFs: (landscape: boolean) => void;
  feedExitFs: () => void;
  setFeedVideoPaused: (paused: boolean) => void;
  resetFeedPlayCalls: () => void;
  getFeedState: () => {
    active: boolean;
    iosDuoEnabled: boolean;
    fs: boolean;
    panel: FeedPanel;
    vpLandscape: boolean;
    duoPose: string;
    duoIsInner: boolean;
    playCalls: number;
  };
  setInlineSrc: (src: string) => void;
  setInlineVideoDims: (w: number, h: number) => void;
  toggleInlineFull: () => void;
  dispatchInlineMetadata: () => void;
  getInlineState: () => { full: boolean; src: string };
};

declare global {
  interface Window {
    __MOB_PROBE__: ProbeApi;
  }
}

function DuoProbe({ enabled, onSnapshot }: { enabled: boolean; onSnapshot: (layout: IosDuoLayout) => void }) {
  const layout = useIosDuoLayout(enabled);
  useIosDuoRootSync(layout, enabled);
  onSnapshot(layout);
  return <div data-testid="duo-probe" data-pose={layout.pose} data-active={String(layout.active)} />;
}

function SecondaryDuoProbe({ enabled }: { enabled: boolean }) {
  const layout = useIosDuoLayout(enabled);
  return <div data-testid="duo-probe-2" data-pose={layout.pose} data-active={String(layout.active)} />;
}

function FeedProbe({
  stateRef,
  settersRef,
}: {
  stateRef: { current: { active: boolean; iosDuoEnabled: boolean; fs: boolean; panel: FeedPanel; vpLandscape: boolean; duo: IosDuoLayout; playCalls: number } };
  settersRef: {
    current: {
      setActive: Dispatch<SetStateAction<boolean>>;
      setPaused: Dispatch<SetStateAction<boolean>>;
      setIosDuoEnabled: Dispatch<SetStateAction<boolean>>;
      setFs: Dispatch<SetStateAction<boolean>>;
      setPanel: Dispatch<SetStateAction<FeedPanel>>;
      enterFs: (landscape: boolean) => void;
      exitFs: () => void;
      setVideoPaused: (paused: boolean) => void;
    } | null;
  };
}) {
  const [active, setActive] = useState(true);
  const [paused, setPaused] = useState(true);
  const [iosDuoEnabled, setIosDuoEnabled] = useState(true);
  const [fs, setFs] = useState(false);
  const [panel, setPanel] = useState<FeedPanel>(null);
  const [epMap, setEpMap] = useState<Record<number, number>>({ 1: 1 });
  const playerRootRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const mockVideo = useRef({ paused: false }).current as unknown as HTMLVideoElement;
  const videoRef = useRef<VideoHandle | null>({
    el: () => mockVideo,
    play: () => {
      stateRef.current.playCalls += 1;
    },
    retry: () => {},
    stash: () => {},
    pause: () => {},
    toggle: () => {},
    seek: () => {},
    trace: () => {},
    rate: () => {},
    mute: () => {},
    volume: () => {},
    isActive: () => active,
    isPlayWanted: () => true,
  });

  const vp = useFeedViewport({
    playerRootRef,
    boxRef,
    videoRef,
    pinchRef,
    videoIds: [1, 2],
    effectiveVideoIds: [1, 2],
    startIndex: 0,
    mode: "home",
    kind: "video",
    active,
    isItemAllowed: () => true,
    isDesktop: false,
    iosDuoEnabled,
    fs,
    setFs,
    setClean: () => {},
    paused,
    wake: () => {},
    swipeEp: false,
    epMap,
    setEpMap,
    details: {},
    canSelectEpisodes: false,
    setPanel,
  });

  stateRef.current.active = active;
  stateRef.current.iosDuoEnabled = iosDuoEnabled;
  stateRef.current.fs = fs;
  stateRef.current.panel = panel;
  stateRef.current.vpLandscape = vp.vpLandscape;
  stateRef.current.duo = vp.duo;

  settersRef.current = {
    setActive,
    setPaused,
    setIosDuoEnabled,
    setFs,
    setPanel,
    enterFs: vp.enterFs,
    exitFs: vp.exitFs,
    setVideoPaused: (p: boolean) => {
      (mockVideo as unknown as { paused: boolean }).paused = p;
    },
  };

  return (
    <div ref={playerRootRef} data-testid="feed-probe" data-fs={String(fs)} data-panel={panel ?? "none"}>
      <div ref={boxRef} style={{ height: 400, overflow: "auto" }} />
    </div>
  );
}

function InlineProbe({
  onState,
  apiRef,
}: {
  onState: (state: { full: boolean; src: string }) => void;
  apiRef: {
    current: {
      setSrc: Dispatch<SetStateAction<string>>;
      setDims: (w: number, h: number) => void;
      toggleFull: () => void;
      dispatchMetadata: () => void;
    } | null;
  };
}) {
  const [src, setSrc] = useState("seg-1.m3u8");
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const dimsRef = useRef({ w: 1280, h: 720 });
  const activity = useRef({
    play: () => {},
    isActive: () => true,
    isPlayWanted: () => false,
  }).current;

  const { slotRef, wrapRef, full, toggleFull } = useInlinePlayerFullscreen({
    active: true,
    src,
    scopeKey: "post-1",
    videoRef,
    activity,
  });

  onState({ full, src });

  const bindVideo = (el: HTMLVideoElement | null) => {
    videoRef.current = el;
    if (!el) return;
    Object.defineProperty(el, "videoWidth", { configurable: true, get: () => dimsRef.current.w });
    Object.defineProperty(el, "videoHeight", { configurable: true, get: () => dimsRef.current.h });
  };

  apiRef.current = {
    setSrc,
    setDims: (w: number, h: number) => {
      dimsRef.current = { w, h };
    },
    toggleFull,
    dispatchMetadata: () => {
      videoRef.current?.dispatchEvent(new Event("loadedmetadata"));
    },
  };

  return (
    <div ref={slotRef}>
      <div ref={wrapRef} data-testid="inline-probe" data-full={String(full)} data-src={src}>
        <video ref={bindVideo} />
      </div>
    </div>
  );
}

function Harness() {
  const [duoEnabled, setDuoEnabled] = useState(false);
  const [secondaryDuoEnabled, setSecondaryDuoEnabled] = useState(false);
  const [feedMounted, setFeedMounted] = useState(false);
  const duoSnapshotRef = useRef<IosDuoLayout | null>(null);
  const duoRenderCountRef = useRef(0);
  const feedStateRef = useRef({
    active: true,
    iosDuoEnabled: true,
    fs: false,
    panel: null as FeedPanel,
    vpLandscape: false,
    duo: {
      active: false,
      pose: "off",
      barEdge: "bottom",
      splitMode: "none",
      dockWidth: "0px",
      topStageHeight: "50%",
      hingeGap: 0,
      outerLandscapeCompressed: false,
      isInner: false,
    } as IosDuoLayout,
    playCalls: 0,
  });
  const feedSettersRef = useRef<{
    setActive: Dispatch<SetStateAction<boolean>>;
    setPaused: Dispatch<SetStateAction<boolean>>;
    setIosDuoEnabled: Dispatch<SetStateAction<boolean>>;
    setFs: Dispatch<SetStateAction<boolean>>;
    setPanel: Dispatch<SetStateAction<FeedPanel>>;
    enterFs: (landscape: boolean) => void;
    exitFs: () => void;
    setVideoPaused: (paused: boolean) => void;
  } | null>(null);
  const inlineStateRef = useRef({ full: false, src: "seg-1.m3u8" });
  const inlineApiRef = useRef<{
    setSrc: Dispatch<SetStateAction<string>>;
    setDims: (w: number, h: number) => void;
    toggleFull: () => void;
    dispatchMetadata: () => void;
  } | null>(null);

  window.__MOB_PROBE__ = {
    setDuoEnabled: (v) => setDuoEnabled(v),
    setSecondaryDuoEnabled: (v) => setSecondaryDuoEnabled(v),
    getDuoSnapshot: () => duoSnapshotRef.current!,
    getDuoRenderCount: () => duoRenderCountRef.current,
    mountFeed: (m) => setFeedMounted(m),
    setFeedActive: (v) => feedSettersRef.current?.setActive(v),
    setFeedPaused: (v) => feedSettersRef.current?.setPaused(v),
    setFeedDuoEnabled: (v) => feedSettersRef.current?.setIosDuoEnabled(v),
    setFeedFs: (v) => feedSettersRef.current?.setFs(v),
    setFeedPanel: (p) => feedSettersRef.current?.setPanel(p),
    feedEnterFs: (l) => feedSettersRef.current?.enterFs(l),
    feedExitFs: () => feedSettersRef.current?.exitFs(),
    setFeedVideoPaused: (p) => feedSettersRef.current?.setVideoPaused(p),
    resetFeedPlayCalls: () => {
      feedStateRef.current.playCalls = 0;
    },
    getFeedState: () => ({
      active: feedStateRef.current.active,
      iosDuoEnabled: feedStateRef.current.iosDuoEnabled,
      fs: feedStateRef.current.fs,
      panel: feedStateRef.current.panel,
      vpLandscape: feedStateRef.current.vpLandscape,
      duoPose: feedStateRef.current.duo.pose,
      duoIsInner: feedStateRef.current.duo.isInner,
      playCalls: feedStateRef.current.playCalls,
    }),
    setInlineSrc: (s) => inlineApiRef.current?.setSrc(s),
    setInlineVideoDims: (w, h) => inlineApiRef.current?.setDims(w, h),
    toggleInlineFull: () => inlineApiRef.current?.toggleFull(),
    dispatchInlineMetadata: () => inlineApiRef.current?.dispatchMetadata(),
    getInlineState: () => inlineStateRef.current,
  };

  return (
    <>
      <StrictMode>
        <DuoProbe
          enabled={duoEnabled}
          onSnapshot={(layout) => {
            duoRenderCountRef.current += 1;
            duoSnapshotRef.current = layout;
          }}
        />
        <SecondaryDuoProbe enabled={secondaryDuoEnabled} />
      </StrictMode>
      {feedMounted ? <FeedProbe stateRef={feedStateRef} settersRef={feedSettersRef} /> : null}
      <InlineProbe
        onState={(s) => {
          inlineStateRef.current = s;
        }}
        apiRef={inlineApiRef}
      />
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
