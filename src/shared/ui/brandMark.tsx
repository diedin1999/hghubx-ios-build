import { useEffect, useId, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { platform } from "../api/api";

const ALT_MARK_PATHS = {
  hPillarLeft: "M14 13v22M14 24h10M24 13v22",
  dArc: "M31 17.5c3.2 0 5.5 2.6 5.5 6.5S34.2 30.5 31 30.5",
  playTri: "M40 27.2 46.3 31.9 40 36.6Z",
  xDiag: "M46.7 11.3 52.5 17.1M52.5 11.3 46.7 17.1",
  xAxis: "M49.6 9.3v9.8M44.7 14.2h9.8",
  rightCrest:
    "M28.5 15.8c0-2.05 1.55-3.45 3.5-3.45s3.5 1.4 3.5 3.45c-.75.5-1.45.2-2.25-.1-.85-.3-1.45.45-2.4.45-.85 0-1.55-.65-2.35-.35z",
  capShadow: "M13.5 14.3c2.5-.6 5.4-.6 7.8 0v2.1c-2.5-.5-5.3-.5-7.8 0z",
  capBody:
    "M12.9 12.6C13.3 7.5 15.9 4.3 18.9 4.3c2.4 0 4.5 1.5 5.9 3.8.35.55.15 1.35-.45 1.7-.75.45-1.75.15-2.4-.5-.55-.55-1.0-.7-1.25-.45-.3.3.05 1.65.85 3.75H12.9z",
  capHighlight: "M15.1 11.4c.35-2.9 1.65-4.95 3.45-5.5",
  leafAccent: "M20.8 13.7c.9-.75 2.05-.65 2.65.1-.75.55-1.85.55-2.65-.1z",
} as const;

const MICRO_DOTS = [
  { cx: 9.2, cy: 29.5, r: 1.15, fill: "#ffffff", op: 0.34 },
  { cx: 10.6, cy: 50.5, r: 0.9, fill: "#ffffff", op: 0.28 },
  { cx: 38.2, cy: 11.2, r: 0.95, fill: "#fff2c2", op: 0.45 },
  { cx: 53.6, cy: 48.8, r: 1.2, fill: "#ffffff", op: 0.32 },
  { cx: 24.2, cy: 54.2, r: 0.85, fill: "#fff2c2", op: 0.3 },
] as const;

/** Determine whether the alternate brand mark rendering window is currently active. */
export function isAltMarkWindow(now: Date = new Date()): boolean {
  const m = now.getMonth();
  const d = now.getDate();
  return m === 11 && (d === 24 || d === 25);
}

const windowSubscribers = new Set<() => void>();
let cachedAltWindow = isAltMarkWindow();
let midnightTimer: number | null = null;
let visibilityBound = false;

function refreshAltWindow(): void {
  const next = isAltMarkWindow();
  if (next !== cachedAltWindow) {
    cachedAltWindow = next;
    for (const cb of windowSubscribers) cb();
  }
  scheduleMidnightCheck();
}

function scheduleMidnightCheck(): void {
  if (typeof window === "undefined") return;
  if (midnightTimer !== null) {
    window.clearTimeout(midnightTimer);
    midnightTimer = null;
  }
  if (windowSubscribers.size === 0) return;
  const now = new Date();
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 500);
  const delay = Math.min(Math.max(nextMidnight.getTime() - now.getTime(), 1000), 86_400_500);
  midnightTimer = window.setTimeout(refreshAltWindow, delay);
}

function handleVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "visible") {
    refreshAltWindow();
  }
}

/** Subscribe reactively to local date boundary changes for the alternate brand mark. */
export function useAltMarkWindow(): boolean {
  const [active, setActive] = useState<boolean>(() => {
    cachedAltWindow = isAltMarkWindow();
    return cachedAltWindow;
  });

  useEffect(() => {
    const sync = () => setActive(cachedAltWindow);
    windowSubscribers.add(sync);
    cachedAltWindow = isAltMarkWindow();
    sync();
    scheduleMidnightCheck();
    if (!visibilityBound && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
      visibilityBound = true;
    }
    return () => {
      windowSubscribers.delete(sync);
      if (windowSubscribers.size === 0) {
        if (midnightTimer !== null && typeof window !== "undefined") {
          window.clearTimeout(midnightTimer);
          midnightTimer = null;
        }
        if (visibilityBound && typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", handleVisibilityChange);
          visibilityBound = false;
        }
      }
    };
  }, []);

  return active;
}

