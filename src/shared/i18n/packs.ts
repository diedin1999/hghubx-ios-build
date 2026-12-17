import zhCNPack from "../../../i18n/packs/zh-CN.json";
import type {
  I18nInstalledPack,
  I18nLoadedPack,
  I18nRegistryPack,
  I18nRegistrySnapshot,
} from "../api/api";

export const DEFAULT_LOCALE = "zh-CN";
export const DEFAULT_FALLBACK_LOCALE = "en";
export const BUILTIN_LOCALE = "zh-CN";
export const BUILTIN_LOCALES = ["zh-CN", "zh-TW", "en"] as const;

export type BuiltinLocale = (typeof BUILTIN_LOCALES)[number];
export type Locale = string;
export type MessageKey = keyof typeof zhCNPack.messages;

/** Canonical Simplified Chinese message catalog (single source of truth for v2 semantic keys). */
export const BASE_MESSAGES: Readonly<Record<MessageKey, string>> = zhCNPack.messages;

let reverseBaseMap: Map<string, MessageKey> | null = null;

export function isMessageKey(value: string): value is MessageKey {
  return Object.prototype.hasOwnProperty.call(BASE_MESSAGES, value);
}

/** 只标记、不翻译：用于模块级常量或底层抛错。使用处必须再用 `tr()`/`trDynamic()` 显示，语言切换后才会更新。 */
export const N_ = <K extends MessageKey>(key: K): K => key;

/** Lazily map a known Simplified Chinese runtime string (e.g. Rust error text) to its semantic MessageKey. */
export function findKeyByBaseText(text: string): MessageKey | null {
  if (!reverseBaseMap) {
    reverseBaseMap = new Map();
    for (const [k, v] of Object.entries(BASE_MESSAGES) as [MessageKey, string][]) {
      if (!reverseBaseMap.has(v)) reverseBaseMap.set(v, k);
    }
  }
  return reverseBaseMap.get(text) ?? null;
}

export type LocaleMeta = {
  code: string;
  label: string;
  englishName: string;
  htmlLang: string;
  dir: "ltr";
  builtin?: boolean;
  packVersion?: string;
  author?: string;
  coverage?: number;
  sizeBytes?: number;
  tier?: "official" | "community" | string;
};

export type DownloadTaskState = {
  phase: "connecting" | "downloading" | "verifying" | "saving" | "ready" | "error";
  percent: number | null;
  downloaded: number;
  total: number | null;
  error?: string;
};

export type LocaleCatalogState = {
  locale: Locale;
  activeMeta: LocaleMeta;
  installed: LocaleMeta[];
  registry: I18nRegistrySnapshot | null;
  registryStatus: "idle" | "loading" | "ready" | "error";
  registryError: string | null;
  downloads: Record<string, DownloadTaskState>;
  missingSavedLocale: string | null;
  autoRecovering: boolean;
  recommendedLocale: string | null;
};

export type Dictionary = Record<string, string>;

export const BUILTIN_META: LocaleMeta = {
  code: BUILTIN_LOCALE,
  label: "简体中文",
  englishName: "Chinese (Simplified)",
  htmlLang: "zh-CN",
  dir: "ltr",
  builtin: true,
  coverage: 100,
  tier: "official",
};

export const BUILTIN_META_MAP: Readonly<Record<BuiltinLocale, LocaleMeta>> = {
  "zh-CN": BUILTIN_META,
  "zh-TW": {
    code: "zh-TW",
    label: "繁體中文",
    englishName: "Chinese (Traditional)",
    htmlLang: "zh-Hant",
    dir: "ltr",
    builtin: true,
    coverage: 100,
    tier: "official",
  },
  en: {
    code: "en",
    label: "English",
    englishName: "English",
    htmlLang: "en",
    dir: "ltr",
    builtin: true,
    coverage: 100,
    tier: "official",
  },
};

/** Extract an uppercase ASCII A–Z index letter from the English language name (fallback "#"). */
export function getLocaleIndexLetter(englishName: string | undefined, code: string): string {
  const raw = (englishName || code || "").trim();
  const match = /[A-Za-z]/.exec(raw);
  return match ? match[0].toUpperCase() : "#";
}

