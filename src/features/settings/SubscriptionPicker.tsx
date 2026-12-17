import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  hostOf,
  isMobile,
  type SubscriptionPreview,
  type SubscriptionProbeResult,
  type SubscriptionSiteInput,
} from "../../shared/api/api";
import { BASE_MESSAGES, N_, tr, trDynamic, type MessageKey } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { DialogHeader } from "../../shared/ui/ui";
import SourceCheckbox from "./SourceCheckbox";

const PROBE_BATCH_SIZE = 6;
const SUBSCRIPTION_ACTION = "min-h-11 max-w-full text-[13px] font-medium";

const PROBE_REASON_KEYS: readonly MessageKey[] = [
  N_("source.httpsOnly"),
  N_("source.invalidUrl"),
  N_("source.invalidResponse"),
  N_("source.noStreams"),
  N_("source.invalidManifest"),
  N_("source.streamNotHttps"),
  N_("source.noDirectStream"),
  N_("source.timeout"),
  N_("source.dnsFailed"),
  N_("source.responseTooLarge"),
  N_("source.unreachable"),
  N_("source.streamTimeout"),
  N_("source.streamDnsFailed"),
  N_("source.streamTooLarge"),
  N_("source.streamUnreachable"),
  N_("source.crossOriginRedirect"),
  N_("source.probeStreamCrossOrigin"),
];

const PROBE_REASON_BY_ZH = new Map<string, MessageKey>(
  PROBE_REASON_KEYS.map((key) => [BASE_MESSAGES[key], key]),
);

function probeReasonLabel(reason?: string | null): string {
  if (!reason) return tr("source.unavailable");
  const exactKey = PROBE_REASON_BY_ZH.get(reason);
  if (exactKey) return tr(exactKey);
  const restricted = /^片源受限 \((\d+)\)$/.exec(reason);
  if (restricted) return tr("source.streamRestricted", restricted[1]);
  const streamErr = /^片源异常 \((\d+)\)$/.exec(reason);
  if (streamErr) return tr("source.streamError", streamErr[1]);
  return trDynamic(reason);
}

