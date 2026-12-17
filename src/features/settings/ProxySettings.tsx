import { useEffect, useRef, useState } from "react";
import { api, isMobile, type ProxyMode, type ProxyProbe, type ProxyState } from "../../shared/api/api";
import { classifyApiError } from "../../shared/api/errorFormat";
import { useToast } from "../../shared/model/store";
import { IChevR, IEye, IEyeOff, ILink } from "../../shared/ui/icons";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import { tr, trDynamic, N_, type MessageKey } from "../../shared/i18n";

const MODES: ProxyMode[] = ["system", "custom", "off"];
const LABELS: Record<ProxyMode, MessageKey> = { system: N_("network.system"), custom: N_("common.custom"), off: N_("common.direct") };
const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : typeof error === "string" ? error : fallback;

function summary(state: ProxyState | null, failed: boolean): string {
  if (!state) return failed ? tr("network.failedToReadOpenToRetry") : tr("network.loading");
  if (state.mode === "off") return isMobile ? tr("network.directIgnoresSystemProxy") : tr("network.directIgnoresSystemProxyAndEnvironment");
  if (state.effective) return `${tr(LABELS[state.mode])} · ${trDynamic(state.effective)}`;
  return state.mode === "custom" ? tr("network.customProxy") : state.system_proxy || state.env_proxy ? tr("network.systemProxyDetected") : tr("network.systemNoProxyDetected");
}

