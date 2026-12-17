import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { platform } from "../../api/api";
import { Button } from "./controls";
import { registerOverlayBack } from "../../lib/back";
import { getFullscreenElement } from "../../lib/fullscreen";
import { tr } from "../../i18n";

type DialogTitleContextValue = {
  titleId: string;
  registerTitle: (id: string) => () => void;
};
const DialogTitleContext = createContext<DialogTitleContextValue | null>(null);

/** Bind a semantic dialog heading (e.g. DialogHeader <h2>) to its enclosing Modal/Sheet aria-labelledby. */
export function useDialogTitle(explicitId?: string): string {
  const ctx = useContext(DialogTitleContext);
  const fallbackId = useId();
  const resolvedId = explicitId ?? ctx?.titleId ?? fallbackId;
  useEffect(() => ctx?.registerTitle(resolvedId), [ctx, resolvedId]);
  return resolvedId;
}

type Layer = { token: symbol; ancestors: symbol[]; element: HTMLElement; panel: HTMLElement; previous: HTMLElement | null; lastFocus: HTMLElement | null };
const LayerContext = createContext<symbol[]>([]);
const layers: Layer[] = [];
const previousInert = new Map<HTMLElement, boolean>();
let backgroundObserver: MutationObserver | null = null;
const observedBackgroundParents = new Set<HTMLElement>();
const topLayer = () => layers[layers.length - 1];
const available = (element: HTMLElement) => element.isConnected && !!element.getClientRects().length
  && !["hidden", "collapse"].includes(getComputedStyle(element).visibility)
  && !element.matches(":disabled") && !element.closest('[inert], [hidden], [aria-hidden="true"]');
const focusable = (element: HTMLElement) => [...element.querySelectorAll<HTMLElement>(
  'button, input, textarea, select, a[href], area[href], summary, [tabindex], [contenteditable="true"], audio[controls], video[controls]',
)].filter(el => el.tabIndex >= 0 && available(el)).sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));

function focusLayer(layer: Layer, initial = false) {
  const preferred = initial ? layer.panel.querySelector<HTMLElement>("[data-autofocus]") : layer.lastFocus;
  const target = preferred && available(preferred) ? preferred : focusable(layer.panel)[0];
  target?.focus({ preventScroll: true });
  if (!layer.panel.contains(document.activeElement)) layer.panel.focus({ preventScroll: true });
}

function syncBackground() {
  const top = topLayer();
  const blocked = new Set<HTMLElement>();
  // A fullscreen portal can use a different host: cover siblings along its entire path.
  let child: HTMLElement | null = top?.element ?? null;
  while (child?.parentElement) {
    const parent: HTMLElement = child.parentElement;
    for (const sibling of parent.children) {
      if (sibling instanceof HTMLElement && sibling !== child) blocked.add(sibling);
    }
    if (parent === document.body) break;
    child = parent;
  }
  for (const [element, value] of previousInert) {
    if (!blocked.has(element)) {
      element.inert = element.classList.contains("ios-overlay") ? element.classList.contains("is-closing") : value;
      previousInert.delete(element);
    }
  }
  for (const element of blocked) {
    if (!previousInert.has(element)) previousInert.set(element, element.inert);
    element.inert = true;
  }
  layers.forEach((layer, index) => layer.element.style.setProperty("--ios-overlay-order", String(index)));
  if (!top) {
    backgroundObserver?.disconnect();
    backgroundObserver = null;
    observedBackgroundParents.clear();
    return;
  }
  const nextParents = new Set<HTMLElement>();
  for (let el = top.element.parentElement; el; el = el.parentElement) {
    nextParents.add(el);
    if (el === document.body) break;
  }
  const sameParents =
    backgroundObserver !== null &&
    observedBackgroundParents.size === nextParents.size &&
    Array.from(nextParents).every((el) => observedBackgroundParents.has(el));
  if (!sameParents) {
    backgroundObserver?.disconnect();
    observedBackgroundParents.clear();
    // Observe direct children along the portal ancestor chain only (no subtree:true wakeups from inside the open dialog).
    backgroundObserver = new MutationObserver(() => syncBackground());
    for (const parent of nextParents) {
      backgroundObserver.observe(parent, { childList: true });
      observedBackgroundParents.add(parent);
    }
  }
}

function activeLandscapeHost(): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(".player-root.fs-landscape")) {
    if (el.inert || el.getAttribute("aria-hidden") === "true") continue;
    if (!el.getClientRects().length) continue;
    if (el.closest("[hidden], .hidden, [inert]")) continue;
    return el;
  }
  return null;
}

export type SheetVariant = "companion" | "dialog";