/** Sort languages alphabetically A–Z by English name, tie-breaking by BCP-47 locale code. */
export function compareByEnglishName(
  a: { englishName?: string; name?: string; code?: string; locale?: string },
  b: { englishName?: string; name?: string; code?: string; locale?: string },
): number {
  const aName = (a.englishName || a.name || a.code || a.locale || "").trim();
  const bName = (b.englishName || b.name || b.code || b.locale || "").trim();
  const cmp = aName.localeCompare(bName, "en", { sensitivity: "base" });
  if (cmp !== 0) return cmp;
  return (a.code || a.locale || "").localeCompare(b.code || b.locale || "", "en");
}

/** Format compact display text that always includes the English identifier (e.g. "Chinese (Simplified) · 简体中文"). */
export function formatLocaleOptionSummary(meta: { englishName?: string; name?: string; label?: string; nativeName?: string; code?: string; locale?: string }): string {
  const english = (meta.englishName || meta.name || meta.code || meta.locale || "").trim();
  const native = (meta.label || meta.nativeName || "").trim();
  if (!native || native.toLowerCase() === english.toLowerCase()) return english;
  return `${english} · ${native}`;
}

export const BUILTIN_METAS: readonly LocaleMeta[] = BUILTIN_LOCALES.map(
  (code) => BUILTIN_META_MAP[code],
).sort(compareByEnglishName);

export function isBuiltinLocale(value: unknown): value is BuiltinLocale {
  return value === "zh-CN" || value === "zh-TW" || value === "en";
}

type BuiltinPackJsonModule = {
  messages?: Record<string, string>;
  default?: { messages?: Record<string, string> };
};

declare const __HGHUBX_TV_I18N_SCRIPTS__: Readonly<Partial<Record<BuiltinLocale, string>>> | null | undefined;

type TvI18nGlobal = typeof globalThis & {
  __HGHUBX_I18N_PACKS__?: Partial<Record<BuiltinLocale, Record<string, string>>>;
};

/**
 * TV production builds emit pruned `zh-TW` / `en` packs as classic `<script>` assets
 * (`script-src 'self'`, Chrome 60 native, CSP-safe without `fetch()`) so the cold-start
 * IIFE only carries `zh-CN`.
 */
function loadTvClassicI18nPack(locale: BuiltinLocale): Promise<BuiltinPackJsonModule> {
  const store = (globalThis as TvI18nGlobal).__HGHUBX_I18N_PACKS__;
  const existing = store?.[locale];
  if (existing && typeof existing === "object") {
    return Promise.resolve({ messages: existing });
  }
  const relPath =
    typeof __HGHUBX_TV_I18N_SCRIPTS__ === "object" && __HGHUBX_TV_I18N_SCRIPTS__
      ? __HGHUBX_TV_I18N_SCRIPTS__[locale]
      : undefined;
  if (!relPath || typeof document === "undefined") {
    return Promise.reject(new Error(N_("i18n.loadFailed")));
  }
  const base = import.meta.env.BASE_URL || "/";
  const src = `${base.endsWith("/") ? base : `${base}/`}${relPath.replace(/^\/+/, "")}`;
  return new Promise<BuiltinPackJsonModule>((resolve, reject) => {
    const script = document.createElement("script");
    script.async = true;
    script.src = src;
    script.onload = () => {
      const loaded = (globalThis as TvI18nGlobal).__HGHUBX_I18N_PACKS__?.[locale];
      if (loaded && typeof loaded === "object") {
        resolve({ messages: loaded });
      } else {
        script.remove();
        reject(new Error(N_("i18n.loadFailed")));
      }
    };
    script.onerror = () => {
      script.remove();
      reject(new Error(N_("i18n.loadFailed")));
    };
    document.head.appendChild(script);
  });
}

/**
 * Lazy code-split dynamic JSON imports referencing `i18n/packs/{zh-TW,en}.json` directly
 * as the single source of truth (zero file duplication, minimal cold-start bundle).
 * In TV production builds (`format: "iife"`, `inlineDynamicImports: true`), load via classic
 * `<script>` tags so unused locales stay outside the synchronous boot bundle.
 */
const BUILTIN_PACK_LOADERS: Partial<Record<BuiltinLocale, () => Promise<BuiltinPackJsonModule>>> =
  !import.meta.env.DEV && import.meta.env.VITE_APP_EDITION === "tv"
    ? {
        "zh-TW": () => loadTvClassicI18nPack("zh-TW"),
        en: () => loadTvClassicI18nPack("en"),
      }
    : {
        "zh-TW": () => import("../../../i18n/packs/zh-TW.json") as Promise<BuiltinPackJsonModule>,
        en: () => import("../../../i18n/packs/en.json") as Promise<BuiltinPackJsonModule>,
      };

