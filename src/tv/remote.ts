import { useLayoutEffect, useRef } from "react";
import { addPluginListener } from "@tauri-apps/api/core";

export type RemoteDigit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";
export type RemoteKey = "up" | "down" | "left" | "right" | "confirm" | "back" | "menu" | "playPause" | "play" | "pause" | "next" | "previous" | RemoteDigit;
export type RemoteKeyMeta = { repeat?: boolean };
type Scope = { id: string; priority?: number; onKey: (key: RemoteKey, meta?: RemoteKeyMeta) => boolean | void };
type RemoteInterceptor = (key: RemoteKey | "tab" | "other") => boolean;
const scopes: Scope[] = [];
const activityListeners = new Set<() => void>();
const interceptors: RemoteInterceptor[] = [];
let installed = false, lastBack = -Infinity, lastContentLeftAt = -Infinity;
function notifyActivity() {
  for (const listener of [...activityListeners]) {
    try { listener(); } catch { /* ignore */ }
  }
}
function runInterceptors(key: RemoteKey | "tab" | "other"): boolean {
  for (const interceptor of [...interceptors].reverse()) {
    if (interceptor(key)) return true;
  }
  return false;
}
export function subscribeRemoteActivity(listener: () => void) {
  activityListeners.add(listener);
  return () => { activityListeners.delete(listener); };
}
/** Top-most remote key interceptor (runs before modals, Tab, long-press, and native Back). */
export function registerRemoteInterceptor(interceptor: RemoteInterceptor) {
  interceptors.push(interceptor);
  return () => { const index = interceptors.indexOf(interceptor); if (index >= 0) interceptors.splice(index, 1); };
}
const selector = '[data-tv-focus]:not(:disabled), .hg-agreement button:not(:disabled)';
const SCROLL_Y_SELECTOR = '.tv-page-scroll, .tv-detail-route, .tv-modal-body, .tv-settings-groups, .hg-agreement-scroll, .tv-agreement-review, .tv-pin-card, .qlb-scroll, [data-tv-scroll], [data-tv-scroll-id]';
const SCROLL_X_SELECTOR = '.tv-shelf-track, .tv-tabs-rail, .tv-page-scroll, [data-tv-scroll-id]';
const FOCUS_MAP_LIMIT = 32;
type FocusHint = { region: string; index: number };
let pendingFocusHint: { element: HTMLElement; region: string; index: number } | null = null;
const trackedModals = new Set<HTMLElement>();
let cachedRootFontSize = 0;
let cachedRootFontWidth = -1;

function rootFontSize(): number {
  const w = typeof window !== "undefined" ? window.innerWidth : 0;
  if (cachedRootFontSize > 0 && cachedRootFontWidth === w) return cachedRootFontSize;
  cachedRootFontWidth = w;
  cachedRootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return cachedRootFontSize;
}

function isHiddenContainer(element: HTMLElement): boolean {
  return element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true" || element.hasAttribute("inert") || element.style.display === "none";
}

