import { lazy, startTransition, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { platform } from "../../shared/api/api";
import "../../styles/launch.css";
import { hasAcceptedAgreement } from "../../shared/storage/usageAgreement";
import { holdBackForStartup, subscribeNativeBack, type RegisterStartupBack } from "../../shared/lib/back";
import { resolveThemeColorMeta } from "../../shared/lib/dynamicColor";
import { syncNativeSystemBarTheme } from "../../shared/lib/systemTheme";
import { tr } from "../../shared/i18n";
import { useAltMarkWindow } from "../../shared/ui/brandMark";

const DRIFT_SPECS: readonly [number, number, string, string, number, number, number, boolean][] = [
  [7, 3.2, "5.8s", "-0.8s", 10, -8, 0.45, false],
  [15, 2.2, "4.6s", "-2.4s", -12, 6, 0.35, false],
  [24, 3.6, "6.4s", "-1.5s", 14, -6, 0.52, true],
  [34, 2.4, "5.1s", "-3.7s", -10, 8, 0.32, false],
  [44, 2.8, "4.9s", "-0.4s", 8, -10, 0.4, false],
  [56, 3.4, "6.2s", "-2.9s", -14, 7, 0.48, true],
  [66, 2.2, "4.4s", "-1.9s", 12, -5, 0.34, false],
  [76, 3.2, "5.6s", "-4.1s", -9, 11, 0.5, false],
  [85, 2.6, "5.3s", "-1.1s", 10, -9, 0.42, true],
  [92, 3.0, "6.0s", "-3.2s", -12, 6, 0.38, false],
  [19, 2.4, "5.5s", "-4.6s", 9, -7, 0.3, false],
  [61, 2.5, "4.8s", "-0.2s", -11, 9, 0.36, false],
];

const loadUsageAgreement = () => import("../../shared/ui/UsageAgreement");
const UsageAgreement = lazy(loadUsageAgreement);

// One reveal per WebView lifetime, including StrictMode and subsequent App remounts.
let launchCompleted = false;
export const LAUNCH_DURATION = 1120;
const LAUNCH_EXIT_MS = 220;
const LAUNCH_MAX_HOLD = 2200;
export type { RegisterStartupBack };

/** Release index.html's #071218 launch lock right before cross-fading to the live surface. */
function releaseLaunchSurface() {
  const root = document.documentElement;
  if (!root.hasAttribute("data-hg-launching")) return;
  root.removeAttribute("data-hg-launching");
  const isTv = root.dataset.appEdition === "tv";
  const isLight = root.classList.contains("theme-light");
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = isTv ? "#0b0d10" : resolveThemeColorMeta(isLight ? "light" : "dark");
  }
  if (!isTv) {
    syncNativeSystemBarTheme(isLight ? "light" : "dark");
  }
}

