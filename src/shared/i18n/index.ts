import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  api,
  type I18nDownloadProgress,
  type I18nInstalledPack,
  type I18nLoadedPack,
  type I18nRegistrySnapshot,
} from "../api/api";
import { readStorage, STORAGE_KEYS } from "../storage/storage";
import { hasAcceptedAgreement } from "../storage/usageAgreement";
import {
  BASE_MESSAGES,
  BUILTIN_LOCALE,
  BUILTIN_LOCALES,
  BUILTIN_META,
  BUILTIN_METAS,
  BUILTIN_META_MAP,
  DEFAULT_FALLBACK_LOCALE,
  DEFAULT_LOCALE,
  N_,
  buildInstalledList,
  collectKnownLocaleLabels,
  compareByEnglishName,
  computeRecommendedLocale,
  enrichInstalledList,
  filterDownloadablePacks,
  findKeyByBaseText,
  formatLocaleOptionSummary,
  getCachedBuiltinDictionary,
  getLocaleIndexLetter,
  isBuiltinLocale,
  isLocale,
  isMessageKey,
  loadBuiltinDictionary,
  metaFromInstalledPack,
  metaFromLoadedPack,
  pickDefaultFallbackCode,
  pickFamilyFallbackCode,
  resolveLocaleMeta,
  toNullProtoDict,
  type BuiltinLocale,
  type Dictionary,
  type DownloadTaskState,
  type Locale,
  type LocaleCatalogState,
  type LocaleMeta,
  type MessageKey,
} from "./packs";

export {
  BASE_MESSAGES,
  BUILTIN_LOCALE,
  BUILTIN_LOCALES,
  BUILTIN_METAS,
  DEFAULT_FALLBACK_LOCALE,
  DEFAULT_LOCALE,
  N_,
  compareByEnglishName,
  filterDownloadablePacks,
  formatLocaleOptionSummary,
  getLocaleIndexLetter,
  isBuiltinLocale,
  isLocale,
  isMessageKey,
  type BuiltinLocale,
  type DownloadTaskState,
  type Locale,
  type LocaleCatalogState,
  type LocaleMeta,
  type MessageKey,
};

type Param = string | number | boolean | null | undefined;

const REGISTRY_SOFT_TTL_MS = 30_000;

let current: Locale = DEFAULT_LOCALE;
let activeMeta: LocaleMeta = BUILTIN_META;
let dictionary: Dictionary | null = null;
let familyFallback: Dictionary | null = null;
let defaultFallback: Dictionary | null = null;
let installed: LocaleMeta[] = [...BUILTIN_METAS];
let registry: I18nRegistrySnapshot | null = null;
let registryStatus: LocaleCatalogState["registryStatus"] = "idle";
let registryError: string | null = null;
let lastRegistrySuccessAt = 0;
let downloads: Record<string, DownloadTaskState> = {};
let missingSavedLocale: string | null = null;
let autoRecovering = false;
let recommendedLocale: string | null = computeRecommendedLocale(installed, registry, current);

/** Monotonic switch generation (Invariant 2): stale async loads/downloads never overwrite newer user switches. */
let switchGeneration = 0;
let registryRequestId = 0;
let progressListenerBound = false;
let inFlightRegistry: Promise<I18nRegistrySnapshot | null> | null = null;
const activeDownloadLocales = new Set<string>();
const inFlightDownloads = new Map<string, Promise<boolean>>();
const downloadTargetGen = new Map<string, number>();

const listeners = new Set<() => void>();

function makeCatalogSnapshot(): LocaleCatalogState {
  return {
    locale: current,
    activeMeta,
    installed,
    registry,
    registryStatus,
    registryError,
    downloads,
    missingSavedLocale,
    autoRecovering,
    recommendedLocale,
  };
}

let catalogSnapshot: LocaleCatalogState = makeCatalogSnapshot();

function emit(): void {
  recommendedLocale = computeRecommendedLocale(installed, registry, current);
  catalogSnapshot = makeCatalogSnapshot();
  listeners.forEach((listener) => listener());
}

function applyDocument(): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = activeMeta.htmlLang || BUILTIN_LOCALE;
  document.title = "HGhubX";
}

function persistLocale(locale: Locale): void {
  try {
    localStorage.setItem(STORAGE_KEYS.locale, locale);
  } catch {
    /* 本次生效，重启后恢复保存前的语言 */
  }
}

