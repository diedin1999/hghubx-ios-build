import { api, type TvSyncEnvelope } from "../shared/api/api";
import { tr } from "../shared/i18n";
import { applyIncomingSourceOrganization } from "../shared/lan/merge";
import type { LanSyncPayload } from "../shared/lan/types";
import { mergeContentPreferences } from "../shared/model/contentPreferences";
import { setAutoLine } from "../shared/network/autoLine";
import { mergeSourceLibraryBuckets, mergeSyncedLibrary } from "./library";
import { setPlaybackPreferences } from "./preferences";

export async function applyTvSyncEnvelope(env: TvSyncEnvelope): Promise<string> {
  const { sync, source } = env;
  const parts: string[] = [];
  if (source) {
    parts.push(`${source.name} v${source.version}`);
  }

  const hasLib = Boolean(sync.favs?.length || sync.postFavs?.length || sync.history?.length);
  if (hasLib) {
    const lib = await mergeSyncedLibrary({
      favs: sync.favs,
      postFavs: sync.postFavs,
      history: sync.history,
    }, source?.id);
    if (lib.favs > 0) parts.push(tr("tv.favorites", lib.favs));
    if (lib.postFavs > 0) parts.push(tr("tv.savedPosts", lib.postFavs));
    if (lib.history > 0) parts.push(tr("tv.historyItems", lib.history));
  }

  let prefsApplied = false;
  if (sync.contentPreferences) {
    mergeContentPreferences(sync.contentPreferences);
    prefsApplied = true;
  }
  if (typeof sync.preferHevc === "boolean") {
    try {
      setPlaybackPreferences({ quality: sync.preferHevc ? "hevc" : "main" });
      prefsApplied = true;
    } catch { /* keep playback responsive on storage failure */ }
  }
  if (typeof sync.autoLine === "boolean") {
    await setAutoLine(sync.autoLine).catch(() => {});
    if (!sync.autoLine && sync.lineBase) {
      await api.lineSet(sync.lineBase).catch(() => {});
    }
    prefsApplied = true;
  } else if (sync.lineBase) {
    await api.lineSet(sync.lineBase).catch(() => {});
    prefsApplied = true;
  }

  if (prefsApplied) parts.push(tr("tv.preferences"));
  return parts.length ? tr("tv.synced", parts.join(" · ")) : tr("tv.syncReceived");
}

export type TvLanSyncApplyResult = {
  summary: string;
  favs: number;
  postFavs: number;
  history: number;
  sourcesMerged: number;
  prefsApplied: boolean;
};

/** Apply a source-scoped v2 `LanSyncPayload` into TV IndexedDB library and preferences. */
export async function applyTvLanSyncPayload(
  payload: LanSyncPayload | null | undefined,
  options?: {
    installedSourceIds?: Iterable<string>;
    activeSourceId?: string | null;
  },
): Promise<TvLanSyncApplyResult> {
  if (!payload || typeof payload !== "object") {
    return {
      summary: tr("tv.syncReceived"),
      favs: 0,
      postFavs: 0,
      history: 0,
      sourcesMerged: 0,
      prefsApplied: false,
    };
  }

  const parts: string[] = [];
  let favs = 0;
  let postFavs = 0;
  let history = 0;
  let sourcesMerged = 0;

  if (payload.libraries && Object.keys(payload.libraries).length > 0) {
    const lib = await mergeSourceLibraryBuckets(payload.libraries, options?.installedSourceIds);
    favs = lib.favs;
    postFavs = lib.postFavs;
    history = lib.history;
    sourcesMerged = lib.sourcesMerged;
    if (favs > 0) parts.push(tr("tv.favorites", favs));
    if (postFavs > 0) parts.push(tr("tv.savedPosts", postFavs));
    if (history > 0) parts.push(tr("tv.historyItems", history));
  }

  let prefsApplied = false;
  if (payload.contentPrefs) {
    mergeContentPreferences(payload.contentPrefs);
    prefsApplied = true;
  }
  if (payload.sourceOrg && Object.keys(payload.sourceOrg).length > 0) {
    if (applyIncomingSourceOrganization(payload.sourceOrg, options?.installedSourceIds)) {
      prefsApplied = true;
    }
  }

  const pb = payload.playbackPrefs;
  if (pb) {
    if (typeof pb.preferHevc === "boolean") {
      try {
        setPlaybackPreferences({ quality: pb.preferHevc ? "hevc" : "main" });
        prefsApplied = true;
      } catch { /* keep playback responsive on storage failure */ }
    }
    const activeSid = options?.activeSourceId?.trim() || null;
    const activeLine = activeSid && pb.lineBySource ? pb.lineBySource[activeSid] : undefined;
    if (typeof pb.autoLine === "boolean") {
      await setAutoLine(pb.autoLine).catch(() => {});
      if (!pb.autoLine && activeLine) {
        await api.lineSet(activeLine).catch(() => {});
      }
      prefsApplied = true;
    } else if (activeLine) {
      await api.lineSet(activeLine).catch(() => {});
      prefsApplied = true;
    }
  }

  if (prefsApplied) parts.push(tr("tv.preferences"));
  return {
    summary: parts.length ? tr("tv.synced", parts.join(" · ")) : tr("tv.syncReceived"),
    favs,
    postFavs,
    history,
    sourcesMerged,
    prefsApplied,
  };
}
