import { api } from "../../shared/api/api";
import type { Paged, Post } from "../../shared/api/types";

const POSTS_CACHE_TTL_MS = 60_000;
const MAX_POST_CATEGORY_ENTRIES = 16;

type PostsCacheEntry = {
  data: Paged<Post>;
  at: number;
};

const categoryCache = new Map<string, PostsCacheEntry>();
const categoryInFlight = new Map<string, Promise<Paged<Post>>>();
let cacheEpoch = 0;

/** Build the cache scope key isolating post category page-1 entries by source revision, account, and line epoch. */
export function buildPostsCacheScope(sourceRev: string, accountScope: string, lineEpoch: number): string {
  return `${sourceRev}:${accountScope}:${lineEpoch}`;
}

/** Clear all cached post category pages and bump epoch so in-flight requests from prior proxy/line epochs do not write back. */
export function clearPostsCache(): void {
  cacheEpoch += 1;
  categoryCache.clear();
  categoryInFlight.clear();
}

if (typeof window !== "undefined") {
  window.addEventListener("hg:proxy-changed", clearPostsCache);
}

function readFreshEntry(key: string): Paged<Post> | null {
  const entry = categoryCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at >= POSTS_CACHE_TTL_MS) {
    categoryCache.delete(key);
    return null;
  }
  categoryCache.delete(key);
  categoryCache.set(key, entry);
  return entry.data;
}

function writeEntry(key: string, data: Paged<Post>): void {
  categoryCache.delete(key);
  categoryCache.set(key, { data, at: Date.now() });
  while (categoryCache.size > MAX_POST_CATEGORY_ENTRIES) {
    const oldest = categoryCache.keys().next().value;
    if (oldest === undefined) break;
    categoryCache.delete(oldest);
  }
}

/** Fetch page 1 of a post category using a 60s scoped LRU cache and single-flight deduplication. */
export function fetchCachedPostCategoryPage1(scope: string, route: string, force = false): Promise<Paged<Post>> {
  const key = `${scope}:${route}`;
  if (!force) {
    const hit = readFreshEntry(key);
    if (hit !== null) return Promise.resolve(hit);
    const pending = categoryInFlight.get(key);
    if (pending) return pending;
  }
  const epoch = cacheEpoch;
  const req = api.postCategory(route, 1, 20, "latest")
    .then((res) => {
      if (epoch === cacheEpoch && res !== null && res !== undefined) {
        writeEntry(key, res);
      }
      return res;
    })
    .finally(() => {
      if (categoryInFlight.get(key) === req) {
        categoryInFlight.delete(key);
      }
    });
  categoryInFlight.set(key, req);
  return req;
}