export default function SubscriptionPicker({
  preview,
  busy,
  onCancel,
  onConfirm,
}: {
  preview: SubscriptionPreview;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (items: SubscriptionSiteInput[]) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [probes, setProbes] = useState<Record<string, SubscriptionProbeResult>>({});
  const [probing, setProbing] = useState(false);
  const [probingIds, setProbingIds] = useState<Set<string>>(() => new Set());
  const [probeTotal, setProbeTotal] = useState(0);
  const [probeDone, setProbeDone] = useState(0);
  const [onlyAvailable, setOnlyAvailable] = useState(false);
  const probeRunRef = useRef(0);

  useEffect(() => () => {
    probeRunRef.current += 1;
  }, []);

  const stopProbe = () => {
    probeRunRef.current += 1;
    setProbing(false);
    setProbingIds(new Set());
  };

  const searched = useMemo(() => {
    const kw = query.trim().toLowerCase();
    if (!kw) return preview.items;
    return preview.items.filter(
      (item) =>
        item.name.toLowerCase().includes(kw) ||
        item.api.toLowerCase().includes(kw) ||
        item.key.toLowerCase().includes(kw),
    );
  }, [preview.items, query]);

  const filtered = useMemo(() => {
    if (!onlyAvailable) return searched;
    return searched.filter((item) => probes[item.id]?.ok);
  }, [searched, onlyAvailable, probes]);

  const testedCount = useMemo(
    () => preview.items.reduce((acc, item) => acc + (probes[item.id] ? 1 : 0), 0),
    [preview.items, probes],
  );
  const availableCount = useMemo(
    () => preview.items.reduce((acc, item) => acc + (probes[item.id]?.ok ? 1 : 0), 0),
    [preview.items, probes],
  );
  const availableSelectable = useMemo(() => {
    const okItems = searched.filter((item) => probes[item.id]?.ok);
    const okUninstalled = okItems.filter((item) => !item.installed);
    return okUninstalled.length > 0 ? okUninstalled : okItems;
  }, [searched, probes]);

  const startProbe = async () => {
    if (probing) {
      stopProbe();
      return;
    }
    const untested = searched.filter((item) => !probes[item.id]);
    const targets = untested.length > 0 ? untested : searched;
    if (!targets.length) return;

    const runId = ++probeRunRef.current;
    if (untested.length === 0) {
      setProbes((prev) => {
        const next = { ...prev };
        targets.forEach((item) => { delete next[item.id]; });
        return next;
      });
    }
    setProbing(true);
    setProbeTotal(targets.length);
    setProbeDone(0);

    try {
      for (let i = 0; i < targets.length; i += PROBE_BATCH_SIZE) {
        if (probeRunRef.current !== runId) return;
        const batch = targets.slice(i, i + PROBE_BATCH_SIZE);
        setProbingIds(new Set(batch.map((item) => item.id)));
        try {
          const results = await api.sourceProbeSubscription(
            batch.map(({ id, name, api: url }) => ({ id, name, api: url })),
          );
          if (probeRunRef.current !== runId) return;
          setProbes((prev) => {
            const next = { ...prev };
            results.forEach((r) => { next[r.id] = r; });
            return next;
          });
        } catch {
          if (probeRunRef.current !== runId) return;
          setProbes((prev) => {
            const next = { ...prev };
            batch.forEach((item) => {
              next[item.id] = { id: item.id, ok: false, ms: 0, playable: false, reason: null };
            });
            return next;
          });
        }
        setProbeDone(Math.min(targets.length, i + batch.length));
      }
    } finally {
      if (probeRunRef.current === runId) {
        setProbing(false);
        setProbingIds(new Set());
      }
    }
  };

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      filtered.forEach((item) => next.add(item.id));
      return next;
    });
  };

  const selectUninstalledVisible = () => {
    setSelected(new Set(filtered.filter((item) => !item.installed).map((item) => item.id)));
  };

  const selectAvailable = () => {
    if (!availableSelectable.length) return;
    setSelected(new Set(availableSelectable.map((item) => item.id)));
  };

  const handleCancel = () => {
    stopProbe();
    onCancel();
  };

  const submit = () => {
    stopProbe();
    const chosen = preview.items
      .filter((item) => selected.has(item.id))
      .map(({ id, name, api: url }) => ({ id, name, api: url }));
    if (chosen.length) void onConfirm(chosen);
  };

  const skipNotes: string[] = [];
  if (preview.skippedHttpCount > 0) {
    skipNotes.push(tr("source.nonHttpsSkipped", preview.skippedHttpCount));
  }
  if (preview.skippedUnsupportedCount > 0) {
    skipNotes.push(tr("source.incompatibleIgnored", preview.skippedUnsupportedCount));
  }

  const allSearchedTested = searched.length > 0 && searched.every((item) => !!probes[item.id]);

  return (
    <div className="space-y-2.5">
      <DialogHeader
        title={tr("source.subscriptionList")}
        subtitle={
          <>
            <span>
              {tr("source.availableSourcesFound", preview.items.length)}
              {skipNotes.length > 0 ? ` · ${skipNotes.join(" · ")}` : ""}
            </span>
            {testedCount > 0 && (
              <span className="block text-mint tabular-nums mt-0.5">
                {tr("source.testedPlayable", testedCount, preview.items.length, availableCount)}
              </span>
            )}
          </>
        }
        className="!px-0 !pt-0 !pb-2.5"
      />

      {preview.items.length > 6 && (
        <LocalSearchInput
          value={query}
          onChange={setQuery}
          placeholder={tr("source.filterBySiteNameOrDomain")}
          ariaLabel={tr("source.filterBySiteNameOrDomain")}
          clearLabel={tr("common.clearSearch")}
        />
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          disabled={busy || searched.length === 0}
          onClick={() => { void startProbe(); }}
          className={`${SUBSCRIPTION_ACTION} tabular-nums`}
        >
          {probing
            ? <span className="text-amber">{tr("source.stop", probeDone, probeTotal)}</span>
            : allSearchedTested
              ? tr("source.retest")
              : tr("source.testAvailability")}
        </Button>
        {availableSelectable.length > 0 && (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={selectAvailable}
            className={`${SUBSCRIPTION_ACTION} tabular-nums`}
          >
            <span className="text-mint">{tr("source.selectWorking", availableSelectable.length)}</span>
          </Button>
        )}
        {testedCount > 0 && (
          <Button
            disabled={busy}
            aria-pressed={onlyAvailable}
            onClick={() => setOnlyAvailable((v) => !v)}
            className="ios-filter-pill"
            style={{ minBlockSize: 44 }}
          >
            {tr("source.workingOnly")}
          </Button>
        )}
        <Button variant="secondary" disabled={busy} onClick={selectAllVisible} className={SUBSCRIPTION_ACTION}>
          {tr("common.selectAll")}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={selectUninstalledVisible} className={SUBSCRIPTION_ACTION}>
          {tr("source.notInstalled")}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={() => setSelected(new Set())} className={SUBSCRIPTION_ACTION}>
          {tr("common.clear")}
        </Button>
      </div>

      <div className="max-h-[34vh] overflow-y-auto space-y-1 pr-0.5">
        {filtered.length === 0 ? (
          <div className="py-4 text-center text-[12px] text-mut">
            {onlyAvailable ? tr("source.noWorkingSitesTestedYet") : tr("settings.noMatchingSourcesFound")}
          </div>
        ) : filtered.map((item) => {
          const checked = selected.has(item.id);
          const probe = probes[item.id];
          const testing = probingIds.has(item.id);
          return (
            <label
              key={item.id}
              className={`flex min-h-11 items-center gap-2.5 px-2.5 py-2 rounded-(--r-sm) cursor-pointer select-none transition-colors ${
                checked ? "bg-primary/15 ring-1 ring-primary/40" : "bg-s3/70 hover:bg-s3"
              }`}
            >
              <SourceCheckbox
                checked={checked}
                disabled={busy}
                onChange={() => toggle(item.id)}
              />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-[12.5px] font-medium text-on truncate">{item.name}</span>
                  {item.installed && (
                    <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-s4 text-mut">
                      {tr("i18n.installed")}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-dim font-mono truncate">{hostOf(item.api)}</div>
              </div>
              {testing ? (
                <span className="shrink-0 text-[10.5px] px-1.5 py-0.5 rounded bg-s4/90 text-mut tabular-nums">
                  {tr("source.testing")}
                </span>
              ) : probe ? (
                probe.ok ? (
                  <span className="shrink-0 text-[10.5px] px-1.5 py-0.5 rounded bg-mint/15 text-mint font-medium tabular-nums">
                    {tr("network.availableMs", probe.ms)}
                  </span>
                ) : (() => {
                  const label = probeReasonLabel(probe.reason);
                  return (
                    <span
                      title={label}
                      className={
                        isMobile
                          ? "shrink-0 max-w-[110px] truncate text-[10.5px] px-1.5 py-0.5 rounded bg-danger/15 text-danger"
                          : "shrink-0 max-w-[260px] whitespace-normal break-words text-right leading-snug text-[11px] px-2 py-0.5 rounded bg-danger/15 text-danger"
                      }
                    >
                      {label}
                    </span>
                  );
                })()
              ) : null}
            </label>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <Button variant="secondary" disabled={busy} onClick={handleCancel} className={SUBSCRIPTION_ACTION}>
          {tr("common.back")}
        </Button>
        <Button
          variant="primary"
          disabled={busy || selected.size === 0}
          onClick={submit}
          className="min-h-11 min-w-0 flex-[1_1_10rem] px-5 text-[13px] font-semibold [overflow-wrap:anywhere]"
        >
          {busy ? tr("common.importing") : tr("source.importSelected", selected.size)}
        </Button>
      </div>
    </div>
  );
}
