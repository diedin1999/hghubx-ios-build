import { createRoot } from "react-dom/client";
import { AppProvider } from "../src/shared/model/store";
import App from "../src/app/App";
import Feed from "../src/features/feed/Feed";
import { resolveIosDuoLayout } from "../src/shared/lib/iosDuo";
import "../src/index.css";

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") || "app";

Object.assign(window, {
  __DUO_LAYOUT_TEST__: {
    resolveIosDuoLayout,
  },
});

createRoot(document.querySelector("#root")!).render(
  <AppProvider>
    {mode === "post-feed" ? (
      <div className="absolute inset-0 bg-black">
        <Feed videoIds={[101]} mode="context" kind="post" active bottomInset={0} />
      </div>
    ) : (
      <App />
    )}
  </AppProvider>,
);