function extractErrorMessage(err: unknown, fallbackKey: MessageKey): string {
  const raw = (
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : ""
  ).trim();
  return raw ? trDynamic(raw) : tr(fallbackKey);
}

function setDownloadTask(locale: string, task: DownloadTaskState | null): void {
  if (task === null) {
    if (!(locale in downloads)) return;
    const next = { ...downloads };
    delete next[locale];
    downloads = next;
  } else {
    downloads = { ...downloads, [locale]: task };
  }
}

function handleProgressEvent(payload: I18nDownloadProgress): void {
  if (!payload || !isLocale(payload.locale)) return;
  if (!activeDownloadLocales.has(payload.locale) && payload.phase !== "error") return;
  const total = typeof payload.total === "number" && Number.isFinite(payload.total) && payload.total > 0
    ? payload.total
    : null;
  const downloaded = typeof payload.downloaded === "number" && Number.isFinite(payload.downloaded) && payload.downloaded >= 0
    ? payload.downloaded
    : 0;
  let percent: number | null = null;
  if (typeof payload.percent === "number" && Number.isFinite(payload.percent)) {
    percent = Math.max(0, Math.min(100, Math.round(payload.percent)));
  } else if (total !== null) {
    percent = Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)));
  }
  const prev = downloads[payload.locale];
  if (
    prev &&
    prev.phase === payload.phase &&
    prev.percent === percent &&
    prev.downloaded === downloaded &&
    prev.total === total
  ) {
    return;
  }
  setDownloadTask(payload.locale, {
    phase: payload.phase,
    percent,
    downloaded,
    total,
    error: prev?.error,
  });
  emit();
}

function ensureProgressListener(): void {
  if (progressListenerBound || typeof window === "undefined") return;
  const hasTauri = Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
  if (!hasTauri) return;
  progressListenerBound = true;
  void listen<I18nDownloadProgress>("i18n:download-progress", (event) => {
    if (event?.payload) handleProgressEvent(event.payload);
  }).catch(() => {
    progressListenerBound = false;
  });
}

async function loadFallbackByCode(code: string | null): Promise<Dictionary | null> {
  if (!code) return null;
  try {
    if (isBuiltinLocale(code)) {
      return await loadBuiltinDictionary(code);
    }
    const pack = await api.i18nReadPack(code);
    return toNullProtoDict(pack.messages);
  } catch {
    return null;
  }
}

async function loadFallbacks(
  locale: Locale,
  list: readonly LocaleMeta[],
): Promise<{ family: Dictionary | null; defaultFallback: Dictionary | null }> {
  const familyCode = pickFamilyFallbackCode(locale, list);
  const defaultCode = pickDefaultFallbackCode(locale, familyCode);
  const [family, fallback] = await Promise.all([
    loadFallbackByCode(familyCode),
    loadFallbackByCode(defaultCode),
  ]);
  return { family, defaultFallback: fallback };
}

