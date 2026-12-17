import { Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { PageCoveredContext } from "../model/pageVisibility";

/** Lists up to this length render directly without windowing overhead. */
export const MEDIA_GRID_VIRTUALIZE_THRESHOLD = 48;

const MIN_OVERSCAN_PX = 480;
const OVERSCAN_VIEWPORT_RATIO = 0.75;
const INITIAL_WINDOW_ROWS = 10;

interface GridGeometry {
  columns: number;
  colWidth: number;
  rowGap: number;
  estRowHeight: number;
  aspectFactor: number;
}

interface RowRange {
  startRow: number;
  endRow: number;
}

export interface VirtualMediaGridProps<T> {
  items: readonly T[];
  wide?: boolean;
  getKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => ReactNode;
  /** Resets cached row measurements when dataset identity, sort or filter changes. */
  scopeKey?: string | number;
  dataUi?: string;
  className?: string;
}

function readCoverAspectFactor(): number {
  if (typeof document === "undefined") return 4 / 3;
  const aspect = document.documentElement.getAttribute("data-cover-aspect");
  if (aspect === "landscape") return 9 / 16;
  if (aspect === "square") return 1;
  return 4 / 3;
}

function estimateRowHeight(colWidth: number, aspectFactor: number): number {
  const artHeight = Math.max(80, colWidth * aspectFactor);
  // Poster art + title (10px top margin + ~2 lines) + optional subtitle (~24px).
  return Math.round(artHeight + 72);
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cur.classList.contains("scroll-y")) return cur;
    const overflowY = window.getComputedStyle(cur).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return cur;
    cur = cur.parentElement;
  }
  return null;
}

function measureGridGeometry(el: HTMLElement, wide: boolean): GridGeometry | null {
  const width = el.clientWidth;
  if (width <= 0) return null;
  const cs = window.getComputedStyle(el);
  const rowGap = Number.parseFloat(cs.rowGap) || (width < 480 ? 22 : 24);
  const colGap = Number.parseFloat(cs.columnGap) || (wide ? 18 : 14);
  const aspectFactor = readCoverAspectFactor();
  const rawTracks = cs.gridTemplateColumns?.trim() || "";
  if (rawTracks && rawTracks !== "none") {
    const tracks = rawTracks.split(/\s+/).filter(Boolean);
    const first = Number.parseFloat(tracks[0] || "");
    if (tracks.length > 0 && Number.isFinite(first) && first > 0) {
      return {
        columns: tracks.length,
        colWidth: first,
        rowGap,
        estRowHeight: estimateRowHeight(first, aspectFactor),
        aspectFactor,
      };
    }
  }
  const minTrack = Number.parseFloat(cs.getPropertyValue("--poster-grid-min")) || 164;
  const columns = wide ? Math.max(1, Math.floor((width + colGap) / (minTrack + colGap))) : 2;
  const colWidth = Math.max(80, (width - colGap * (columns - 1)) / columns);
  return {
    columns,
    colWidth,
    rowGap,
    estRowHeight: estimateRowHeight(colWidth, aspectFactor),
    aspectFactor,
  };
}

function computeVisibleRowRange(
  totalRows: number,
  rowHeights: ReadonlyMap<number, number>,
  estRowHeight: number,
  rowGap: number,
  relTop: number,
  relBottom: number,
): RowRange {
  if (totalRows <= 0) return { startRow: 0, endRow: 0 };
  let startRow = totalRows;
  let endRow = totalRows;
  let y = 0;
  for (let r = 0; r < totalRows; r += 1) {
    const h = rowHeights.get(r) ?? estRowHeight;
    const rowBottom = y + h;
    if (startRow === totalRows && rowBottom >= relTop) {
      startRow = r;
    }
    if (y > relBottom) {
      endRow = r;
      break;
    }
    y = rowBottom + rowGap;
  }
  if (startRow >= totalRows) {
    return { startRow: 0, endRow: 0 };
  }
  if (endRow < startRow) {
    endRow = startRow;
  }
  return { startRow, endRow };
}

