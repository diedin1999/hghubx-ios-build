import { isTv } from "../../../edition";
import { isAndroid, isHarmony } from "../../api/api";

const TOUCH_DELAY_MS = 110;
const TOUCH_MOVE_SLOP_SQ = 10 * 10;
// Slightly exceeds the 105ms fade-in keyframe (+1 frame at 60Hz) so adding `.is-fading`
// always transitions smoothly from full pressed opacity without forcing a sync layout flush.
const MIN_PRESS_MS = 135;
const FADE_OUT_MS = 225;
const PASSIVE: AddEventListenerOptions = { passive: true };

const surfaceHosts = new WeakMap<HTMLElement, HTMLSpanElement>();
let delegationInstalled = false;

type ActivePress = {
  pointerId: number;
  surface: HTMLElement;
  trigger: HTMLElement;
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  centered: boolean;
  touchTimer: number | null;
  wave: HTMLSpanElement | null;
  host: HTMLSpanElement | null;
  startedAt: number;
  moveAttached: boolean;
  leaveAttached: boolean;
};

let activePress: ActivePress | null = null;

function isAndroidMd3Runtime(): boolean {
  return (
    !isTv
    && isAndroid
    && !isHarmony
    && typeof document !== "undefined"
    && document.documentElement.dataset.appEdition !== "tv"
  );
}