/** Standalone proxy dialog/sheet mounted either from Settings or the root quick-overlay host. */
export function ProxySettingsOverlay({
  open,
  onClose,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  onSaved?: (next: ProxyState) => void;
}) {
  const toast = useToast();
  const [mode, setMode] = useState<ProxyMode>("system");
  const [url, setUrl] = useState("");
  const [visible, setVisible] = useState(false);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"" | "test" | "save">("");
  const [probe, setProbe] = useState<ProxyProbe | null>(null);
  const request = useRef(0);
  const probeGeneration = useRef(0);
  const pending = useRef(false);

  const read = async () => {
    const generation = ++request.current;
    setLoading(true);
    setLoadError("");
    setReady(false);
    try {
      const next = await api.proxyState();
      if (generation !== request.current) return;
      setMode(next.mode);
      setUrl(next.url || "");
      setReady(true);
    } catch (failure) {
      if (generation === request.current) setLoadError(message(failure, tr("network.failedToReadProxySettingsPlease")));
    } finally {
      if (generation === request.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setVisible(false);
    setProbe(null);
    setError("");
    void read();
    const invalidateProbe = () => { probeGeneration.current++; setProbe(null); };
    window.addEventListener("hg:line-changed", invalidateProbe);
    window.addEventListener("hg:source-changed", invalidateProbe);
    return () => {
      request.current++;
      probeGeneration.current++;
      window.removeEventListener("hg:line-changed", invalidateProbe);
      window.removeEventListener("hg:source-changed", invalidateProbe);
    };
  }, [open]);

  const close = () => {
    if (pending.current) return;
    request.current++;
    setVisible(false);
    onClose();
  };
  const change = () => { probeGeneration.current++; setProbe(null); setError(""); };
  const run = async (action: "test" | "save") => {
    if (pending.current || !ready) return;
    if (mode === "custom" && !url.trim()) {
      setError(tr("network.pleaseEnterAProxyUrl"));
      return;
    }
    pending.current = true;
    setBusy(action);
    setError("");
    setProbe(null);
    const generation = ++probeGeneration.current;
    try {
      if (action === "test") {
        const result = await api.proxyTest(mode, mode === "custom" ? url.trim() : "");
        if (generation === probeGeneration.current) setProbe(result);
        else setError(tr("network.lineUpdatedPleaseReTestThe"));
      } else {
        const next = await api.proxySet(mode, mode === "custom" ? url.trim() : "");
        setMode(next.mode);
        setUrl(next.url || "");
        setVisible(false);
        onSaved?.(next);
        onClose();
        window.dispatchEvent(new Event("hg:proxy-changed"));
        toast(tr("network.proxySettingsSaved", tr(LABELS[next.mode])), "ok");
      }
    } catch (failure) {
      setError(message(failure, action === "test" ? tr("network.proxyCheckFailed") : tr("network.failedToSaveProxySettings")));
    } finally {
      pending.current = false;
      setBusy("");
    }
  };

  const disabled = !ready || loading || !!busy;
  const body = <div data-sheet-body="" className="flex flex-col min-h-0 max-h-full" style={isMobile ? undefined : { maxHeight: "min(78dvh, 640px)" }}>
    <DialogHeader
      leading={<span className="ios-setting-icon" aria-hidden="true"><ILink size={16} /></span>}
      title={tr("network.proxyAccess")}
      onClose={close}
      closeLabel={tr("network.closeProxySettings")}
      closeDisabled={!!busy}
    />
    <form className={`flex-1 min-h-0 scroll-y overflow-y-auto ${isMobile ? "px-4" : "px-5"} pt-4 pb-5 space-y-4`} onSubmit={(event) => { event.preventDefault(); void run("save"); }}>
      <p className="text-[13px] text-mut leading-relaxed">{tr("network.appliesToHghubxOnlyTestConnectivity")}</p>
      {loadError && <div role="alert" className="text-[13px] text-danger">
        {loadError}
        <Button onClick={() => { void read(); }} disabled={loading} className="min-h-10 px-3 ml-1 text-primary">{tr("network.reload")}</Button>
      </div>}
      {loading && <p role="status" className="text-[13px] text-mut">{tr("network.readingProxySettings")}</p>}
      <SegmentedControl aria-label={tr("network.proxyMode")} activeIndex={MODES.indexOf(mode)}>
        {MODES.map(value => <Button key={value} disabled={disabled} aria-pressed={mode === value}
          className={isMobile ? "min-h-12" : ""} onClick={() => { setMode(value); change(); }}>{tr(LABELS[value])}</Button>)}
      </SegmentedControl>
      {mode === "custom" && <div>
        <label htmlFor="proxy-address" className="block text-[14px] text-on mb-2">{tr("network.proxyUrl")}</label>
        <div className="relative">
          <Input id="proxy-address" aria-label={tr("network.proxyUrl")} type={visible ? "text" : "password"} value={url}
            disabled={disabled} autoComplete="off" autoCapitalize="none" spellCheck={false}
            placeholder="http://127.0.0.1:7890" aria-invalid={!!error} aria-describedby={`proxy-address-hint${error ? " proxy-form-error" : ""}`}
            className={`w-full min-w-0 ${isMobile ? "min-h-12 text-[16px]" : "text-[14px]"}`} style={{ paddingRight: isMobile ? 52 : 42 }}
            onChange={event => { setUrl(event.target.value); change(); }} />
          <Button
            type="button"
            className={
              isMobile
                ? "absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-11 h-11 min-w-11 min-h-11 p-0 border-0 rounded-full bg-transparent shadow-none text-mut hover:text-on"
                : "absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-8 h-8 min-w-8 min-h-8 rounded-lg border-0 bg-transparent shadow-none text-mut hover:bg-[var(--p-hover)] hover:text-on"
            }
            onClick={() => setVisible(value => !value)} aria-label={visible ? tr("network.hideUrl") : tr("network.showUrl")} aria-pressed={visible}>
            {visible ? <IEyeOff size={isMobile ? 20 : 16} /> : <IEye size={isMobile ? 20 : 16} />}
          </Button>
        </div>
        <p id="proxy-address-hint" className="mt-2 text-[12px] text-mut leading-relaxed">
          {isMobile ? tr("network.supportsHttpHttpsAndSocksOn") : tr("settings.proxyDesktopHint")}
        </p>
      </div>}
      {mode !== "custom" && <p className="text-[13px] text-mut leading-relaxed">{mode === "system" ? (isMobile ? tr("network.usesSystemProxy") : tr("network.usesSystemProxyAndEnvironmentVariables")) : (isMobile ? tr("network.connectsDirectlyIgnoringSystemProxy") : tr("network.connectsDirectlyIgnoringSystemProxyAnd"))}</p>}
      {error && <p id="proxy-form-error" role="alert" className="text-[13px] text-danger break-words">{error}</p>}
      <div role="status" aria-live="polite" className={`text-[13px] break-words ${probe && !probe.ok ? "text-danger" : "text-mut"}`}>
        {busy === "test" ? tr("network.testingCurrentDraft") : probe ? probe.ok ? tr("network.availableMs", probe.ms) : tr("network.connectionFailed", probe.error ? classifyApiError(probe.error).message : (probe.status ? `HTTP ${probe.status}` : tr("network.pleaseCheckTheAddressAndNetwork"))) : tr("network.testingOnlyProbesTheCurrentDraft")}
      </div>
      <div className="flex gap-3">
        <Button variant="secondary" disabled={disabled} onClick={() => { void run("test"); }} className={`${isMobile ? "min-h-12" : "min-h-10"} flex-1 px-3`}>{busy === "test" ? tr("network.testing") : tr("network.testConnection")}</Button>
        <Button variant="primary" type="submit" disabled={disabled} className={`${isMobile ? "min-h-12" : "min-h-10"} flex-1 px-3`}>{busy === "save" ? tr("common.saving") : tr("network.saveProxy")}</Button>
      </div>
    </form>
  </div>;

  return isMobile
    ? <Sheet open={open} onClose={close} label={tr("network.proxyAccess")} avoidNativeKeyboard dismissible={!busy}>{body}</Sheet>
    : <Modal open={open} onClose={close} label={tr("network.proxyAccess")} width={480} dismissible={!busy}>{body}</Modal>;
}

/** Uses the same shared controls as the line picker and keeps proxy credentials out of summaries/logs. */
export default function ProxySettings() {
  const [open, setOpen] = useState(false);
  const [overlayRendered, setOverlayRendered] = useState(false);
  const [state, setState] = useState<ProxyState | null>(null);
  const [loadError, setLoadError] = useState("");
  const request = useRef(0);

  useEffect(() => {
    if (open) { setOverlayRendered(true); return; }
    if (!overlayRendered) return;
    const reduced = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setOverlayRendered(false), reduced ? 0 : 220);
    return () => window.clearTimeout(timer);
  }, [open, overlayRendered]);

  const readSummary = async () => {
    const generation = ++request.current;
    try {
      const next = await api.proxyState();
      if (generation !== request.current) return;
      setState(next);
      setLoadError("");
    } catch (failure) {
      if (generation === request.current) setLoadError(message(failure, tr("network.failedToReadProxySettingsPlease")));
    }
  };

  useEffect(() => {
    void readSummary();
    const onProxyChanged = () => { void readSummary(); };
    window.addEventListener("hg:proxy-changed", onProxyChanged);
    return () => {
      request.current++;
      window.removeEventListener("hg:proxy-changed", onProxyChanged);
    };
  }, []);

  return <>
    <Button onClick={() => setOpen(true)} className="ios-settings-row text-left pressable">
      <span className="ios-setting-icon" aria-hidden="true"><ILink size={16} /></span>
      <div className="flex-1 min-w-0"><div className="text-[14px] text-on">{tr("network.proxyAccess")}</div><div className="text-[12px] text-mut truncate">{summary(state, !!loadError)}</div></div>
      <IChevR size={15} className="text-mut" />
    </Button>
    {(open || overlayRendered) && (
      <ProxySettingsOverlay open={open} onClose={() => setOpen(false)} onSaved={(next) => { setState(next); setLoadError(""); }} />
    )}
  </>;
}