function computeSpacers(
  totalRows: number,
  startRow: number,
  endRow: number,
  rowHeights: ReadonlyMap<number, number>,
  estRowHeight: number,
  rowGap: number,
): { paddingTop: number; paddingBottom: number } {
  if (totalRows <= 0) return { paddingTop: 0, paddingBottom: 0 };
  if (startRow >= endRow) {
    let total = 0;
    for (let r = 0; r < totalRows; r += 1) {
      total += rowHeights.get(r) ?? estRowHeight;
    }
    total += Math.max(0, totalRows - 1) * rowGap;
    return { paddingTop: 0, paddingBottom: Math.round(total) };
  }
  let top = 0;
  for (let r = 0; r < startRow; r += 1) {
    top += (rowHeights.get(r) ?? estRowHeight) + rowGap;
  }
  let bottom = 0;
  for (let r = endRow; r < totalRows; r += 1) {
    bottom += (rowHeights.get(r) ?? estRowHeight) + rowGap;
  }
  return { paddingTop: Math.round(top), paddingBottom: Math.round(bottom) };
}

function VirtualMediaGridInner<T>({
  items,
  wide = false,
  getKey,
  renderItem,
  scopeKey = "",
  dataUi,
  className = "",
}: VirtualMediaGridProps<T>) {
  const covered = useContext(PageCoveredContext);
  const coveredRef = useRef(covered);
  coveredRef.current = covered;

  const itemsLengthRef = useRef(items.length);
  itemsLengthRef.current = items.length;

  const virtualized = items.length > MEDIA_GRID_VIRTUALIZE_THRESHOLD;
  const gridRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const gridOffsetTopRef = useRef<number | null>(null);
  const viewportHRef = useRef(0);
  const rowHeightsRef = useRef<Map<number, number>>(new Map());
  const calibratedRef = useRef(false);
  const prevRenderedRangeRef = useRef<RowRange | null>(null);
  const prevDatasetRef = useRef<{ scopeKey: string | number; firstKey: string | number | undefined; length: number }>({
    scopeKey,
    firstKey: items.length ? getKey(items[0], 0) : undefined,
    length: items.length,
  });

  const [geometry, setGeometry] = useState<GridGeometry>(() => {
    const aspectFactor = readCoverAspectFactor();
    return {
      columns: wide ? 5 : 2,
      colWidth: wide ? 180 : 172,
      rowGap: 24,
      estRowHeight: estimateRowHeight(wide ? 180 : 172, aspectFactor),
      aspectFactor,
    };
  });
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;

  const totalRows = Math.ceil(items.length / Math.max(1, geometry.columns));

  const [range, setRange] = useState<RowRange>(() => ({
    startRow: 0,
    endRow: Math.min(totalRows, INITIAL_WINDOW_ROWS),
  }));
  const rangeRef = useRef(range);
  rangeRef.current = range;

  // Reconcile cached row heights on dataset replacement, filter/sort change, or pagination append.
  const currentFirstKey = items.length ? getKey(items[0], 0) : undefined;
  const prevData = prevDatasetRef.current;
  if (
    prevData.scopeKey !== scopeKey ||
    (items.length > 0 && prevData.length > 0 && prevData.firstKey !== currentFirstKey)
  ) {
    rowHeightsRef.current.clear();
    calibratedRef.current = false;
    prevRenderedRangeRef.current = null;
  } else if (items.length !== prevData.length && prevData.length > 0) {
    const cols = Math.max(1, geometry.columns);
    if (items.length > prevData.length) {
      if (prevData.length % cols !== 0) {
        rowHeightsRef.current.delete(Math.floor((prevData.length - 1) / cols));
      }
    } else {
      const nextRows = Math.ceil(items.length / cols);
      for (const key of rowHeightsRef.current.keys()) {
        if (key >= nextRows) rowHeightsRef.current.delete(key);
      }
      if (items.length > 0 && items.length % cols !== 0) {
        rowHeightsRef.current.delete(Math.floor((items.length - 1) / cols));
      }
    }
  }
  prevDatasetRef.current = { scopeKey, firstKey: currentFirstKey, length: items.length };

  const syncWindow = useCallback((nextGeo?: GridGeometry, refreshOffset = false) => {
    if (coveredRef.current) return;
    const gridEl = gridRef.current;
    if (!gridEl) return;
    const scroller = scrollerRef.current ?? findScrollParent(gridEl);
    if (!scroller) return;
    scrollerRef.current = scroller;

    if (refreshOffset || gridOffsetTopRef.current === null || viewportHRef.current <= 0) {
      if (gridEl.clientWidth <= 0) return;
      const viewportH = scroller.clientHeight;
      if (viewportH <= 0) return;
      const scrollerRect = scroller.getBoundingClientRect();
      const gridRect = gridEl.getBoundingClientRect();
      viewportHRef.current = viewportH;
      gridOffsetTopRef.current = gridRect.top - scrollerRect.top + scroller.scrollTop;
    }

    const viewportH = viewportHRef.current;
    const gridOffsetTop = gridOffsetTopRef.current;
    if (viewportH <= 0 || gridOffsetTop === null) return;

    const geo = nextGeo ?? geometryRef.current;
    const rows = Math.ceil(itemsLengthRef.current / Math.max(1, geo.columns));
    if (rows <= 0) {
      if (rangeRef.current.startRow !== 0 || rangeRef.current.endRow !== 0) {
        setRange({ startRow: 0, endRow: 0 });
      }
      return;
    }

    const scrollTop = scroller.scrollTop;
    const overscan = Math.max(MIN_OVERSCAN_PX, Math.round(viewportH * OVERSCAN_VIEWPORT_RATIO));
    // Grid-local coordinates of the scroller viewport + overscan band derived from cached offset.
    const relTop = scrollTop - gridOffsetTop - overscan;
    const relBottom = scrollTop - gridOffsetTop + viewportH + overscan;

    const next = computeVisibleRowRange(rows, rowHeightsRef.current, geo.estRowHeight, geo.rowGap, relTop, relBottom);
    const prev = rangeRef.current;
    if (prev.startRow !== next.startRow || prev.endRow !== next.endRow) {
      setRange(next);
    }
  }, []);

  const measureAndSyncGeometry = useCallback(() => {
    if (coveredRef.current) return;
    const gridEl = gridRef.current;
    if (!gridEl || gridEl.clientWidth <= 0) return;
    const measured = measureGridGeometry(gridEl, wide);
    if (!measured) return;
    const prev = geometryRef.current;
    const columnsChanged = prev.columns !== measured.columns;
    const widthChanged = Math.abs(prev.colWidth - measured.colWidth) > 0.75;
    const gapChanged = Math.abs(prev.rowGap - measured.rowGap) > 0.5;
    const aspectChanged = prev.aspectFactor !== measured.aspectFactor;
    if (columnsChanged || widthChanged || gapChanged || aspectChanged) {
      rowHeightsRef.current.clear();
      calibratedRef.current = false;
      prevRenderedRangeRef.current = null;
      geometryRef.current = measured;
      setGeometry(measured);
      syncWindow(measured, true);
    } else {
      syncWindow(prev, true);
    }
  }, [wide, syncWindow]);

  // Synchronously measure layout on mount / virtualization activation / wide change;
  // appends reuse cached geometry without re-querying getComputedStyle.
  const lastGeoTriggerRef = useRef<{ virtualized: boolean; covered: boolean; wide: boolean; scopeKey: string | number } | null>(null);
  useLayoutEffect(() => {
    if (!virtualized || covered) {
      lastGeoTriggerRef.current = { virtualized, covered, wide, scopeKey };
      return;
    }
    const prev = lastGeoTriggerRef.current;
    const needsFullMeasure = !prev || !prev.virtualized || prev.covered || prev.wide !== wide;
    const scopeChanged = !prev || prev.scopeKey !== scopeKey;
    lastGeoTriggerRef.current = { virtualized, covered, wide, scopeKey };
    if (needsFullMeasure) {
      measureAndSyncGeometry();
    } else {
      syncWindow(undefined, scopeChanged);
    }
  }, [virtualized, covered, wide, items.length, scopeKey, measureAndSyncGeometry, syncWindow]);

  // After LayerBox uncovers the page and restores scrollTop in its parent useLayoutEffect,
  // verify our window matches the restored scrollTop and current viewport width.
  const wasCoveredRef = useRef(covered);
  useEffect(() => {
    const uncovered = wasCoveredRef.current && !covered;
    wasCoveredRef.current = covered;
    if (!uncovered || !virtualized) return undefined;
    const raf = window.requestAnimationFrame(() => measureAndSyncGeometry());
    return () => window.cancelAnimationFrame(raf);
  }, [covered, virtualized, measureAndSyncGeometry]);

  // Observe scroller scroll, grid width resize, and root data-cover-aspect changes.
  useEffect(() => {
    if (!virtualized) return undefined;
    const gridEl = gridRef.current;
    if (!gridEl) return undefined;
    const scroller = findScrollParent(gridEl);
    scrollerRef.current = scroller;
    gridOffsetTopRef.current = null;

    let scrollRaf: number | null = null;
    const onScroll = () => {
      if (coveredRef.current || scrollRaf !== null) return;
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = null;
        syncWindow();
      });
    };
    scroller?.addEventListener("scroll", onScroll, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      let lastGridWidth = gridEl.clientWidth;
      let lastScrollerWidth = scroller?.clientWidth ?? 0;
      let lastScrollerHeight = scroller?.clientHeight ?? 0;
      ro = new ResizeObserver((entries) => {
        if (coveredRef.current) return;
        let gridWidthChanged = false;
        let scrollerSizeChanged = false;
        for (const entry of entries) {
          if (entry.target === gridEl) {
            const w = entry.contentRect.width;
            if (Math.abs(w - lastGridWidth) > 0.5) {
              lastGridWidth = w;
              gridWidthChanged = true;
            }
          } else if (scroller && entry.target === scroller) {
            const w = entry.contentRect.width;
            const h = entry.contentRect.height;
            if (Math.abs(w - lastScrollerWidth) > 0.5) {
              lastScrollerWidth = w;
              gridWidthChanged = true;
            }
            if (Math.abs(h - lastScrollerHeight) > 0.5) {
              lastScrollerHeight = h;
              scrollerSizeChanged = true;
            }
          }
        }
        if (gridWidthChanged) {
          measureAndSyncGeometry();
        } else if (scrollerSizeChanged) {
          syncWindow(undefined, true);
        }
      });
      ro.observe(gridEl);
      if (scroller) ro.observe(scroller);
    } else {
      window.addEventListener("resize", measureAndSyncGeometry, { passive: true });
    }

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      mo = new MutationObserver(() => {
        if (coveredRef.current) return;
        rowHeightsRef.current.clear();
        calibratedRef.current = false;
        prevRenderedRangeRef.current = null;
        measureAndSyncGeometry();
      });
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-cover-aspect"] });
    }

    return () => {
      if (scrollRaf !== null) window.cancelAnimationFrame(scrollRaf);
      scroller?.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      if (!ro) window.removeEventListener("resize", measureAndSyncGeometry);
      mo?.disconnect();
    };
  }, [virtualized, syncWindow, measureAndSyncGeometry]);

  const effectiveStartRow = virtualized ? Math.max(0, Math.min(range.startRow, totalRows)) : 0;
  const effectiveEndRow = virtualized ? Math.max(effectiveStartRow, Math.min(range.endRow, totalRows)) : totalRows;
  const cols = Math.max(1, geometry.columns);
  const startIndex = effectiveStartRow * cols;
  const endIndex = Math.min(items.length, effectiveEndRow * cols);
  const firstRenderedKey = startIndex < endIndex ? getKey(items[startIndex], startIndex) : undefined;

  // Measure only uncached rows in a single read pass and anchor scroll when upward expansion shifts rows.
  useLayoutEffect(() => {
    if (!virtualized || covered) return;
    const rowCount = effectiveEndRow - effectiveStartRow;
    if (rowCount <= 0) {
      prevRenderedRangeRef.current = { startRow: effectiveStartRow, endRow: effectiveEndRow };
      return;
    }

    const heights = rowHeightsRef.current;
    let hasUncached = false;
    for (let r = effectiveStartRow; r < effectiveEndRow; r += 1) {
      if (!heights.has(r)) {
        hasUncached = true;
        break;
      }
    }
    if (!hasUncached) {
      prevRenderedRangeRef.current = { startRow: effectiveStartRow, endRow: effectiveEndRow };
      return;
    }

    const gridEl = gridRef.current;
    if (!gridEl || gridEl.clientWidth <= 0) return;

    const children = gridEl.children;
    if (children.length === 0) {
      prevRenderedRangeRef.current = { startRow: effectiveStartRow, endRow: effectiveEndRow };
      return;
    }

    const prevRange = prevRenderedRangeRef.current;
    const prevStart = prevRange ? prevRange.startRow : effectiveStartRow;
    const est = geometry.estRowHeight;
    let topAnchorDelta = 0;
    let measuredSum = 0;
    let measuredCount = 0;

    for (let lr = 0; lr < rowCount; lr += 1) {
      const globalRow = effectiveStartRow + lr;
      if (heights.has(globalRow)) continue;
      const cStart = lr * cols;
      if (cStart >= children.length) break;
      const cEnd = Math.min(children.length, cStart + cols);
      let maxH = 0;
      for (let c = cStart; c < cEnd; c += 1) {
        const h = children[c].getBoundingClientRect().height;
        if (h > maxH) maxH = h;
      }
      if (maxH <= 0) continue;
      if (globalRow < prevStart) {
        topAnchorDelta += maxH - est;
      }
      heights.set(globalRow, maxH);
      measuredSum += maxH;
      measuredCount += 1;
    }

    prevRenderedRangeRef.current = { startRow: effectiveStartRow, endRow: effectiveEndRow };

    // Anchor scroll position if newly revealed rows above the viewport differed from estimate.
    const scroller = scrollerRef.current;
    if (Math.abs(topAnchorDelta) >= 1 && scroller && scroller.scrollTop > 0) {
      scroller.scrollTop += topAnchorDelta;
    }

    // Calibrate default estimate once from actual rendered rows while anchored at the top.
    if (!calibratedRef.current && measuredCount > 0) {
      calibratedRef.current = true;
      const avg = Math.round(measuredSum / measuredCount);
      if (effectiveStartRow === 0 && Math.abs(avg - est) >= 4) {
        setGeometry((prev) => (prev.estRowHeight === avg ? prev : { ...prev, estRowHeight: avg }));
      }
    }
  }, [virtualized, covered, effectiveStartRow, effectiveEndRow, cols, geometry.estRowHeight, scopeKey, items.length, firstRenderedKey]);

  const gridClass = `ios-media-grid ${wide ? "is-wide" : ""} ${className}`.trim();

  if (!virtualized) {
    return (
      <div ref={gridRef} className={gridClass} data-ui={dataUi}>
        {items.map((item, index) => (
          <Fragment key={getKey(item, index)}>{renderItem(item, index)}</Fragment>
        ))}
      </div>
    );
  }

  const { paddingTop, paddingBottom } = computeSpacers(
    totalRows,
    effectiveStartRow,
    effectiveEndRow,
    rowHeightsRef.current,
    geometry.estRowHeight,
    geometry.rowGap,
  );

  const style: CSSProperties = {
    paddingTop: paddingTop > 0 ? `${paddingTop}px` : undefined,
    paddingBottom: paddingBottom > 0 ? `${paddingBottom}px` : undefined,
  };

  const rendered: ReactNode[] = [];
  for (let i = startIndex; i < endIndex; i += 1) {
    const item = items[i];
    rendered.push(<Fragment key={getKey(item, i)}>{renderItem(item, i)}</Fragment>);
  }

  return (
    <div
      ref={gridRef}
      className={gridClass}
      style={style}
      data-ui={dataUi}
      data-virtualized="true"
      data-total-items={items.length}
    >
      {rendered}
    </div>
  );
}

export const VirtualMediaGrid = memo(VirtualMediaGridInner) as typeof VirtualMediaGridInner;
