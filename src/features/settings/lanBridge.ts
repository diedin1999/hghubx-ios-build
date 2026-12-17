import { api, isMobile, platform } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { applyIncomingSourceOrganization } from "../../shared/lan/merge";
import type { LanDeviceKind, LanSyncPayload } from "../../shared/lan/types";
import { notifySourceChanged } from "../../shared/lib/sourceEvents";
import { mergeContentPreferences } from "../../shared/model/contentPreferences";
import type { AccountState } from "../../shared/model/store";
import { autoLineEnabled, setAutoLine } from "../../shared/network/autoLine";

let activeForegroundCount = 0;

export function enterLanInterconnectForeground(): void {
  activeForegroundCount++;
}

export function leaveLanInterconnectForeground(): void {
  activeForegroundCount = Math.max(0, activeForegroundCount - 1);
}

/** Used by App.tsx so global background listeners do not double-apply while LanInterconnect is open. */
export function isLanInterconnectForegroundActive(): boolean {
  return activeForegroundCount > 0;
}

export function standardDeviceKind(): LanDeviceKind {
  return isMobile ? "phone" : "desktop";
}

export function defaultStandardDeviceName(): string {
  if (platform === "ios") return "iPhone";
  if (platform === "android") return tr("tvSync.androidPhone");
  if (platform === "harmony") return "HarmonyOS";
  if (platform === "macos") return "Mac";
  if (platform === "windows") return "Windows";
  return "Linux";
}

export function notifyLanSourceChanged(): void {
  notifySourceChanged();
}

export type StandardLanSyncContext = {
  installedSourceIds?: Iterable<string>;
  activeSourceId?: string | null;
  accountScope: string;
  mergePeerLibraries: AccountState["mergePeerLibraries"];
  setPreferHevc: (on: boolean) => void;
};

/** Apply an incoming v2 LAN sync payload safely for Standard edition (source-scoped, non-destructive). */
export async function applyStandardLanSyncPayload(
  payload: LanSyncPayload,
  ctx: StandardLanSyncContext,
): Promise<string> {
  let installedIds: string[] | undefined;
  let activeSid: string | null = ctx.activeSourceId?.trim() || null;
  try {
    const state = await api.sourceState();
    installedIds = state.sources.map((s) => s.id);
    if (state.activeSourceId?.trim()) {
      activeSid = state.activeSourceId.trim();
    }
  } catch {
    installedIds = ctx.installedSourceIds ? [...ctx.installedSourceIds] : undefined;
  }

  let pulled = 0;
  if (payload.libraries) {
    const res = ctx.mergePeerLibraries(payload.libraries, installedIds, ctx.accountScope);
    pulled += res.addedFavs + res.addedPostFavs + res.updatedHistory;
  }
  if (payload.contentPrefs) {
    mergeContentPreferences({
      blockedTags: payload.contentPrefs.blockedTags,
      pinnedTags: payload.contentPrefs.pinnedTags,
    });
  }
  if (payload.sourceOrg) {
    applyIncomingSourceOrganization(payload.sourceOrg, installedIds);
  }
  if (payload.playbackPrefs) {
    const pb = payload.playbackPrefs;
    if (typeof pb.preferHevc === "boolean") {
      ctx.setPreferHevc(pb.preferHevc);
    }
    const activeLine = activeSid && pb.lineBySource ? pb.lineBySource[activeSid] : undefined;
    let lineApplied = false;
    if (typeof pb.autoLine === "boolean") {
      await setAutoLine(pb.autoLine).catch(() => {});
      if (!pb.autoLine && activeLine) {
        await api.lineSet(activeLine).then(() => { lineApplied = true; }).catch(() => {});
      }
    } else if (activeLine && !autoLineEnabled()) {
      await api.lineSet(activeLine).then(() => { lineApplied = true; }).catch(() => {});
    }
    if (lineApplied) {
      window.dispatchEvent(new Event("hg:line-changed"));
    }
  }
  return pulled > 0
    ? `${tr("lan.syncComplete")} · ${tr("tvSync.pulled", pulled)}`
    : tr("lan.syncComplete");
}