const builtinDictCache = new Map<BuiltinLocale, Dictionary>();
const builtinDictPending = new Map<BuiltinLocale, Promise<Dictionary>>();

export function getCachedBuiltinDictionary(locale: BuiltinLocale): Dictionary | null {
  return builtinDictCache.get(locale) ?? null;
}

export async function loadBuiltinDictionary(locale: BuiltinLocale): Promise<Dictionary | null> {
  if (locale === BUILTIN_LOCALE) return null;
  const cached = builtinDictCache.get(locale);
  if (cached) return cached;
  const pending = builtinDictPending.get(locale);
  if (pending) return pending;
  const loader = BUILTIN_PACK_LOADERS[locale];
  if (!loader) return null;
  const task = loader()
    .then((mod) => {
      const raw = mod?.messages ?? mod?.default?.messages;
      const dict = toNullProtoDict(raw);
      if (!dict) throw new Error(N_("i18n.loadFailed"));
      builtinDictCache.set(locale, dict);
      return dict;
    })
    .finally(() => {
      builtinDictPending.delete(locale);
    });
  builtinDictPending.set(locale, task);
  return task;
}

const BCP47_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && value.length > 0 && value.length <= 32 && BCP47_RE.test(value);
}

/** Build a null-prototype dictionary so prototype keys can never leak into `tr()`. */
export function toNullProtoDict(raw: Record<string, string> | null | undefined): Dictionary | null {
  if (!raw || typeof raw !== "object") return null;
  const dict: Dictionary = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof v === "string" && v.length > 0) dict[k] = v;
  }
  return dict;
}

export function metaFromRegistryPack(pack: I18nRegistryPack): LocaleMeta {
  return {
    code: pack.locale,
    label: pack.nativeName || pack.locale,
    englishName: pack.name || pack.nativeName || pack.locale,
    htmlLang: isLocale(pack.htmlLang) ? pack.htmlLang : pack.locale,
    dir: "ltr",
    builtin: false,
    packVersion: pack.packVersion,
    author: pack.author,
    coverage: pack.coverage,
    sizeBytes: pack.sizeBytes,
    tier: pack.tier,
  };
}

export function metaFromInstalledPack(
  pack: I18nInstalledPack,
  regByLocale?: Map<string, I18nRegistryPack>,
): LocaleMeta {
  const reg = regByLocale?.get(pack.locale);
  return {
    code: pack.locale,
    label: pack.nativeName || reg?.nativeName || pack.locale,
    englishName: pack.name || reg?.name || pack.nativeName || pack.locale,
    htmlLang: isLocale(pack.htmlLang) ? pack.htmlLang : (reg?.htmlLang || pack.locale),
    dir: "ltr",
    builtin: false,
    packVersion: pack.packVersion,
    author: pack.author,
    coverage: pack.coverage ?? reg?.coverage,
    sizeBytes: pack.sizeBytes,
    tier: pack.tier ?? reg?.tier,
  };
}

export function metaFromLoadedPack(
  pack: I18nLoadedPack,
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
): LocaleMeta {
  const existing = installed.find((m) => m.code === pack.locale);
  const reg = registry?.packs.find((p) => p.locale === pack.locale);
  const builtin = isBuiltinLocale(pack.locale);
  return {
    code: pack.locale,
    label: pack.nativeName || existing?.label || reg?.nativeName || pack.locale,
    englishName: pack.name || existing?.englishName || reg?.name || pack.locale,
    htmlLang: isLocale(pack.htmlLang) ? pack.htmlLang : (existing?.htmlLang || reg?.htmlLang || pack.locale),
    dir: "ltr",
    builtin,
    packVersion: pack.packVersion,
    author: pack.author,
    coverage: builtin ? 100 : (existing?.coverage ?? reg?.coverage),
    sizeBytes: builtin ? undefined : (existing?.sizeBytes ?? reg?.sizeBytes),
    tier: builtin ? "official" : (existing?.tier ?? reg?.tier),
  };
}

