/**
 * 离线下载（由 FVideoHub 移植到 HGhubX 模板）：
 * - 任务进度来自 Rust 端 `dl://progress` 事件；
 * - 已完成的记录存在本机 localStorage，文件本身落在应用数据目录的 downloads/ 下；
 * - 同一作品的多集在「我的下载」里按作品合并成一张卡片。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import { api } from "../../shared/api/api";
import type { Episode, PlayInfo } from "../../shared/api/types";
import { sanitizePlayQualities } from "../playback/qualityPolicy";

export type DlState = "queued" | "running" | "done" | "error" | "canceled";

export interface DlRow {
  id: string;
  name: string;
  state: DlState;
  done: number;
  total: number;
  bytes: number;
  path?: string | null;
  err?: string | null;
}

/** 已完成的下载，持久保存在本机，下载页读它 */
export interface DlSaved {
  id: string;
  name: string;
  path: string;
  bytes: number;
  at: number;
  /** 同一作品的多集合并成一张卡片时用 */
  videoId?: number;
  title?: string;
  cover?: string;
  episodeNum?: number;
  episodeLabel?: string;
}

export interface DlProgress {
  pos: number;
  dur: number;
  at: number;
}

export interface DlSnapshot {
  rows: DlRow[];
  saved: DlSaved[];
  progress: Record<string, DlProgress>;
  dir: string;
}

const DIR_KEY = "hghubx.download.dir";
const SAVED_KEY = "hghubx.download.saved";
const PROGRESS_KEY = "hghubx.download.progress";

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 忽略写入失败 */
  }
}

let dir = localStorage.getItem(DIR_KEY) || "";
let rows: DlRow[] = [];
let saved: DlSaved[] = readJson<DlSaved[]>(SAVED_KEY, []);
let progress: Record<string, DlProgress> = readJson<DlProgress[] | Record<string, DlProgress>>(PROGRESS_KEY, {}) as Record<string, DlProgress>;
const listeners = new Set<() => void>();
let snap: DlSnapshot = { rows, saved, progress, dir };

function notify() {
  snap = { rows, saved, progress, dir };
  for (const listener of listeners) listener();
}

// 移动端省电：下载进度事件可能每秒数十次，合并为最多 3 次/秒的界面刷新
let lastPaint = 0;
let paintTimer = 0;
function schedulePaint() {
  const now = Date.now();
  if (now - lastPaint >= 300) { lastPaint = now; notify(); return; }
  if (paintTimer) return;
  paintTimer = window.setTimeout(() => { paintTimer = 0; lastPaint = Date.now(); notify(); }, 300 - (now - lastPaint));
}

function setRows(next: DlRow[], immediate = true) {
  rows = next;
  if (immediate) { lastPaint = Date.now(); notify(); } else schedulePaint();
}

function setSaved(next: DlSaved[]) {
  saved = next.slice(0, 500);
  writeJson(SAVED_KEY, saved);
  notify();
}

let pruned = false;
/** 启动时把本地已不存在（被手动删掉/移走）的文件从记录里清掉，避免留下点不开也删不掉的旧条目 */
async function pruneMissing() {
  if (pruned || !saved.length) return;
  pruned = true;
  try {
    const flags = await invoke<boolean[]>("dl_exists", { paths: saved.map(item => item.path) });
    if (!Array.isArray(flags) || flags.length !== saved.length) throw new Error("长度不一致");
    const keep: DlSaved[] = [];
    const gone: string[] = [];
    saved.forEach((item, index) => (flags[index] ? keep.push(item) : gone.push(item.id)));
    if (!gone.length) return;
    const nextProgress = { ...progress };
    for (const id of gone) delete nextProgress[id];
    progress = nextProgress;
    writeJson(PROGRESS_KEY, progress);
    setSaved(keep);
  } catch {
    pruned = false;
  }
}

/** 进「我的下载」页时再核一次文件是否存在，手动删掉的文件立刻从列表消失 */
export async function verifySaved(): Promise<void> {
  pruned = false;
  await pruneMissing();
}

