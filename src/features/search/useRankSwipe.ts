import { useRef } from "react";
import { useTabSwipe } from "../../shared/ui/hooks/useTabSwipe";

type RankSwipeOptions = {
  tabIndex: number;
  tabCount: number;
  onTabChange: (index: number) => void;
};

/**
 * Compatibility wrapper delegating horizontal rank-tab swipes to shared `useTabSwipe`
 * (honoring edge-swipe back and binding non-passive touchmove only during active swipes).
 */
export function useRankSwipe({ tabIndex, tabCount, onTabChange }: RankSwipeOptions) {
  const rootRef = useRef<HTMLDivElement>(null);
  const handlers = useTabSwipe<HTMLDivElement>({
    rootRef,
    tabIndex,
    tabCount,
    onTabChange,
    ignoreSelector: "input, textarea, select, [role=dialog], [data-tab-swipe-ignore], [data-rank-swipe-ignore]",
  });
  return { rootRef, handlers };
}
