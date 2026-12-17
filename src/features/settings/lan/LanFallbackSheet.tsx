import { useRef, useState } from "react";
import { isMobile } from "../../../shared/api/api";
import { tr } from "../../../shared/i18n";
import type { LanSessionInfo } from "../../../shared/lan/types";
import { IScan } from "../../../shared/ui/icons";
import { Button, Input } from "../../../shared/ui/ios/controls";
import { Loader } from "../../../shared/ui/ios/effects";
import QrCode from "../../../shared/ui/QrCode";
import { DialogHeader, Modal, Sheet } from "../../../shared/ui/ui";

export function formatDigits(raw: string): string {
  return raw.replace(/\s+/g, "").split("").join(" ");
}

export type LanFallbackSheetProps = {
  open: boolean;
  onClose: () => void;
  sessionInfo: LanSessionInfo | null;
  busy: boolean;
  onManualConnect: (address: string, code: string) => Promise<boolean>;
  onPickImage: (file: File | undefined) => Promise<void>;
  onScanCamera?: () => void;
  onCopyAddress: () => void;
  onRefresh?: () => void;
};

/** "Can't find a device?": QR, connection code, address and manual entry, kept out of the main view. */
export default function LanFallbackSheet({
  open, onClose, sessionInfo, busy, onManualConnect, onPickImage, onScanCamera, onCopyAddress, onRefresh,
}: LanFallbackSheetProps) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const imageInputRef = useRef<HTMLInputElement>(null);
  const shortAddress = sessionInfo?.ip && sessionInfo?.port ? `${sessionInfo.ip}:${sessionInfo.port}` : "";

  const submit = async () => {
    const raw = address.trim();
    if (!raw || busy) return;
    const ok = await onManualConnect(raw, code.trim()).catch(() => false);
    if (ok) {
      setAddress("");
      setCode("");
    }
  };

  const content = (
    <div className="lan-fallback" data-sheet-body="">
      <DialogHeader title={tr("lan.cannotFindDevice")} onClose={onClose} />
      <div className="lan-fallback-body">
        {sessionInfo && (sessionInfo.qrUrl || sessionInfo.pairCode || sessionInfo.port > 0) && (
          <div className="lan-fallback-qr">
            {sessionInfo.qrUrl && (
              <div className="lan-qr-pad">
                <QrCode value={sessionInfo.qrUrl} size={156} quietZone={2} ariaLabel={tr("lan.myQrCode")} />
              </div>
            )}
            <div className="lan-fallback-ident">
              {sessionInfo.pairCode && (
                <div className="lan-fallback-code">
                  <span className="lan-fallback-code-label">{tr("lan.pairCode")}</span>
                  <span className="lan-fallback-code-digits">{formatDigits(sessionInfo.pairCode)}</span>
                </div>
              )}
              {shortAddress ? (
                <button
                  type="button"
                  className="lan-fallback-address"
                  onClick={onCopyAddress}
                  title={tr("lan.copyAddress")}
                  aria-label={`${tr("lan.copyAddress")} ${shortAddress}`}
                >
                  {shortAddress}
                </button>
              ) : sessionInfo.port > 0 ? (
                <span className="lan-fallback-port">{tr("lan.portOnlyLabel", sessionInfo.port)}</span>
              ) : null}
            </div>
            {!sessionInfo.qrUrl && (
              <>
                <p className="lan-fallback-note" role="status">{tr("lan.noLanIpHint")}</p>
                {onRefresh && (
                  <Button type="button" variant="secondary" disabled={busy} onClick={onRefresh} className="lan-btn-compact">
                    {tr("lan.refresh")}
                  </Button>
                )}
              </>
            )}
          </div>
        )}

        <div className="lan-fallback-actions">
          {onScanCamera && (
            <Button type="button" variant="secondary" disabled={busy} onClick={onScanCamera} className="lan-action-btn">
              <IScan size={15} />
              <span>{tr("lan.scanQr")}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => imageInputRef.current?.click()}
            className="lan-action-btn"
          >
            <IScan size={15} />
            <span>{tr("lan.scanFromImage")}</span>
          </Button>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              void onPickImage(file).finally(() => {
                if (imageInputRef.current) imageInputRef.current.value = "";
              });
            }}
          />
        </div>

        <form
          className="lan-manual-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="lan-fallback-label">{tr("lan.manualConnect")}</div>
          <div className="lan-manual-inputs">
            <Input
              aria-label={tr("lan.manualConnect")}
              placeholder={tr("lan.addressPlaceholder")}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              className="lan-manual-addr"
            />
            <Input
              aria-label={tr("lan.pairCode")}
              placeholder={tr("lan.pairCodePlaceholder")}
              inputMode="numeric"
              maxLength={4}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 4))}
              className="lan-manual-code"
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !address.trim()}
            className="lan-action-btn w-full"
          >
            {busy && <Loader className="w-4 h-4" />}
            <span>{tr("lan.connect")}</span>
          </Button>
        </form>

        <p className="lan-fallback-hint">{tr("lan.apIsolationHint")}</p>
      </div>
    </div>
  );

  if (isMobile) {
    return (
      <Sheet open={open} onClose={onClose} label={tr("lan.cannotFindDevice")} avoidNativeKeyboard>
        {content}
      </Sheet>
    );
  }
  return (
    <Modal open={open} onClose={onClose} label={tr("lan.cannotFindDevice")} width={440}>
      {content}
    </Modal>
  );
}
