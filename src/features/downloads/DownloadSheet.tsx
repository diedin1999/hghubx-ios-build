/**
 * 下载选集面板：在选集面板 / 播放器里点「下载」弹出，
 * 勾选要下载的分集、选择清晰度上限，交给 downloads.ts 逐集解析并排队下载。
 */
import { useEffect, useMemo, useState } from "react";
import type { Episode } from "../../shared/api/types";
import { api } from "../../shared/api/api";
import { Sheet } from "../../shared/ui/ios/overlays";
import { useToast } from "../../shared/model/store";
import { Loader } from "../../shared/ui/ios/effects";
import { ICheck, IClose } from "../../shared/ui/icons";
import {
  cancelDownload, clearFinished, formatBytes, startDownload, useDownloadRows,
  type DlRow,
} from "./downloads";
import "./downloads.css";

const QUALITY_OPTIONS: { value: string; label: string }[] = [
  { value: "auto", label: "最高可用画质" },
  { value: "1080", label: "1080P 及以下" },
  { value: "720", label: "720P 及以下" },
  { value: "540", label: "540P 及以下" },
  { value: "480", label: "480P 及以下" },
];

function percent(row: { done: number; total: number }) {
  if (!row.total) return 0;
  return Math.min(100, Math.round((row.done / row.total) * 100));
}

function stateText(row: DlRow) {
  if (row.state === "queued") return "排队中";
  if (row.state === "running") return row.total ? `${percent(row)}%` : "下载中";
  if (row.state === "done") return "已完成";
  if (row.state === "canceled") return "已取消";
  return row.err || "失败";
}

export function DownloadSheet({ open, onClose, videoId, title, cover, episodes, current }: {
  open: boolean;
  onClose: () => void;
  videoId: number;
  title: string;
  cover?: string;
  episodes: Episode[];
  current?: number;
}) {
  const toast = useToast();
  const rows = useDownloadRows();
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  const [quality, setQuality] = useState("auto");
  const [detail, setDetail] = useState<{ title: string; cover?: string } | null>(null);

  useEffect(() => {
    if (!open || title) return;
    let alive = true;
    api.video(videoId)
      .then(d => { if (alive && d) setDetail({ title: d.title, cover: d.cover }); })
      .catch(() => {});
    return () => { alive = false; };
  }, [open, title, videoId]);

  const shownTitle = title || detail?.title || `视频 ${videoId}`;
  const shownCover = cover || detail?.cover;

  useEffect(() => {
    if (!open) return;
    setError("");
    setStep("");
    setBusy(false);
    setSelected(new Set(current && episodes.some(e => e.ep_num === current) ? [current] : []));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, videoId]);

  const chosen = useMemo(
    () => episodes.filter(e => selected.has(e.ep_num)),
    [episodes, selected],
  );
  const activeRows = rows.filter(row => row.state === "queued" || row.state === "running");
  const finishedRows = rows.filter(row => row.state === "error" || row.state === "canceled");

  const toggle = (epNum: number) => {
    if (busy) return;
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(epNum)) next.delete(epNum);
      else next.add(epNum);
      return next;
    });
  };

  const selectAll = () => setSelected(new Set(episodes.map(e => e.ep_num)));
  const clearAll = () => setSelected(new Set());

  const begin = async () => {
    if (!chosen.length || busy) return;
    setBusy(true);
    setError("");
    setStep("准备中…");
    try {
      await startDownload({
        videoId,
        title: shownTitle,
        cover: shownCover,
        episodes: chosen,
        maxHeight: quality === "auto" ? undefined : Number(quality),
        onStep: text => setStep(text),
      });
      setStep("已加入下载队列，可关闭面板继续看剧");
      toast(`已开始下载 ${chosen.length} 集`, "ok");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStep("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onClose={onClose} label="下载" className="hgdl-sheet">
      <div className="hgdl-head">
        <div className="hgdl-head-text">
          <h2 className="hgdl-title">下载 · {shownTitle}</h2>
          <p className="hgdl-sub">
            共 {episodes.length} 集可选{chosen.length ? ` · 已选 ${chosen.length} 集` : ""}
            {activeRows.length ? ` · ${activeRows.length} 个任务进行中` : ""}
          </p>
        </div>
        <button type="button" className="hgdl-close pressable" onClick={onClose} aria-label="关闭"><IClose size={16} /></button>
      </div>

      <div className="hgdl-toolbar">
        <label className="hgdl-quality">
          <span className="hgdl-quality-label">下载清晰度</span>
          <select
            className="hgdl-select"
            value={quality}
            disabled={busy}
            onChange={e => setQuality(e.target.value)}
            aria-label="下载清晰度"
          >
            {QUALITY_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        </label>
        <div className="hgdl-tools">
          <button type="button" className="hgdl-tool pressable" onClick={selectAll} disabled={busy}>全选</button>
          <button type="button" className="hgdl-tool pressable" onClick={clearAll} disabled={busy}>清空</button>
        </div>
      </div>

      <div className="hgdl-eps" role="group" aria-label="选择分集">
        {episodes.map(ep => {
          const on = selected.has(ep.ep_num);
          return (
            <button
              key={ep.ep_num}
              type="button"
              className={`hgdl-ep pressable${on ? " is-on" : ""}`}
              aria-pressed={on}
              onClick={() => toggle(ep.ep_num)}
              disabled={busy}
            >
              <span className="hgdl-ep-num">第{ep.ep_num}集</span>
              {on && <span className="hgdl-ep-check"><ICheck size={12} strokeWidth={3} /></span>}
            </button>
          );
        })}
        {!episodes.length && <p className="hgdl-empty">当前还没有可选分集，先加载分集再下载。</p>}
      </div>

      {step && <p className="hgdl-step">{step}</p>}
      {error && <p className="hgdl-error">{error}</p>}

      <div className="hgdl-actions">
        <button
          type="button"
          className="hgdl-primary pressable"
          disabled={busy || !chosen.length}
          onClick={() => void begin()}
        >
          {busy ? <><Loader className="w-4 h-4" /> 正在准备…</> : `开始下载 ${chosen.length} 集`}
        </button>
      </div>

      {rows.length > 0 && (
        <div className="hgdl-tasks">
          <div className="hgdl-tasks-head">
            <span>下载任务</span>
            {(finishedRows.length > 0) && (
              <button type="button" className="hgdl-tasks-clear pressable" onClick={clearFinished}>清理失败项</button>
            )}
          </div>
          <div className="hgdl-tasks-list">
            {rows.map(row => {
              const p = percent(row);
              return (
                <div key={row.id} className={`hgdl-task is-${row.state}`}>
                  <div className="hgdl-task-top">
                    <span className="hgdl-task-name">{row.name}</span>
                    <em className="hgdl-task-state">{stateText(row)}</em>
                  </div>
                  <div className="hgdl-bar"><i style={{ width: `${row.state === "done" ? 100 : p}%` }} /></div>
                  <div className="hgdl-task-bottom">
                    <span>{row.bytes ? formatBytes(row.bytes) : ""}</span>
                    {(row.state === "queued" || row.state === "running") && (
                      <button type="button" className="hgdl-task-act pressable" onClick={() => cancelDownload(row.id)}>取消</button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Sheet>
  );
}

export default DownloadSheet;