/** Unified 64x64 brand mark SVG used by navigation, shell titlebar, and settings panels. */
export function BrandMarkSvg({
  size = 28,
  className = "",
  idPrefix = "brand-mark",
}: {
  size?: number;
  className?: string;
  idPrefix?: string;
}) {
  const alt = useAltMarkWindow();
  const uid = `${idPrefix}-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  if (!alt) {
    const gradId = `${uid}-bg`;
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" className={className} aria-hidden>
        <defs>
          <linearGradient id={gradId} x1="4" y1="0" x2="60" y2="64" gradientUnits="userSpaceOnUse">
            <stop stopColor="#06465b" />
            <stop offset="1" stopColor="#002837" />
          </linearGradient>
        </defs>
        <rect width="64" height="64" rx="17.455" fill={`url(#${gradId})`} />
        <rect x=".65" y=".65" width="62.7" height="62.7" rx="16.8" fill="none" stroke="#60cdff" strokeOpacity=".14" strokeWidth=".8" />
        <g transform="translate(-2.909091 -2.909091) scale(1.4545455)">
          <path d={ALT_MARK_PATHS.hPillarLeft} stroke="#60cdff" strokeWidth="4.4" strokeLinecap="round" fill="none" />
          <path d={ALT_MARK_PATHS.dArc} stroke="#60cdff" strokeWidth="4" strokeLinecap="round" fill="none" />
        </g>
        <path d={ALT_MARK_PATHS.playTri} fill="#b1f5dc" />
        <path d={ALT_MARK_PATHS.xDiag} stroke="#b1f5dc" strokeWidth="2.9" strokeLinecap="round" />
      </svg>
    );
  }

  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" className={className} aria-hidden>
      <defs>
        <clipPath id={`${uid}-clip`}>
          <rect width="64" height="64" rx="17.455" />
        </clipPath>
        <linearGradient id={`${uid}-bg`} x1="6" y1="2" x2="58" y2="62" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#135c41" />
          <stop offset="0.52" stopColor="#093827" />
          <stop offset="1" stopColor="#041d15" />
        </linearGradient>
        <radialGradient id={`${uid}-glow`} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(46 28) rotate(130) scale(36 32)">
          <stop offset="0" stopColor="#ffd66b" stopOpacity="0.16" />
          <stop offset="0.55" stopColor="#1e7d57" stopOpacity="0.1" />
          <stop offset="1" stopColor="#041d15" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-glyph`} x1="16" y1="14" x2="48" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#bfefff" />
          <stop offset="1" stopColor="#5ec7ff" />
        </linearGradient>
        <linearGradient id={`${uid}-gold`} x1="40" y1="12" x2="52" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#fff0a6" />
          <stop offset="0.55" stopColor="#ffd45c" />
          <stop offset="1" stopColor="#eba12b" />
        </linearGradient>
        <linearGradient id={`${uid}-cap`} x1="14" y1="4" x2="23" y2="14" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#ff4b5c" />
          <stop offset="0.58" stopColor="#d91c2f" />
          <stop offset="1" stopColor="#9e0e1d" />
        </linearGradient>
        <linearGradient id={`${uid}-trim`} x1="14" y1="11" x2="14" y2="16" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#dcedf7" />
        </linearGradient>
        <radialGradient id={`${uid}-orb`} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(24.5 8.1) rotate(45) scale(3.2)">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#d4e7f2" />
        </radialGradient>
      </defs>
      <g clipPath={`url(#${uid}-clip)`}>
        <rect width="64" height="64" fill={`url(#${uid}-bg)`} />
        <rect width="64" height="64" fill={`url(#${uid}-glow)`} />
        {MICRO_DOTS.map((d, i) => (
          <circle key={i} cx={d.cx} cy={d.cy} r={d.r} fill={d.fill} fillOpacity={d.op} />
        ))}
      </g>
      <rect x=".65" y=".65" width="62.7" height="62.7" rx="16.8" fill="none" stroke="#ffd86b" strokeOpacity=".28" strokeWidth=".9" />
      <g transform="translate(-2.909091 -2.909091) scale(1.4545455)">
        <path d={ALT_MARK_PATHS.hPillarLeft} stroke={`url(#${uid}-glyph)`} strokeWidth="4.4" strokeLinecap="round" fill="none" />
        <path d={ALT_MARK_PATHS.dArc} stroke={`url(#${uid}-glyph)`} strokeWidth="4" strokeLinecap="round" fill="none" />
      </g>
      <path d={ALT_MARK_PATHS.rightCrest} fill={`url(#${uid}-trim)`} />
      <path d={ALT_MARK_PATHS.playTri} fill={`url(#${uid}-gold)`} />
      <path d={ALT_MARK_PATHS.xAxis} stroke="#fff2bd" strokeWidth="1.35" strokeLinecap="round" strokeOpacity="0.88" />
      <path d={ALT_MARK_PATHS.xDiag} stroke={`url(#${uid}-gold)`} strokeWidth="2.9" strokeLinecap="round" />
      <circle cx="49.6" cy="14.2" r="1.45" fill="#fffdf2" />
      <g>
        <path d={ALT_MARK_PATHS.capShadow} fill="#031811" fillOpacity="0.48" />
        <path d={ALT_MARK_PATHS.capBody} fill={`url(#${uid}-cap)`} />
        <path d={ALT_MARK_PATHS.capHighlight} stroke="#ff99a4" strokeWidth="1.15" strokeLinecap="round" strokeOpacity="0.42" fill="none" />
        <rect x="12.1" y="11.6" width="10.2" height="3.55" rx="1.775" fill={`url(#${uid}-trim)`} />
        <path d={ALT_MARK_PATHS.leafAccent} fill="#20a467" />
        <circle cx="21.05" cy="13.9" r="0.9" fill="#ef283b" />
        <circle cx="22.15" cy="14.25" r="0.8" fill="#ff5464" />
        <circle cx="25.15" cy="8.85" r="2.25" fill={`url(#${uid}-orb)`} />
      </g>
    </svg>
  );
}

