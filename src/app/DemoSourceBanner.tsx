import { useState } from "react";
import { api, isMobile } from "../shared/api/api";
import { useSourceState, useToast } from "../shared/model/store";
import { DEMO_OFFLINE_SOURCE_ID, isDemoOfflineSource } from "../shared/lib/demoSource";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import { Button } from "../shared/ui/ios/controls";
import { tr } from "../shared/i18n";

export default function DemoSourceBanner() {
  const { activeSource } = useSourceState();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  if (!isDemoOfflineSource(activeSource)) return null;

  const removeDemo = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await api.sourceRemove(DEMO_OFFLINE_SOURCE_ID);
      notifySourceChanged(next);
      toast(tr("source.demoSourceRemoved"), "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : tr("common.failed"), "info");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 bg-s2/95 border-b border-s3 text-[12px]"
      style={isMobile ? {
        paddingTop: "calc(var(--sat, 0px) + 6px)",
        paddingBottom: "6px",
        paddingLeft: "calc(12px + var(--sal, 0px))",
        paddingRight: "calc(12px + var(--sar, 0px))",
      } : undefined}
    >
      <span className="text-dim truncate">{tr("source.offlineDemo")}</span>
      <Button
        variant={isMobile ? "secondary" : undefined}
        disabled={busy}
        onClick={() => void removeDemo()}
        className={isMobile ? "shrink-0 min-h-11 px-3.5 rounded-(--r-ctl) text-[12px] font-medium pressable disabled:opacity-50" : "shrink-0 h-7 min-h-0 px-2.5 rounded-(--r-sm) text-[11px] bg-s3 font-medium text-on pressable disabled:opacity-50"}
      >
        {tr("source.removeDemo")}
      </Button>
    </div>
  );
}
