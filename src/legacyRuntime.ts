/** Runtime APIs used by the application but absent from some Android WebViews.
 * Keep this dependency-free and import it before the rest of the application.
 * Syntax lowering and CSS compatibility are handled separately by the build.
 */
if (!("globalThis" in window)) {
  Object.defineProperty(window, "globalThis", { value: window, configurable: true, writable: true });
}

if (!Object.values) {
  Object.defineProperty(Object, "values", {
    configurable: true, writable: true,
    value(target: Record<string, unknown>) {
      if (target == null) throw new TypeError("Cannot convert undefined or null to object");
      const obj = Object(target) as Record<string, unknown>;
      return Object.keys(obj).map(key => obj[key]);
    },
  });
}

if (!Object.entries) {
  Object.defineProperty(Object, "entries", {
    configurable: true, writable: true,
    value(target: Record<string, unknown>) {
      if (target == null) throw new TypeError("Cannot convert undefined or null to object");
      const obj = Object(target) as Record<string, unknown>;
      return Object.keys(obj).map(key => [key, obj[key]] as [string, unknown]);
    },
  });
}

if (!Object.getOwnPropertyDescriptors) {
  Object.defineProperty(Object, "getOwnPropertyDescriptors", {
    configurable: true, writable: true,
    value(target: object) {
      if (target == null) throw new TypeError("Cannot convert undefined or null to object");
      const obj = Object(target);
      const out: Record<PropertyKey, PropertyDescriptor> = {};
      const define = (key: PropertyKey) => {
        const descriptor = Object.getOwnPropertyDescriptor(obj, key);
        if (descriptor !== undefined) {
          Object.defineProperty(out, key, { value: descriptor, enumerable: true, configurable: true, writable: true });
        }
      };
      Object.getOwnPropertyNames(obj).forEach(define);
      if (Object.getOwnPropertySymbols) Object.getOwnPropertySymbols(obj).forEach(define);
      return out;
    },
  });
}

if (!Object.fromEntries) {
  Object.defineProperty(Object, "fromEntries", {
    configurable: true, writable: true,
    value(entries: Iterable<readonly [PropertyKey, unknown]>) {
      const result = {};
      for (const [key, value] of entries) {
        // Define an own property, including for the literal key "__proto__".
        Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
      }
      return result;
    },
  });
}

if (!Promise.prototype.finally) {
  Object.defineProperty(Promise.prototype, "finally", {
    configurable: true, writable: true,
    value<T>(this: Promise<T>, onFinally?: (() => void) | null): Promise<T> {
      if (typeof onFinally !== "function") return this.then(undefined, undefined);
      const Ctor = (this.constructor as PromiseConstructor) || Promise;
      return this.then(
        value => Ctor.resolve(onFinally()).then(() => value),
        reason => Ctor.resolve(onFinally()).then(() => { throw reason; }),
      );
    },
  });
}

if (!Promise.allSettled) {
  Object.defineProperty(Promise, "allSettled", {
    configurable: true, writable: true,
    value<T>(values: Iterable<T | PromiseLike<T>>) {
      return Promise.all(Array.from(values, value => Promise.resolve(value).then(
        resolved => ({ status: "fulfilled" as const, value: resolved }),
        reason => ({ status: "rejected" as const, reason }),
      )));
    },
  });
}

if (!Array.prototype.flat) {
  Object.defineProperty(Array.prototype, "flat", {
    configurable: true, writable: true,
    value(this: unknown[], depth = 1) {
      const output: unknown[] = [];
      const append = (items: unknown[], remaining: number) => {
        for (let index = 0; index < items.length; index++) {
          if (!(index in items)) continue;
          const item = items[index];
          if (remaining > 0 && Array.isArray(item)) append(item, remaining - 1);
          else output.push(item);
        }
      };
      append(this, Math.max(0, Math.trunc(Number(depth)) || 0));
      return output;
    },
  });
}

if (!Array.prototype.flatMap) {
  Object.defineProperty(Array.prototype, "flatMap", {
    configurable: true, writable: true,
    value(this: unknown[], callback: (value: unknown, index: number, array: unknown[]) => unknown, thisArg?: unknown) {
      return Array.prototype.map.call(this, callback, thisArg).flat();
    },
  });
}

