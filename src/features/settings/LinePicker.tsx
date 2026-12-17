import { Button, Input, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, hostOf, isMobile, type LineApply, type LineItem, type LineProbe, type LineState } from "../../shared/api/api";
import { classifyApiError } from "../../shared/api/errorFormat";
import { tracePlayback } from "../../shared/diagnostics/playbackDiagnostics";
import { autoLineEnabled, setAutoLine } from "../../shared/network/autoLine";
import { useSourceState, useToast } from "../../shared/model/store";
import { sourceDisplayName } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { DialogHeader, Modal, Sheet, Toggle } from "../../shared/ui/ui";
import { ICheck, IRefresh, ISettings } from "../../shared/ui/icons";
import { tr, trDynamic } from "../../shared/i18n";
import "../../styles/line-picker.css";

type ProbeMap = Record<string, LineProbe>;

/* 单条线路：左侧点一下即切换，右侧单独检测 */
function Row({ item, current, probe, busy, disabled, onPick, onProbe }: {
  item: LineItem; current: boolean; probe?: LineProbe; busy: boolean; disabled: boolean;
  onPick: (url: string) => void; onProbe: (url: string) => void;
}) {
  return (
    <div className={`flex items-center gap-2 px-3.5 py-2.5 transition-colors ${current ? "bg-s3/70" : "hover:bg-[var(--p-hover)]"}`}>
      <Button onClick={() => onPick(item.url)} disabled={disabled} className="flex-1 min-w-0 text-left pressable disabled:opacity-60">
        <div className="flex items-center gap-1.5 text-[14px] text-on">
          <span className="truncate">{item.name ? trDynamic(item.name) : (item.host || hostOf(item.url))}</span>
          {current && <ICheck size={13} className="text-mint shrink-0" />}
        </div>
        <div className="text-[12px] text-mut truncate mt-0.5">{item.url}</div>
      </Button>
      <span
        title={probe ? (probe.error ? classifyApiError(probe.error).message : (probe.status ? `HTTP ${probe.status}` : "")) : ""}
        className={`text-[12px] tabular-nums shrink-0 ${probe ? (probe.ok ? "text-mint" : "text-danger") : "text-dim"}`}>
        {busy ? "…" : probe ? (probe.ok ? `${probe.ms}ms` : probe.status ? `HTTP ${probe.status}` : tr("common.failed")) : "—"}
      </span>
      <Button variant="secondary" onClick={() => onProbe(item.url)} disabled={busy || disabled}
        className="line-picker-probe-action shrink-0">{tr("network.test")}</Button>
    </div>
  );
}