/** Exact hghubx.svg geometry split into independent GPU-composited outer layers. */
export function LaunchAnimation({
  onFinish,
  onExitStart,
  contentReady = true,
  registerBack,
}: {
  onFinish: () => void;
  onExitStart?: () => void;
  contentReady?: boolean;
  registerBack?: RegisterStartupBack;
}) {
  const gradient = useId();
  const uid = gradient.replace(/[^a-zA-Z0-9_-]/g, "");
  const altMark = useAltMarkWindow();
  const finishRef = useRef(onFinish);
  finishRef.current = onFinish;
  const exitStartRef = useRef(onExitStart);
  exitStartRef.current = onExitStart;
  const complete = useRef(false);
  const exitStarted = useRef(false);
  const [reducedMotion, setReducedMotion] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [entranceDone, setEntranceDone] = useState(false);
  const [forceReady, setForceReady] = useState(false);
  const [exiting, setExiting] = useState(false);

  const finish = useCallback(() => {
    if (complete.current) return;
    complete.current = true;
    releaseLaunchSurface();
    finishRef.current();
  }, []);

  const beginExit = useCallback(() => {
    if (complete.current || exitStarted.current) return;
    exitStarted.current = true;
    releaseLaunchSurface();
    exitStartRef.current?.();
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }
    setExiting(true);
  }, [finish]);

  useEffect(() => {
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const entranceTimer = window.setTimeout(() => setEntranceDone(true), motion.matches ? 120 : LAUNCH_DURATION);
    const maxHoldTimer = window.setTimeout(() => setForceReady(true), motion.matches ? 500 : LAUNCH_MAX_HOLD);
    const onMotion = () => {
      if (motion.matches) {
        setReducedMotion(true);
        setEntranceDone(true);
      }
    };
    const onHidden = () => { if (document.visibilityState === "hidden") finish(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); finish(); }
    };
    motion.addEventListener("change", onMotion);
    document.addEventListener("visibilitychange", onHidden);
    if (!registerBack) window.addEventListener("keydown", onKey, true);
    onHidden();
    return () => {
      window.clearTimeout(entranceTimer);
      window.clearTimeout(maxHoldTimer);
      motion.removeEventListener("change", onMotion);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [finish, registerBack]);

  useEffect(() => {
    if (!entranceDone || (!contentReady && !forceReady)) return;
    if (reducedMotion) finish();
    else beginExit();
  }, [entranceDone, contentReady, forceReady, reducedMotion, beginExit, finish]);

  useEffect(() => {
    if (!exiting) return;
    const timer = window.setTimeout(finish, LAUNCH_EXIT_MS + 80);
    return () => window.clearTimeout(timer);
  }, [exiting, finish]);

  useEffect(() => {
    if (registerBack) return registerBack(finish);
    return subscribeNativeBack(platform, finish);
  }, [finish, registerBack]);

  const rootClass = [
    "hg-launch",
    altMark ? "hg-launch-alt" : "",
    exiting ? "is-exiting" : "",
  ].filter(Boolean).join(" ");

  if (!altMark) {
    return <div className={rootClass} role="dialog" aria-modal="true" aria-label={tr("app.hghubxLaunchAnimation")}
      onAnimationEnd={event => { if (event.target === event.currentTarget && event.animationName === "launch-exit") finish(); }}>
      <div className="hg-launch-stage" aria-hidden="true">
        <div className="hg-launch-halo" />
        <div className="hg-launch-mark">
          <svg className="hg-launch-svg hg-launch-tile-layer" viewBox="0 0 64 64" fill="none">
            <defs><linearGradient id={gradient} x1="4" y1="0" x2="60" y2="64" gradientUnits="userSpaceOnUse">
              <stop stopColor="#06465b" /><stop offset="1" stopColor="#002837" />
            </linearGradient></defs>
            <rect width="64" height="64" rx="17.455" fill={`url(#${gradient})`} />
            <rect x=".65" y=".65" width="62.7" height="62.7" rx="16.8" stroke="#60cdff" strokeOpacity=".16" strokeWidth=".8" />
          </svg>
          <svg className="hg-launch-svg hg-launch-glyph-layer" viewBox="0 0 64 64" fill="none">
            <g transform="translate(-2.909091 -2.909091) scale(1.4545455)" stroke="#60cdff" strokeLinecap="round">
              <path d="M14 13v22" strokeWidth="4.4" />
              <path d="M14 24h10" strokeWidth="4.4" />
              <path d="M24 13v22" strokeWidth="4.4" />
              <path d="M31 17.5c3.2 0 5.5 2.6 5.5 6.5S34.2 30.5 31 30.5" strokeWidth="4" />
            </g>
          </svg>
          <svg className="hg-launch-svg hg-launch-accent-layer" viewBox="0 0 64 64" fill="none">
            <path d="M40 27.2 46.3 31.9 40 36.6Z" fill="#b1f5dc" />
            <path d="M46.7 11.3 52.5 17.1M52.5 11.3 46.7 17.1" stroke="#b1f5dc" strokeWidth="2.9" strokeLinecap="round" />
          </svg>
          <div className="hg-launch-sheen-clip"><div className="hg-launch-sheen" /></div>
        </div>
        <div className="hg-launch-wordmark"><span>HGhub</span><span className="hg-launch-word-x">X</span></div>
      </div>
    </div>;
  }

  return <div className={rootClass} role="dialog" aria-modal="true" aria-label={tr("app.hghubxLaunchAnimation")}
    onAnimationEnd={event => { if (event.target === event.currentTarget && event.animationName === "launch-exit") finish(); }}>
    <div className="hg-launch-drift" aria-hidden="true">
      {DRIFT_SPECS.map((s, idx) => (
        <span
          key={idx}
          className={s[7] ? "hg-launch-dot hg-launch-dot-warm" : "hg-launch-dot"}
          style={{
            left: `${s[0]}%`,
            width: `${s[1]}px`,
            height: `${s[1]}px`,
            animationDuration: s[2],
            animationDelay: s[3],
            "--dot-x": `${s[4]}px`,
            "--dot-end": `${s[5]}px`,
            "--dot-op": s[6],
          } as CSSProperties}
        />
      ))}
    </div>
    <div className="hg-launch-stage" aria-hidden="true">
      <div className="hg-launch-halo" />
      <div className="hg-launch-ring" />
      <div className="hg-launch-mark">
        <svg className="hg-launch-svg hg-launch-tile-layer" viewBox="0 0 64 64" fill="none">
          <defs>
            <clipPath id={`${uid}-clip`}><rect width="64" height="64" rx="17.455" /></clipPath>
            <linearGradient id={`${uid}-bg`} x1="6" y1="2" x2="58" y2="62" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#135c41" /><stop offset="0.52" stopColor="#093827" /><stop offset="1" stopColor="#041d15" />
            </linearGradient>
            <radialGradient id={`${uid}-glow`} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(46 28) rotate(130) scale(36 32)">
              <stop offset="0" stopColor="#ffd66b" stopOpacity="0.16" /><stop offset="0.55" stopColor="#1e7d57" stopOpacity="0.1" /><stop offset="1" stopColor="#041d15" stopOpacity="0" />
            </radialGradient>
          </defs>
          <g clipPath={`url(#${uid}-clip)`}>
            <rect width="64" height="64" fill={`url(#${uid}-bg)`} />
            <rect width="64" height="64" fill={`url(#${uid}-glow)`} />
            <circle cx="9.2" cy="29.5" r="1.15" fill="#ffffff" fillOpacity="0.34" />
            <circle cx="10.6" cy="50.5" r="0.9" fill="#ffffff" fillOpacity="0.28" />
            <circle cx="38.2" cy="11.2" r="0.95" fill="#fff2c2" fillOpacity="0.45" />
            <circle cx="53.6" cy="48.8" r="1.2" fill="#ffffff" fillOpacity="0.32" />
            <circle cx="24.2" cy="54.2" r="0.85" fill="#fff2c2" fillOpacity="0.3" />
          </g>
          <rect x=".65" y=".65" width="62.7" height="62.7" rx="16.8" stroke="#ffd86b" strokeOpacity=".28" strokeWidth=".9" />
        </svg>
        <svg className="hg-launch-svg hg-launch-glyph-layer" viewBox="0 0 64 64" fill="none">
          <defs>
            <linearGradient id={`${uid}-glyph`} x1="16" y1="14" x2="48" y2="48" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#bfefff" /><stop offset="1" stopColor="#5ec7ff" />
            </linearGradient>
            <linearGradient id={`${uid}-trim-g`} x1="14" y1="11" x2="14" y2="16" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#ffffff" /><stop offset="1" stopColor="#dcedf7" />
            </linearGradient>
          </defs>
          <g transform="translate(-2.909091 -2.909091) scale(1.4545455)" stroke={`url(#${uid}-glyph)`} strokeLinecap="round">
            <path d="M14 13v22" strokeWidth="4.4" />
            <path d="M14 24h10" strokeWidth="4.4" />
            <path d="M24 13v22" strokeWidth="4.4" />
            <path d="M31 17.5c3.2 0 5.5 2.6 5.5 6.5S34.2 30.5 31 30.5" strokeWidth="4" />
          </g>
          <path d="M28.5 15.8c0-2.05 1.55-3.45 3.5-3.45s3.5 1.4 3.5 3.45c-.75.5-1.45.2-2.25-.1-.85-.3-1.45.45-2.4.45-.85 0-1.55-.65-2.35-.35z" fill={`url(#${uid}-trim-g)`} />
        </svg>
        <svg className="hg-launch-svg hg-launch-accent-layer" viewBox="0 0 64 64" fill="none">
          <defs>
            <linearGradient id={`${uid}-gold`} x1="40" y1="12" x2="52" y2="38" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#fff0a6" /><stop offset="0.55" stopColor="#ffd45c" /><stop offset="1" stopColor="#eba12b" />
            </linearGradient>
          </defs>
          <path d="M40 27.2 46.3 31.9 40 36.6Z" fill={`url(#${uid}-gold)`} />
          <path d="M49.6 9.3v9.8M44.7 14.2h9.8" stroke="#fff2bd" strokeWidth="1.35" strokeLinecap="round" strokeOpacity="0.88" />
          <path d="M46.7 11.3 52.5 17.1M52.5 11.3 46.7 17.1" stroke={`url(#${uid}-gold)`} strokeWidth="2.9" strokeLinecap="round" />
          <circle cx="49.6" cy="14.2" r="1.45" fill="#fffdf2" />
        </svg>
        <svg className="hg-launch-svg hg-launch-cap-layer" viewBox="0 0 64 64" fill="none">
          <defs>
            <linearGradient id={`${uid}-cap`} x1="14" y1="4" x2="23" y2="14" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#ff4b5c" /><stop offset="0.58" stopColor="#d91c2f" /><stop offset="1" stopColor="#9e0e1d" />
            </linearGradient>
            <linearGradient id={`${uid}-trim`} x1="14" y1="11" x2="14" y2="16" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#ffffff" /><stop offset="1" stopColor="#dcedf7" />
            </linearGradient>
            <radialGradient id={`${uid}-orb`} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(24.5 8.1) rotate(45) scale(3.2)">
              <stop offset="0" stopColor="#ffffff" /><stop offset="1" stopColor="#d4e7f2" />
            </radialGradient>
          </defs>
          <path d="M13.5 14.3c2.5-.6 5.4-.6 7.8 0v2.1c-2.5-.5-5.3-.5-7.8 0z" fill="#031811" fillOpacity="0.48" />
          <path d="M12.9 12.6C13.3 7.5 15.9 4.3 18.9 4.3c2.4 0 4.5 1.5 5.9 3.8.35.55.15 1.35-.45 1.7-.75.45-1.75.15-2.4-.5-.55-.55-1.0-.7-1.25-.45-.3.3.05 1.65.85 3.75H12.9z" fill={`url(#${uid}-cap)`} />
          <path d="M15.1 11.4c.35-2.9 1.65-4.95 3.45-5.5" stroke="#ff99a4" strokeWidth="1.15" strokeLinecap="round" strokeOpacity="0.42" fill="none" />
          <rect x="12.1" y="11.6" width="10.2" height="3.55" rx="1.775" fill={`url(#${uid}-trim)`} />
          <path d="M20.8 13.7c.9-.75 2.05-.65 2.65.1-.75.55-1.85.55-2.65-.1z" fill="#20a467" />
          <circle cx="21.05" cy="13.9" r="0.9" fill="#ef283b" />
          <circle cx="22.15" cy="14.25" r="0.8" fill="#ff5464" />
          <circle cx="25.15" cy="8.85" r="2.25" fill={`url(#${uid}-orb)`} />
        </svg>
        <div className="hg-launch-sheen-clip"><div className="hg-launch-sheen" /></div>
      </div>
      <div className="hg-launch-wordmark"><span>HGhub</span><span className="hg-launch-word-x">X</span></div>
      <div className="hg-launch-spark-row" aria-hidden="true">
        <svg width="9" height="9" viewBox="0 0 12 12" fill="none"><path d="M6 0.5 7.3 4.7 11.5 6 7.3 7.3 6 11.5 4.7 7.3 0.5 6 4.7 4.7Z" fill="#ffd66b" fillOpacity="0.78" /></svg>
        <svg className="hg-launch-spark-center" width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M6 0.5 7.3 4.7 11.5 6 7.3 7.3 6 11.5 4.7 7.3 0.5 6 4.7 4.7Z" fill="#ffe79e" /></svg>
        <svg width="9" height="9" viewBox="0 0 12 12" fill="none"><path d="M6 0.5 7.3 4.7 11.5 6 7.3 7.3 6 11.5 4.7 7.3 0.5 6 4.7 4.7Z" fill="#ffd66b" fillOpacity="0.78" /></svg>
      </div>
    </div>
  </div>;
}