if (!String.prototype.padStart) {
  Object.defineProperty(String.prototype, "padStart", {
    configurable: true, writable: true,
    value(this: string, targetLength: number, padString?: string) {
      if (this == null) throw new TypeError("String.prototype.padStart called on null or undefined");
      const str = String(this);
      const maxLength = Math.floor(Number(targetLength)) || 0;
      if (str.length >= maxLength) return str;
      const pad = padString === undefined ? " " : String(padString);
      if (pad === "") return str;
      const fillLen = maxLength - str.length;
      return pad.repeat(Math.ceil(fillLen / pad.length)).slice(0, fillLen) + str;
    },
  });
}

if (!String.prototype.padEnd) {
  Object.defineProperty(String.prototype, "padEnd", {
    configurable: true, writable: true,
    value(this: string, targetLength: number, padString?: string) {
      if (this == null) throw new TypeError("String.prototype.padEnd called on null or undefined");
      const str = String(this);
      const maxLength = Math.floor(Number(targetLength)) || 0;
      if (str.length >= maxLength) return str;
      const pad = padString === undefined ? " " : String(padString);
      if (pad === "") return str;
      const fillLen = maxLength - str.length;
      return str + pad.repeat(Math.ceil(fillLen / pad.length)).slice(0, fillLen);
    },
  });
}

if (!String.prototype.trimStart) {
  const legacyTrimLeft = (String.prototype as unknown as { trimLeft?: () => string }).trimLeft;
  if (typeof legacyTrimLeft === "function") {
    Object.defineProperty(String.prototype, "trimStart", { configurable: true, writable: true, value: legacyTrimLeft });
  }
}

if (!String.prototype.trimEnd) {
  const legacyTrimRight = (String.prototype as unknown as { trimRight?: () => string }).trimRight;
  if (typeof legacyTrimRight === "function") {
    Object.defineProperty(String.prototype, "trimEnd", { configurable: true, writable: true, value: legacyTrimRight });
  }
}

if (!String.prototype.matchAll) {
  Object.defineProperty(String.prototype, "matchAll", {
    configurable: true, writable: true,
    value(this: string, pattern: RegExp | string): IterableIterator<RegExpExecArray> {
      const input = String(this);
      let source: string;
      let flags: string;
      let startIndex = 0;
      if (pattern instanceof RegExp) {
        if (!pattern.global) throw new TypeError("String.prototype.matchAll called with a non-global RegExp argument");
        source = pattern.source;
        flags = pattern.flags;
        startIndex = pattern.lastIndex;
      } else {
        source = String(pattern);
        flags = "g";
      }
      const matcher = new RegExp(source, flags);
      matcher.lastIndex = startIndex;
      const iterator: IterableIterator<RegExpExecArray> = {
        [Symbol.iterator]() { return iterator; },
        next(): IteratorResult<RegExpExecArray> {
          const match = matcher.exec(input);
          if (!match) return { value: undefined, done: true };
          if (match[0] === "") matcher.lastIndex += 1;
          return { value: match, done: false };
        },
      };
      return iterator;
    },
  });
}

// Chromium 51-57 ships IntersectionObserver without Entry.prototype.isIntersecting.
if (
  typeof IntersectionObserverEntry !== "undefined" &&
  !("isIntersecting" in IntersectionObserverEntry.prototype)
) {
  Object.defineProperty(IntersectionObserverEntry.prototype, "isIntersecting", {
    configurable: true,
    get(this: IntersectionObserverEntry) {
      return this.intersectionRatio > 0;
    },
  });
}