/** Build standalone SVG markup with explicit pixel dimensions for offscreen rasterization. */
export function buildAltMarkSvgMarkup(px: number): string {
  const dots = MICRO_DOTS.map(
    (d) => `<circle cx="${d.cx}" cy="${d.cy}" r="${d.r}" fill="${d.fill}" fill-opacity="${d.op}" />`,
  ).join("");
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 64 64" fill="none">`,
    `<defs>`,
    `<clipPath id="am-clip"><rect width="64" height="64" rx="17.455" /></clipPath>`,
    `<linearGradient id="am-bg" x1="6" y1="2" x2="58" y2="62" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0" stop-color="#135c41" /><stop offset="0.52" stop-color="#093827" /><stop offset="1" stop-color="#041d15" />`,
    `</linearGradient>`,
    `<radialGradient id="am-glow" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(46 28) rotate(130) scale(36 32)">`,
    `<stop offset="0" stop-color="#ffd66b" stop-opacity="0.16" /><stop offset="0.55" stop-color="#1e7d57" stop-opacity="0.1" /><stop offset="1" stop-color="#041d15" stop-opacity="0" />`,
    `</radialGradient>`,
    `<linearGradient id="am-glyph" x1="16" y1="14" x2="48" y2="48" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0" stop-color="#bfefff" /><stop offset="1" stop-color="#5ec7ff" />`,
    `</linearGradient>`,
    `<linearGradient id="am-gold" x1="40" y1="12" x2="52" y2="38" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0" stop-color="#fff0a6" /><stop offset="0.55" stop-color="#ffd45c" /><stop offset="1" stop-color="#eba12b" />`,
    `</linearGradient>`,
    `<linearGradient id="am-cap" x1="14" y1="4" x2="23" y2="14" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0" stop-color="#ff4b5c" /><stop offset="0.58" stop-color="#d91c2f" /><stop offset="1" stop-color="#9e0e1d" />`,
    `</linearGradient>`,
    `<linearGradient id="am-trim" x1="14" y1="11" x2="14" y2="16" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0" stop-color="#ffffff" /><stop offset="1" stop-color="#dcedf7" />`,
    `</linearGradient>`,
    `<radialGradient id="am-orb" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(24.5 8.1) rotate(45) scale(3.2)">`,
    `<stop offset="0" stop-color="#ffffff" /><stop offset="1" stop-color="#d4e7f2" />`,
    `</radialGradient>`,
    `</defs>`,
    `<g clip-path="url(#am-clip)">`,
    `<rect width="64" height="64" fill="url(#am-bg)" />`,
    `<rect width="64" height="64" fill="url(#am-glow)" />`,
    dots,
    `</g>`,
    `<rect x=".65" y=".65" width="62.7" height="62.7" rx="16.8" fill="none" stroke="#ffd86b" stroke-opacity=".28" stroke-width=".9" />`,
    `<g transform="translate(-2.909091 -2.909091) scale(1.4545455)">`,
    `<path d="${ALT_MARK_PATHS.hPillarLeft}" stroke="url(#am-glyph)" stroke-width="4.4" stroke-linecap="round" fill="none" />`,
    `<path d="${ALT_MARK_PATHS.dArc}" stroke="url(#am-glyph)" stroke-width="4" stroke-linecap="round" fill="none" />`,
    `</g>`,
    `<path d="${ALT_MARK_PATHS.rightCrest}" fill="url(#am-trim)" />`,
    `<path d="${ALT_MARK_PATHS.playTri}" fill="url(#am-gold)" />`,
    `<path d="${ALT_MARK_PATHS.xAxis}" stroke="#fff2bd" stroke-width="1.35" stroke-linecap="round" stroke-opacity="0.88" />`,
    `<path d="${ALT_MARK_PATHS.xDiag}" stroke="url(#am-gold)" stroke-width="2.9" stroke-linecap="round" />`,
    `<circle cx="49.6" cy="14.2" r="1.45" fill="#fffdf2" />`,
    `<g>`,
    `<path d="${ALT_MARK_PATHS.capShadow}" fill="#031811" fill-opacity="0.48" />`,
    `<path d="${ALT_MARK_PATHS.capBody}" fill="url(#am-cap)" />`,
    `<path d="${ALT_MARK_PATHS.capHighlight}" stroke="#ff99a4" stroke-width="1.15" stroke-linecap="round" stroke-opacity="0.42" fill="none" />`,
    `<rect x="12.1" y="11.6" width="10.2" height="3.55" rx="1.775" fill="url(#am-trim)" />`,
    `<path d="${ALT_MARK_PATHS.leafAccent}" fill="#20a467" />`,
    `<circle cx="21.05" cy="13.9" r="0.9" fill="#ef283b" />`,
    `<circle cx="22.15" cy="14.25" r="0.8" fill="#ff5464" />`,
    `<circle cx="25.15" cy="8.85" r="2.25" fill="url(#am-orb)" />`,
    `</g>`,
    `</svg>`,
  ].join("");
}

