/**
 * 「我的下载」页面：管理已下载到本机的视频（离线播放 / 删除）。
 * 入口在「我的」页右上角。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatTimestamp } from "../../shared/lib/time";
import { useToast } from "../../shared/model/store";
import { Loader } from "../../shared/ui/ios/effects";
import { IBack, ICheck, IDownload, IPlayF, ITrash } from "../../shared/ui/icons";
import {
  cancelDownload, clearFinished, deleteDownload, deleteDownloads, formatBytes, savedProgress,
  useDownloadStore, verifySaved, type DlRow, type DlSaved,
} from "./downloads";
import { DownloadPlayer } from "./DownloadPlayer";
import "./downloads.css";

function percent(row: { done: number; total: number }) {
  if (!row.total) return 0;
  return Math.min(100, Math.round((row.done / row.total) * 100));
}

function rowStateText(row: DlRow) {
  if (row.state === "queued") return "排队中";
  if (row.state === "running") return row.total ? `${percent(row)}%` : "下载中";
  if (row.state === "done") return "已完成";
  if (row.state === "canceled") return "已取消";
  return row.err || "失败";
}

/** 同作品的多集聚成一组，点开时可在组内连续播放 */
function groupOf(all: DlSaved[], item: DlSaved): DlSaved[] {
  if (!item.videoId) return [item];
  const group = all.filter(s => s.videoId === item.videoId).slice().reverse();
  return group.length ? group : [item];
}

