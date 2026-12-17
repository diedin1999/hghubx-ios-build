import { useSyncExternalStore } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api } from "../api/api";
import { tr } from "../i18n";
import {
  LAN_EVENTS,
  type LanActiveSession,
  type LanCookiePushReport,
  type LanSessionClosedEvent,
  type LanSessionConnectedEvent,
} from "./types";

let currentSession: LanActiveSession | null = null;
const listeners = new Set<() => void>();
let eventUnlisteners: UnlistenFn[] | null = null;
let eventGen = 0;

function notify(): void {
  listeners.forEach((fn) => fn());
}

function attachGlobalListeners(): void {
  if (eventUnlisteners !== null) return;
  const gen = ++eventGen;
  const active: UnlistenFn[] = [];
  eventUnlisteners = active;

  const register = <T,>(name: string, handler: (payload: T) => void) => {
    void listen<T>(name, (event) => {
      if (gen !== eventGen || event.payload === undefined) return;
      handler(event.payload);
    })
      .then((fn) => {
        if (gen !== eventGen) fn();
        else active.push(fn);
      })
      .catch(() => {});
  };

  register<LanSessionConnectedEvent>(LAN_EVENTS.sessionConnected, (ev) => {
    setActiveLanSessionSnapshot({
      sessionId: ev.sessionId,
      peer: ev.peer,
      pairId: ev.pairId ?? null,
      sas: ev.sas ?? null,
    });
  });

  register<LanSessionClosedEvent>(LAN_EVENTS.sessionClosed, (ev) => {
    if (currentSession && ev.sessionId && currentSession.sessionId !== ev.sessionId) {
      return;
    }
    setActiveLanSessionSnapshot(null);
  });
}

function detachGlobalListeners(): void {
  if (eventUnlisteners === null) return;
  eventGen++;
  const list = eventUnlisteners;
  eventUnlisteners = null;
  for (const fn of list) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function getActiveLanSession(): LanActiveSession | null {
  return currentSession;
}

export function setActiveLanSessionSnapshot(next: LanActiveSession | null): void {
  if (
    currentSession === next ||
    (currentSession &&
      next &&
      currentSession.sessionId === next.sessionId &&
      currentSession.pairId === next.pairId &&
      currentSession.peer.name === next.peer.name)
  ) {
    return;
  }
  currentSession = next;
  notify();
}

export function subscribeActiveLanSession(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    attachGlobalListeners();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      detachGlobalListeners();
    }
  };
}

export function useActiveLanSession(): LanActiveSession | null {
  return useSyncExternalStore(
    subscribeActiveLanSession,
    getActiveLanSession,
    () => null,
  );
}

export async function pushSourceCookiesToActiveSession(
  sourceId: string,
): Promise<LanCookiePushReport> {
  const session = currentSession;
  if (!session?.sessionId) {
    throw new Error(tr("error.lanNotConnected"));
  }
  return api.lanPushSourceCookies(session.sessionId, sourceId);
}
