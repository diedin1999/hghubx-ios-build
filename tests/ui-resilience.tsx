import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider } from "../src/shared/model/store";
import { ScrollEdgeButtons } from "../src/shared/ui/ScrollEdgeButtons";
import { PostsPage } from "../src/features/posts/Posts";
import SourceQuickSwitcher from "../src/features/settings/SourceQuickSwitcher";
import TvQrSyncModal from "../src/features/settings/TvQrSyncModal";
import PlaybackControlSettings from "../src/features/settings/PlaybackControlSettings";
import "../src/index.css";

type Scene = "scroll" | "posts" | "switcher" | "qr" | "controls";

function ScrollScene() {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <div
      className="ios-page bg-bg"
      style={{ position: "relative", width: 390, height: 320, display: "flex", flexDirection: "column", overflow: "hidden" }}
    >
      <div ref={scrollRef} data-testid="scroll-target" style={{ flex: 1, overflowY: "auto" }}>
        <div style={{ height: 1400 }}>scroll-body</div>
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="page" active />
    </div>
  );
}

function Harness() {
  const [scene, setScene] = useState<Scene>("scroll");
  const [postsKey, setPostsKey] = useState(0);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);

  return (
    <AppProvider>
      <div data-testid="resilience-shell" style={{ width: "100vw", height: "100vh", position: "relative" }}>
        <div style={{ position: "fixed", top: 6, right: 6, zIndex: 5, display: "flex", gap: 4 }}>
          <button type="button" data-testid="scene-scroll" onClick={() => setScene("scroll")}>scroll</button>
          <button type="button" data-testid="scene-posts" onClick={() => { setPostsKey((k) => k + 1); setScene("posts"); }}>posts</button>
          <button type="button" data-testid="scene-switcher" onClick={() => { setScene("switcher"); setSwitcherOpen(true); }}>switcher</button>
          <button type="button" data-testid="scene-qr" onClick={() => { setScene("qr"); setQrOpen(false); }}>qr</button>
          <button type="button" data-testid="scene-controls" onClick={() => setScene("controls")}>controls</button>
        </div>

        {scene === "scroll" && <ScrollScene />}
        {scene === "posts" && <PostsPage key={postsKey} onBack={() => {}} wide={false} />}
        {scene === "switcher" && (
          <SourceQuickSwitcher
            open={switcherOpen}
            onClose={() => setSwitcherOpen(false)}
            onManage={() => setSwitcherOpen(false)}
          />
        )}
        {scene === "qr" && (
          <div style={{ padding: 24 }}>
            <button type="button" data-testid="outside-trigger" onClick={() => setQrOpen(true)}>
              open-scan
            </button>
            <TvQrSyncModal
              open={qrOpen}
              initialView="scan"
              onClose={() => setQrOpen(false)}
            />
          </div>
        )}
        {scene === "controls" && (
          <div style={{ padding: 24, maxWidth: 420 }}>
            <PlaybackControlSettings />
          </div>
        )}
      </div>
    </AppProvider>
  );
}

createRoot(document.querySelector("#root")!).render(<Harness />);