let listening = false;
function ensureListener() {
  if (listening) return;
  listening = true;
  void pruneMissing();
  void listen<DlRow>("dl://progress", event => {
    const patch = event.payload;
    const index = rows.findIndex(row => row.id === patch.id);
    if (index < 0) return;
    const next = rows.slice();
    next[index] = { ...next[index], ...patch };
    const finished = patch.state === "done" || patch.state === "error" || patch.state === "canceled";
    setRows(next, finished);
    if (patch.state === "done" && patch.path) remember(next[index]);
  });
}

interface RowMeta { videoId?: number; title?: string; cover?: string; episodeNum?: number; episodeLabel?: string }
const metas = new Map<string, RowMeta>();

function remember(row: DlRow) {
  if (!row.path) return;
  const meta = metas.get(row.id);
  const record: DlSaved = {
    id: row.id, name: row.name, path: row.path, bytes: row.bytes, at: Date.now(),
    videoId: meta?.videoId, title: meta?.title, cover: meta?.cover,
    episodeNum: meta?.episodeNum, episodeLabel: meta?.episodeLabel,
  };
  const rest = saved.filter(item => item.path !== record.path);
  setSaved([record, ...rest]);
}

export function downloadDir() {
  return dir;
}

export function setDownloadDir(next: string) {
  dir = next;
  try {
    localStorage.setItem(DIR_KEY, next);
  } catch {
    /* 忽略隐私模式下的写入失败 */
  }
  notify();
}

