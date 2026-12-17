import { useCallback, useEffect, useRef, useState } from "react";
import { useAccount, useNavigationActions, useSourceState } from "../../shared/model/store";
import { Button, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IRefresh, IUserF } from "../../shared/ui/icons";
import { tr, useLocale } from "../../shared/i18n";
import { AuthorChip } from "./AuthorChip";
import { loadAuthors, subscribeAuthors, type AuthorItem } from "./authorDirectory";

const TOP_COUNT = 14;
const BATCH_SIZE = 7;

/** Popular authors on the search landing page; tap opens a profile, follow actions live on the authors page. */
export function SearchAuthors({ active }: { active: boolean }) {
  const locale = useLocale();
  const { push } = useNavigationActions();
  const { followSet } = useAccount();
  const { lineEpoch, activeSource, sourceStateStatus, capabilities } = useSourceState();
  const [authors, setAuthors] = useState<AuthorItem[] | null>(null);
  const [supported, setSupported] = useState(true);
  const [batch, setBatch] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const loadedKey = useRef("");
  const canAuthors = sourceStateStatus !== "ready" || capabilities.catalog.authors;
  const cacheKey = `${activeSource?.id ?? "default"}:${lineEpoch}`;

  const load = useCallback(async (force = false) => {
    if (!canAuthors) {
      setSupported(false);
      setAuthors([]);
      return;
    }
    const token = ++sequence.current;
    setLoading(true);
    setError("");
    try {
      const directory = await loadAuthors(cacheKey, force);
      if (sequence.current !== token) return;
      setSupported(directory.supported);
      setAuthors(directory.items);
      setBatch(0);
      loadedKey.current = cacheKey;
    } catch (cause) {
      if (sequence.current === token) setError(cause instanceof Error ? cause.message : tr("authors.couldntLoadAuthorsTryAgain"));
    } finally {
      if (sequence.current === token) setLoading(false);
    }
  }, [cacheKey, canAuthors]);

  useEffect(() => {
    if (!canAuthors) { setSupported(false); return; }
    if (active && loadedKey.current !== cacheKey) void load();
  }, [active, cacheKey, canAuthors, load]);
  useEffect(() => subscribeAuthors((directory, key) => {
    if (key !== cacheKey) return;
    setSupported(directory.supported);
    setAuthors(directory.items);
  }), [cacheKey]);
  useEffect(() => () => { sequence.current++; }, []);

  const openAuthor = useCallback((author: AuthorItem) => {
    push({ kind: "user", id: author.id, name: author.name });
  }, [push]);

  if (!canAuthors || !supported) return null;

  const topAuthors = (authors ?? []).slice(0, TOP_COUNT);
  const batchCount = Math.max(1, Math.ceil(topAuthors.length / BATCH_SIZE));
  const safeBatch = batch % batchCount;
  const visible = topAuthors.slice(safeBatch * BATCH_SIZE, (safeBatch + 1) * BATCH_SIZE);

  return <Surface role="region" aria-label={tr("authors.popularAuthors")} aria-busy={loading}
    className="mt-4 rounded-(--r-md) bg-s2 p-3.5 a-rise">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-on/90"><IUserF size={15} className="text-primary" />{tr("authors.popularAuthors")}</h2>
      <Button onClick={() => push({ kind: "authors" })} className="-mr-2 px-2 inline-flex items-center justify-end min-h-11 text-[12px] text-primary font-semibold pressable">{tr("authors.allAuthors2")}</Button>
    </div>
    {error && <p role="status" className="mt-2 text-[12px] text-mut break-words">
      {authors?.length ? tr("authors.refreshFailedKeepingLoadedAuthors") : tr("authors.authorsHaventLoaded")}{error}
    </p>}
    {visible.length > 0 ? <div className="mt-3 flex flex-wrap gap-2">
      {visible.map(author => <AuthorChip key={author.id} author={author} followed={followSet.has(author.id)} showFollowers={false} holdToFollow={false}
        locale={locale} onOpen={openAuthor} />)}
    </div> : !error && <p role="status" className="mt-3 text-[13px] text-mut">
      {loading || authors === null ? tr("authors.loadingAuthors") : tr("authors.noAuthorsAvailable")}
    </p>}
    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
      <Button onClick={() => void load(true)} disabled={loading} aria-label={tr("authors.refreshAuthors")}
        className="-ml-2 px-2 min-h-11 inline-flex items-center gap-1 text-[12px] text-mut pressable">
        {loading ? <Loader className="w-3 h-3" /> : <IRefresh size={13} />}{loading ? tr("common.loading") : tr("common.refresh")}
      </Button>
      {topAuthors.length > BATCH_SIZE && <Button onClick={() => setBatch(value => (value + 1) % batchCount)}
        className="-mr-2 px-2 min-h-11 inline-flex items-center justify-end text-[12px] text-primary pressable">{tr("authors.shuffle")}</Button>}
    </div>
  </Surface>;
}
