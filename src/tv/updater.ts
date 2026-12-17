import { useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { api, APP_VERSION, type UpdateInfo } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import { N_ } from "../shared/i18n";

export type TvUpdatePhase = "connecting" | "downloading" | "verifying" | "ready";
export type TvUpdateProgress = {
  phase: TvUpdatePhase;
  source: string;
  attempt: number;
  totalAttempts: number;
  downloaded: number;
  total: number | null;
  percent: number | null;
};
export type TvUpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export type TvInstallerBridge = {
  canInstall?: () => boolean;
  hasCachedUpdate?: () => boolean;
  installCachedUpdate: () => string;
};

declare global {
  interface Window {
    HGhubXTvInstaller?: TvInstallerBridge;
  }
}

export type TvUpdaterSnapshot = {
  status: TvUpdateStatus;
  info: UpdateInfo | null;
  progress: TvUpdateProgress | null;
  downloadedUrl: string;
  downloadedSource: string;
  installerMessage: string;
  error: string;
};

let state: TvUpdaterSnapshot = {
  status: "idle",
  info: null,
  progress: null,
  downloadedUrl: "",
  downloadedSource: "",
  installerMessage: "",
  error: "",
};

let pendingCheck: Promise<boolean> | null = null;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};
function emit(patch: Partial<TvUpdaterSnapshot>) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}

export function formatApkSize(bytes?: number | null): string {
  if (!bytes || !isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export type TvReleaseNoteLine = {
  kind: "heading" | "item";
  text: string;
};

function cleanTvReleaseNoteInline(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/\[([^\]]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/`+([^`\n]+)`+/g, "$1")
    .replace(/(\*\*|__)([^\n]+?)\1/g, "$2")
    .replace(/(\*|_)([^\n]+?)\1/g, "$2")
    .replace(/\\([\\`*_![\]])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseTvReleaseNotes(notes?: string): TvReleaseNoteLine[] {
  if (!notes) return [];
  const out: TvReleaseNoteLine[] = [];
  for (const rawLine of notes.split(/\r\n?|\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) continue;
    const heading = /^#{1,6}\s+(.+?)(?:\s+#+)?$/.exec(trimmed);
    if (heading) {
      const text = cleanTvReleaseNoteInline(heading[1]);
      if (text) out.push({ kind: "heading", text });
      continue;
    }
    const stripped = trimmed
      .replace(/^>\s*/, "")
      .replace(/^(?:[-*+•]|\d{1,9}[.)])\s+/, "");
    const text = cleanTvReleaseNoteInline(stripped);
    if (text) out.push({ kind: "item", text });
  }
  return out;
}

export function summarizeReleaseNotes(notes?: string): string[] {
  return parseTvReleaseNotes(notes)
    .filter((entry) => entry.kind === "item")
    .map((entry) => entry.text);
}

const snap = () => state;

export function checkTvUpdate(manual = true): Promise<boolean> {
  if (snap().status === "downloading") return Promise.resolve(false);
  if (manual && snap().status !== "checking") {
    emit({ status: "checking", error: "", installerMessage: "" });
  }
  if (pendingCheck) return pendingCheck;
  pendingCheck = api.checkUpdate({ edition: "tv", currentVersion: APP_VERSION }).then(info => {
    if (snap().status === "downloading") return false;
    const keepDownloaded =
      Boolean(info.has_update && info.asset?.url && snap().downloadedUrl === info.asset.url) &&
      window.HGhubXTvInstaller?.hasCachedUpdate?.() !== false;
    emit({
      info,
      status: keepDownloaded ? "downloaded" : info.has_update ? "available" : "up-to-date",
      error: "",
    });
    return true;
  }).catch((e: unknown) => {
    if (snap().status === "checking") {
      emit({ status: snap().info?.has_update ? "available" : "error", error: formatUserError(e, N_("common.failed")) });
    }
    return false;
  }).finally(() => { pendingCheck = null; });
  return pendingCheck;
}

export function installCachedTvUpdate(): string {
  const bridge = window.HGhubXTvInstaller;
  if (!bridge) {
    emit({
      installerMessage: N_("tv.updatePackageIsReadyComplete"),
      error: "",
    });
    return "unsupported";
  }
  let outcome = "failed";
  try {
    outcome = bridge.installCachedUpdate();
  } catch {
    outcome = "failed";
  }
  if (outcome === "launched") {
    emit({
      status: "downloaded",
      installerMessage: N_("tv.systemInstallerOpenedConfirm"),
      error: "",
    });
  } else if (outcome === "permission_requested") {
    emit({
      status: "downloaded",
      installerMessage: N_("tv.enableInstallUnknownAppsInSystem"),
      error: "",
    });
  } else if (outcome === "missing") {
    emit({
      status: state.info?.has_update ? "available" : "idle",
      downloadedUrl: "",
      downloadedSource: "",
      installerMessage: "",
      error: N_("tv.cachedUpdatePackageIsMissingOr"),
    });
  } else {
    emit({
      status: "downloaded",
      installerMessage: "",
      error: N_("tv.couldNotOpenSystemInstallerCheck"),
    });
  }
  return outcome;
}

export async function downloadAndInstallTvUpdate(): Promise<void> {
  if (state.status === "downloading" || state.status === "checking") return;
  const asset = state.info?.asset;
  if (!state.info?.has_update || !asset?.url) {
    emit({ error: N_("tv.noApkMatchingThisDevicesArchitecture") });
    return;
  }
  emit({
    status: "downloading",
    error: "",
    installerMessage: "",
    progress: {
      phase: "connecting",
      source: "",
      attempt: 1,
      totalAttempts: 3,
      downloaded: 0,
      total: asset.size ?? null,
      percent: 0,
    },
  });
  const onProgress = new Channel<TvUpdateProgress>((progress) => {
    if (state.status === "downloading") {
      emit({ progress });
    }
  });
  try {
    const result = await invoke<{ ok: boolean; size: number; sha256: string; source: string }>(
      "download_tv_update",
      {
        url: asset.url,
        size: asset.size ?? null,
        sha256: asset.sha256 ?? null,
        onProgress,
      },
    );
    emit({
      status: "downloaded",
      progress: null,
      downloadedUrl: asset.url,
      downloadedSource: result.source || "github.com",
      error: "",
    });
    installCachedTvUpdate();
  } catch (e) {
    emit({
      status: state.info?.has_update ? "available" : "error",
      progress: null,
      error: formatUserError(e, N_("common.failed")),
    });
  }
}

export function cancelTvUpdateDownload(): void {
  void invoke("cancel_tv_update").catch(() => {});
  if (state.status === "downloading") {
    emit({
      status: state.info?.has_update ? "available" : "idle",
      progress: null,
      error: N_("tv.downloadCanceled"),
    });
  }
}

export function resetCachedTvUpdate(): void {
  if (state.downloadedUrl || state.status === "downloaded") {
    emit({
      downloadedUrl: "",
      downloadedSource: "",
      installerMessage: "",
      status: state.info?.has_update ? "available" : state.info ? "up-to-date" : "idle",
    });
  }
}

export const useTvUpdater = () => useSyncExternalStore(subscribe, () => state);
export const useTvHasUpdate = () => useSyncExternalStore(subscribe, () => Boolean(state.info?.has_update));