function isHiddenWithin(element: HTMLElement, boundary: ParentNode): boolean {
  let cur: HTMLElement | null = element;
  while (cur && cur !== boundary) {
    if (isHiddenContainer(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function trackModalsInSubtree(node: Node): boolean {
  if (!(node instanceof HTMLElement)) return false;
  let changed = false;
  if (node.hasAttribute("data-tv-modal") && !trackedModals.has(node)) {
    trackedModals.add(node);
    changed = true;
  }
  if (node.childElementCount > 0) {
    const nested = node.querySelectorAll<HTMLElement>("[data-tv-modal]");
    for (let i = 0; i < nested.length; i++) {
      if (!trackedModals.has(nested[i])) {
        trackedModals.add(nested[i]);
        changed = true;
      }
    }
  }
  return changed;
}

function untrackModalsInSubtree(node: Node): boolean {
  if (!trackedModals.size || !(node instanceof HTMLElement)) return false;
  let changed = trackedModals.delete(node);
  for (const el of trackedModals) {
    if (!el.isConnected) {
      trackedModals.delete(el);
      changed = true;
    }
  }
  return changed;
}

/** Synchronously register a TV modal root so surface() sees it before MutationObserver flushes. */
export function registerModalElement(element: HTMLElement | null): () => void {
  if (!element) return () => {};
  trackedModals.add(element);
  return () => { trackedModals.delete(element); };
}

const visible = (element: HTMLElement | null) => !!element && !element.closest('[hidden], [aria-hidden="true"], [inert]') && element.getClientRects().length > 0;

function activeDocumentContainers(): HTMLElement[] | null {
  const app = document.querySelector<HTMLElement>(".tv-app");
  if (!app || isHiddenContainer(app)) return null;
  const roots: HTMLElement[] = [];
  const pushChildren = (container: HTMLElement) => {
    for (let i = 0; i < container.children.length; i++) {
      const child = container.children[i];
      if (!(child instanceof HTMLElement) || isHiddenContainer(child)) continue;
      if (child.classList.contains("tv-main-area")) {
        pushChildren(child);
      } else {
        roots.push(child);
      }
    }
  };
  pushChildren(app);
  const parent = app.parentElement;
  if (parent) {
    for (let i = 0; i < parent.children.length; i++) {
      const sibling = parent.children[i];
      if (sibling instanceof HTMLElement && sibling !== app && !isHiddenContainer(sibling)) {
        roots.push(sibling);
      }
    }
  }
  const rootEl = document.getElementById("root");
  for (let i = 0; i < document.body.children.length; i++) {
    const child = document.body.children[i];
    if (child instanceof HTMLElement && child !== rootEl && !child.contains(app) && !isHiddenContainer(child)) {
      roots.push(child);
    }
  }
  return roots;
}

export function focusables(root: ParentNode = document): HTMLElement[] {
  if (root === document) {
    const containers = activeDocumentContainers();
    if (containers) {
      const out: HTMLElement[] = [];
      for (let i = 0; i < containers.length; i++) {
        const container = containers[i];
        if (!visible(container)) continue;
        const list = container.querySelectorAll<HTMLElement>(selector);
        for (let j = 0; j < list.length; j++) {
          const el = list[j];
          if (!isHiddenWithin(el, container)) out.push(el);
        }
      }
      return out;
    }
  }
  if (root instanceof HTMLElement) {
    if (!visible(root)) return [];
    const list = root.querySelectorAll<HTMLElement>(selector);
    const out: HTMLElement[] = [];
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (!isHiddenWithin(el, root)) out.push(el);
    }
    return out;
  }
  const list = root.querySelectorAll<HTMLElement>(selector);
  const out: HTMLElement[] = [];
  for (let i = 0; i < list.length; i++) {
    const el = list[i];
    if (visible(el)) out.push(el);
  }
  return out;
}

function surface(): HTMLElement | Document {
  if (!installed) {
    return Array.from(document.querySelectorAll<HTMLElement>('[data-tv-modal]')).filter(visible).pop() || document;
  }
  if (!trackedModals.size) return document;
  let visibleModals: HTMLElement[] | null = null;
  for (const el of trackedModals) {
    if (!el.isConnected || !el.hasAttribute("data-tv-modal")) {
      trackedModals.delete(el);
      continue;
    }
    if (!visible(el)) continue;
    if (!visibleModals) visibleModals = [el];
    else visibleModals.push(el);
  }
  if (!visibleModals) return document;
  if (visibleModals.length === 1) return visibleModals[0];
  visibleModals.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  return visibleModals[visibleModals.length - 1];
}

function findScrollParent(element: HTMLElement, axis: "y" | "x"): HTMLElement | null {
  const matchSelector = axis === "y" ? SCROLL_Y_SELECTOR : SCROLL_X_SELECTOR;
  let parent = element.parentElement?.closest<HTMLElement>(matchSelector) ?? null;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    if (axis === "y" ? parent.scrollHeight > parent.clientHeight + 1 : parent.scrollWidth > parent.clientWidth + 1) {
      return parent;
    }
    parent = parent.parentElement?.closest<HTMLElement>(matchSelector) ?? null;
  }
  return null;
}

function findDirectSectionHeading(section: HTMLElement): HTMLElement | null {
  for (let i = 0; i < section.children.length; i++) {
    const child = section.children[i] as HTMLElement;
    const tag = child.tagName;
    if (tag === "H1" || tag === "H2" || tag === "H3" || child.classList.contains("tv-page-heading")) {
      return child;
    }
  }
  return null;
}

export function focusElement(element?: HTMLElement | null, hint?: FocusHint) {
  if (!element) return;
  if (!hint && !visible(element)) return;
  if (hint) {
    pendingFocusHint = { element, region: hint.region, index: hint.index };
  }
  try {
    element.focus({ preventScroll: true });
  } finally {
    pendingFocusHint = null;
  }
  const margin = rootFontSize();
  const scrollY = findScrollParent(element, "y");
  const scrollX = findScrollParent(element, "x");
  if (!scrollY && !scrollX) return;

  const section = scrollY ? element.closest<HTMLElement>(".tv-shelf, .tv-detail-episodes, section") : null;
  const heading = section && scrollY && scrollY.contains(section) ? findDirectSectionHeading(section) : null;
  const pageHeading = scrollY && scrollY.classList.contains("tv-page-scroll") ? findDirectSectionHeading(scrollY) : null;

  // Batched Read Phase: collect all layout geometry before any scroll write (no pre-read scrollIntoView).
  const er = element.getBoundingClientRect();
  const yr = scrollY ? scrollY.getBoundingClientRect() : null;
  const xr = scrollX ? (scrollX === scrollY ? yr : scrollX.getBoundingClientRect()) : null;
  const curScrollTop = scrollY ? scrollY.scrollTop : 0;
  const maxScrollTop = scrollY ? Math.max(0, scrollY.scrollHeight - scrollY.clientHeight) : 0;
  const curScrollLeft = scrollX ? scrollX.scrollLeft : 0;
  const maxScrollLeft = scrollX ? Math.max(0, scrollX.scrollWidth - scrollX.clientWidth) : 0;
  const hr = heading && !heading.closest('[hidden], [aria-hidden="true"], [inert]') ? heading.getBoundingClientRect() : null;
  const pr = pageHeading && !pageHeading.closest('[hidden], [aria-hidden="true"], [inert]') ? pageHeading.getBoundingClientRect() : null;

  let nextScrollTop = curScrollTop;
  let nextScrollLeft = curScrollLeft;
  let shiftY = 0;

  if (scrollY && yr) {
    if (er.top < yr.top + margin) {
      nextScrollTop = Math.max(0, curScrollTop - (yr.top + margin - er.top));
    } else if (er.bottom > yr.bottom - margin) {
      nextScrollTop = Math.min(maxScrollTop, curScrollTop + (er.bottom - (yr.bottom - margin)));
    }
    shiftY = curScrollTop - nextScrollTop;
  }
  if (scrollX && xr) {
    if (er.left < xr.left + margin) {
      nextScrollLeft = Math.max(0, curScrollLeft - (xr.left + margin - er.left));
    } else if (er.right > xr.right - margin) {
      nextScrollLeft = Math.min(maxScrollLeft, curScrollLeft + (er.right - (xr.right - margin)));
    }
  }

  if (scrollY && yr && nextScrollTop > 0) {
    if (hr && (hr.width > 0 || hr.height > 0)) {
      const eTop = er.top + shiftY;
      const eBottom = er.bottom + shiftY;
      const hTop = hr.top + shiftY;
      const hBottom = hr.bottom + shiftY;
      const nearSectionTop = eTop - hBottom < Math.max(er.height * 1.2, margin * 4);
      if (nearSectionTop && hTop < yr.top + margin * 0.5) {
        const delta = yr.top + margin - hTop;
        if (delta > 0 && eBottom + delta <= yr.bottom) {
          const updated = Math.max(0, nextScrollTop - delta);
          shiftY += nextScrollTop - updated;
          nextScrollTop = updated;
        }
      }
    }
    if (nextScrollTop > 0 && pr && (pr.width > 0 || pr.height > 0)) {
      const eBottom = er.bottom + shiftY;
      const pTop = pr.top + shiftY;
      const delta = yr.top - pTop;
      if (delta > 0 && eBottom + delta <= yr.bottom) {
        nextScrollTop = Math.max(0, nextScrollTop - delta);
      }
    }
  }

  // Single Write Phase.
  if (scrollY && nextScrollTop !== curScrollTop) scrollY.scrollTop = nextScrollTop;
  if (scrollX && nextScrollLeft !== curScrollLeft) scrollX.scrollLeft = nextScrollLeft;
}
export function registerRemoteScope(scope: Scope) { scopes.push(scope); return () => { const index = scopes.indexOf(scope); if (index >= 0) scopes.splice(index, 1); }; }
export function useRemoteScope(scope: Scope) {
  const ref = useRef(scope); ref.current = scope;
  useLayoutEffect(() => registerRemoteScope({ id: scope.id, priority: scope.priority, onKey: (key, meta) => ref.current.onKey(key, meta) }), [scope.id, scope.priority]);
}
export const registerStartupBack = (handler: () => void) => registerRemoteScope({ id: "startup", priority: 1000, onKey: key => { if (key === "back") { handler(); return true; } } });

// Explicit region/grid coordinates decide within rows; geometry is used only to
// choose between regions, never to reorder cards in a row or a five-column grid.
function navigate(key: RemoteKey, meta?: RemoteKeyMeta, surfaceRoot?: HTMLElement | Document) {
  const root = surfaceRoot ?? surface();
  const active = document.activeElement as HTMLElement | null;
  const activeValid = !!active && active !== root && typeof active.matches === "function"
    && visible(active) && root.contains(active) && active.matches(selector);
  if (!activeValid) {
    const all = focusables(root);
    focusElement(all[0]);
    return;
  }
  if (key === "confirm") { active.click(); return; }
  if (key !== "up" && key !== "down" && key !== "left" && key !== "right") return;
  if (active.hasAttribute("data-tv-scroll") && (key === "up" || key === "down")) {
    const next = active.scrollTop + (key === "down" ? 1 : -1) * active.clientHeight * .6;
    if (key === "up" && active.scrollTop > 0 || key === "down" && active.scrollTop + active.clientHeight < active.scrollHeight - 2) { active.scrollTop = next; return; }
  }
  const region = active.closest<HTMLElement>('[data-tv-region]');
  const peers = region ? focusables(region).filter(item => item.closest('[data-tv-region]') === region) : [];
  const index = peers.indexOf(active);
  const explicitColumns = Number(region?.dataset.tvColumns) || 0;
  let target = -1;
  if (index >= 0) {
    if (explicitColumns > 0) {
      const columns = explicitColumns;
      if (key === "left" && index % columns > 0) target = index - 1;
      if (key === "right" && index % columns < columns - 1 && index + 1 < peers.length) target = index + 1;
      if (key === "up" && index >= columns) target = index - columns;
      if (key === "down" && index + columns < peers.length) target = index + columns;
      // A short final row retains the nearest valid column.
      if (key === "down" && target < 0 && Math.floor(index / columns) < Math.floor((peers.length - 1) / columns)) target = peers.length - 1;
    } else {
      const aRect = active.getBoundingClientRect();
      const rowThreshold = Math.max(4, aRect.height * 0.5);
      if (key === "left" && index > 0) {
        const prevRect = peers[index - 1].getBoundingClientRect();
        if (Math.abs(prevRect.top - aRect.top) <= rowThreshold) target = index - 1;
      } else if (key === "right" && index + 1 < peers.length) {
        const nextRect = peers[index + 1].getBoundingClientRect();
        if (Math.abs(nextRect.top - aRect.top) <= rowThreshold) target = index + 1;
      } else if (key === "up" || key === "down") {
        // Wrapped flex regions without explicit data-tv-columns move between visual rows first.
        const axCenter = (aRect.left + aRect.right) / 2;
        const vSign = key === "up" ? -1 : 1;
        const rowCandidates = peers
          .filter(item => item !== active)
          .map(item => {
            const bRect = item.getBoundingClientRect();
            return {
              item,
              dy: (bRect.top - aRect.top) * vSign,
              dx: Math.abs((bRect.left + bRect.right) / 2 - axCenter),
            };
          })
          .filter(c => c.dy > rowThreshold);
        if (rowCandidates.length > 0) {
          const nearestDy = Math.min(...rowCandidates.map(c => c.dy));
          const sameRow = rowCandidates.filter(c => c.dy <= nearestDy + rowThreshold);
          sameRow.sort((u, v) => u.dx - v.dx || u.dy - v.dy);
          const chosenItem = sameRow[0].item;
          focusElement(chosenItem, region ? { region: region.dataset.tvRegion || "", index: peers.indexOf(chosenItem) } : undefined);
          return;
        }
      }
    }
  }
  if (target >= 0) {
    if (key === "left" && !active.closest("nav")) lastContentLeftAt = performance.now();
    focusElement(peers[target], region ? { region: region.dataset.tvRegion || "", index: target } : undefined);
    return;
  }
  const all = focusables(root);
  const a = active.getBoundingClientRect(), ax = (a.left + a.right) / 2, ay = (a.top + a.bottom) / 2;
  const horizontal = key === "left" || key === "right", sign = key === "left" || key === "up" ? -1 : 1;
  // Prevent held/rapid Left presses at a row's leading edge from spilling straight into the sidebar <nav>.
  const blockNavLeft = key === "left" && !active.closest("nav") && (Boolean(meta?.repeat) || performance.now() - lastContentLeftAt < 260);
  const candidates = all.filter(item => item !== active && (!region || item.closest('[data-tv-region]') !== region) && (!blockNavLeft || !item.closest("nav"))).map(item => {
    const b = item.getBoundingClientRect(), dx = (b.left + b.right) / 2 - ax, dy = (b.top + b.bottom) / 2 - ay;
    const forward = (horizontal ? dx : dy) * sign, across = Math.abs(horizontal ? dy : dx);
    return { item, forward, score: forward + across * 3 };
  }).filter(item => item.forward > 2).sort((a, b) => a.score - b.score);
  const chosen = candidates[0]?.item;
  if (chosen && key === "left" && !active.closest("nav") && !chosen.closest("nav")) {
    lastContentLeftAt = performance.now();
  }
  focusElement(chosen);
}
function dispatch(key: RemoteKey, meta?: RemoteKeyMeta, alreadyNotified = false) {
  if (key === "back") {
    const now = performance.now(), duplicate = now-lastBack<180;
    // A trailing gate suppresses a continuous native callback burst rather
    // than allowing one navigation every 180 ms throughout that burst.
    lastBack = now;
    if (duplicate) return;
  }
  if (!alreadyNotified) {
    notifyActivity();
    if (runInterceptors(key)) return;
  }
  pendingRestore = undefined; restoration++;
  const root = surface();
  const modal = root instanceof HTMLElement ? root.dataset.tvModal : undefined;
  // The topmost modal owns every key, including media keys. A player/page
  // handler must never execute beneath a dialog that only handles Back itself.
  const eligible = modal ? scopes.filter(scope => scope.id === modal || scope.id === "startup") : scopes;
  const ordered = eligible.map((scope,index)=>({scope,index})).sort((a,b)=>(b.scope.priority||0)-(a.scope.priority||0)||b.index-a.index);
  for (const {scope} of ordered) {
    if (scope.onKey(key, meta) === true) return;
  }
  navigate(key, meta, root);
}
const CONFIRM_LONG_PRESS_MS = 500;
const keys: Record<string, RemoteKey> = { ArrowUp:"up", ArrowDown:"down", ArrowLeft:"left", ArrowRight:"right", Enter:"confirm", " ":"confirm", Escape:"back", Backspace:"back", BrowserBack:"back", GoBack:"back", ContextMenu:"menu", F2:"menu", MediaPlayPause:"playPause", MediaPlay:"play", MediaPause:"pause", MediaTrackNext:"next", MediaTrackPrevious:"previous", ChannelUp:"next", ChannelDown:"previous", "0":"0", "1":"1", "2":"2", "3":"3", "4":"4", "5":"5", "6":"6", "7":"7", "8":"8", "9":"9" };
const keyCodeDigit = (code: number): RemoteDigit | undefined => (code >= 48 && code <= 57 ? String(code - 48) as RemoteDigit : code >= 96 && code <= 105 ? String(code - 96) as RemoteDigit : undefined);
const eventKey = (event: KeyboardEvent) => keys[event.key] || keyCodeDigit(event.keyCode) || ({ 23:"confirm", 4:"back", 461:"back", 82:"menu", 166:"next", 167:"previous", 179:"playPause" } as Record<number, RemoteKey>)[event.keyCode];
/** Exactly one keyboard listener and one native back subscription per WebView. */
export function installRemoteController() {
  if (installed) return; installed = true;
  const existingModals = document.querySelectorAll<HTMLElement>("[data-tv-modal]");
  for (let i = 0; i < existingModals.length; i++) trackedModals.add(existingModals[i]);
  const pressed = new Set<RemoteKey>();
  const onePerPress = new Set<RemoteKey>(["confirm","back","menu","playPause","play","pause","next","previous","0","1","2","3","4","5","6","7","8","9"]);
  let backReleased = -Infinity;
  let confirmHold: { element: HTMLElement; timer: number; fired: boolean } | null = null;
  const clearConfirmHold = () => {
    if (!confirmHold) return;
    window.clearTimeout(confirmHold.timer);
    confirmHold = null;
  };
  window.addEventListener("keydown", event => {
    const key = eventKey(event);
    if (!key && event.key !== "Tab") {
      notifyActivity();
      if (interceptors.length > 0 && runInterceptors("other")) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
      return;
    }
    event.preventDefault(); event.stopImmediatePropagation();
    notifyActivity();
    if (key && onePerPress.has(key)) {
      if (event.repeat || pressed.has(key)) return;
      pressed.add(key);
    }
    if (interceptors.length > 0 && runInterceptors(key ?? "tab")) {
      clearConfirmHold();
      if (key === "back") lastBack = performance.now();
      return;
    }
    if (!key) {
      clearConfirmHold();
      pendingRestore = undefined; restoration++;
      const all = focusables(surface()), index = all.indexOf(document.activeElement as HTMLElement);
      focusElement(all[(index + (event.shiftKey ? -1 : 1) + all.length) % all.length]); return;
    }
    if (key !== "confirm") clearConfirmHold();
    if (key === "confirm") {
      const active = document.activeElement as HTMLElement | null;
      if (active && visible(active) && surface().contains(active) && active.hasAttribute("data-tv-long-press")) {
        clearConfirmHold();
        const hold = {
          element: active,
          fired: false,
          timer: window.setTimeout(() => {
            if (confirmHold !== hold) return;
            hold.fired = true;
            if (document.activeElement === hold.element && visible(hold.element) && surface().contains(hold.element)) {
              hold.element.dispatchEvent(new CustomEvent("tv-long-press", { bubbles: true }));
            }
          }, CONFIRM_LONG_PRESS_MS),
        };
        confirmHold = hold;
        return;
      }
    }
    dispatch(key, { repeat: event.repeat }, true);
  }, true);
  window.addEventListener("keyup", event => {
    const key = eventKey(event);
    if (!onePerPress.has(key)) return;
    pressed.delete(key);
    if (key === "back") backReleased = performance.now();
    // Suppress the browser's keyup Space/Enter activation after our keydown click.
    event.preventDefault(); event.stopImmediatePropagation();
    if (key === "confirm" && confirmHold) {
      const hold = confirmHold;
      clearConfirmHold();
      if (!hold.fired && document.activeElement === hold.element && visible(hold.element) && surface().contains(hold.element)) {
        dispatch("confirm");
      }
    }
  }, true);
  window.addEventListener("blur", () => { pressed.clear(); clearConfirmHold(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) { pressed.clear(); clearConfirmHold(); } });
  void addPluginListener("app", "back-button", () => {
    if (pressed.has("back") || performance.now()-backReleased<180) return;
    dispatch("back");
  }).catch(() => {});
  // Repair a removed/blocked focused card using its old region and ordinal.
  let last: { region: string; index: number } | null = null;
  document.addEventListener("focusin", event => {
    const element = event.target as HTMLElement | null;
    if (!element || typeof element.closest !== "function") return;
    let regionName: string | undefined;
    let regionIndex = -1;
    if (pendingFocusHint && pendingFocusHint.element === element) {
      regionName = pendingFocusHint.region;
      regionIndex = pendingFocusHint.index;
      if (regionName) last = { region: regionName, index: regionIndex };
    } else {
      const region = element.closest<HTMLElement>('[data-tv-region]');
      regionName = region?.dataset.tvRegion;
      regionIndex = region ? focusables(region).indexOf(element) : -1;
      if (region) last = { region: regionName || "", index: regionIndex };
    }
    if (!element.closest("nav") && !element.closest("[data-tv-modal]") && typeof element.matches === "function" && element.matches(selector)) {
      const snap: FocusMemory = {
        id: element.dataset.tvFocus,
        region: regionName,
        index: Math.max(0, regionIndex),
        scroll: [],
      };
      lastContentFocus = { element, snap };
      if (currentPage) setLru(lastNonNavByPage, currentPage, snap);
    }
  });
  let repairRaf = 0;
  const runRepair = () => {
    repairRaf = 0;
    if (lastContentFocus && !lastContentFocus.element.isConnected) lastContentFocus = null;
    if (applyPendingRestore()) return;
    const root = trackedModals.size ? surface() : document;
    const active = document.activeElement as HTMLElement | null;
    // O(1) short-circuit when the currently focused control is still visible and valid.
    if (
      active
      && active !== document.body
      && active.isConnected
      && typeof active.matches === "function"
      && root.contains(active)
      && active.matches(selector)
      && visible(active)
    ) return;
    const regions = Array.from(root.querySelectorAll<HTMLElement>('[data-tv-region]'));
    const candidateRegion = regions.find(r => visible(r) && r.dataset.tvRegion === last?.region);
    const regionList = candidateRegion ? focusables(candidateRegion) : [];
    if (regionList.length > 0) {
      // A removed card keeps its ordinal only within that same non-empty region.
      const ordinal = Math.max(last?.index || 0, 0);
      const clamped = Math.min(ordinal, regionList.length - 1);
      focusElement(
        regionList[clamped] || regionList[0],
        candidateRegion ? { region: candidateRegion.dataset.tvRegion || "", index: clamped } : undefined,
      );
      return;
    }
    // Otherwise prefer non-<nav> content controls inside root before falling back to <nav>.
    const all = focusables(root);
    const nonNav = all.filter(el => !el.closest("nav"));
    const initial = nonNav.find(el => el.hasAttribute("data-tv-initial")) || all.find(el => el.hasAttribute("data-tv-initial"));
    focusElement(initial || nonNav[0] || all[0]);
  };
  const scheduleRepair = () => {
    if (repairRaf) return;
    repairRaf = window.requestAnimationFrame(runRepair);
  };
  new MutationObserver(records => {
    const active = document.activeElement as HTMLElement | null;
    let modalChanged = false;
    let hasRemovals = false;
    let activeAttrChanged = false;
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (record.type === "attributes") {
        if (record.attributeName === "data-tv-modal" && record.target instanceof HTMLElement) {
          modalChanged = true;
          if (record.target.hasAttribute("data-tv-modal")) trackedModals.add(record.target);
          else trackedModals.delete(record.target);
        } else if (active && record.target instanceof Node && (record.target === active || record.target.contains(active))) {
          activeAttrChanged = true;
        }
      } else if (record.type === "childList") {
        for (let j = 0; j < record.addedNodes.length; j++) {
          if (trackModalsInSubtree(record.addedNodes[j])) modalChanged = true;
        }
        if (record.removedNodes.length > 0) {
          hasRemovals = true;
          if (trackedModals.size) {
            for (let j = 0; j < record.removedNodes.length; j++) {
              if (untrackModalsInSubtree(record.removedNodes[j])) modalChanged = true;
            }
          }
        }
      }
    }
    if (lastContentFocus && !lastContentFocus.element.isConnected) lastContentFocus = null;
    if (applyPendingRestore()) {
      if (repairRaf) {
        window.cancelAnimationFrame(repairRaf);
        repairRaf = 0;
      }
      return;
    }
    // O(1) layout-free short-circuit when the focused control stays inside the active surface and valid;
    // pure unrelated node insertions cannot hide an already-focused control, avoiding sync getClientRects() reflows.
    if (
      active
      && active !== document.body
      && active.isConnected
      && typeof active.matches === "function"
      && active.matches(selector)
      && !modalChanged
      && !activeAttrChanged
      && !hasRemovals
      && !active.closest('[hidden], [aria-hidden="true"], [inert]')
    ) {
      if (!trackedModals.size) return;
      if (trackedModals.size === 1) {
        const onlyModal = trackedModals.values().next().value;
        if (onlyModal && onlyModal.isConnected && !onlyModal.closest('[hidden], [aria-hidden="true"], [inert]') && onlyModal.contains(active)) {
          return;
        }
      } else if (surface().contains(active)) {
        return;
      }
    }
    scheduleRepair();
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "disabled", "aria-hidden", "inert", "data-tv-modal"] });
}

