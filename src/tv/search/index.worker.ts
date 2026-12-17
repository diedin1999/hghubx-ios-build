import { pinyin } from "pinyin-pro";
import type { TvContent } from "../model";
import type { CatalogCheckpoint, CatalogQuery, SearchPreferences, WorkerRequest, WorkerResponse } from "./protocol";

// This module is reachable only through the TV edition's worker entry.
// Keep the worker free of main-thread i18n bundles; SearchPage translates these keys with tr().
const N_ = <T extends string>(source: T): T => source;
type IndexedContent = { source: string; key: string; initials: string; content: TvContent };
const scope = self as unknown as { onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null; postMessage: (value: WorkerResponse) => void };
let database: Promise<IDBDatabase> | undefined;
let activeSource = "", activeGeneration = 0;
const writes = new Set<IDBTransaction>();
const normalize = (text: string) => text.normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
const normalizedTag = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

function ensureStores(db: IDBDatabase) {
  if (!db.objectStoreNames.contains("content")) {
    const content = db.createObjectStore("content", { keyPath: ["source", "key"] });
    content.createIndex("source", "source", { unique: false });
  }
  if (!db.objectStoreNames.contains("checkpoints")) {
    db.createObjectStore("checkpoints", { keyPath: "source" });
  }
}

function openDatabase() {
  if (!database) database = new Promise<IDBDatabase>((resolve, reject) => {
    let repaired = false;
    const open = () => {
      const request = indexedDB.open("hghubx-tv-catalog-v1", 1);
      request.onupgradeneeded = () => { ensureStores(request.result); };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("content") || !db.objectStoreNames.contains("checkpoints")) {
          db.close();
          if (repaired) {
            database = undefined;
            reject(new Error(N_("tv.failedToOpenCatalogStorage")));
            return;
          }
          repaired = true;
          const del = indexedDB.deleteDatabase("hghubx-tv-catalog-v1");
          del.onsuccess = () => open();
          del.onerror = () => { database = undefined; reject(del.error || new Error(N_("tv.failedToOpenCatalogStorage"))); };
          return;
        }
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
      request.onerror = () => { database = undefined; reject(request.error || new Error(N_("tv.failedToOpenCatalogStorage"))); };
      request.onblocked = () => { database = undefined; reject(new Error(N_("tv.catalogStorageIsUpgradingPleaseReopen"))); };
    };
    open();
  });
  return database;
}
function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
function completed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => { writes.delete(transaction); resolve(); };
    transaction.onabort = transaction.onerror = () => { writes.delete(transaction); reject(transaction.error || new Error(N_("tv.catalogSaveCanceled"))); };
  });
}
function metadata(value: TvContent): TvContent {
  // Explicit allowlist: playback URLs and post article bodies never reach storage.
  return { kind: value.kind, id: value.id, title: value.title, cover: value.cover || "", tags: [...(value.tags || [])],
    hot: Number.isFinite(value.hot) ? value.hot : 0, score: value.score, description: value.description, episodeCount: value.episodeCount };
}
function indexed(source: string, value: TvContent): IndexedContent {
  const content = metadata(value);
  return { source, key: `${content.kind}:${content.id}`, content,
    initials: normalize(pinyin(content.title, { pattern: "first", toneType: "none", type: "array", nonZh: "consecutive" }).join("")) };
}
const EMPTY_BLOCKED_SET = new Set<string>();
function allowed(content: TvContent, preferences: SearchPreferences, blockedSet: Set<string>) {
  if (preferences.paused) return true;
  const tags = content.tags;
  if (!tags.length) return !preferences.hideUntagged;
  let hasNonEmptyTag = false;
  for (let i = 0; i < tags.length; i++) {
    const tag = normalizedTag(tags[i]);
    if (!tag) continue;
    hasNonEmptyTag = true;
    if (blockedSet.has(tag)) return false;
  }
  return hasNonEmptyTag || !preferences.hideUntagged;
}
async function handle(message: WorkerRequest): Promise<unknown> {
  if (message.type === "activate") {
    activeSource = message.source; activeGeneration = message.generation;
    for (const tx of writes) { try { tx.abort(); } catch { /* Already committed. */ } }
    writes.clear(); return null;
  }
  const db = await openDatabase();
  if (message.type === "status") {
    const tx = db.transaction(["checkpoints", "content"], "readonly");
    const saved = result(tx.objectStore("checkpoints").get(message.source)) as Promise<CatalogCheckpoint | undefined>;
    const count = result(tx.objectStore("content").index("source").count(IDBKeyRange.only(message.source)));
    const [checkpoint, actualCount] = await Promise.all([saved, count]);
    return checkpoint ? { ...checkpoint, count: actualCount } : {
      source: message.source, channels: [], count: actualCount, complete: false, updatedAt: 0, startedAt: 0, error: "",
    } satisfies CatalogCheckpoint;
  }
  if (message.type === "metadata" || message.type === "save") {
    if (message.source !== activeSource || message.generation !== activeGeneration) throw new Error(N_("tv.sourceChangedDiscardedStaleCatalog"));
    const records = message.items.filter(item => (item.kind === "video" || item.kind === "post") && Number.isFinite(item.id) && item.id > 0 && !!item.title).map(item => indexed(message.source, item));
    const tx = db.transaction(["content", "checkpoints"], "readwrite");
    writes.add(tx);
    const done = completed(tx);
    // Mark rejection handled while IDB requests run; the final await still propagates it.
    void done.catch(() => {});
    const content = tx.objectStore("content");
    for (const row of records) content.put(row);
    const count = await result(content.index("source").count(IDBKeyRange.only(message.source)));
    let checkpoint = message.type === "save" ? message.checkpoint : await result(tx.objectStore("checkpoints").get(message.source)) as CatalogCheckpoint | undefined;
    if (checkpoint) {
      checkpoint = { ...checkpoint, count };
      tx.objectStore("checkpoints").put(checkpoint);
    }
    await done;
    return checkpoint || { count };
  }
  const query = normalize(message.query);
  const blockedSet = message.preferences.paused || !message.preferences.blockedTags.length
    ? EMPTY_BLOCKED_SET
    : new Set(message.preferences.blockedTags.map(normalizedTag).filter(Boolean));
  const tx = db.transaction("content", "readonly");
  const cursor = tx.objectStore("content").index("source").openCursor(IDBKeyRange.only(message.source));
  const matches: { row: IndexedContent; rank: number }[] = [];
  await new Promise<void>((resolve, reject) => {
    cursor.onerror = () => reject(cursor.error);
    cursor.onsuccess = () => {
      const next = cursor.result;
      if (!next) { resolve(); return; }
      const row = next.value as IndexedContent;
      const position = row.initials.indexOf(query);
      if (position >= 0 && allowed(row.content, message.preferences, blockedSet)) matches.push({ row, rank: row.initials === query ? 0 : position === 0 ? 1 : 2 });
      next.continue();
    };
  });
  matches.sort((a, b) => a.rank - b.rank || b.row.content.hot - a.row.content.hot || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0));
  const offset = Math.max(0, message.offset), end = offset + Math.min(50, Math.max(1, message.limit));
  return { items: matches.slice(offset, end).map(item => item.row.content), total: matches.length,
    nextOffset: Math.min(end, matches.length), hasMore: end < matches.length } satisfies CatalogQuery;
}
scope.onmessage = event => {
  const message = event.data;
  void handle(message).then(value => scope.postMessage({ requestId: message.requestId, value }),
    error => scope.postMessage({ requestId: message.requestId, error: error instanceof Error ? error.message : String(error) }));
};
