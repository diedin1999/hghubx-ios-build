import { useSyncExternalStore } from "react";
import { api, type UpdateInfo } from "../api/api";
import { readDismissedUpdateTag, UPDATE_DISMISSED_KEY, writeDismissedUpdateTag } from "../storage/storage";

let info: UpdateInfo | null = null;
let dialogInfo: UpdateInfo | null = null;
let dismissedKey = readDismissedUpdateTag();
let pending: Promise<UpdateInfo> | null = null;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach(listener => listener());
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key !== null && event.key !== UPDATE_DISMISSED_KEY) return;
    const next = readDismissedUpdateTag();
    if (next !== dismissedKey) {
      dismissedKey = next;
      notify();
    }
  });
}

export function appUpdateKey(target: UpdateInfo | null): string {
  return (target?.tag || target?.latest || "").trim();
}

export function formatAssetSize(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace(/\.0+$/, "")} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function checkAppUpdate(): Promise<UpdateInfo> {
  if (!pending) {
    pending = api.checkUpdate().then(next => {
      info = next;
      if (next.has_update && dialogInfo !== null) {
        dialogInfo = next;
      }
      notify();
      return next;
    }).finally(() => { pending = null; });
  }
  return pending;
}

export const checkAppUpdateInBackground = () => checkAppUpdate().then(() => true, () => false);

export function dismissAppUpdate(versionKey: string): void {
  const normalized = versionKey.trim();
  if (!normalized) return;
  dismissedKey = normalized;
  writeDismissedUpdateTag(normalized);
  notify();
}

export function openAppUpdateDialog(next?: UpdateInfo | null): void {
  dialogInfo = next ?? info;
  notify();
}

export function closeAppUpdateDialog(): void {
  if (dialogInfo === null) return;
  dialogInfo = null;
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getPromptVisible(): boolean {
  if (info?.has_update !== true) return false;
  const key = appUpdateKey(info);
  return key !== "" && dismissedKey !== key;
}

export function useAppUpdate() {
  return useSyncExternalStore(subscribe, () => info);
}

export function useAppHasUpdate() {
  return useSyncExternalStore(subscribe, () => info?.has_update === true);
}

export function useAppUpdatePromptVisible(): boolean {
  return useSyncExternalStore(subscribe, getPromptVisible);
}

export function useAppUpdateDialog(): UpdateInfo | null {
  return useSyncExternalStore(subscribe, () => dialogInfo);
}
