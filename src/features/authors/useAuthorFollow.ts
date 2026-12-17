import { useCallback, useRef, useState } from "react";
import { useAccount, useToast } from "../../shared/model/store";
import { tr } from "../../shared/i18n";
import type { AuthorItem } from "./authorDirectory";

const FOLLOW_TOAST_SLOT = "playback-hint";

/** Follow/unfollow an author from either the video player or the author directory. */
export function useAuthorFollow() {
  const { user, followSet, setFollowing, toggleFollowLocal, actionPending } = useAccount();
  const toast = useToast();
  const [busyId, setBusyId] = useState<number | null>(null);
  const busy = useRef<number | null>(null);
  const latestRef = useRef({ user, followSet });
  latestRef.current = { user, followSet };

  const toggleFollow = useCallback((author: AuthorItem) => {
    if (busy.current !== null) return;
    const { user: currentUser, followSet: currentFollowSet } = latestRef.current;
    const on = !currentFollowSet.has(author.id);
    if (!currentUser) {
      const next = toggleFollowLocal(author.id);
      toast(next ? tr("common.followed", author.name) : tr("authors.unfollowed", author.name), next ? "ok" : "info", FOLLOW_TOAST_SLOT);
      return;
    }
    if (actionPending(`follow:${author.id}`)) return;
    busy.current = author.id;
    setBusyId(author.id);
    void (async () => {
      try {
        await setFollowing(author.id, on);
        toast(on ? tr("common.followed", author.name) : tr("authors.unfollowed", author.name), on ? "ok" : "info", FOLLOW_TOAST_SLOT);
      } catch (error) {
        toast(error instanceof Error ? error.message : tr("authors.followFailedPleaseRetry"), "info", FOLLOW_TOAST_SLOT);
      } finally {
        if (busy.current === author.id) busy.current = null;
        setBusyId(null);
      }
    })();
  }, [setFollowing, toggleFollowLocal, actionPending, toast]);

  return { busyId, toggleFollow };
}