let appliedAlt = false;
let syncSeq = 0;

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Sync desktop taskbar/window/Dock icon bitmap from offscreen canvas when active. */
export function useDesktopSurfaceIconSync(): void {
  const alt = useAltMarkWindow();

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    if (platform !== "windows" && platform !== "macos" && platform !== "linux") return;

    if (!alt) {
      if (!appliedAlt) return;
      const seq = ++syncSeq;
      invoke("sync_window_surface_icon", {
        rgbaBase64: null,
        pngBase64: null,
        width: 0,
        height: 0,
      })
        .then(() => {
          if (seq === syncSeq) appliedAlt = false;
        })
        .catch(() => {});
      return;
    }

    if (appliedAlt) return;
    const seq = ++syncSeq;
    const size = platform === "macos" ? 256 : 128;

    try {
      const markup = buildAltMarkSvgMarkup(size);
      const img = new Image();
      img.onload = () => {
        if (seq !== syncSeq) return;
        try {
          const canvas = document.createElement("canvas");
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext("2d");
          if (!ctx) return;
          ctx.clearRect(0, 0, size, size);
          ctx.drawImage(img, 0, 0, size, size);

          if (platform === "macos") {
            const prefix = "data:image/png;base64,";
            const dataUrl = canvas.toDataURL("image/png");
            const pngBase64 = dataUrl.startsWith(prefix) ? dataUrl.slice(prefix.length) : "";
            if (!pngBase64) return;
            invoke("sync_window_surface_icon", {
              rgbaBase64: null,
              pngBase64,
              width: size,
              height: size,
            })
              .then(() => {
                if (seq === syncSeq) appliedAlt = true;
              })
              .catch(() => {});
            return;
          }

          const rgba = ctx.getImageData(0, 0, size, size).data;
          const rgbaBase64 = uint8ToBase64(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength));
          invoke("sync_window_surface_icon", {
            rgbaBase64,
            pngBase64: null,
            width: size,
            height: size,
          })
            .then(() => {
              if (seq === syncSeq) appliedAlt = true;
            })
            .catch(() => {});
        } catch {
          // Non-fatal fallback: retain default shell icon.
        }
      };
      img.onerror = () => {};
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
    } catch {
      // Non-fatal fallback: retain default shell icon.
    }
  }, [alt]);
}
