import { createContext, useContext, useLayoutEffect, useRef } from "react";
import { classifyApiError, formatUserError, type ApiCallError } from "../shared/api/errorFormat";
import { N_, type MessageKey } from "../shared/i18n";
import { LAN_EVENTS, type SourceCookiesUpdatedEvent } from "../shared/lan/types";

export const TV_COOKIES_UPDATED_DOM_EVENT = LAN_EVENTS.sourceCookiesUpdated;
export const TvSiteAccessContext = createContext({ covered: false, syncing: false });

export type TvDisplayError = {
  message: string;
  needsSiteAccess: boolean;
};

const FALLBACK_SITE_ACCESS_RE =
  /\b(?:SRC_COOKIE_REQUIRED|SRC_SITE_VERIFY|SRC_SITE_ACCESS)\b|error\.sourceBrowserFetchInteractiveUnsupportedTv|error\.sourceSiteVerifyIncomplete/i;

export function isTvSiteAccessError(cause: unknown): boolean {
  if (!cause) return false;
  if (typeof cause === "object" && (cause as ApiCallError & { needsSiteAccess?: boolean }).needsSiteAccess) {
    return true;
  }
  const raw = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  if (raw && FALLBACK_SITE_ACCESS_RE.test(raw)) {
    return true;
  }
  const classified = classifyApiError(cause) as ReturnType<typeof classifyApiError> & {
    needsSiteAccess?: boolean;
  };
  return Boolean(classified.needsSiteAccess);
}

export function formatTvDisplayError(
  cause: unknown,
  fallbackKey: MessageKey = N_("common.failedToLoadPleaseRetry"),
): TvDisplayError {
  return {
    message: formatUserError(cause, fallbackKey),
    needsSiteAccess: isTvSiteAccessError(cause),
  };
}

export function isTvLanCookieUpdateForSource(
  update: SourceCookiesUpdatedEvent | undefined,
  sourceId: string | null | undefined,
): boolean {
  return Boolean(sourceId && update?.fromLan && update.cookieCount > 0 && update.sourceId?.trim() === sourceId);
}

/**
 * Only the current visible operation blocked on site access may consume a LAN update.
 * TvProvider dispatches a cancelable event so it can report whether a retry actually started.
 */
export function useTvAutoRetryOnCookies({
  enabled,
  activeSourceId,
  isCurrent,
  onRetry,
}: {
  enabled: boolean;
  activeSourceId?: string | null;
  isCurrent?: () => boolean;
  onRetry: () => void;
}): void {
  const { covered } = useContext(TvSiteAccessContext);
  const ref = useRef({ enabled: false, activeSourceId, isCurrent, onRetry });
  useLayoutEffect(() => { ref.current = { enabled: enabled && !covered, activeSourceId, isCurrent, onRetry }; });

  useLayoutEffect(() => {
    const onCookiesUpdated = (event: Event) => {
      const cur = ref.current;
      if (!cur.enabled || document.hidden || !event.cancelable || event.defaultPrevented) return;
      const detail = (event as CustomEvent<SourceCookiesUpdatedEvent>).detail;
      if (!isTvLanCookieUpdateForSource(detail, cur.activeSourceId) || cur.isCurrent?.() === false) return;
      event.preventDefault();
      cur.enabled = false;
      cur.onRetry();
    };
    window.addEventListener(TV_COOKIES_UPDATED_DOM_EVENT, onCookiesUpdated);
    return () => window.removeEventListener(TV_COOKIES_UPDATED_DOM_EVENT, onCookiesUpdated);
  }, []);
}