async function loadDevPreviewPack(previewLocale: string): Promise<I18nLoadedPack | null> {
  if (typeof fetch !== "function") return null;
  try {
    const res = await fetch(`/__i18n-preview/${encodeURIComponent(previewLocale)}.json`, {
      cache: "no-store",
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as Partial<I18nLoadedPack> & { schemaVersion?: string };
    if (!raw || typeof raw !== "object" || !raw.messages || typeof raw.messages !== "object") {
      return null;
    }
    return {
      locale: isLocale(raw.locale) ? raw.locale : previewLocale,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name : previewLocale,
      nativeName: typeof raw.nativeName === "string" && raw.nativeName.trim() ? raw.nativeName : previewLocale,
      htmlLang: isLocale(raw.htmlLang) ? raw.htmlLang : previewLocale,
      dir: "ltr",
      packVersion: typeof raw.packVersion === "string" ? raw.packVersion : "0.0.0",
      author: typeof raw.author === "string" ? raw.author : "preview",
      fileSha256: typeof raw.fileSha256 === "string" ? raw.fileSha256 : "",
      messages: raw.messages,
    };
  } catch {
    return null;
  }
}

function readDevPreviewQuery(): string | null {
  if (!import.meta.env.DEV || typeof window === "undefined") return null;
  try {
    const value = new URLSearchParams(window.location.search).get("i18nPreview")?.trim();
    return value && isLocale(value) && value !== BUILTIN_LOCALE ? value : null;
  } catch {
    return null;
  }
}

/** 已保存的语言；没有保存过一律是简体中文（不跟随系统语言）。 */
export function readStoredLocale(): Locale {
  const saved = readStorage(STORAGE_KEYS.locale);
  return isLocale(saved) ? saved : DEFAULT_LOCALE;
}

function fill(text: string, params: Param[]): string {
  if (!params.length) return text;
  return text.replace(/\{(\d+)\}/g, (whole, index: string) => {
    const value = params[Number(index)];
    return value === undefined ? whole : String(value);
  });
}

/** 翻译一条语义 Key 文案；`{0}`、`{1}` 是按顺序传入的参数。未收录的文案依次回退同语族词典、默认英语词典（中文变体除外）与简体中文基准模板。 */
export function tr<K extends MessageKey>(key: K, ...params: Param[]): string {
  const translated =
    dictionary?.[key] ||
    familyFallback?.[key] ||
    defaultFallback?.[key] ||
    BASE_MESSAGES[key] ||
    key;
  return fill(translated, params);
}

/** 语义 Key 翻译简写别名（与 `tr` 完全等价）。 */
export const t = tr;

const I18N_ENVELOPE_PREFIX = "@@i18n:";
const I18N_JOIN_PREFIX = "@@i18n_join:";
const MAX_DYNAMIC_DEPTH = 6;

function trDynamicInner(value: string, params: Param[], depth: number): string {
  if (!value) return value;
  if (depth < MAX_DYNAMIC_DEPTH) {
    if (value.startsWith(I18N_JOIN_PREFIX)) {
      try {
        const parsed: unknown = JSON.parse(value.slice(I18N_JOIN_PREFIX.length));
        if (Array.isArray(parsed)) {
          return formatI18nList(
            parsed.map((item) =>
              typeof item === "string" ? trDynamicInner(item, [], depth + 1) : String(item ?? ""),
            ),
          );
        }
      } catch {
        /* malformed envelope: fall through safely */
      }
    } else if (value.startsWith(I18N_ENVELOPE_PREFIX)) {
      try {
        const parsed: unknown = JSON.parse(value.slice(I18N_ENVELOPE_PREFIX.length));
        if (Array.isArray(parsed) && parsed.length >= 1 && typeof parsed[0] === "string") {
          const [key, ...rawArgs] = parsed as [string, ...unknown[]];
          const translatedArgs: Param[] = rawArgs.map((arg) =>
            typeof arg === "string" ? trDynamicInner(arg, [], depth + 1) : (arg as Param),
          );
          if (isMessageKey(key)) return tr(key, ...translatedArgs);
          const mappedKey = findKeyByBaseText(key);
          if (mappedKey) return tr(mappedKey, ...translatedArgs);
          return fill(key, translatedArgs);
        }
      } catch {
        /* malformed envelope: fall through safely */
      }
    }
  }
  if (isMessageKey(value)) return tr(value, ...params);
  const mappedKey = findKeyByBaseText(value);
  if (mappedKey) return tr(mappedKey, ...params);
  return fill(value, params);
}

/**
 * 动态运行期文案翻译（仅用于 Rust 错误文本、动态渠道名等无法在编译期确定为 `MessageKey` 的边界）。
 * 支持递归解码 `@@i18n_join:[...]` 与 `@@i18n:[key, ...args]` 协议信封，其次按 `MessageKey` 与简体中文基准文案反查并翻译；未收录则原样返回。
 */
export function trDynamic(value: string, ...params: Param[]): string {
  return trDynamicInner(value, params, 0);
}

/** 使用当前语言的列表分隔符拼接多项文案（中文 `；`，英文 `; `）。 */
export function formatI18nList(items: readonly string[]): string {
  return items.filter(Boolean).join(tr("common.listSeparator"));
}

/** 使用当前语言括号格式拼接「名称（错误详情）」。 */
export function formatNamedError(name: string, err: string): string {
  return tr("error.namedItem", name, err);
}

export function getLocale(): Locale {
  return current;
}

export function getLocaleMeta(locale?: Locale): LocaleMeta {
  if (!locale || locale === current) return activeMeta;
  return resolveLocaleMeta(locale, installed, registry);
}

export function getKnownLocaleLabels(): string[] {
  return collectKnownLocaleLabels(installed, registry);
}

function getCatalogSnapshot(): LocaleCatalogState {
  return catalogSnapshot;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribe, getLocale, getLocale);
}

export function useLocaleCatalog(): LocaleCatalogState {
  return useSyncExternalStore(subscribe, getCatalogSnapshot, getCatalogSnapshot);
}

async function refreshInstalledFromHost(): Promise<LocaleMeta[]> {
  try {
    const raw = await api.i18nListInstalled();
    installed = buildInstalledList(Array.isArray(raw) ? raw : [], registry);
  } catch {
    // Keep existing installed list (at minimum built-in zh-CN).
  }
  return installed;
}

async function applyLoadedPack(
  loaded: I18nLoadedPack,
  gen: number,
  persist: boolean,
): Promise<boolean> {
  const nextFallbacks = await loadFallbacks(loaded.locale, installed);
  if (gen !== switchGeneration) return false;
  const meta = metaFromLoadedPack(loaded, installed, registry);
  if (!installed.some((m) => m.code === meta.code)) {
    installed = [...installed, meta];
  }
  if (persist) persistLocale(loaded.locale);
  current = loaded.locale;
  activeMeta = meta;
  dictionary = toNullProtoDict(loaded.messages);
  familyFallback = nextFallbacks.family;
  defaultFallback = nextFallbacks.defaultFallback;
  missingSavedLocale = null;
  autoRecovering = false;
  applyDocument();
  emit();
  return true;
}

/**
 * 启动时调用：同步设置文档语言、刷新本地已安装社区语言包并应用已保存语言。
 * `zh-CN`、`zh-TW`、`en` 全部内置，离线即时生效；仅当已保存非内置社区语言且本地缺包时：
 * - 先以简体中文无阻塞渲染且保留 `hghubx_locale`；
 * - 仅在已签署使用协议时静默后台恢复一次，未签署协议时不发任何网络请求。
 */
export async function initLocale(locale?: Locale): Promise<void> {
  applyDocument();
  ensureProgressListener();

  const gen = ++switchGeneration;

  // Dev-only local translator preview: `?i18nPreview=<locale>` (never writes hghubx_locale).
  const previewLocale = readDevPreviewQuery();
  if (previewLocale) {
    const [previewPack] = await Promise.all([
      loadDevPreviewPack(previewLocale),
      refreshInstalledFromHost(),
    ]);
    if (gen !== switchGeneration) return;
    if (previewPack) {
      await applyLoadedPack(previewPack, gen, false);
      return;
    }
  }

  const target = locale !== undefined ? locale : readStoredLocale();
  if (!isLocale(target) || target === BUILTIN_LOCALE) {
    current = BUILTIN_LOCALE;
    activeMeta = BUILTIN_META;
    dictionary = null;
    familyFallback = null;
    defaultFallback = null;
    missingSavedLocale = null;
    autoRecovering = false;
    applyDocument();
    emit();
    if (!previewLocale) {
      await refreshInstalledFromHost();
      if (gen === switchGeneration) emit();
    }
    return;
  }

  if (isBuiltinLocale(target)) {
    try {
      const [dict] = await Promise.all([
        loadBuiltinDictionary(target),
        previewLocale ? Promise.resolve(installed) : refreshInstalledFromHost(),
      ]);
      if (gen !== switchGeneration) return;
      current = target;
      activeMeta = BUILTIN_META_MAP[target];
      dictionary = dict;
      familyFallback = null;
      defaultFallback = null;
      missingSavedLocale = null;
      autoRecovering = false;
      applyDocument();
      emit();
      return;
    } catch {
      if (gen !== switchGeneration) return;
      current = BUILTIN_LOCALE;
      activeMeta = BUILTIN_META;
      dictionary = null;
      familyFallback = null;
      defaultFallback = null;
      missingSavedLocale = null;
      autoRecovering = false;
      applyDocument();
      emit();
      return;
    }
  }

  if (!previewLocale) {
    await refreshInstalledFromHost();
    if (gen !== switchGeneration) return;
  }

  let loaded: I18nLoadedPack | null = null;
  try {
    loaded = await api.i18nReadPack(target);
  } catch {
    loaded = null;
  }
  if (gen !== switchGeneration) return;

  if (loaded) {
    await applyLoadedPack(loaded, gen, false);
    return;
  }

  // Saved non-built-in community locale is not installed locally yet: render zh-CN non-blockingly
  // without erasing hghubx_locale.
  current = BUILTIN_LOCALE;
  activeMeta = BUILTIN_META;
  dictionary = null;
  familyFallback = null;
  defaultFallback = null;
  missingSavedLocale = target;

  if (hasAcceptedAgreement()) {
    autoRecovering = true;
    applyDocument();
    emit();
    void runDownloadAndApply(target, { silentRecoveryGen: gen });
  } else {
    autoRecovering = false;
    applyDocument();
    emit();
  }
}

/** 切换到内置语言（简/繁/英）或已安装的社区语言包；未安装或读取失败时保持当前语言并抛出当前语言错误。 */
export async function setLocale(locale: Locale): Promise<void> {
  if (!isLocale(locale)) throw new Error(tr("i18n.invalidLocale"));
  ensureProgressListener();

  if (locale === BUILTIN_LOCALE) {
    switchGeneration += 1;
    persistLocale(BUILTIN_LOCALE);
    current = BUILTIN_LOCALE;
    activeMeta = BUILTIN_META;
    dictionary = null;
    familyFallback = null;
    defaultFallback = null;
    missingSavedLocale = null;
    autoRecovering = false;
    applyDocument();
    emit();
    return;
  }

  if (isBuiltinLocale(locale)) {
    if (locale === current && dictionary !== null && !missingSavedLocale) {
      persistLocale(locale);
      return;
    }
    const gen = ++switchGeneration;
    let dict = getCachedBuiltinDictionary(locale);
    if (!dict) {
      try {
        dict = await loadBuiltinDictionary(locale);
      } catch (err) {
        throw new Error(extractErrorMessage(err, N_("i18n.loadFailed")));
      }
    }
    if (gen !== switchGeneration) return;
    persistLocale(locale);
    current = locale;
    activeMeta = BUILTIN_META_MAP[locale];
    dictionary = dict;
    familyFallback = null;
    defaultFallback = null;
    missingSavedLocale = null;
    autoRecovering = false;
    applyDocument();
    emit();
    return;
  }

  if (locale === current && dictionary !== null && !missingSavedLocale) {
    persistLocale(locale);
    return;
  }

  const gen = ++switchGeneration;
  let loaded: I18nLoadedPack;
  try {
    loaded = await api.i18nReadPack(locale);
  } catch (err) {
    throw new Error(extractErrorMessage(err, N_("i18n.packNotInstalled")));
  }
  if (gen !== switchGeneration) return;

  await applyLoadedPack(loaded, gen, true);
}

/**
 * 懒加载官方语言包目录（仅在用户打开设置语言区或底部快捷语言浮层时调用）。
 * 不变量 1：拉取失败且无缓存时保留错误态，绝不伪造空目录。
 */
export async function refreshLocaleRegistry(force = false): Promise<I18nRegistrySnapshot | null> {
  ensureProgressListener();
  if (
    !force &&
    registry &&
    registryStatus === "ready" &&
    Date.now() - lastRegistrySuccessAt < REGISTRY_SOFT_TTL_MS
  ) {
    return registry;
  }
  if (inFlightRegistry && !force) return inFlightRegistry;

  const reqId = ++registryRequestId;
  registryStatus = "loading";
  registryError = null;
  emit();

  const task = (async (): Promise<I18nRegistrySnapshot | null> => {
    try {
      const snap = await api.i18nFetchRegistry(force);
      if (reqId !== registryRequestId) return snap;
      registry = snap;
      registryStatus = "ready";
      registryError = null;
      lastRegistrySuccessAt = Date.now();
      installed = enrichInstalledList(installed, snap);
      if (!isBuiltinLocale(current)) {
        activeMeta = resolveLocaleMeta(current, installed, snap);
      }
      emit();
      return snap;
    } catch (err) {
      if (reqId !== registryRequestId) return null;
      registryStatus = "error";
      registryError = extractErrorMessage(err, N_("i18n.failedToLoadLanguages"));
      emit();
      return null;
    }
  })().finally(() => {
    if (inFlightRegistry === task) inFlightRegistry = null;
  });

  inFlightRegistry = task;
  return task;
}

async function runDownloadAndApply(
  locale: string,
  opts?: { silentRecoveryGen?: number },
): Promise<boolean> {
  ensureProgressListener();
  if (!isLocale(locale)) return false;
  if (isBuiltinLocale(locale)) {
    await setLocale(locale);
    return true;
  }

  const isSilentRecovery = opts?.silentRecoveryGen !== undefined;
  const gen = isSilentRecovery ? opts.silentRecoveryGen! : ++switchGeneration;
  downloadTargetGen.set(locale, gen);

  const existing = inFlightDownloads.get(locale);
  if (existing) return existing;

  const task = (async (): Promise<boolean> => {
    activeDownloadLocales.add(locale);
    setDownloadTask(locale, {
      phase: "connecting",
      percent: null,
      downloaded: 0,
      total: null,
    });
    emit();

    let summary: I18nInstalledPack;
    try {
      summary = await api.i18nDownloadPack(locale);
    } catch (err) {
      activeDownloadLocales.delete(locale);
      if (isSilentRecovery) autoRecovering = false;
      if (isSilentRecovery && downloadTargetGen.get(locale) === opts?.silentRecoveryGen) {
        // Silent boot recovery failed (e.g. offline): keep missingSavedLocale for 1-tap restore
        // without leaving a stale error state on the download row.
        setDownloadTask(locale, null);
      } else {
        const prev = downloads[locale];
        setDownloadTask(locale, {
          phase: "error",
          percent: null,
          downloaded: prev?.downloaded ?? 0,
          total: prev?.total ?? null,
          error: extractErrorMessage(err, N_("i18n.downloadFailed")),
        });
      }
      emit();
      return false;
    }

    activeDownloadLocales.delete(locale);
    setDownloadTask(locale, {
      phase: "ready",
      percent: 100,
      downloaded: summary.sizeBytes,
      total: summary.sizeBytes,
    });

    // Refresh installed index (fallback to merging returned summary).
    try {
      const raw = await api.i18nListInstalled();
      installed = buildInstalledList(Array.isArray(raw) ? raw : [summary], registry);
    } catch {
      const regMap = registry?.packs
        ? new Map(registry.packs.map((p) => [p.locale, p]))
        : undefined;
      const meta = metaFromInstalledPack(summary, regMap);
      installed = [...installed.filter((m) => m.code !== meta.code), meta];
    }

    const wantedGen = downloadTargetGen.get(locale);
    if (wantedGen !== switchGeneration) {
      if (isSilentRecovery) autoRecovering = false;
      setDownloadTask(locale, null);
      emit();
      return false;
    }

    try {
      const loaded = await api.i18nReadPack(locale);
      if (downloadTargetGen.get(locale) !== switchGeneration) {
        if (isSilentRecovery) autoRecovering = false;
        setDownloadTask(locale, null);
        emit();
        return false;
      }
      setDownloadTask(locale, null);
      return await applyLoadedPack(loaded, switchGeneration, true);
    } catch (err) {
      if (isSilentRecovery) {
        autoRecovering = false;
        setDownloadTask(locale, null);
      } else {
        setDownloadTask(locale, {
          phase: "error",
          percent: null,
          downloaded: summary.sizeBytes,
          total: summary.sizeBytes,
          error: extractErrorMessage(err, N_("i18n.loadFailed")),
        });
      }
      emit();
      return false;
    }
  })().finally(() => {
    if (inFlightDownloads.get(locale) === task) inFlightDownloads.delete(locale);
    downloadTargetGen.delete(locale);
  });

  inFlightDownloads.set(locale, task);
  return task;
}

/** 下载官方语言包并切换生效；若下载期间用户已切走语言，仅保留安装记录而不抢占当前语言。 */
export async function downloadAndApplyLocale(locale: string): Promise<boolean> {
  return runDownloadAndApply(locale);
}

/** 移除已安装的社区语言包（拒绝移除内置语言）；若移除的是当前语言则自动切回简体中文。 */
export async function removeLocalePack(locale: string): Promise<void> {
  if (!isLocale(locale) || isBuiltinLocale(locale)) {
    throw new Error(tr("i18n.cannotRemoveBuiltin"));
  }
  const remaining = await api.i18nRemovePack(locale);
  installed = buildInstalledList(Array.isArray(remaining) ? remaining : [], registry);
  setDownloadTask(locale, null);
  if (missingSavedLocale === locale) {
    missingSavedLocale = null;
    autoRecovering = false;
  }

  if (current === locale) {
    switchGeneration += 1;
    persistLocale(BUILTIN_LOCALE);
    current = BUILTIN_LOCALE;
    activeMeta = BUILTIN_META;
    dictionary = null;
    familyFallback = null;
    defaultFallback = null;
    applyDocument();
    emit();
    return;
  }

  if (!isBuiltinLocale(current)) {
    const gen = switchGeneration;
    const nextFallbacks = await loadFallbacks(current, installed);
    if (gen === switchGeneration) {
      familyFallback = nextFallbacks.family;
      defaultFallback = nextFallbacks.defaultFallback;
    }
  }
  emit();
}
