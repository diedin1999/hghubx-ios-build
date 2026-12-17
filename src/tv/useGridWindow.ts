import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent } from "react";

/**
 * Bounded focus- and scroll-driven sliding window for large TV grids so 1-2 GB RAM
 * boxes never hold hundreds of offscreen cards and decoded cover bitmaps in DOM.
 */
export function useGridWindow({
  total,
  columns,
  windowSize,
  resetKey,
  active,
}: {
  total: number;
  columns: number;
  windowSize: number;
  resetKey: string;
  active: boolean;
}) {
  const cols = Math.max(1, columns);
  const totalRows = Math.ceil(total / cols);
  const windowRows = Math.max(1, Math.ceil(windowSize / cols));
  const maxStart = Math.max(0, totalRows - windowRows) * cols;
  const [start, setStart] = useState(0);
  const [rowStride, setRowStride] = useState(0);
  const gridRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef({ start: 0, maxStart, cols, windowSize, total, rowStride: 0 });

  useEffect(() => {
    setStart(0);
  }, [resetKey]);

  const effectiveStart = total <= windowSize ? 0 : Math.min(start, maxStart);
  const effectiveEnd = total <= windowSize ? total : Math.min(total, effectiveStart + windowSize);
  stateRef.current = { start: effectiveStart, maxStart, cols, windowSize, total, rowStride };

  const measureStride = useCallback(() => {
    const cur = stateRef.current;
    const grid = gridRef.current;
    if (!grid || grid.children.length <= cur.cols) return;
    const first = grid.children[0] as HTMLElement;
    const nextRow = grid.children[cur.cols] as HTMLElement;
    const stride = nextRow.offsetTop - first.offsetTop;
    if (stride > 0 && Math.abs(stride - cur.rowStride) > 1) {
      setRowStride(stride);
    }
  }, []);

  useLayoutEffect(() => {
    if (!active || total <= windowSize) return;
    measureStride();
  }, [active, total, windowSize, cols, effectiveStart, measureStride]);

  useEffect(() => {
    if (!active || total <= windowSize) return;
    let frame = 0;
    const onResize = () => {
      if (!frame) {
        frame = window.requestAnimationFrame(() => {
          frame = 0;
          measureStride();
        });
      }
    };
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
    };
  }, [active, total, windowSize, measureStride]);

  useEffect(() => {
    if (!active || total <= windowSize) return;
    const grid = gridRef.current;
    const scroller = grid?.closest<HTMLElement>(".tv-page-scroll");
    if (!grid || !scroller) return;
    let frame = 0;
    const syncFromScroll = () => {
      frame = 0;
      const cur = stateRef.current;
      if (cur.total <= cur.windowSize || cur.rowStride <= 0) return;
      // Never unmount the currently focused D-pad card while scrolling.
      const focused = document.activeElement as HTMLElement | null;
      if (focused && grid.contains(focused)) return;
      const gridTop = grid.offsetTop;
      const relTop = Math.max(0, scroller.scrollTop - gridTop);
      const topRow = Math.floor(relTop / cur.rowStride);
      const targetRow = Math.max(0, topRow - 2);
      const nextStart = Math.min(cur.maxStart, targetRow * cur.cols);
      if (nextStart !== cur.start) setStart(nextStart);
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(syncFromScroll);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [active, total, windowSize]);

  const onFocusCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const cur = stateRef.current;
    if (cur.total <= cur.windowSize) return;
    const card = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-tv-item-index]");
    if (!card) return;
    const idx = Number(card.getAttribute("data-tv-item-index"));
    if (!Number.isFinite(idx) || idx < 0) return;
    const buffer = cur.cols * 2;
    if (idx >= cur.start + cur.windowSize - buffer && cur.start < cur.maxStart) {
      const nextStart = Math.min(
        cur.maxStart,
        Math.max(cur.start + buffer, Math.floor(Math.max(0, idx - cur.windowSize + buffer * 2) / cur.cols) * cur.cols),
      );
      if (nextStart !== cur.start) setStart(nextStart);
    } else if (idx < cur.start + buffer && cur.start > 0) {
      const nextStart = Math.max(
        0,
        Math.min(cur.start - buffer, Math.floor(Math.max(0, idx - buffer) / cur.cols) * cur.cols),
      );
      if (nextStart !== cur.start) setStart(nextStart);
    }
  }, []);

  const revealEnd = useCallback((nextTotal: number) => {
    const cur = stateRef.current;
    if (nextTotal <= cur.windowSize) return;
    const nextMax = Math.max(0, Math.ceil(nextTotal / cur.cols) - Math.max(1, Math.ceil(cur.windowSize / cur.cols))) * cur.cols;
    setStart(nextMax);
  }, []);

  const topPad = effectiveStart > 0 && rowStride > 0 ? Math.floor(effectiveStart / cols) * rowStride : 0;
  const remaining = Math.max(0, total - effectiveEnd);
  const bottomPad = remaining > 0 && rowStride > 0 ? Math.ceil(remaining / cols) * rowStride : 0;
  const gridStyle: CSSProperties | undefined = topPad > 0 || bottomPad > 0
    ? {
        paddingTop: topPad > 0 ? `calc(.75rem + ${topPad}px)` : undefined,
        paddingBottom: bottomPad > 0 ? `calc(.75rem + ${bottomPad}px)` : undefined,
      }
    : undefined;

  return {
    gridRef,
    start: effectiveStart,
    end: effectiveEnd,
    gridStyle,
    onFocusCapture,
    revealEnd,
  };
}