/** 没设置过目录时向后端要默认目录（应用数据目录/downloads） */
export async function ensureDownloadDir(): Promise<string> {
  if (dir.trim()) return dir.trim();
  try {
    const fallback = await invoke<string>("dl_default_dir");
    if (fallback) setDownloadDir(fallback);
    return fallback || "";
  } catch {
    return "";
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 下载页用的快照：任务 + 已完成 + 回放进度 */
export function useDownloadStore(): DlSnapshot {
  ensureListener();
  return useSyncExternalStore(subscribe, () => snap);
}

export function useDownloadRows(): DlRow[] {
  return useDownloadStore().rows;
}

export function savedProgress(id: string): DlProgress | undefined {
  return progress[id];
}

export function saveProgress(id: string, pos: number, dur: number) {
  if (!Number.isFinite(pos) || pos < 0) return;
  progress = { ...progress, [id]: { pos, dur: Number.isFinite(dur) ? dur : 0, at: Date.now() } };
  writeJson(PROGRESS_KEY, progress);
  notify();
}

/** 删除已下载文件并从列表移除 */
export async function deleteDownload(item: DlSaved): Promise<void> {
  await invoke("dl_delete", { path: item.path });
  forgetSaved(item.id);
}

export async function deleteDownloads(items: DlSaved[]): Promise<string[]> {
  const failed: string[] = [];
  for (const item of items) {
    try {
      await deleteDownload(item);
    } catch (error) {
      failed.push(`${item.name}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failed;
}

export function forgetSaved(id: string) {
  setSaved(saved.filter(item => item.id !== id));
  if (progress[id]) {
    const next = { ...progress };
    delete next[id];
    progress = next;
    writeJson(PROGRESS_KEY, progress);
    notify();
  }
}

export function cancelDownload(id: string) {
  void invoke("dl_cancel", { id }).catch(() => {});
}

export function revealDownload(path: string) {
  void invoke("dl_reveal", { path }).catch(() => {});
}

export function clearFinished() {
  setRows(rows.filter(row => row.state === "queued" || row.state === "running"));
}

/** 把一集解析结果（PlayInfo）变成可下载的地址：按清晰度上限挑一路 */
export function pickDownloadSource(info: PlayInfo, maxHeight?: number): { url: string; format: "hls" | "progressive" } | null {
  const main = (info.streams?.main || info.video_url || "").trim();
  const hevc = (info.streams?.hevc || info.video_url_hevc || "").trim();
  const qualities = sanitizePlayQualities(info.qualities);
  let url = "";
  if (qualities.length) {
    let pool = qualities;
    if (maxHeight && maxHeight > 0) {
      const withHeight = pool.filter(q => (q.height ?? 0) > 0);
      if (withHeight.length) {
        const fit = withHeight.filter(q => (q.height ?? 0) <= maxHeight);
        const chosen = fit.length
          ? fit.reduce((a, b) => ((b.height ?? 0) > (a.height ?? 0) ? b : a))
          : withHeight.reduce((a, b) => ((b.height ?? 0) < (a.height ?? 0) ? b : a));
        url = chosen.url;
      }
    }
    if (!url) {
      const preferred = pool.find(q => q.default) || pool.find(q => q.isAuto) || pool.reduce((a, b) => (((b.height ?? 0) > (a.height ?? 0)) ? b : a));
      url = preferred?.url || "";
    }
  }
  if (!url) url = main || hevc || qualities[0]?.url || "";
  if (!url) return null;
  const lower = url.toLowerCase();
  const format: "hls" | "progressive" = lower.includes(".m3u8") || url.startsWith("hg-inline://") ? "hls" : "progressive";
  return { url, format };
}

function fileName(title: string, episode: Episode) {
  const label = `第${episode.ep_num}集`;
  return `${title} ${label}`.replace(/\s+/g, " ").trim();
}

export interface DownloadRequest {
  videoId: number;
  title: string;
  cover?: string;
  episodes: Episode[];
  /** 下载清晰度上限（像素高度），不填则取最高码率 */
  maxHeight?: number;
  onStep?: (text: string) => void;
}

interface DlItem {
  id: string;
  name: string;
  file: string;
  url: string;
  format: string;
  maxHeight?: number;
}

/**
 * 逐集向 `api_play` 解析播放地址，再把「一集一个下载任务」交给后端串行落盘。
 */
export async function startDownload(request: DownloadRequest): Promise<void> {
  ensureListener();
  const target = await ensureDownloadDir();
  if (!target) throw new Error("无法获取下载目录");
  const targets = request.episodes.slice();
  if (!targets.length) throw new Error("没有可下载的分集");

  const stamp = Date.now().toString(36);
  const created: DlRow[] = targets.map((episode, index) => ({
    id: `dl-${stamp}-${index}-${episode.ep_num}`,
    name: fileName(request.title, episode),
    state: "queued",
    done: 0,
    total: 0,
    bytes: 0,
  }));
  for (const [index, episode] of targets.entries()) {
    metas.set(created[index].id, {
      videoId: request.videoId, title: request.title, cover: request.cover,
      episodeNum: episode.ep_num, episodeLabel: `第${episode.ep_num}集`,
    });
  }
  setRows([...created, ...rows.filter(row => row.state === "queued" || row.state === "running")].slice(0, 200));

  const items: DlItem[] = [];
  for (let i = 0; i < targets.length; i++) {
    const episode = targets[i];
    const row = created[i];
    request.onStep?.(`正在解析播放地址 ${i + 1}/${targets.length}`);
    try {
      const info = await api.play(request.videoId, episode.ep_num);
      const picked = pickDownloadSource(info, request.maxHeight);
      if (!picked) throw new Error("没有可用的播放地址");
      items.push({
        id: row.id,
        name: row.name,
        file: row.name,
        url: picked.url,
        format: picked.format,
        maxHeight: request.maxHeight,
      });
    } catch (error) {
      markRow(row.id, { state: "error", err: error instanceof Error ? error.message : String(error) });
    }
  }

  if (!items.length) throw new Error("没有可下载的播放地址");
  request.onStep?.(`开始下载 ${items.length} 集`);
  try {
    await invoke<string[]>("dl_start", { items, dir: target });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const item of items) markRow(item.id, { state: "error", err: message });
    throw new Error(message);
  }
}

function markRow(id: string, patch: Partial<DlRow>) {
  const index = rows.findIndex(row => row.id === id);
  if (index < 0) return;
  const next = rows.slice();
  next[index] = { ...next[index], ...patch };
  setRows(next);
}

export interface ServedLocal {
  token: string;
  url: string;
  hls: boolean;
  ext: string;
  duration: number;
}

/** 请求后端把一个已下载文件挂到本地回放地址 */
export async function serveDownload(path: string): Promise<ServedLocal> {
  return invoke<ServedLocal>("dl_serve", { path });
}

export function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}