export function buildInstalledList(
  rawInstalled: readonly I18nInstalledPack[],
  registry: I18nRegistrySnapshot | null,
): LocaleMeta[] {
  const regByLocale = new Map<string, I18nRegistryPack>();
  if (registry?.packs) {
    for (const p of registry.packs) regByLocale.set(p.locale, p);
  }
  const seen = new Set<string>(BUILTIN_LOCALES);
  const list: LocaleMeta[] = [...BUILTIN_METAS];
  for (const item of rawInstalled) {
    if (!item || !isLocale(item.locale) || seen.has(item.locale)) continue;
    seen.add(item.locale);
    list.push(metaFromInstalledPack(item, regByLocale));
  }
  return list.sort(compareByEnglishName);
}

export function enrichInstalledList(
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
): LocaleMeta[] {
  if (!installed.length) return [...BUILTIN_METAS];
  const regByLocale = new Map<string, I18nRegistryPack>();
  if (registry?.packs) {
    for (const p of registry.packs) regByLocale.set(p.locale, p);
  }
  return installed.map((item) => {
    if (isBuiltinLocale(item.code)) return BUILTIN_META_MAP[item.code];
    if (item.builtin) return item;
    const reg = regByLocale.get(item.code);
    if (!reg) return item;
    return {
      ...item,
      coverage: item.coverage ?? reg.coverage,
      tier: item.tier ?? reg.tier,
    };
  }).sort(compareByEnglishName);
}

/** Remote official/community packs that are neither built-in nor already installed, sorted A–Z by English name. */
export function filterDownloadablePacks(
  registry: I18nRegistrySnapshot | null,
  installed: readonly LocaleMeta[],
): I18nRegistryPack[] {
  if (!registry?.packs?.length) return [];
  const installedCodes = new Set(installed.map((item) => item.code));
  return registry.packs
    .filter((pack) => !isBuiltinLocale(pack.locale) && !installedCodes.has(pack.locale))
    .sort(compareByEnglishName);
}

export function resolveLocaleMeta(
  code: Locale,
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
): LocaleMeta {
  if (isBuiltinLocale(code)) return BUILTIN_META_MAP[code];
  const fromInstalled = installed.find((m) => m.code === code);
  if (fromInstalled) return fromInstalled;
  const fromRegistry = registry?.packs.find((p) => p.locale === code);
  if (fromRegistry) return metaFromRegistryPack(fromRegistry);
  return {
    code,
    label: code,
    englishName: code,
    htmlLang: isLocale(code) ? code : BUILTIN_LOCALE,
    dir: "ltr",
    builtin: false,
  };
}

export function isChineseLocale(locale: Locale): boolean {
  return locale.split("-")[0]?.toLowerCase() === "zh";
}

/**
 * Pick the default built-in fallback locale for missing translations.
 * - Chinese variants (`zh-*`) fall back within Chinese (`familyFallback` -> `zh-CN` canonical base).
 * - `en` and locales whose `familyFallback` is already `en` (e.g. `en-GB`) skip the duplicate layer.
 * - All other locales (e.g. `th`, `ja`, `ko`, `fr`, `fr-CA`) fall back to built-in `en` before `zh-CN`.
 */
export function pickDefaultFallbackCode(
  locale: Locale,
  familyFallbackCode: string | null,
): BuiltinLocale | null {
  if (isChineseLocale(locale)) return null;
  if (locale === DEFAULT_FALLBACK_LOCALE || familyFallbackCode === DEFAULT_FALLBACK_LOCALE) {
    return null;
  }
  return DEFAULT_FALLBACK_LOCALE;
}

/** Pick the best same-language-family installed fallback (e.g. zh-HK -> zh-TW, en-GB -> en). */
export function pickFamilyFallbackCode(locale: Locale, installed: readonly LocaleMeta[]): string | null {
  if (isBuiltinLocale(locale)) return null;
  const primary = locale.split("-")[0]?.toLowerCase();
  if (!primary) return null;
  const candidates = installed.filter(
    (m) => m.code !== BUILTIN_LOCALE && m.code !== locale && m.code.split("-")[0]?.toLowerCase() === primary,
  );
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aBase = a.code.toLowerCase() === primary ? 1 : 0;
    const bBase = b.code.toLowerCase() === primary ? 1 : 0;
    if (aBase !== bBase) return bBase - aBase;
    if (primary === "zh") {
      const aTw = a.code === "zh-TW" || a.htmlLang.toLowerCase() === "zh-hant" ? 1 : 0;
      const bTw = b.code === "zh-TW" || b.htmlLang.toLowerCase() === "zh-hant" ? 1 : 0;
      if (aTw !== bTw) return bTw - aTw;
    }
    const aOff = a.tier === "official" ? 1 : 0;
    const bOff = b.tier === "official" ? 1 : 0;
    if (aOff !== bOff) return bOff - aOff;
    return (b.coverage ?? 0) - (a.coverage ?? 0);
  });
  return candidates[0]?.code ?? null;
}

