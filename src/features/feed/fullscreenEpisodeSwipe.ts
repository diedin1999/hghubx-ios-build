import { tr } from "../../shared/i18n";
export type FullscreenEpisodeSwipe =
  | { target: number }
  | { message: string }
  | null;

/**
 * Fullscreen follows the same vertical direction as the regular feed:
 * swipe up goes to the next episode and swipe down goes to the previous.
 * At either boundary it returns a toast message instead of leaving the series.
 */
export function resolveFullscreenEpisodeSwipe(current: number, total: number, dy: number): FullscreenEpisodeSwipe {
  if (!Number.isFinite(dy) || dy === 0) return null;
  const episode = Number.isFinite(current) ? Math.max(1, Math.floor(current)) : 1;
  if (dy < 0) {
    if (!total || episode >= total) return { message: tr("feed.alreadyAtTheLastEpisode") };
    return { target: Math.min(total, episode + 1) };
  }
  if (episode <= 1) return { message: tr("feed.alreadyAtTheFirstEpisode") };
  const upper = total > 0 ? total : episode - 1;
  return { target: Math.max(1, Math.min(episode - 1, upper)) };
}
