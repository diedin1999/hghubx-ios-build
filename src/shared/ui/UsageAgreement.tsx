import { useEffect, useRef, useState } from "react";
import { isTv } from "../../edition";
import { isMobile, platform } from "../api/api";
import { exitApp } from "../lib/appLifecycle";
import { acceptUsageAgreement, USAGE_AGREEMENT_VERSION } from "../storage/usageAgreement";
import "../../styles/usage-agreement.css";
import { runBack, subscribeNativeBack, syncOhosBackIntercept, useHasBackConsumer, type RegisterStartupBack } from "../lib/back";
import { tr, useLocale } from "../i18n";
import { ICheck } from "./icons";
import QuickLanguageBar from "./QuickLanguageBar";
import { DesktopWindowBar, ResizeHandles } from "../../app/shell/DesktopWindowBar";

/** Shared verbatim text for first-run signing and read-only review in Settings. */
export function UsageAgreementText() {
  return <div className="hg-agreement-text select-text">
    <section className="hg-agreement-region"><h2>{tr("agreement.n1DownloadAndDistributionRestrictionsIn")}</h2><p><strong>{tr("agreement.downloadingCopyingSharingOr")}</strong>{tr("agreement.thisClauseAlsoAppliesToInstallers")}</p></section>
    <section><h2>{tr("agreement.n2AgeAndEligibility")}</h2><p>{tr("agreement.youMustBeAtLeast18")}</p></section>
    <section><h2>{tr("agreement.n3ThirdPartyContentAndRights")}</h2><p>{tr("agreement.theAppMayDisplayThirdParty")}</p></section>
    <section><h2>{tr("agreement.n4UsageRisksAndResponsibilities")}</h2><p>{tr("agreement.thirdPartyContentNetworkLinesAnd")}</p></section>
    <section><h2>{tr("agreement.n5DisclaimerOfLiability")}</h2><p>{tr("agreement.toTheExtentPermittedByApplicable")}</p></section>
    <section><h2>{tr("agreement.n6AgreementConfirmation")}</h2><p>{tr("agreement.byCheckingTheBoxAndClicking")}</p></section>
  </div>;
}