function isSimplifiedChineseTag(normalized: string): boolean {
  return (
    normalized === "zh" ||
    normalized === "zh-cn" ||
    normalized === "zh-sg" ||
    normalized === "zh-hans" ||
    normalized.startsWith("zh-hans-")
  );
}

function isTraditionalChineseTag(normalized: string): boolean {
  return (
    normalized === "zh-tw" ||
    normalized === "zh-hk" ||
    normalized === "zh-mo" ||
    normalized === "zh-hant" ||
    normalized.startsWith("zh-hant-")
  );
}

/**
 * Match `navigator.languages` / `navigator.language` against installed & registry locales
 * (excluding the currently active locale) for passive UI recommendation only. Never auto-switches.
 */
export function computeRecommendedLocale(
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
  activeLocale: Locale = DEFAULT_LOCALE,
): string | null {
  if (typeof navigator === "undefined") return null;
  const rawLangs = Array.isArray(navigator.languages) && navigator.languages.length > 0
    ? navigator.languages
    : navigator.language
      ? [navigator.language]
      : [];
  if (!rawLangs.length) return null;

  const candidateMap = new Map<string, { code: string; htmlLang: string }>();
  for (const m of installed) {
    candidateMap.set(m.code, { code: m.code, htmlLang: m.htmlLang });
  }
  if (registry?.packs) {
    for (const p of registry.packs) {
      if (!candidateMap.has(p.locale)) {
        candidateMap.set(p.locale, { code: p.locale, htmlLang: p.htmlLang });
      }
    }
  }
  const candidates = [...candidateMap.values()];
  if (!candidates.length) return null;

  for (const raw of rawLangs) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim().replace(/_/g, "-").toLowerCase();
    if (!tag) continue;

    let matchedCode: string | null = null;

    if (isSimplifiedChineseTag(tag)) {
      if (candidateMap.has(BUILTIN_LOCALE)) matchedCode = BUILTIN_LOCALE;
    } else {
      // 1. Exact code or htmlLang match.
      const exact = candidates.find(
        (c) => c.code.toLowerCase() === tag || c.htmlLang.toLowerCase() === tag,
      );
      if (exact) {
        matchedCode = exact.code;
      } else if (isTraditionalChineseTag(tag)) {
        // 2. Traditional Chinese variants (zh-HK / zh-MO / zh-Hant-*) match zh-TW / zh-Hant.
        const hant = candidates.find(
          (c) => c.code === "zh-TW" || c.htmlLang.toLowerCase().startsWith("zh-hant"),
        );
        if (hant) matchedCode = hant.code;
      } else {
        // 3. Primary language subtag match (e.g. en-US -> en, ja-JP -> ja, th-TH -> th).
        const primary = tag.split("-")[0];
        if (primary && primary !== "zh") {
          const byPrimary = candidates.find(
            (c) =>
              c.code.toLowerCase() === primary ||
              c.code.split("-")[0]?.toLowerCase() === primary ||
              c.htmlLang.split("-")[0]?.toLowerCase() === primary,
          );
          if (byPrimary) matchedCode = byPrimary.code;
        }
      }
    }

    if (matchedCode) {
      return matchedCode === activeLocale ? null : matchedCode;
    }
  }
  return null;
}

export function collectKnownLocaleLabels(
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
): string[] {
  const seen = new Set<string>();
  const add = (value?: string) => {
    const s = value?.trim();
    if (s) seen.add(s);
  };
  for (const meta of BUILTIN_METAS) {
    add(meta.label);
    add(meta.englishName);
  }
  for (const item of installed) {
    add(item.label);
    add(item.englishName);
  }
  if (registry?.packs) {
    for (const pack of registry.packs) {
      add(pack.nativeName);
      add(pack.name);
    }
  }
  return [...seen];
}

export function formatPackSize(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return "< 1 KB";
}