export function DownloadLibrary({ onBack }: { onBack: () => void; wide?: boolean }) {
  const toast = useToast();
  const { rows, saved } = useDownloadStore();
  const [managing, setManaging] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [player, setPlayer] = useState<{ items: DlSaved[]; index: number } | null>(null);
  const clearTimer = useRef(0);

  useEffect(() => {
    void verifySaved();
  }, []);

  useEffect(() => {
    if (!managing) { setChecked(new Set()); setConfirmClear(false); }
  }, [managing]);

  useEffect(() => () => { window.clearTimeout(clearTimer.current); }, []);

  const active = useMemo(() => rows.filter(r => r.state === "queued" || r.state === "running"), [rows]);
  const failed = useMemo(() => rows.filter(r => r.state === "error" || r.state === "canceled"), [rows]);
  const totalBytes = useMemo(() => saved.reduce((sum, s) => sum + (s.bytes || 0), 0), [saved]);
  const checkedItems = useMemo(() => saved.filter(s => checked.has(s.id)), [saved, checked]);
  const allChecked = saved.length > 0 && checkedItems.length === saved.length;

  const toggleCheck = useCallback((id: string) => {
    setChecked(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setChecked(allChecked ? new Set() : new Set(saved.map(s => s.id)));
  }, [allChecked, saved]);

  const removeChecked = useCallback(async () => {
    if (!checkedItems.length || busy) return;
    if (!confirmClear) {
      setConfirmClear(true);
      window.clearTimeout(clearTimer.current);
      clearTimer.current = window.setTimeout(() => setConfirmClear(false), 3500);
      return;
    }
    setConfirmClear(false);
    setBusy(true);
    try {
      const failedMessages = await deleteDownloads(checkedItems);
      if (failedMessages.length) toast(`有 ${failedMessages.length} 个文件删除失败`, "info");
      else toast(`已删除 ${checkedItems.length} 个文件`, "ok");
      setChecked(new Set());
      if (!saved.length || checkedItems.length >= saved.length) setManaging(false);
    } finally {
      setBusy(false);
    }
  }, [checkedItems, busy, confirmClear, saved.length, toast]);

  const removeOne = useCallback(async (item: DlSaved) => {
    try {
      await deleteDownload(item);
      toast("已删除", "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "info");
    }
  }, [toast]);

  const openItem = useCallback((item: DlSaved) => {
    if (managing) { toggleCheck(item.id); return; }
    const group = groupOf(saved, item);
    const idx = group.findIndex(s => s.id === item.id);
    setPlayer({ items: group, index: idx >= 0 ? idx : 0 });
  }, [managing, saved, toggleCheck]);

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className="ios-subpage-header shrink-0" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="ios-subpage-bar">
          <button type="button" onClick={onBack} aria-label="返回" className="ios-nav-btn pressable"><IBack size={20} /></button>
          <span className="hgdl-head-icon"><IDownload size={18} /></span>
          <div className="flex-1 min-w-0">
            <h1 className="text-[17px] font-bold text-on leading-tight">我的下载</h1>
            <div className="text-[12px] text-mut leading-tight mt-0.5 tabular-nums">
              {saved.length ? `${saved.length} 个视频 · ${formatBytes(totalBytes)}` : "离线保存在本机，随时可看"}
            </div>
          </div>
          {saved.length > 0 && (
            <button type="button" onClick={() => setManaging(v => !v)} className="hgdl-tool pressable hgdl-manage-btn">
              {managing ? "完成" : "管理"}
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 scroll-y pt-3 pb-8">
        {managing && (
          <div className="hgdl-manage-bar">
            <button type="button" className="hgdl-tool pressable" onClick={toggleAll}>
              {allChecked ? "取消全选" : "全选"}
            </button>
            <span className="hgdl-manage-count">已选 {checkedItems.length} 项</span>
            <button
              type="button"
              className={`hgdl-tool pressable hgdl-danger${confirmClear ? " is-danger" : ""}`}
              disabled={!checkedItems.length || busy}
              onClick={() => void removeChecked()}
            >
              {busy ? "删除中…" : confirmClear ? `确认删除 ${checkedItems.length} 个` : `删除 ${checkedItems.length ? checkedItems.length : ""}`}
            </button>
          </div>
        )}

        {(active.length > 0 || failed.length > 0) && (
          <section className="hgdl-section">
            <div className="hgdl-section-head">
              <span>下载任务{active.length ? ` · ${active.length} 个进行中` : ""}</span>
              {failed.length > 0 && (
                <button type="button" className="hgdl-link pressable" onClick={clearFinished}>清理失败项</button>
              )}
            </div>
            {rows.filter(r => r.state !== "done").map(row => {
              const p = percent(row);
              return (
                <div key={row.id} className={`hgdl-row is-${row.state}`}>
                  <div className="hgdl-row-main">
                    <div className="hgdl-row-top">
                      <span className="hgdl-row-name">{row.name}</span>
                      <em className="hgdl-row-state">{rowStateText(row)}</em>
                    </div>
                    <div className="hgdl-bar"><i style={{ width: `${p}%` }} /></div>
                    <div className="hgdl-row-bottom">
                      <span>{row.bytes ? formatBytes(row.bytes) : ""}</span>
                      {(row.state === "queued" || row.state === "running") && (
                        <button type="button" className="hgdl-link pressable" onClick={() => cancelDownload(row.id)}>取消</button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
            {active.length > 0 && failed.length === 0 && rows.some(r => r.state === "done") && null}
          </section>
        )}

        <section className="hgdl-section">
          {saved.length > 0 && (
            <div className="hgdl-section-head">
              <span>已下载</span>
            </div>
          )}
          {saved.map(item => {
            const prog = savedProgress(item.id);
            const watched = prog && prog.dur > 0 ? Math.min(100, Math.round((prog.pos / prog.dur) * 100)) : 0;
            const on = checked.has(item.id);
            return (
              <div key={item.id} className={`hgdl-saved${on ? " is-checked" : ""}`}>
                <button type="button" className="hgdl-saved-main pressable" onClick={() => openItem(item)}>
                  {managing ? (
                    <span className={`hgdl-check${on ? " is-on" : ""}`}>{on && <ICheck size={13} strokeWidth={3} />}</span>
                  ) : (
                    <span className="hgdl-play-badge"><IPlayF size={16} /></span>
                  )}
                  <div className="hgdl-saved-text">
                    <span className="hgdl-saved-name">{item.name}</span>
                    <span className="hgdl-saved-meta tabular-nums">
                      {item.episodeLabel ? `${item.episodeLabel} · ` : ""}{formatBytes(item.bytes)}
                      {item.at ? ` · ${formatTimestamp(item.at)}` : ""}
                      {watched > 0 && !managing ? ` · 已看 ${watched}%` : ""}
                    </span>
                    {watched > 0 && !managing && (
                      <span className="hgdl-watched"><i style={{ width: `${watched}%` }} /></span>
                    )}
                  </div>
                </button>
                {!managing && (
                  <button
                    type="button"
                    className="hgdl-saved-del pressable"
                    aria-label={`删除 ${item.name}`}
                    onClick={() => void removeOne(item)}
                  >
                    <ITrash size={16} />
                  </button>
                )}
              </div>
            );
          })}
          {!saved.length && active.length === 0 && (
            <div className="hgdl-empty-state">
              <span className="hgdl-empty-icon"><IDownload size={30} strokeWidth={1.6} /></span>
              <p className="hgdl-empty-title">还没有下载的视频</p>
              <p className="hgdl-empty-hint">在选集面板点右上角的下载按钮，就能把喜欢的剧集存到本机离线看</p>
            </div>
          )}
        </section>
      </div>

      {player && (
        <DownloadPlayer
          items={player.items}
          index={player.index}
          onIndexChange={next => setPlayer(p => (p ? { ...p, index: Math.max(0, Math.min(p.items.length - 1, next)) } : p))}
          onClose={() => setPlayer(null)}
          onDelete={item => {
            setPlayer(p => {
              if (!p) return null;
              const items = p.items.filter(s => s.id !== item.id);
              if (!items.length) return null;
              return { items, index: Math.max(0, Math.min(p.index, items.length - 1)) };
            });
            void removeOne(item);
          }}
        />
      )}
    </div>
  );
}

export default DownloadLibrary;

// 供其他模块复用的加载占位
export function DownloadLoading() {
  return <div className="flex items-center justify-center h-40 text-mut"><Loader className="w-5 h-5" /></div>;
}