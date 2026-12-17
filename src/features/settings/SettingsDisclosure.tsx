import type { ReactNode } from "react";
import { IChevR } from "../../shared/ui/icons";

export default function SettingsDisclosure({ title, icon, children }: {
  title: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  return <details className="ios-settings-disclosure">
    <summary className="ios-settings-row">
      <span className="ios-setting-icon" aria-hidden="true">{icon}</span>
      <span className="flex-1 min-w-0 text-[14px] text-on">{title}</span>
      <IChevR size={15} aria-hidden="true" className="ios-settings-chevron text-mut" />
    </summary>
    <p className="ios-settings-disclosure-body">{children}</p>
  </details>;
}