// Chromium < 66 lacks AbortController / AbortSignal (used by TV data loaders and hls.js).
if (typeof window.AbortController === "undefined") {
  type AbortListener = { listener: EventListenerOrEventListenerObject; once: boolean };
  const makeAbortError = () => {
    try { return new DOMException("The operation was aborted.", "AbortError"); }
    catch {
      const err = new Error("The operation was aborted.");
      err.name = "AbortError";
      return err;
    }
  };
  class LegacyAbortSignal {
    aborted = false;
    reason: unknown = undefined;
    onabort: ((event: Event) => void) | null = null;
    private listeners: AbortListener[] = [];
    addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      if (type !== "abort" || !listener) return;
      if (this.listeners.some(entry => entry.listener === listener)) return;
      this.listeners.push({ listener, once: Boolean(options && typeof options === "object" && options.once) });
    }
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
      if (type !== "abort" || !listener) return;
      this.listeners = this.listeners.filter(entry => entry.listener !== listener);
    }
    dispatchEvent(event: Event): boolean {
      if (event.type !== "abort") return true;
      if (typeof this.onabort === "function") {
        try { this.onabort.call(this, event); } catch { /* ignore */ }
      }
      const snapshot = this.listeners.slice();
      for (const entry of snapshot) {
        if (entry.once) this.removeEventListener("abort", entry.listener);
        try {
          if (typeof entry.listener === "function") entry.listener.call(this, event);
          else entry.listener.handleEvent(event);
        } catch { /* ignore */ }
      }
      return true;
    }
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    }
  }
  class LegacyAbortController {
    readonly signal = new LegacyAbortSignal();
    abort(reason?: unknown) {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      this.signal.reason = reason !== undefined ? reason : makeAbortError();
      let event: Event;
      try { event = new Event("abort"); }
      catch {
        event = document.createEvent("Event");
        event.initEvent("abort", false, false);
      }
      this.signal.dispatchEvent(event);
    }
  }
  Object.defineProperty(window, "AbortSignal", { value: LegacyAbortSignal, configurable: true, writable: true });
  Object.defineProperty(window, "AbortController", { value: LegacyAbortController, configurable: true, writable: true });
}

if (!window.queueMicrotask) {
  window.queueMicrotask = callback => {
    Promise.resolve().then(callback).catch(error => setTimeout(() => { throw error; }, 0));
  };
}

if (typeof HTMLElement !== "undefined" && !("inert" in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, "inert", {
    configurable: true,
    get(this: HTMLElement) { return this.hasAttribute("inert"); },
    set(this: HTMLElement, value: boolean) {
      if (value) this.setAttribute("inert", "");
      else this.removeAttribute("inert");
    },
  });
}

// Chromium < 84 exposes addListener/removeListener instead of EventTarget.
const mediaQueryPrototype = Object.getPrototypeOf(window.matchMedia("all"));
if (!mediaQueryPrototype.addEventListener && mediaQueryPrototype.addListener) {
  type ChangeListener = EventListenerOrEventListenerObject;
  type ListenerRecord = { listener: ChangeListener; callback: (event: MediaQueryListEvent) => void };
  const registered = new WeakMap<MediaQueryList, ListenerRecord[]>();
  Object.defineProperty(mediaQueryPrototype, "addEventListener", {
    configurable: true, writable: true,
    value(this: MediaQueryList, type: string, listener: ChangeListener | null, options?: boolean | AddEventListenerOptions) {
      if (type !== "change" || !listener) return;
      const records = registered.get(this) || [];
      if (records.some(record => record.listener === listener)) return;
      const callback = (event: MediaQueryListEvent) => {
        if (options && typeof options === "object" && options.once) this.removeEventListener(type, listener);
        if (typeof listener === "function") listener.call(this, event);
        else listener.handleEvent(event);
      };
      records.push({ listener, callback });
      registered.set(this, records);
      this.addListener(callback);
    },
  });
  Object.defineProperty(mediaQueryPrototype, "removeEventListener", {
    configurable: true, writable: true,
    value(this: MediaQueryList, type: string, listener: ChangeListener | null) {
      if (type !== "change" || !listener) return;
      const records = registered.get(this) || [];
      const index = records.findIndex(record => record.listener === listener);
      if (index < 0) return;
      this.removeListener(records[index].callback);
      records.splice(index, 1);
      if (!records.length) registered.delete(this);
    },
  });
}

