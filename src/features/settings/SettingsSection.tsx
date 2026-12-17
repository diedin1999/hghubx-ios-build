import { useRef, type ReactNode } from "react";
import { IChevR } from "../../shared/ui/icons";
import { Button, Surface } from "../../shared/ui/ios/controls";
import { tr, type MessageKey } from "../../shared/i18n";

/** Lazily mount panel body on first reveal and keep it mounted so collapsing preserves drafts and async state. */
export default function SettingsSection({
  group,
  title,
  icon,
  summary,
  open,
  pane = false,
  active = false,
  eagerMount = false,
  onToggle,
  children,
}: {
  group: string;
  title: MessageKey;
  icon?: ReactNode;
  summary?: ReactNode;
  open: boolean;
  pane?: boolean;
  active?: boolean;
  eagerMount?: boolean;
  onToggle: () => void;
  children: ReactNode | (() => ReactNode);
}) {
  const panelId = `settings-panel-${group}`;
  const mountedRef = useRef(eagerMount);
  const revealed = eagerMount || (pane ? active : open);
  if (revealed) mountedRef.current = true;
  const shouldMount = mountedRef.current;

  if (pane) {
    const headingId = `settings-pane-title-${group}`;
    return (
      <section
        id={`settings-${group}`}
        data-settings-group={group}
        aria-label={tr("settings.settings", tr(title))}
        hidden={!active}
        className="ios-settings-section"
      >
        <Surface className="ios-setting-group ios-settings-frame" data-open={active}>
          <header className="ios-settings-pane-header">
            {icon && <span className="ios-setting-icon" aria-hidden="true">{icon}</span>}
            <div className="min-w-0 flex-1">
              <h2 id={headingId} className="ios-settings-pane-title">{tr(title)}</h2>
              {summary && <p className="ios-settings-pane-summary">{summary}</p>}
            </div>
          </header>
          <div id={panelId} className="ios-settings-panel">
            {shouldMount && (
              <div className="ios-settings-fields">
                {typeof children === "function" ? children() : children}
              </div>
            )}
          </div>
        </Surface>
      </section>
    );
  }

  const triggerId = `settings-title-${group}`;
  const titleId = `settings-heading-${group}`;
  const summaryId = `settings-summary-${group}`;
  return (
    <section
      id={`settings-${group}`}
      data-settings-group={group}
      aria-label={tr("settings.settings", tr(title))}
      className="ios-settings-section"
    >
      <Surface className="ios-setting-group ios-settings-frame" data-open={open}>
        <h2>
          <Button
            id={triggerId}
            aria-labelledby={titleId}
            aria-describedby={summary && !open ? summaryId : undefined}
            aria-expanded={open}
            aria-controls={panelId}
            onClick={onToggle}
            className="ios-settings-trigger"
          >
            {icon && <span className="ios-setting-icon" aria-hidden="true">{icon}</span>}
            <span className="ios-settings-heading">
              <span id={titleId} className="ios-settings-title">{tr(title)}</span>
              {summary && !open && <span id={summaryId} className="ios-settings-summary">{summary}</span>}
            </span>
            <IChevR size={18} aria-hidden="true" className="ios-settings-chevron" />
          </Button>
        </h2>
        <div id={panelId} hidden={!open} className="ios-settings-panel">
          {shouldMount && (
            <div className="ios-settings-fields">
              {typeof children === "function" ? children() : children}
            </div>
          )}
        </div>
      </Surface>
    </section>
  );
}