function DialogFrame({ open, onClose, children, kind, sheetVariant, width, label, labelledBy, describedBy, z, className, avoidNativeKeyboard, dismissible = true, confirmDialog = false }: {
  open: boolean; onClose: () => void; children: ReactNode;
  kind: "modal" | "sheet" | "guide"; sheetVariant?: SheetVariant; width?: number; label: string; labelledBy?: string; describedBy?: string; z?: string; className?: string; avoidNativeKeyboard?: boolean; dismissible?: boolean; confirmDialog?: boolean;
}) {
  const [mounted, setMounted] = useState(open);
  const active = open || mounted;
  const defaultTitleId = useId();
  const [registeredTitleId, setRegisteredTitleId] = useState<string | null>(null);
  const registerTitle = useCallback((id: string) => {
    setRegisteredTitleId(id);
    return () => setRegisteredTitleId(current => (current === id ? null : current));
  }, []);
  const titleContext = useMemo(() => ({ titleId: defaultTitleId, registerTitle }), [defaultTitleId, registerTitle]);
  const activeLabelledBy = labelledBy ?? registeredTitleId ?? undefined;
  const ref = useRef<HTMLDivElement>(null);
  const autoFocusPrevious = useRef<HTMLElement | null>(null);
  const token = useRef(Symbol()).current;
  const ancestors = useContext(LayerContext);
  const descendants = useMemo(() => [...ancestors, token], [ancestors, token]);
  const close = useRef(onClose);
  close.current = onClose;
  const canDismiss = useRef(dismissible);
  canDismiss.current = dismissible;
  const host = active
    ? (getFullscreenElement() ?? activeLandscapeHost() ?? document.getElementById("root") ?? document.body)
    : null;
  useEffect(() => {
    if (open) { setMounted(true); return; }
    if (!mounted) return;
    const motion = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timeout = setTimeout(() => setMounted(false), motion ? 180 : 0);
    return () => clearTimeout(timeout);
  }, [open, mounted]);
  useLayoutEffect(() => {
    if (!mounted) return;
    const panel = ref.current?.querySelector<HTMLElement>("[role=dialog]");
    if (!panel) return;
    const syncSheetBody = () => {
      const panelChildren = Array.from(panel.children);
      const hasSheetBody = panelChildren.some(child => child.hasAttribute("data-sheet-body"));
      panel.classList.toggle("ios-dialog-sheet-scroll", hasSheetBody);
      const hasWideBody = panelChildren.some(
        child => child.classList.contains("lan-root") || child.classList.contains("src-panel-root"),
      );
      panel.classList.toggle("ios-dialog-wide", hasWideBody);
    };
    syncSheetBody();
    if (typeof MutationObserver === "undefined") return;
    const mo = new MutationObserver(syncSheetBody);
    mo.observe(panel, { childList: true });
    return () => mo.disconnect();
  }, [mounted, open]);
  useLayoutEffect(() => {
    if (!open || !mounted || !avoidNativeKeyboard || typeof ResizeObserver === "undefined") return;
    const panel = ref.current?.querySelector<HTMLElement>("[role=dialog]");
    if (!panel) return;
    let height = panel.clientHeight;
    const findScroller = (field: HTMLElement): HTMLElement => {
      let node: HTMLElement | null = field.parentElement;
      while (node && node !== panel) {
        const style = getComputedStyle(node);
        const canScrollY = (style.overflowY === "auto" || style.overflowY === "scroll")
          && node.scrollHeight > node.clientHeight + 1;
        if (canScrollY) return node;
        node = node.parentElement;
      }
      return panel;
    };
    const observer = new ResizeObserver(() => {
      const nextHeight = panel.clientHeight;
      const shrank = nextHeight < height;
      height = nextHeight;
      const active = document.activeElement;
      if (!shrank || !(active instanceof HTMLElement) || !active.matches("input, textarea") || !panel.contains(active)) return;
      // Move only the nearest scrollable ancestor inside the panel, not the background or visual viewport.
      const scroller = findScroller(active);
      const field = active.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      if (field.bottom > viewport.bottom) scroller.scrollTop += field.bottom - viewport.bottom + 12;
      else if (field.top < viewport.top) scroller.scrollTop += field.top - viewport.top - 12;
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, [open, mounted, host, avoidNativeKeyboard]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!open || !mounted || !element) return;
    const panel = element.querySelector<HTMLElement>("[role=dialog]")!;
    // Child layout effects run first. Insert an initially open parent below its children.
    const firstChild = layers.findIndex(layer => layer.ancestors.includes(token));
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previous = firstChild === -1 ? (active && element.contains(active) ? autoFocusPrevious.current : active) : layers[firstChild].previous;
    autoFocusPrevious.current = null;
    const layer: Layer = { token, ancestors, element, panel, previous, lastFocus: null };
    if (firstChild === -1) layers.push(layer); else layers.splice(firstChild, 0, layer);
    const removeBack = registerOverlayBack(() => {
      if (topLayer() !== layer) return false;
      if (canDismiss.current) close.current();
      return true;
    });
    syncBackground();
    if (topLayer() === layer) focusLayer(layer, true);
    const inLayerPopup = (node: EventTarget | null) =>
      node instanceof HTMLElement && layer.element.contains(node) && Boolean(node.closest("[data-overlay-popup]"));
    const onFocus = (event: FocusEvent) => {
      if (topLayer() !== layer) return;
      if (event.target instanceof HTMLElement && panel.contains(event.target)) layer.lastFocus = event.target;
      else if (inLayerPopup(event.target)) return;
      else focusLayer(layer);
    };
    const onKey = (event: KeyboardEvent) => {
      if (topLayer() !== layer || event.isComposing) return;
      if (event.key === "Escape") {
        if (layer.element.querySelector("[data-overlay-popup]")) return;
        event.preventDefault(); event.stopImmediatePropagation();
        if (!event.repeat && canDismiss.current) close.current();
      } else if (event.key === "Tab") {
        if (inLayerPopup(document.activeElement)) return;
        const items = focusable(panel);
        const first = items[0], last = items[items.length - 1];
        if (!first) { event.preventDefault(); panel.focus({ preventScroll: true }); return; }
        const current = document.activeElement;
        if (event.shiftKey && (current === first || !items.includes(current as HTMLElement))) {
          event.preventDefault(); last.focus({ preventScroll: true });
        } else if (!event.shiftKey && (current === last || !items.includes(current as HTMLElement))) {
          event.preventDefault(); first.focus({ preventScroll: true });
        }
      }
    };
    document.addEventListener("focusin", onFocus);
    window.addEventListener("keydown", onKey, true);
    return () => {
      const wasTop = topLayer() === layer;
      document.removeEventListener("focusin", onFocus);
      window.removeEventListener("keydown", onKey, true);
      removeBack();
      const index = layers.indexOf(layer);
      if (index !== -1) layers.splice(index, 1);
      // A parent may unmount while a child remains open; retain the original opener.
      for (const remaining of layers) {
        if (remaining.previous && element.contains(remaining.previous)) remaining.previous = layer.previous;
      }
      syncBackground();
      if (!wasTop) return;
      const next = topLayer();
      if (layer.previous && available(layer.previous) && (!next || next.panel.contains(layer.previous))) {
        layer.previous.focus({ preventScroll: true });
      } else if (next) focusLayer(next);
    };
  }, [open, mounted, host, token, ancestors]);
  if (!mounted || !host) return null;
  return createPortal(
    <LayerContext.Provider value={descendants}>
      <DialogTitleContext.Provider value={titleContext}>
        <div ref={ref} className={`ios-overlay ios-overlay-${kind} plat-${platform} ${open ? "is-open" : "is-closing"} ${z ?? ""}`}
          onFocusCapture={event => {
            // React autoFocus can run before this frame's layout effect.
            if (!layers.some(layer => layer.token === token) && event.relatedTarget instanceof HTMLElement
              && !event.currentTarget.contains(event.relatedTarget)) autoFocusPrevious.current = event.relatedTarget;
          }}
          data-sheet-variant={kind === "sheet" ? (sheetVariant ?? "dialog") : undefined}
          data-avoid-native-keyboard={avoidNativeKeyboard || undefined}
          aria-hidden={!open || undefined} inert={!open ? true : undefined}>
          {kind !== "guide" && <Button className="ios-overlay-backdrop" aria-label={tr("shared.closeDialog")} onClick={() => { if (dismissible) onClose(); }} tabIndex={-1} />}
          <div role="dialog" aria-modal="true" aria-label={activeLabelledBy ? undefined : label} aria-labelledby={activeLabelledBy || undefined} aria-describedby={describedBy}
            data-confirm-dialog={confirmDialog ? "true" : undefined}
            tabIndex={-1} className={`ios-dialog ${className ?? ""}`.trim()} onKeyDown={event => event.stopPropagation()}
            style={{ "--ios-dialog-width": `${width ?? 440}px` } as CSSProperties}>
            {kind === "sheet" && <div className="ios-sheet-grip" aria-hidden="true" />}
            {children}
          </div>
        </div>
      </DialogTitleContext.Provider>
    </LayerContext.Provider>, host,
  );
}

export function Modal(props: {
  open: boolean; onClose: () => void; children: ReactNode; width?: number; label?: string; labelledBy?: string; describedBy?: string; className?: string; dismissible?: boolean; confirmDialog?: boolean;
}) {
  return <DialogFrame {...props} kind="modal" label={props.label ?? tr("shared.dialog")} />;
}
export function Sheet(props: {
  open: boolean; onClose: () => void; children: ReactNode; z?: string; variant?: SheetVariant; label?: string; labelledBy?: string; describedBy?: string; className?: string; avoidNativeKeyboard?: boolean; dismissible?: boolean;
}) {
  const { variant, ...rest } = props;
  const resolvedVariant: SheetVariant =
    variant ?? (
      props.z && /\b(?:feed-panel-overlay|playback-settings-overlay|content-preference-overlay)\b/.test(props.z)
        ? "companion"
        : "dialog"
    );
  return <DialogFrame {...rest} kind="sheet" sheetVariant={resolvedVariant} label={props.label ?? tr("feed.detailsPanel")} />;
}

/** Full-player coach marks retain the shared focus trap, inert background and back handling. */
export function GuideFrame(props: { open: boolean; onClose: () => void; children: ReactNode; label: string }) {
  return <DialogFrame {...props} kind="guide" />;
}
