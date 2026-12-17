import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import PlaybackLock from "../src/features/playback/PlaybackLock";
import "../src/index.css";

type ProbeState = {
  locked: boolean;
  active: boolean;
  hideUnlockUntilTapped: boolean;
  rerenderLoop: boolean;
  tick: number;
  blocked: number;
  unlocked: number;
};

type ProbeApi = {
  setState: (patch: Partial<Pick<ProbeState, "locked" | "active" | "hideUnlockUntilTapped" | "rerenderLoop">>) => void;
  resetCounts: () => void;
  snapshot: () => ProbeState;
};

declare global {
  interface Window {
    playbackLockProbe?: ProbeApi;
  }
}

function Harness() {
  const [locked, setLocked] = useState(true);
  const [active, setActive] = useState(true);
  const [hideUnlockUntilTapped, setHideUnlockUntilTapped] = useState(false);
  const [rerenderLoop, setRerenderLoop] = useState(false);
  const [tick, setTick] = useState(0);
  const [blocked, setBlocked] = useState(0);
  const [unlocked, setUnlocked] = useState(0);

  const stateRef = useRef<ProbeState>({
    locked, active, hideUnlockUntilTapped, rerenderLoop, tick, blocked, unlocked,
  });
  stateRef.current = { locked, active, hideUnlockUntilTapped, rerenderLoop, tick, blocked, unlocked };

  useEffect(() => {
    if (!rerenderLoop) return;
    const id = window.setInterval(() => setTick(t => t + 1), 120);
    return () => window.clearInterval(id);
  }, [rerenderLoop]);

  useEffect(() => {
    window.playbackLockProbe = {
      setState(patch) {
        if (patch.locked !== undefined) { stateRef.current.locked = patch.locked; setLocked(patch.locked); }
        if (patch.active !== undefined) { stateRef.current.active = patch.active; setActive(patch.active); }
        if (patch.hideUnlockUntilTapped !== undefined) {
          stateRef.current.hideUnlockUntilTapped = patch.hideUnlockUntilTapped;
          setHideUnlockUntilTapped(patch.hideUnlockUntilTapped);
        }
        if (patch.rerenderLoop !== undefined) {
          stateRef.current.rerenderLoop = patch.rerenderLoop;
          setRerenderLoop(patch.rerenderLoop);
        }
      },
      resetCounts() {
        stateRef.current.blocked = 0;
        stateRef.current.unlocked = 0;
        setBlocked(0);
        setUnlocked(0);
      },
      snapshot() {
        return { ...stateRef.current };
      },
    };
    return () => { delete window.playbackLockProbe; };
  }, []);

  return (
    <div className="p-6 flex flex-col gap-4 bg-bg text-on min-h-screen">
      <button type="button" data-before style={{ width: 96, height: 36 }} className="rounded bg-s2">Before</button>
      <div className="player-root is-locked relative bg-black" style={{ width: 640, height: 360 }}>
        <div className="absolute inset-0" inert={locked || undefined}>
          <button type="button" data-inner style={{ width: 96, height: 36 }} className="rounded bg-s2">Inner</button>
        </div>
        {locked && (
          <PlaybackLock
            active={active}
            hideUnlockUntilTapped={hideUnlockUntilTapped}
            onBlocked={() => {
              stateRef.current.blocked += 1;
              setBlocked(stateRef.current.blocked);
              setTick(t => t + 1);
            }}
            onUnlock={() => {
              stateRef.current.unlocked += 1;
              stateRef.current.locked = false;
              setUnlocked(stateRef.current.unlocked);
              setLocked(false);
            }}
          />
        )}
      </div>
      <button type="button" data-after style={{ width: 96, height: 36 }} className="rounded bg-s2">After</button>
    </div>
  );
}

createRoot(document.querySelector("#root")!).render(<Harness />);