function matchesMedia(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

function isElementDisabled(el: HTMLElement | null): boolean {
  if (!el) return false;
  return el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
}

function isSurfaceDisabled(surface: HTMLElement, trigger: HTMLElement): boolean {
  if (isElementDisabled(surface) || isElementDisabled(trigger)) return true;
  const button = surface.closest<HTMLButtonElement>("button");
  return button !== null && isElementDisabled(button);
}

function getOrCreateHost(surface: HTMLElement): HTMLSpanElement {
  const existing = surfaceHosts.get(surface);
  if (existing && existing.parentNode === surface) return existing;
  const host = document.createElement("span");
  host.className = "md3-ripple-host";
  host.setAttribute("aria-hidden", "true");
  surface.appendChild(host);
  surfaceHosts.set(surface, host);
  return host;
}

function cleanupWave(surface: HTMLElement, host: HTMLSpanElement, wave: HTMLSpanElement): void {
  if (wave.parentNode === host) {
    host.removeChild(wave);
  }
  if (host.childElementCount === 0) {
    if (host.parentNode) {
      host.parentNode.removeChild(host);
    }
    if (surfaceHosts.get(surface) === host) {
      surfaceHosts.delete(surface);
    }
  }
}

function scheduleFadeOut(
  surface: HTMLElement,
  host: HTMLSpanElement,
  wave: HTMLSpanElement,
  startedAt: number,
): void {
  const elapsed = Date.now() - startedAt;
  const delayMs = Math.max(0, MIN_PRESS_MS - elapsed);
  const startFade = () => {
    wave.classList.add("is-fading");
    window.setTimeout(() => cleanupWave(surface, host, wave), FADE_OUT_MS + 35);
  };
  if (delayMs > 0) {
    window.setTimeout(startFade, delayMs);
  } else {
    startFade();
  }
}

function launchWave(press: ActivePress): void {
  if (!press.surface.isConnected || matchesMedia("(forced-colors: active)")) return;
  const rect = press.surface.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const reducedMotion = matchesMedia("(prefers-reduced-motion: reduce)");
  const wave = document.createElement("span");
  wave.className = reducedMotion
    ? "md3-ripple-wave is-pressed is-reduced"
    : "md3-ripple-wave is-pressed";

  if (!reducedMotion) {
    const x = press.centered
      ? rect.width / 2
      : Math.max(0, Math.min(rect.width, press.clientX - rect.left));
    const y = press.centered
      ? rect.height / 2
      : Math.max(0, Math.min(rect.height, press.clientY - rect.top));
    const maxDist = Math.max(
      Math.hypot(x, y),
      Math.hypot(rect.width - x, y),
      Math.hypot(x, rect.height - y),
      Math.hypot(rect.width - x, rect.height - y),
    );
    const diameter = Math.min(Math.max(Math.ceil(maxDist * 2) + 8, 24), 1200);
    wave.style.width = `${diameter}px`;
    wave.style.height = `${diameter}px`;
    wave.style.left = `${x - diameter / 2}px`;
    wave.style.top = `${y - diameter / 2}px`;
  }

  const host = getOrCreateHost(press.surface);
  host.appendChild(wave);
  press.host = host;
  press.wave = wave;
  press.startedAt = Date.now();
}

function detachMoveListener(press: ActivePress): void {
  if (!press.moveAttached) return;
  press.moveAttached = false;
  window.removeEventListener("pointermove", onWindowPointerMove);
}

function detachTransientListeners(press: ActivePress): void {
  detachMoveListener(press);
  window.removeEventListener("pointerup", onWindowPointerUp);
  window.removeEventListener("pointercancel", onWindowPointerCancel);
  window.removeEventListener("blur", onWindowBlur);
  if (press.leaveAttached) {
    press.leaveAttached = false;
    press.trigger.removeEventListener("pointerleave", onTriggerPointerLeave);
  }
}

function finishActivePress(releaseWave: boolean): void {
  const press = activePress;
  if (!press) return;
  activePress = null;
  if (press.touchTimer !== null) {
    window.clearTimeout(press.touchTimer);
    press.touchTimer = null;
  }
  detachTransientListeners(press);
  if (releaseWave && press.wave && press.host) {
    scheduleFadeOut(press.surface, press.host, press.wave, press.startedAt);
  }
}

function onWindowPointerMove(event: PointerEvent): void {
  const press = activePress;
  if (!press || event.pointerId !== press.pointerId) return;
  const dx = event.clientX - press.startX;
  const dy = event.clientY - press.startY;
  if (dx * dx + dy * dy > TOUCH_MOVE_SLOP_SQ) {
    finishActivePress(false);
  }
}

function onWindowPointerUp(event: PointerEvent): void {
  const press = activePress;
  if (!press || event.pointerId !== press.pointerId) return;
  if (press.touchTimer !== null) {
    window.clearTimeout(press.touchTimer);
    press.touchTimer = null;
    if (!isSurfaceDisabled(press.surface, press.trigger)) {
      launchWave(press);
    }
  }
  finishActivePress(true);
}

function onWindowPointerCancel(event: PointerEvent): void {
  const press = activePress;
  if (!press || event.pointerId !== press.pointerId) return;
  finishActivePress(true);
}

function onWindowBlur(): void {
  finishActivePress(true);
}

function onTriggerPointerLeave(event: PointerEvent): void {
  const press = activePress;
  if (!press || event.pointerId !== press.pointerId) return;
  finishActivePress(true);
}

const NO_RIPPLE_CLASSES = [
  "ios-switch",
  "ios-overlay-backdrop",
  "ios-mobile-nav-item",
  "win-caption-tool",
  "ios-poster",
] as const;

function isImplicitButtonRippleTarget(el: HTMLElement): boolean {
  if (el.getAttribute("data-ui") !== "button") return false;
  if (el.getAttribute("role") === "switch") return false;
  for (let i = 0; i < NO_RIPPLE_CLASSES.length; i += 1) {
    if (el.classList.contains(NO_RIPPLE_CLASSES[i])) return false;
  }
  return true;
}

function resolveRippleTarget(target: EventTarget | null): {
  surface: HTMLElement;
  trigger: HTMLElement;
  centered: boolean;
} | null {
  let current: Element | null = target instanceof Element
    ? target
    : target instanceof Node
      ? target.parentElement
      : null;
  while (current) {
    if (current instanceof HTMLElement) {
      if (current.hasAttribute("data-md3-ripple-for")) {
        const forClass = current.getAttribute("data-md3-ripple-for");
        if (forClass) {
          const surface = current.querySelector<HTMLElement>(`.${forClass}`);
          if (surface) return { surface, trigger: current, centered: true };
        }
        return null;
      }
      if (current.hasAttribute("data-md3-ripple")) {
        const val = current.getAttribute("data-md3-ripple");
        if (val === "0" || val === "false") return null;
        return { surface: current, trigger: current, centered: false };
      }
      if (isImplicitButtonRippleTarget(current)) {
        return { surface: current, trigger: current, centered: false };
      }
    }
    current = current.parentElement;
  }
  return null;
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!event.isPrimary) return;
  if (event.pointerType === "mouse" && event.button !== 0) return;
  if (typeof document === "undefined" || !document.documentElement.classList.contains("theme-md3")) return;
  if (matchesMedia("(forced-colors: active)")) return;

  const resolved = resolveRippleTarget(event.target);
  if (!resolved) return;
  const { surface, trigger, centered } = resolved;
  if (isSurfaceDisabled(surface, trigger)) return;

  if (activePress) {
    finishActivePress(true);
  }

  const press: ActivePress = {
    pointerId: event.pointerId,
    surface,
    trigger,
    startX: event.clientX,
    startY: event.clientY,
    clientX: event.clientX,
    clientY: event.clientY,
    centered,
    touchTimer: null,
    wave: null,
    host: null,
    startedAt: 0,
    moveAttached: false,
    leaveAttached: false,
  };
  activePress = press;

  window.addEventListener("pointerup", onWindowPointerUp, PASSIVE);
  window.addEventListener("pointercancel", onWindowPointerCancel, PASSIVE);
  window.addEventListener("blur", onWindowBlur, PASSIVE);

  if (event.pointerType === "touch") {
    press.moveAttached = true;
    window.addEventListener("pointermove", onWindowPointerMove, PASSIVE);
    press.touchTimer = window.setTimeout(() => {
      if (activePress !== press) return;
      press.touchTimer = null;
      detachMoveListener(press);
      if (isSurfaceDisabled(press.surface, press.trigger)) {
        finishActivePress(false);
        return;
      }
      launchWave(press);
    }, TOUCH_DELAY_MS);
    return;
  }

  press.leaveAttached = true;
  trigger.addEventListener("pointerleave", onTriggerPointerLeave, PASSIVE);
  launchWave(press);
}

/**
 * Install the single document-level delegated MD3 touch ripple listener on standard Android.
 * Non-Android platforms and Android TV return immediately with zero DOM nodes or listeners.
 */
export function installMd3RippleDelegation(): void {
  if (delegationInstalled || typeof window === "undefined" || !isAndroidMd3Runtime()) return;
  delegationInstalled = true;
  document.addEventListener("pointerdown", onDocumentPointerDown, PASSIVE);
}