/** 首次使用：启动动画退场时垫入协议卡片，签署前不挂载任何业务内容。
 *  已同意过协议的用户：首帧先独占提交启动动画到合成线程，下一帧再并发挂载 App，
 *  待动画完成且底层界面就绪后平滑淡出，彻底消除首尾闪烁与主线程抢占掉帧。 */
export default function StartupGate({
  children,
  contentReady = true,
  registerBack,
}: {
  children: ReactNode;
  contentReady?: boolean;
  registerBack?: RegisterStartupBack;
}) {
  const [finished, setFinished] = useState(() => launchCompleted);
  const [agreed, setAgreed] = useState(() => hasAcceptedAgreement());
  const [mountChildren, setMountChildren] = useState(() => launchCompleted);
  const [showAgreement, setShowAgreement] = useState(() => launchCompleted);

  const finish = useCallback(() => {
    launchCompleted = true;
    releaseLaunchSurface();
    setShowAgreement(true);
    setMountChildren(true);
    setFinished(true);
  }, []);

  useLayoutEffect(() => {
    if (finished) releaseLaunchSurface();
  }, [finished]);

  useEffect(() => {
    if (!agreed || finished || mountChildren) return;
    const frame = window.requestAnimationFrame(() => {
      startTransition(() => setMountChildren(true));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [agreed, finished, mountChildren]);

  useEffect(() => {
    if (!agreed) void loadUsageAgreement();
  }, [agreed]);

  // Overlay branch only: while the reveal covers the already-mounted App, back
  // belongs to the animation (skip it); runBack() must not navigate beneath it.
  // Released on overlay unmount; StrictMode-safe via the idempotent release.
  useEffect(() => (agreed && !finished ? holdBackForStartup() : undefined), [agreed, finished]);

  if (!agreed) {
    return (
      <>
        {(finished || showAgreement) && (
          <Suspense fallback={null}>
            <UsageAgreement active={finished} onAccept={() => { setMountChildren(true); setAgreed(true); }} registerBack={registerBack} />
          </Suspense>
        )}
        {!finished && (
          <LaunchAnimation
            onFinish={finish}
            onExitStart={() => setShowAgreement(true)}
            contentReady
            registerBack={registerBack}
          />
        )}
      </>
    );
  }
  return (
    <>
      {(finished || mountChildren) && children}
      {!finished && <LaunchAnimation onFinish={finish} contentReady={contentReady} registerBack={registerBack} />}
    </>
  );
}