export default function UsageAgreement({ onAccept, registerBack, active = true }: { onAccept: () => void; registerBack?: RegisterStartupBack; active?: boolean }) {
  useLocale();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [declined, setDeclined] = useState(false);
  const [error, setError] = useState("");
  const [exiting, setExiting] = useState(false);
  const [langOpen, setLangOpen] = useState(false);
  const hasBackConsumer = useHasBackConsumer();

  useEffect(() => {
    const root = panelRef.current;
    if (!active || !root || isTv || typeof MutationObserver === "undefined") {
      setLangOpen(false);
      return;
    }
    const sync = () => setLangOpen(Boolean(root.querySelector(".qlb-root.is-open")));
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    return () => mo.disconnect();
  }, [active]);

  useEffect(() => {
    if (!active) return;
    if (document.documentElement.dataset.appEdition === "tv") {
      if (declined) {
        panelRef.current?.querySelector<HTMLElement>('[data-tv-focus="agreement-read"]')?.focus({ preventScroll: true });
      } else {
        const initial = panelRef.current?.querySelector<HTMLElement>("[data-tv-initial]");
        if (initial && (!document.activeElement || !panelRef.current?.contains(document.activeElement))) {
          initial.focus({ preventScroll: true });
        }
      }
      return;
    }
    titleRef.current?.focus({ preventScroll: true });
  }, [active, declined]);
  useEffect(() => {
    if (!active || registerBack) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!runBack()) setDeclined(true);
      }
      if (event.key !== "Tab") return;
      const controls = [...(panelRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]') ?? [])]
        .filter(el => !el.closest("[inert]"));
      const first = controls[0], last = controls[controls.length - 1];
      if (!first) return;
      if (event.shiftKey && (document.activeElement === first || !controls.includes(document.activeElement as HTMLElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !controls.includes(document.activeElement as HTMLElement))) {
        event.preventDefault(); first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, registerBack]);
  useEffect(() => {
    if (!active) return;
    const onBack = () => {
      if (!runBack()) setDeclined(true);
    };
    if (registerBack) return registerBack(onBack);
    // Android `app:back-button` 与 HarmonyOS `hg:ohos-back` 统一订阅；协议未接受前 App 尚未挂载，无人处理返回。
    return subscribeNativeBack(platform, onBack);
  }, [active, registerBack]);
  useEffect(() => {
    if (!active || registerBack) return;
    // 鸿蒙无退出按钮：在「不同意」页再按返回交还系统（退到后台），协议页内或存在语言弹层时拦截。
    syncOhosBackIntercept(platform, !declined || hasBackConsumer);
  }, [active, registerBack, declined, hasBackConsumer]);

  const accept = () => {
    if (!confirmed) return;
    setError("");
    try {
      acceptUsageAgreement();
      onAccept();
    } catch {
      setError(tr("agreement.couldNotSaveAgreementConfirmationCheck"));
    }
  };

  const exit = () => {
    setExiting(true);
    void exitApp().catch(() => setError(tr("agreement.theMainWindowHasNotLoaded"))).finally(() => setExiting(false));
  };

  const card = (
    <div className="hg-agreement-card" inert={!active || langOpen || undefined}>
      <header className="hg-agreement-header">
        <h1 ref={titleRef} tabIndex={-1} id="hg-agreement-title">{declined ? tr("agreement.appHasNotFinishedStarting") : tr("common.termsOfUseAndDisclaimer")}</h1>
        <p id="hg-agreement-summary" className="hg-agreement-summary">{declined ? tr("agreement.youHaveNotAcceptedTheAgreement") : tr("agreement.pleaseReviewTheTermsBelowEspecially")}</p>
      </header>
      {!declined && <div className="hg-agreement-scroll" data-tv-focus="agreement-text" data-tv-scroll data-tv-initial tabIndex={0} aria-label={tr("agreement.agreementText")}>
        <UsageAgreementText />
      </div>}
      <footer className="hg-agreement-footer">
        {error && <p className="hg-agreement-error" role="alert">{error}</p>}
        {!declined && <label className="hg-agreement-check">
          {isTv ? (
            <input data-tv-focus="agreement-checkbox" type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
          ) : (
            <span className="hg-agreement-checkbox">
              <input data-tv-focus="agreement-checkbox" type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
              <span className="hg-agreement-checkbox-mark" aria-hidden="true"><ICheck size={14} strokeWidth={2.4} /></span>
            </span>
          )}
          <span>{tr("agreement.iHaveReadAndAgreeTo")}</span>
        </label>}
        <div className="hg-agreement-actions">
          {declined ? <>
            {platform !== "ios" && platform !== "harmony" && <button data-tv-focus="agreement-exit" type="button" className="hg-agreement-exit" onClick={exit} disabled={exiting}>{tr("agreement.quitApp")}</button>}
            <button data-tv-focus="agreement-read" data-tv-initial={isTv ? "" : undefined} type="button" className="hg-agreement-accept" onClick={() => { setDeclined(false); setConfirmed(false); setError(""); }}>{tr("agreement.backToAgreement")}</button>
          </> : <>
            <button data-tv-focus="agreement-decline" type="button" className="hg-agreement-exit" onClick={() => { setDeclined(true); setConfirmed(false); }}>{tr("agreement.disagree")}</button>
            <button data-tv-focus="agreement-accept" type="button" className="hg-agreement-accept" disabled={!confirmed} onClick={accept}>{tr("agreement.agreeAndContinue")}</button>
          </>}
        </div>
        <p className="hg-agreement-footnote">{tr("agreement.agreementVersion", USAGE_AGREEMENT_VERSION)}</p>
      </footer>
    </div>
  );

  if (!isMobile && !isTv) {
    return (
      <div
        ref={panelRef}
        className={`fixed inset-0 z-[10000] flex flex-col bg-canvas win-root plat-${platform}`}
        inert={!active}
        role="dialog"
        aria-modal="true"
        aria-labelledby="hg-agreement-title"
        aria-describedby="hg-agreement-summary"
      >
        <DesktopWindowBar />
        <div
          className="hg-agreement flex-1 min-h-0"
          data-qlb-open={langOpen || undefined}
          style={{ position: "relative", top: "auto", right: "auto", bottom: "auto", left: "auto", height: "auto", zIndex: "auto" }}
        >
          <QuickLanguageBar surface="agreement" tv={false} suppressed={!active} />
          {card}
        </div>
        {(platform === "windows" || platform === "linux") && <ResizeHandles />}
      </div>
    );
  }

  return <div ref={panelRef} className={isTv ? "hg-agreement" : `hg-agreement plat-${platform}`} data-qlb-open={langOpen || undefined} inert={!active} data-tv-modal={active ? "agreement" : undefined} role="dialog" aria-modal="true" aria-labelledby="hg-agreement-title" aria-describedby="hg-agreement-summary">
    {!isTv && <QuickLanguageBar surface="agreement" suppressed={!active} />}
    {card}
    {isTv && <QuickLanguageBar surface="tv-agreement" tv suppressed={!active} />}
  </div>;
}
