/**
 * 已下载视频的本地播放器（全屏浮层）。
 * 走 Rust 端的 `dl_serve` 拿到 `dl://<token>/...` 伪地址：
 * - HLS 下载（mp4/ts 分片 + .idx.json）：按分片索引生成 m3u8，原生 HLS / hls.js 均可播放；
 * - 直链下载（整文件 mp4）：按区间读取整文件（Range）。
 * 播放进度按文件 id 记在本机，下次点开自动续播。
 */
import { useEffect, useRef, useState } from "react";
import { platform } from "../../shared/api/api";
import { connectNativeMedia, playbackSource, releaseMediaElement } from "../playback/mediaTransport";
import { formatClock, saveProgress, savedProgress, serveDownload, type DlSaved } from "./downloads";
import { IBack, INext, ITrash } from "../../shared/ui/icons";
import "./downloads.css";

const HLS_SUPPORTED = !(platform === "ios" || platform === "android" || platform === "harmony");

export function DownloadPlayer({ items, index, onIndexChange, onClose, onDelete }: {
  items: DlSaved[];
  index: number;
  onIndexChange: (next: number) => void;
  onClose: () => void;
  onDelete?: (item: DlSaved) => void;
}) {
  const item = items[index];
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<{ destroy: () => void } | null>(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const lastSaveRef = useRef(0);
  const servedDurationRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  useEffect(() => { setConfirmDelete(false); }, [item?.id]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !item) return;
    let alive = true;
    let disconnect: (() => void) | null = null;
    setErr("");
    setLoading(true);
    servedDurationRef.current = 0;
    lastSaveRef.current = 0;
    releaseMediaElement(video);

    const onLoadedMeta = () => {
      if (!alive) return;
      setLoading(false);
      const saved = savedProgress(item.id);
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : servedDurationRef.current;
      if (saved && saved.pos > 3 && (!dur || saved.pos < dur - 5)) {
        try { video.currentTime = saved.pos; } catch { /* ignore */ }
      }
    };
    const onTimeUpdate = () => {
      if (!alive) return;
      const now = Date.now();
      if (now - lastSaveRef.current < 5000) return;
      lastSaveRef.current = now;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : servedDurationRef.current;
      if (video.currentTime > 1) saveProgress(item.id, video.currentTime, dur);
    };
    const onEnded = () => {
      if (!alive) return;
      saveProgress(item.id, 0, Number.isFinite(video.duration) ? video.duration : 0);
      if (index + 1 < items.length) onIndexChange(index + 1);
    };
    const onPause = () => {
      if (!alive) return;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : servedDurationRef.current;
      if (video.currentTime > 1) saveProgress(item.id, video.currentTime, dur);
    };
    const onError = () => {
      if (!alive) return;
      setLoading(false);
      setErr(prev => prev || "播放失败：本地文件无法读取");
    };
    video.addEventListener("loadedmetadata", onLoadedMeta);
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("ended", onEnded);
    video.addEventListener("pause", onPause);
    video.addEventListener("error", onError);

    (async () => {
      try {
        const served = await serveDownload(item.path);
        if (!alive) return;
        servedDurationRef.current = served.duration || 0;
        // 直链下载没有分片索引：走 /file 整文件 Range 读取；HLS 下载走 index.m3u8
        const src = served.hls ? served.url : `dl://${served.token}/file`;
        const preferDirect = !served.hls;
        const source = playbackSource(src, HLS_SUPPORTED, preferDirect);
        if (source.engine === "hls.js") {
          try {
            const mod = await import("hls.js");
            const Hls = mod.default;
            if (!alive) return;
            if (Hls.isSupported()) {
              const hls = new Hls({ enableWorker: false });
              hlsRef.current = hls;
              hls.on(Hls.Events.ERROR, (_evt, data) => {
                if (!alive || !data.fatal) return;
                setErr(`播放失败：${data.details || data.type || "hls error"}`);
                setLoading(false);
              });
              hls.loadSource(source.url);
              hls.attachMedia(video);
              return;
            }
          } catch {
            /* hls.js 加载失败时退回原生播放 */
          }
        }
        disconnect = connectNativeMedia(video, { ...source, engine: "native" }, {
          isCurrent: () => alive && videoRef.current === video,
          onReady: () => { if (alive) setLoading(false); },
          onError: (message) => {
            if (!alive) return;
            setLoading(false);
            setErr(message || "播放失败");
          },
        });
      } catch (e) {
        if (!alive) return;
        setLoading(false);
        setErr(e instanceof Error ? e.message : String(e));
      }
    })();

    return () => {
      alive = false;
      video.removeEventListener("loadedmetadata", onLoadedMeta);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("ended", onEnded);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("error", onError);
      disconnect?.();
      try { hlsRef.current?.destroy(); } catch { /* ignore */ }
      hlsRef.current = null;
      releaseMediaElement(video);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, item?.path]);

  if (!item) return null;
  const hasNext = index + 1 < items.length;

  return (
    <div className="hgdl-player" role="dialog" aria-modal="true" aria-label={item.name}>
      <div className="hgdl-player-stage">
        <video
          ref={videoRef}
          className="hgdl-player-video"
          controls
          playsInline
          preload="metadata"
          poster=""
        />
        {loading && !err && <div className="hgdl-player-loading">正在打开本地文件…</div>}
        {err && (
          <div className="hgdl-player-err">
            <p>{err}</p>
            <button type="button" className="hgdl-tool pressable" onClick={onClose}>返回</button>
          </div>
        )}
      </div>
      <div className="hgdl-player-top">
        <button type="button" className="hgdl-player-btn pressable" onClick={onClose} aria-label="返回">
          <IBack size={20} />
        </button>
        <div className="hgdl-player-title">
          <span>{item.name}</span>
          <small>{items.length > 1 ? `${index + 1}/${items.length}` : "本地播放"}</small>
        </div>
        {onDelete && (
          <button
            type="button"
            className={`hgdl-player-btn pressable${confirmDelete ? " is-danger" : ""}`}
            aria-label="删除"
            onClick={() => {
              if (!confirmDelete) { setConfirmDelete(true); return; }
              onDelete(item);
            }}
          >
            {confirmDelete ? <span className="hgdl-player-confirm">确认删除</span> : <ITrash size={18} />}
          </button>
        )}
      </div>
      {hasNext && (
        <div className="hgdl-player-next">
          <button
            type="button"
            className="hgdl-player-next-btn pressable"
            onClick={() => onIndexChange(index + 1)}
          >
            <span>下一集：{items[index + 1].name}</span>
            <INext size={16} />
          </button>
        </div>
      )}
    </div>
  );
}

export default DownloadPlayer;

// 让 formatClock 在需要时可用于扩展（当前播放器使用原生 controls 展示时间）
void formatClock;