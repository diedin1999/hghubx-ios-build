import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportRuntimeError, sanitizeDiagnosticText } from "../diagnostics/runtimeDiagnostics";
import { tr, useLocale } from "../i18n";
import { isTv } from "../../edition";

export type ErrorBoundaryProps = {
  name: string;
  edition?: "standard" | "tv";
  children: ReactNode;
  resetKeys?: readonly unknown[];
  onReset?: () => void;
  onBack?: () => void;
  onHome?: () => void;
  onError?: (error: Error, info: ErrorInfo) => void;
  inline?: boolean;
  modal?: boolean;
  fallbackAddon?: ReactNode;
};

type State = { hasError: boolean };

function extractComponentNames(componentStack?: string | null): string {
  if (!componentStack) return "";
  const names: string[] = [];
  for (const match of componentStack.matchAll(/^\s*at\s+([A-Za-z0-9_$.]+)/gm)) {
    names.push(match[1]);
    if (names.length >= 4) break;
  }
  return names.join(" < ");
}

function resetKeysChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (prev === next) return false;
  if (!prev || !next) return Boolean(prev || next);
  if (prev.length !== next.length) return true;
  return prev.some((value, index) => !Object.is(value, next[index]));
}

function ErrorFallbackView({
  name,
  tvMode,
  inline,
  modal,
  fallbackAddon,
  onRetry,
  onBack,
  onHome,
  onReload,
}: {
  name: string;
  tvMode: boolean;
  inline?: boolean;
  modal?: boolean;
  fallbackAddon?: ReactNode;
  onRetry: () => void;
  onBack?: () => void;
  onHome?: () => void;
  onReload: () => void;
}) {
  useLocale();
  const buttonCount = 2 + (onBack ? 1 : 0) + (onHome ? 1 : 0);

  if (tvMode) {
    return (
      <div
        role="alert"
        data-tv-modal={modal ? `error-${name}` : undefined}
        style={
          inline
            ? {
                width: "100%",
                height: "100%",
                minHeight: "12rem",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                padding: "1.5rem",
                textAlign: "center",
                background: "var(--tv-bg, #0b0d10)",
                color: "var(--tv-text, #f2f4f6)",
              }
            : {
                width: "100%",
                height: "100%",
                minHeight: "100%",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                padding: "8vh 8vw",
                textAlign: "center",
                background: "var(--tv-bg, #0b0d10)",
                color: "var(--tv-text, #f2f4f6)",
              }
        }
      >
        {inline ? <h2>{tr("shared.somethingWentWrong")}</h2> : <h1>{tr("shared.somethingWentWrong")}</h1>}
        <p style={{ color: "var(--tv-muted, #9aa3ad)", marginBottom: "1rem" }}>
          {tr("shared.thisViewFailedToLoadPlease")}
        </p>
        <div
          className="tv-options"
          data-tv-region={`error-${name}`}
          data-tv-columns={String(buttonCount)}
          style={{ justifyContent: "center" }}
        >
          <button type="button" data-tv-focus="error-retry" data-tv-initial onClick={onRetry}>
            {tr("common.retry")}
          </button>
          {onBack && (
            <button type="button" data-tv-focus="error-back" onClick={onBack}>
              {tr("common.back")}
            </button>
          )}
          {onHome && (
            <button type="button" data-tv-focus="error-home" onClick={onHome}>
              {tr("shared.backToHome")}
            </button>
          )}
          <button type="button" data-tv-focus="error-reload" onClick={onReload}>
            {tr("shared.reload")}
          </button>
        </div>
        {fallbackAddon}
      </div>
    );
  }

  return (
    <div
      role="alert"
      className={
        inline
          ? "w-full h-full min-h-[180px] flex flex-col items-center justify-center p-4 text-center bg-bg text-on"
          : "w-full h-full min-h-full flex flex-col items-center justify-center p-6 text-center bg-bg text-on"
      }
    >
      <div className="text-[16px] font-semibold text-on">{tr("shared.somethingWentWrong")}</div>
      <p className="text-[13px] text-mut mt-1.5 max-w-[320px] leading-relaxed">
        {tr("shared.thisViewFailedToLoadPlease")}
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
        <button
          type="button"
          className="ios-button ios-button-primary px-5 h-10 text-[14px] font-semibold"
          onClick={onRetry}
        >
          {tr("common.retry")}
        </button>
        {onBack && (
          <button
            type="button"
            className="ios-button ios-button-secondary px-5 h-10 text-[14px] font-medium"
            onClick={onBack}
          >
            {tr("common.back")}
          </button>
        )}
        {onHome && (
          <button
            type="button"
            className="ios-button ios-button-secondary px-5 h-10 text-[14px] font-medium"
            onClick={onHome}
          >
            {tr("shared.backToHome")}
          </button>
        )}
        <button
          type="button"
          className="ios-button ios-button-secondary px-5 h-10 text-[14px] font-medium"
          onClick={onReload}
        >
          {tr("shared.reload")}
        </button>
      </div>
      {fallbackAddon}
    </div>
  );
}

export default class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const safeMsg = sanitizeDiagnosticText(error);
    const components = extractComponentNames(info.componentStack);
    reportRuntimeError("error-boundary", `${this.props.name}: ${safeMsg}`, {
      boundary: this.props.name,
      components,
    });
    this.props.onError?.(error, info);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState({ hasError: false });
    }
  }

  private handleRetry = () => {
    this.setState({ hasError: false });
    this.props.onReset?.();
  };

  private handleBack = () => {
    this.setState({ hasError: false });
    this.props.onBack?.();
  };

  private handleHome = () => {
    this.setState({ hasError: false });
    this.props.onHome?.();
  };

  private handleReload = () => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    const tvMode = (this.props.edition ?? (isTv ? "tv" : "standard")) === "tv";
    return (
      <ErrorFallbackView
        name={this.props.name}
        tvMode={tvMode}
        inline={this.props.inline}
        modal={this.props.modal}
        fallbackAddon={this.props.fallbackAddon}
        onRetry={this.handleRetry}
        onBack={this.props.onBack ? this.handleBack : undefined}
        onHome={this.props.onHome ? this.handleHome : undefined}
        onReload={this.handleReload}
      />
    );
  }
}