type FocusMemory = { id?: string; region?: string; index: number; scroll: { id: string; top: number; left: number }[] };
const memories = new Map<string, FocusMemory>();
const lastNonNavByPage = new Map<string, FocusMemory>();
function setLru<K, V>(map: Map<K, V>, key: K, value: V, limit = FOCUS_MAP_LIMIT) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
let lastContentFocus: { element: HTMLElement; snap: FocusMemory } | null = null;
let currentPage = "";
let pendingRestore: { page: string; saved: FocusMemory; until: number } | undefined;
function captureScroll(): { id: string; top: number; left: number }[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-tv-scroll-id]'))
    .filter(el => !el.closest('[hidden]') && el.getClientRects().length > 0)
    .map(el => ({ id: el.dataset.tvScrollId!, top: el.scrollTop, left: el.scrollLeft }));
}
export function rememberFocus(page: string) {
  if (lastContentFocus && !lastContentFocus.element.isConnected) lastContentFocus = null;
  const root = surface();
  const active = document.activeElement as HTMLElement | null;
  const isContentControl = (el: HTMLElement | null): el is HTMLElement =>
    !!el && typeof el.closest === "function" && typeof el.matches === "function"
    && !el.closest("nav") && !el.closest("[data-tv-modal]") && el.matches(selector);
  if (isContentControl(active) && visible(active) && root.contains(active)) {
    const region = active.closest<HTMLElement>('[data-tv-region]');
    setLru(memories, page, {
      id: active.dataset.tvFocus,
      region: region?.dataset.tvRegion,
      index: region ? Math.max(0, focusables(region).indexOf(active)) : 0,
      scroll: captureScroll(),
    });
    return;
  }
  if (lastContentFocus && isContentControl(lastContentFocus.element) && lastContentFocus.element.isConnected && !lastContentFocus.element.closest("[hidden]")) {
    const el = lastContentFocus.element;
    const region = el.closest<HTMLElement>('[data-tv-region]');
    const idx = region ? focusables(region).indexOf(el) : -1;
    setLru(memories, page, {
      id: el.dataset.tvFocus,
      region: region?.dataset.tvRegion,
      index: idx >= 0 ? idx : lastContentFocus.snap.index,
      scroll: captureScroll(),
    });
    return;
  }
  const perPage = lastNonNavByPage.get(page);
  if (perPage) {
    const scroll = captureScroll();
    setLru(memories, page, { ...perPage, scroll: scroll.length ? scroll : perPage.scroll });
  }
}
function applyPendingRestore(): boolean {
  const pending = pendingRestore;
  if (!pending) return false;
  if (performance.now() > pending.until) { pendingRestore = undefined; return false; }
  const root = surface(), saved = pending.saved, all = focusables(root);
  const region = Array.from(root.querySelectorAll<HTMLElement>('[data-tv-region]')).find(el => visible(el) && el.dataset.tvRegion === saved.region);
  const peers = region ? focusables(region) : [];
  const exact = all.find(el => el.dataset.tvFocus === saved.id && (!saved.region || el.closest<HTMLElement>('[data-tv-region]')?.dataset.tvRegion === saved.region));
  const target = exact || peers[Math.min(Math.max(saved.index,0),peers.length-1)];
  if (!target) return false;
  for (const scroll of saved.scroll) { const el = Array.from(root.querySelectorAll<HTMLElement>('[data-tv-scroll-id]')).find(e => visible(e) && e.dataset.tvScrollId === scroll.id); if (el) { el.scrollTop = scroll.top; el.scrollLeft = scroll.left; } }
  pendingRestore = undefined;
  focusElement(target);
  return true;
}
export function focusContent(page: string): boolean {
  const root = surface();
  const nonNav = focusables(root).filter(el => !el.closest("nav"));
  if (!nonNav.length) return false;
  pendingRestore = undefined;
  restoration++;
  const saved = lastNonNavByPage.get(page) ?? memories.get(page);
  let target: HTMLElement | undefined;
  if (saved) {
    const exact = nonNav.find(
      el => el.dataset.tvFocus === saved.id && (!saved.region || el.closest<HTMLElement>('[data-tv-region]')?.dataset.tvRegion === saved.region),
    );
    if (exact) {
      target = exact;
    } else if (saved.region) {
      const region = Array.from(root.querySelectorAll<HTMLElement>('[data-tv-region]')).find(
        el => visible(el) && !el.closest("nav") && el.dataset.tvRegion === saved.region,
      );
      const peers = region ? focusables(region).filter(el => !el.closest("nav")) : [];
      if (peers.length) target = peers[Math.min(Math.max(saved.index, 0), peers.length - 1)];
    }
  }
  focusElement(target || nonNav.find(el => el.hasAttribute("data-tv-initial")) || nonNav[0]);
  return true;
}
let restoration = 0;
export function restoreFocus(page: string) {
  if (lastContentFocus && !lastContentFocus.element.isConnected) lastContentFocus = null;
  currentPage = page;
  const generation = ++restoration;
  const saved = memories.get(page);
  pendingRestore = saved ? { page, saved, until: performance.now()+15_000 } : undefined;
  const attempt = (allowNavFallback: boolean) => {
    if (generation !== restoration) return true;
    if (applyPendingRestore()) return true;
    if (saved) return false;
    const all = focusables(surface()), active = document.activeElement as HTMLElement;
    if (all.includes(active) && !active.closest('nav')) return true;
    // Keep pending restoration while asynchronously mounted cards arrive, but
    // any subsequent user key cancels it so late data never steals focus.
    const target = all.find(el=>el.hasAttribute("data-tv-initial")) || all.find(el=>!el.closest('nav')) || (allowNavFallback ? all[0] : undefined);
    if (!target) return false;
    focusElement(target);
    return !target.closest('nav');
  };
  if (attempt(false)) return;
  requestAnimationFrame(() => { attempt(true); });
}