/* 分组头：标题 + 说明 + 右侧动作。 */
function GroupHead({ title, hint, actions }: { title: string; hint: string; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 px-1 mt-4 mb-1.5 first:mt-1">
      <div className="flex min-w-0 grow basis-[min(9rem,100%)] items-center gap-2">
        <span className="text-[12px] font-semibold text-dim tracking-wide shrink-0">{title}</span>
        <span className="text-[12px] text-dim truncate min-w-0 flex-1">{hint}</span>
      </div>
      {actions && <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">{actions}</div>}
    </div>
  );
}
/* 线路选择：桌面居中弹窗，移动端底部抽屉 */
export default function LinePicker({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const { activeSource } = useSourceState();
  const sourceOrganization = useSourceOrganization();
  const [state, setState] = useState<LineState | null>(null);
  const [autoLineOn, setAutoLineOn] = useState(autoLineEnabled);
  const [mirrors, setMirrors] = useState<LineItem[] | null>(null);
  const [mirrorErr, setMirrorErr] = useState("");
  const [loadingMirrors, setLoadingMirrors] = useState(false);
  const [probes, setProbes] = useState<ProbeMap>({});
  const [probing, setProbing] = useState("");
  const [switching, setSwitching] = useState("");
  const [custom, setCustom] = useState("");
  const [customError, setCustomError] = useState("");
  const [stateError, setStateError] = useState("");
  const [ready, setReady] = useState(false);
  const stateRequest = useRef(0);
  const applying = useRef(false);

  const readState = (fillDraft = false) => {
    const request = ++stateRequest.current;
    setStateError("");
    if (fillDraft) setReady(false);
    api.lineState().then(next => {
      if (request !== stateRequest.current || applying.current) return;
      setState(next);
      setReady(true);
      if (fillDraft) setCustom(next.custom ? next.base : "");
    }).catch((e) => {
      if (request === stateRequest.current) {
        setReady(false);
        setStateError((e as Error).message || tr("network.failedToLoadLines"));
      }
    });
  };

  const readMirrors = async () => {
    setLoadingMirrors(true);
    setMirrorErr("");
    try {
      const res = await api.lineMirrors();
      setMirrors(res?.items || []);
    } catch (e) {
      setMirrors([]);
      setMirrorErr((e as Error).message || tr("network.failedToFetchMirrorLines"));
    } finally {
      setLoadingMirrors(false);
    }
  };

  /* 镜像线路只在用户点开「线路」后才去拉，拉过一次就留在内存里，可手动刷新 */
  useEffect(() => {
    if (!open) return;
    readState(true);
    setAutoLineOn(autoLineEnabled());
    setCustomError("");
    if (mirrors === null) void readMirrors();
    return () => { stateRequest.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const sync = () => { readState(); setAutoLineOn(autoLineEnabled()); };
    const syncAuto = () => setAutoLineOn(autoLineEnabled());
    const syncSource = () => { setMirrors(null); setProbes({}); readState(true); setAutoLineOn(autoLineEnabled()); void readMirrors(); };
    window.addEventListener("hg:line-changed", sync);
    window.addEventListener("hg:auto-line-changed", syncAuto);
    window.addEventListener("hg:source-changed", syncSource);
    return () => {
      window.removeEventListener("hg:line-changed", sync);
      window.removeEventListener("hg:auto-line-changed", syncAuto);
      window.removeEventListener("hg:source-changed", syncSource);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const probe = async (list: LineItem[], key: string) => {
    if (!list.length) return;
    setProbing(key);
    try {
      const res = await api.lineProbe(list.map((x) => x.url));
      setProbes((p) => {
        const next = { ...p };
        for (const r of res) next[r.url] = r;
        return next;
      });
    } catch (e) {
      toast((e as Error).message || tr("network.testFailed"), "info");
    } finally {
      setProbing("");
    }
  };

  const applyLine = async (key: string, apply: () => Promise<LineApply>) => {
    if (applying.current || !ready) return;
    const wasAuto = autoLineEnabled();
    applying.current = true;
    stateRequest.current++;
    setSwitching(key);
    setCustomError("");
    try {
      await setAutoLine(false);
      const next = await apply();
      tracePlayback("line.manual", { line: hostOf(next.base), prev: hostOf(state?.base ?? ""), custom: next.custom, ok: true });
      setState((s) => (s ? { ...s, ...next } : s));
      if (key === "custom" || key === "reset") setCustom(next.custom ? next.base : "");
      // 可信线路间后端保留会话；任一端为自定义站点时后端清会话，boot 会正常登出。
      toast(next.custom || state?.custom
        ? tr("network.switchedToCustomOriginRequiresSigning", hostOf(next.base))
        : tr("network.switchedToSessionPreserved", hostOf(next.base)), "ok");
      // 走的是新域名了，列表页得重新拉一遍，否则还是旧线路的内容
      window.dispatchEvent(new Event("hg:line-changed"));
    } catch (e) {
      if (wasAuto) void setAutoLine(true);
      const error = (e as Error).message || tr("network.switchFailed");
      tracePlayback("line.manual", { ok: false, err: error });
      if (key === "custom" || key === "reset") setCustomError(error);
      else toast(error, "info");
    } finally {
      applying.current = false;
      setSwitching("");
    }
  };

  const pick = (url: string) => {
    if (state?.base === url) return;
    void applyLine(url, async () => ({ base: await api.lineSet(url), custom: false }));
  };
  const saveCustom = () => {
    const raw = custom.trim();
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new Error();
    } catch {
      setCustomError(tr("network.enterAnHttpsRootOriginWithout"));
      return;
    }
    void applyLine("custom", () => api.lineCustomSet(raw));
  };

  const fixed = state?.fixed || [];
  const mirrorItems = [...(mirrors || [])].sort((a, b) => Number(b.url === state?.base) - Number(a.url === state?.base));
  const busyAll = !!probing || !!switching || !ready;
  const close = () => { if (!applying.current) onClose(); };

  const currentLineLabel = tr("network.current", state ? (hostOf(state.base) || tr("common.notSet")) : tr("network.loading"));
  const activeSourceLabel = activeSource ? sourceDisplayName(activeSource, sourceOrganization) : "";
  const headerSubtitle = activeSourceLabel ? `${activeSourceLabel} · ${currentLineLabel}` : currentLineLabel;

  const body = (
    <div data-sheet-body="" className="flex flex-col min-h-0 max-h-full" style={isMobile ? undefined : { maxHeight: "min(72dvh, 620px)" }}>
      <DialogHeader
        leading={<span className="ios-setting-icon" aria-hidden="true"><ISettings size={16} /></span>}
        title={tr("network.selectPlaybackLine")}
        subtitle={headerSubtitle}
        onClose={close}
        closeDisabled={!!switching}
      />

      <div className="flex-1 min-h-0 scroll-y overflow-y-auto px-4 pt-3 pb-4">
        {stateError && <div role="alert" className="text-[13px] text-danger px-1">
          {stateError}<Button className="min-h-12 px-3 text-primary" onClick={() => readState(true)}>{tr("network.reload")}</Button>
        </div>}
        <Surface className="rounded-(--r-md) bg-s2 px-3.5 py-3 mb-3 flex items-center gap-3">
          <div className="flex-1 min-w-0">
            <div className="text-[14px] text-on">{tr("settings.autoLineSelection")}</div>
            <div className="text-[12px] text-mut mt-0.5">{tr("settings.probeAlternativeLinesWhenDefaultIs")}</div>
          </div>
          <Toggle
            desktop
            label={tr("settings.autoLineSelection")}
            on={autoLineOn}
            disabled={!!switching}
            onChange={(on) => {
              void setAutoLine(on).catch(() => toast(tr("settings.failedToPauseAutoLineSelection"), "info"));
              setAutoLineOn(on);
              toast(on ? tr("settings.autoLineSelectionEnabled") : tr("settings.autoLineSelectionDisabledChooseA"), "info");
            }}
          />
        </Surface>
        <GroupHead title={tr("network.customMirror")} hint={tr("network.savedUsingManualLineSelection")} />
        <Surface className="rounded-(--r-md) bg-s2 px-3.5 py-3">
          <form noValidate onSubmit={event => { event.preventDefault(); saveCustom(); }}>
            <label htmlFor="custom-line-address" className="block text-[14px] text-on mb-2">{tr("network.mirrorUrl")}</label>
            <Input id="custom-line-address" aria-label={tr("network.mirrorUrl")} value={custom} disabled={busyAll}
              className={`min-h-12 w-full min-w-0 ${isMobile ? "text-[16px]" : "text-[14px]"}`} type="url" inputMode="url" autoCapitalize="none" autoComplete="off" spellCheck={false}
              placeholder="https://mirror.example.com" aria-invalid={!!customError}
              aria-describedby={`custom-line-hint${customError ? " custom-line-error" : ""}`}
              onChange={event => { setCustom(event.target.value); setCustomError(""); }} />
            <p id="custom-line-hint" className="text-[12px] text-mut leading-relaxed mt-2">{tr("network.enterATrustedHttpsOriginSign")}</p>
            {customError && <p id="custom-line-error" role="alert" className="text-[13px] text-danger break-words mt-2">{customError}</p>}
            <div className="flex gap-2 mt-3">
              <Button variant="secondary" disabled={busyAll} onClick={() => { void applyLine("reset", api.lineReset); }} className="min-h-12 px-3 flex-1">{switching === "reset" ? tr("network.restoring") : tr("network.restoreDefault")}</Button>
              <Button variant="primary" disabled={busyAll} type="submit" className="min-h-12 px-3 flex-1">{switching === "custom" ? tr("common.saving") : tr("network.saveMirror")}</Button>
            </div>
          </form>
        </Surface>
        <GroupHead
          title={tr("network.fixedLines")}
          hint={tr("network.proxyNonCnNetworkRequired")}
          actions={
            <Button variant="secondary" onClick={() => probe(fixed, "fixed")} disabled={busyAll || !fixed.length}
              className="line-picker-probe-action">
              {probing === "fixed" ? tr("network.testing") : tr("network.testAll")}
            </Button>
          }
        />
        <Surface className="rounded-(--r-md) bg-s2 divide-y divide-s3 overflow-hidden">
          {fixed.map((it) => (
            <Row key={it.url} item={it} current={state?.base === it.url} probe={probes[it.url]}
              busy={probing === it.url} disabled={busyAll} onPick={pick} onProbe={(u) => probe([{ url: u }], u)} />
          ))}
          {!fixed.length && <div className="px-3.5 py-3 text-[12px] text-mut">{ready ? tr("common.noSourcesYet") : tr("network.loading")}</div>}
        </Surface>

        <GroupHead
          title={tr("network.mirrorLines")}
          hint={tr("network.fromActiveSource")}
          actions={
            <>
              <Button onClick={() => { void readMirrors(); }} disabled={loadingMirrors}
                className="inline-flex min-h-11 items-center gap-1 px-2 text-[12px] font-medium text-mut">
                <IRefresh size={12} />{loadingMirrors ? tr("network.fetching") : tr("common.refresh")}
              </Button>
              {!!mirrorItems.length && (
                <Button variant="secondary" onClick={() => probe(mirrorItems, "mirrors")} disabled={busyAll}
                  className="line-picker-probe-action">
                  {probing === "mirrors" ? tr("network.testing") : tr("network.testAllWithValue", mirrorItems.length)}
                </Button>
              )}
            </>
          }
        />
        <Surface className="rounded-(--r-md) bg-s2 divide-y divide-s3 overflow-hidden">
          {loadingMirrors && <div className="flex justify-center py-6"><Loader className="w-6 h-6 spinner" /></div>}
          {!loadingMirrors && mirrorErr && (
            <div className="px-3.5 py-3">
              <div className="text-[12px] text-danger">{tr("network.failedToFetchMirrorLines")}</div>
              <div className="text-[12px] text-mut mt-1 break-all">{mirrorErr}</div>
            </div>
          )}
          {!loadingMirrors && !mirrorErr && mirrors?.length === 0 && (
            <div className="px-3.5 py-3 text-[12px] text-mut">{tr("network.currentSourceProvidesNoAlternative")}</div>
          )}
          {!loadingMirrors && mirrorItems.map((it) => (
            <Row key={it.url} item={it} current={state?.base === it.url} probe={probes[it.url]}
              busy={probing === it.url} disabled={busyAll} onPick={pick} onProbe={(u) => probe([{ url: u }], u)} />
          ))}
        </Surface>

        <div className="text-[12px] text-dim leading-relaxed px-1 mt-4">{tr("network.takesEffectImmediatelyTestHereProbes")}</div>
      </div>
    </div>
  );

  return isMobile
    ? <Sheet open={open} onClose={close} label={tr("network.selectPlaybackLine")} avoidNativeKeyboard dismissible={!switching}>{body}</Sheet>
    : <Modal open={open} onClose={close} label={tr("network.selectPlaybackLine")} width={560} dismissible={!switching}>{body}</Modal>;
}