// Some vendor WebViews omit ResizeObserver despite reporting a recent Chrome
// version. Only those engines use this resize-driven + low-frequency fallback observer.
if (!window.ResizeObserver) {
  const IDLE_POLL_MS = 1500;
  const RESIZE_DEBOUNCE_MS = 60;
  class LegacyResizeObserver {
    private elements = new Map<Element, { width: number; height: number }>();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private listening = false;
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      if (this.elements.has(target)) return;
      this.elements.set(target, { width: -1, height: -1 });
      this.attachListeners();
      this.schedule(0);
    }
    unobserve(target: Element) {
      this.elements.delete(target);
      if (!this.elements.size) this.disconnect();
    }
    disconnect() {
      clearTimeout(this.timer); this.timer = undefined;
      this.detachListeners();
      this.elements.clear();
    }
    private attachListeners() {
      if (this.listening) return;
      this.listening = true;
      window.addEventListener("resize", this.onResize, { passive: true });
      window.addEventListener("orientationchange", this.onResize, { passive: true });
      document.addEventListener("visibilitychange", this.onVisibility);
    }
    private detachListeners() {
      if (!this.listening) return;
      this.listening = false;
      window.removeEventListener("resize", this.onResize);
      window.removeEventListener("orientationchange", this.onResize);
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    private schedule(delay: number) {
      clearTimeout(this.timer);
      this.timer = setTimeout(this.measure, delay);
    }
    private onResize = () => {
      if (!this.elements.size) return;
      this.schedule(RESIZE_DEBOUNCE_MS);
    };
    private onVisibility = () => {
      if (!this.elements.size || document.visibilityState === "hidden") return;
      this.schedule(RESIZE_DEBOUNCE_MS);
    };
    private measure = () => {
      this.timer = undefined;
      if (!this.elements.size) return;
      if (document.visibilityState !== "hidden") {
        const entries: ResizeObserverEntry[] = [];
        this.elements.forEach((previous, target) => {
          const rect = target.getBoundingClientRect();
          if (rect.width === previous.width && rect.height === previous.height) return;
          this.elements.set(target, { width: rect.width, height: rect.height });
          const size = [{ inlineSize: rect.width, blockSize: rect.height }];
          entries.push({ target, contentRect: rect, contentBoxSize: size, borderBoxSize: size, devicePixelContentBoxSize: size });
        });
        if (entries.length) {
          try { this.callback(entries, this as unknown as ResizeObserver); }
          catch (error) { setTimeout(() => { throw error; }, 0); }
        }
      }
      if (this.elements.size) this.timer = setTimeout(this.measure, IDLE_POLL_MS);
    };
  }
  window.ResizeObserver = LegacyResizeObserver as unknown as typeof ResizeObserver;
}

declare global {
  interface Window {
    __HG_STARTUP__?: { ready: () => void };
  }
}

function detectFlexGap() {
  // Flexbox gap shipped unconditionally in Chromium 84+, Firefox 63+, Safari 14.1+ /
  // iOS 14.5+ / WebKitGTK 2.32+ (alongside `inset: 0` and before `aspect-ratio: 1`).
  // Skip the synchronous DOM layout reflow on modern engines while keeping the
  // measured probe for Safari 13-14.0, legacy WebViews, and Chromium 66-84 targets.
  const ua = navigator.userAgent;
  const chrome = /(?:Chrome|Chromium)\/(\d+)/.exec(ua);
  if (chrome) {
    if (Number(chrome[1]) >= 85) return;
  } else {
    const firefox = /Firefox\/(\d+)/.exec(ua);
    if (firefox && Number(firefox[1]) >= 63) return;
    const safariVer = /Version\/(\d+)\.(\d+).*Safari\//.exec(ua);
    if (safariVer && (Number(safariVer[1]) > 14 || (Number(safariVer[1]) === 14 && Number(safariVer[2]) >= 1))) return;
    const iosOs = /(?:iPhone |CPU )OS (\d+)[_.](\d+)/.exec(ua);
    if (iosOs && (Number(iosOs[1]) > 14 || (Number(iosOs[1]) === 14 && Number(iosOs[2]) >= 5))) return;
  }
  if (typeof CSS !== "undefined" && typeof CSS.supports === "function"
    && (CSS.supports("inset", "0") || CSS.supports("aspect-ratio", "1"))) return;
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;left:-9999px;display:flex;flex-direction:column;row-gap:1px;visibility:hidden";
  probe.appendChild(document.createElement("div"));
  probe.appendChild(document.createElement("div"));
  document.body.appendChild(probe);
  if (probe.scrollHeight !== 1) document.documentElement.setAttribute("data-legacy-flex-gap", "");
  probe.remove();
}
if (document.body) detectFlexGap();
else document.addEventListener("DOMContentLoaded", detectFlexGap, { once: true });

/** Call from the first successful React commit, not immediately after render(). */
export function markStartupReady() {
  window.__HG_STARTUP__?.ready();
}
