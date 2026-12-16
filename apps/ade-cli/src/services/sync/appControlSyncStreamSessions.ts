/**
 * How `appControlSyncStream` reads App Control sessions: from a status answer,
 * from the runtime event buffer, and as the client's copy of one session.
 */

import type { AppControlEventPayload, AppControlSession } from "../../../../desktop/src/shared/types/appControl";
import type { SyncAppControlSession } from "../../../../desktop/src/shared/types/sync";
import type { AppControlSyncSource, AppControlSyncStatusSource } from "./appControlSyncStreamTypes";

export function cleanId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function statusSessions(status: AppControlSyncStatusSource | null | undefined): AppControlSession[] {
  const sessions: AppControlSession[] = [];
  const seen = new Set<string>();
  const add = (session: AppControlSession | null | undefined) => {
    if (!session || seen.has(session.id)) return;
    seen.add(session.id);
    sessions.push(session);
  };
  for (const session of status?.sessions ?? []) add(session);
  add(status?.activeSession ?? null);
  return sessions;
}

/** The lane's session in a status answer, whichever service shape it came from. */
export function laneSession(status: AppControlSyncStatusSource | null | undefined, laneId: string): AppControlSession | null {
  return statusSessions(status).find((session) => session.laneId === laneId) ?? null;
}

/** Strips host-only fields (launch command, CDP endpoint, pid, terminal ids). */
export function toSyncAppControlSession(session: AppControlSession | null | undefined): SyncAppControlSession | null {
  if (!session) return null;
  return {
    id: session.id,
    appKind: session.appKind,
    label: session.label,
    laneId: session.laneId ?? null,
    chatSessionId: session.chatSessionId ?? null,
    provider: session.provider,
    driver: session.driver,
    status: session.status,
    cdpTargetId: session.cdpTargetId ?? null,
    startedAt: session.startedAt,
    connectedAt: session.connectedAt ?? null,
    lastError: session.lastError ?? null,
  };
}

/**
 * Reads App Control events from the runtime event buffer. The service's
 * `onEvent` callback has one slot, which the runtime uses to push
 * `{ type: "app_control_event", event }` into its buffer; subscribing to that
 * buffer is how a second consumer hears the same events without changing the
 * service.
 */
export function appControlEventsFromRuntimeBuffer(buffer: {
  subscribe(listener: (event: { category: string; payload: Record<string, unknown> }) => void): () => void;
}): AppControlSyncSource["subscribeEvents"] {
  return (listener) => buffer.subscribe((entry) => {
    if (entry.category !== "runtime") return;
    const payload = entry.payload;
    if (payload?.type !== "app_control_event") return;
    const event = payload.event as AppControlEventPayload | undefined;
    if (event && typeof event === "object" && typeof event.type === "string") listener(event);
  });
}
