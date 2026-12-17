import { useState } from "react";
import { createRoot } from "react-dom/client";
import ErrorBoundary from "../src/shared/ui/ErrorBoundary";
import TvErrorBoundary from "../src/tv/TvErrorBoundary";
import {
  installGlobalErrorListeners,
  sanitizeDiagnosticText,
  scheduleBootDiagnostics,
} from "../src/shared/diagnostics/runtimeDiagnostics";
import { flushPlaybackLog } from "../src/shared/diagnostics/playbackDiagnostics";
import { installRemoteController } from "../src/tv/remote";
import "../src/index.css";
import "../src/tv/tv.css";

installRemoteController();

function Bomb({ shouldCrash, detail }: { shouldCrash: boolean; detail: string }) {
  if (shouldCrash) {
    throw new Error(detail);
  }
  return <div data-testid="healthy-child">healthy-ok</div>;
}

function Harness() {
  const [mode, setMode] = useState<"standard" | "tv">("standard");
  const [crash, setCrash] = useState(false);
  const [backClicks, setBackClicks] = useState(0);
  const [homeClicks, setHomeClicks] = useState(0);
  const [resetClicks, setResetClicks] = useState(0);
  const [resetKey, setResetKey] = useState(0);

  const child = (
    <Bomb
      shouldCrash={crash}
      detail="Render boom at https://user:pass@fixture.invalid/stream?token=secret123 Bearer jwt-secret"
    />
  );

  return (
    <div style={{ width: "100vw", height: "100vh", position: "relative" }}>
      <div style={{ position: "fixed", top: 8, right: 8, zIndex: 999, display: "flex", gap: 6 }}>
        <button type="button" data-testid="mode-standard" onClick={() => { setCrash(false); setMode("standard"); setResetKey((k) => k + 1); }}>
          std
        </button>
        <button type="button" data-testid="mode-tv" onClick={() => { setCrash(false); setMode("tv"); setResetKey((k) => k + 1); }}>
          tv
        </button>
        <button type="button" data-testid="trigger-crash" onClick={() => setCrash(true)}>
          crash
        </button>
        <button type="button" data-testid="bump-reset" onClick={() => { setCrash(false); setResetKey((k) => k + 1); }}>
          reset-key
        </button>
      </div>
      <div data-testid="counters" data-back={backClicks} data-home={homeClicks} data-reset={resetClicks} />
      {mode === "tv" ? (
        <>
          <div data-tv-region="bg-nav">
            <button type="button" data-tv-focus="bg-outside">bg-outside</button>
          </div>
          <TvErrorBoundary
            name="tv-detail"
            modal
            resetKeys={[mode, resetKey]}
            onReset={() => {
              setResetClicks((c) => c + 1);
              setCrash(false);
            }}
            onBack={() => {
              setBackClicks((c) => c + 1);
              setCrash(false);
            }}
            onHome={() => {
              setHomeClicks((c) => c + 1);
              setCrash(false);
            }}
          >
            {child}
          </TvErrorBoundary>
        </>
      ) : (
        <ErrorBoundary
          name="std-probe"
          edition="standard"
          resetKeys={[mode, resetKey]}
          onReset={() => {
            setResetClicks((c) => c + 1);
            setCrash(false);
          }}
          onHome={() => {
            setHomeClicks((c) => c + 1);
            setCrash(false);
          }}
        >
          {child}
        </ErrorBoundary>
      )}
    </div>
  );
}

Object.assign(window, {
  errorBoundaryProbe: {
    installGlobalErrorListeners,
    sanitizeDiagnosticText,
    scheduleBootDiagnostics,
    flushPlaybackLog,
  },
});

createRoot(document.querySelector("#root")!).render(<Harness />);
