import { markStartupReady } from "./legacyRuntime";
import React, { lazy, Suspense, useCallback, useLayoutEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import StartupGate from "./app/startup/LaunchAnimation";
import { useDesktopSurfaceIconSync } from "./shared/ui/brandMark";
import "./index.css";
import { installPlaybackPageEvents } from "./shared/diagnostics/playbackDiagnostics";
import { installGlobalErrorListeners, scheduleBootDiagnostics } from "./shared/diagnostics/runtimeDiagnostics";
import { hasAcceptedAgreement } from "./shared/storage/usageAgreement";
import { initLocale, useLocale } from "./shared/i18n";
import { initDynamicColor } from "./shared/lib/dynamicColor";
import { initSystemTheme } from "./shared/lib/systemTheme";
import ErrorBoundary from "./shared/ui/ErrorBoundary";

void initLocale();
initSystemTheme();
initDynamicColor();

const loadAcceptedApp = () => import("./app/AcceptedApp");
const AcceptedApp = lazy(loadAcceptedApp);

installPlaybackPageEvents();
installGlobalErrorListeners();

function AcceptedAppHost({ onReady }: { onReady: () => void }) {
  useLayoutEffect(onReady, [onReady]);
  return <AcceptedApp />;
}

/* iOS 底部留白：改用 CSS 100dvh（见 index.css）动态跟踪可视高度。
   不再用 JS 在启动时钉死 html 高度——启动瞬间 visualViewport.height 尚未
   完成布局，抓到错误值会把 html 高度锁死，正是「底部留白、旋转一次才恢复」的根因。 */

/** index.html 的 ES5 启动看门狗在首个成功 commit 后解除；协议签署可以慢慢来。 */
function StartupReady() {
  useLocale();
  useDesktopSurfaceIconSync();
  const [contentReady, setContentReady] = useState(false);
  const markContentReady = useCallback(() => setContentReady(true), []);
  React.useEffect(() => {
    markStartupReady();
    return scheduleBootDiagnostics({ layout: true });
  }, []);
  return (
    <ErrorBoundary name="standard-root" edition="standard">
      <StartupGate contentReady={contentReady}>
        <Suspense fallback={null}>
          <AcceptedAppHost onReady={markContentReady} />
        </Suspense>
      </StartupGate>
    </ErrorBoundary>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <StartupReady />
  </React.StrictMode>,
);
// 已签署协议的冷启动：在首帧提交后并行预热业务入口 chunk，不阻塞启动动画首帧上屏。
if (hasAcceptedAgreement()) void loadAcceptedApp();
