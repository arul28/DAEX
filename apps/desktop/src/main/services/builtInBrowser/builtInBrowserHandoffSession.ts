import type { AdeCardPayload } from "../../../shared/adeCard";
import { browserSignInAsk, type BuiltInBrowserHandoffEndedBy } from "../../../shared/types/builtInBrowser";
import type { BuiltInBrowserHandoffLifecycleEvent } from "./builtInBrowserService";
import type { Logger } from "../logging/logger";
import { BRAND } from "../../../shared/brand";

/**
 * The chat-side half of a login handoff.
 *
 * `builtInBrowserService` owns the tab: who holds the lease, when it comes back,
 * the trace. It owns none of this — raising the requesting chat's hand so the
 * Work row shows the same "needs you" state `ade chat ask` produces, clearing it
 * on hand-back, and leaving a line in the transcript explaining the gap.
 *
 * Why this is wired in Electron rather than left to the `ade browser handoff`
 * command that started it: the hand must come down on EVERY ending, including
 * the ones no CLI process is waiting on — `--no-wait`, a timed-out handoff, a
 * closed tab, or an agent whose process died mid-sign-in. The CLI still issues
 * its own `session.requestSessionAttention` on the way in, because that is the
 * call the phone push is attached to; both writes name the same row and the same
 * message, so raising twice is a no-op.
 */

type HandoffSessionServices = {
  sessionService: {
    requestAttention: (sessionId: string, message: string | null) => boolean;
    clearAttentionRequest: (sessionId: string) => boolean;
  } | null;
  agentChatService: {
    emitAdeCard: (args: { sessionId: string; card: AdeCardPayload }) => Promise<void>;
    noteHandBack: (args: { sessionId: string; note: string; onlyIfIdle?: boolean }) => void;
  } | null;
};

/** Stable per handoff, so a repeat emit merges instead of stacking rows. */
export function handoffCardId(tabId: string, startedAt: string): string {
  return `browser-login-handoff:${tabId}:${startedAt}`;
}

/**
 * The card while the tab waits for the person: the same shape as a
 * `tool_handoff` card (`toolHold`), so every surface draws one hand-off card
 * with Open and Done — hand back.
 */
export function buildHandoffStartedCard(input: {
  tabId: string;
  startedAt: string;
  expiresAt: string;
  reason: string;
  laneId: string | null;
}): AdeCardPayload {
  const title = browserSignInAsk(input.reason);
  return {
    cardId: handoffCardId(input.tabId, input.startedAt),
    variant: "browser_login_handoff",
    state: "live",
    title,
    subtitle: "The browser tab is yours. The agent waits until you hand it back.",
    fallbackText: `${title}. Open the browser in ${BRAND.NAME} to sign in, then press Hand back.`,
    toolHold: {
      holdId: handoffCardId(input.tabId, input.startedAt),
      kind: "browser",
      origin: "agent",
      phase: "held",
      reason: input.reason,
      laneId: input.laneId,
      startedAt: input.startedAt,
      takenAt: input.startedAt,
      expiresAt: input.expiresAt,
      endedBy: null,
      note: null,
      tabId: input.tabId,
    },
  };
}

export function buildHandoffHandBackCard(input: {
  tabId: string;
  startedAt: string;
  reason: string;
  endedBy: string;
  durationMs: number;
  expiresAt?: string | null;
  laneId?: string | null;
}): AdeCardPayload {
  const fallbackText = input.endedBy === "timeout"
    ? `Login handoff timed out — nobody signed in for "${input.reason}".`
    : input.endedBy === "tab-closed"
      ? `Login handoff ended: the tab closed before "${input.reason}" was done.`
      : "Handed back to the agent";
  return {
    cardId: handoffCardId(input.tabId, input.startedAt),
    variant: "browser_login_handoff",
    state: "terminal",
    title: fallbackText,
    subtitle: input.reason,
    durationMs: input.durationMs,
    fallbackText,
    toolHold: {
      holdId: handoffCardId(input.tabId, input.startedAt),
      kind: "browser",
      origin: "agent",
      phase: "ended",
      reason: input.reason,
      laneId: input.laneId ?? null,
      startedAt: input.startedAt,
      takenAt: input.startedAt,
      expiresAt: input.expiresAt ?? input.startedAt,
      endedBy: input.endedBy === "timeout" ? "timeout" : input.endedBy === "tab-closed" ? "released" : "hand-back",
      note: null,
      tabId: input.tabId,
    },
  };
}

/**
 * Build the listener the browser service calls on every handoff transition.
 *
 * `resolveServices` is asked per event rather than captured once: a handoff can
 * outlive the project context it started in (the user switches project tabs
 * mid-sign-in), and holding a stale `sessionService` would silently write the
 * hand-raise into a closed database.
 *
 * `sendToBrain` takes the event when no context here holds the chat. In the
 * normal desktop app every chat runs in the background service, so that is the
 * usual way; the brain runs this same listener on the chat (`chats.browserHandoff`).
 *
 * `openHandoffs` keeps the hand-offs whose end no chat has heard yet, so one
 * the app quit in the middle of is ended at the next start
 * (`endBrowserHandoffsOfLastRun`), not left in the chat as if it still waited.
 */
export function createBuiltInBrowserHandoffSessionListener(args: {
  resolveServices: (chatSessionId: string) => HandoffSessionServices;
  getLogger: () => Logger | null;
  sendToBrain?: (event: BuiltInBrowserHandoffLifecycleEvent) => Promise<{ delivered?: boolean } | null | undefined>;
  openHandoffs?: OpenBrowserHandoffStore;
}): (event: BuiltInBrowserHandoffLifecycleEvent) => void {
  // One at a time for each chat: a tab's end never reaches it before its start.
  const sending = new Map<string, Promise<void>>();
  const forget = (event: BuiltInBrowserHandoffLifecycleEvent): void => {
    if (event.kind === "ended") args.openHandoffs?.write(withoutHandoff(args.openHandoffs.read(), event));
  };
  /** The brain can be connecting, or still opening the chat's project, for a while after a start. */
  const sendWithRetries = async (
    send: NonNullable<typeof args.sendToBrain>,
    event: BuiltInBrowserHandoffLifecycleEvent,
  ): Promise<void> => {
    let failure: unknown = new Error("The background service does not have this chat open.");
    for (const waitMs of BRAIN_SEND_WAITS_MS) {
      if (waitMs) await new Promise<void>((resolve) => { setTimeout(resolve, waitMs).unref?.(); });
      try {
        if ((await send(event))?.delivered) {
          forget(event);
          return;
        }
      } catch (error) {
        failure = error;
      }
    }
    // Asked again at the next start, but not for ever: the chat can be gone.
    if (!(Date.parse(event.handoff.startedAt) > Date.now() - FORGET_HANDOFF_AFTER_MS)) forget(event);
    throw failure;
  };
  return (event) => {
    const chatSessionId = event.handoff.requestedByChatSessionId?.trim() || null;
    if (!chatSessionId) return;
    const logger = (() => {
      try {
        return args.getLogger();
      } catch {
        return null;
      }
    })();
    const services = args.resolveServices(chatSessionId);
    const store = args.openHandoffs;
    if (store && event.kind === "started") {
      store.write([...withoutHandoff(store.read(), event), { tabId: event.tabId, handoff: event.handoff }]);
    }
    const sendToBrain = args.sendToBrain;
    if (sendToBrain && !services.sessionService && !services.agentChatService) {
      const sent = (sending.get(chatSessionId) ?? Promise.resolve())
        .then(() => sendWithRetries(sendToBrain, event))
        .catch((error: unknown) => {
          logger?.warn("built_in_browser.handoff_brain_send_failed", {
            sessionId: chatSessionId,
            kind: event.kind,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          if (sending.get(chatSessionId) === sent) sending.delete(chatSessionId);
        });
      sending.set(chatSessionId, sent);
      return;
    }
    forget(event);
    if (event.kind === "started") {
      try {
        services.sessionService?.requestAttention(
          chatSessionId,
          browserSignInAsk(event.handoff.reason),
        );
      } catch (error) {
        logger?.warn("built_in_browser.handoff_attention_failed", {
          sessionId: chatSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      void services.agentChatService
        ?.emitAdeCard({
          sessionId: chatSessionId,
          card: buildHandoffStartedCard({
            tabId: event.tabId,
            startedAt: event.handoff.startedAt,
            expiresAt: event.handoff.expiresAt,
            reason: event.handoff.reason,
            laneId: event.handoff.requestedByLaneId ?? null,
          }),
        })
        .catch((error: unknown) => {
          logger?.warn("built_in_browser.handoff_card_failed", {
            sessionId: chatSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return;
    }
    try {
      services.sessionService?.clearAttentionRequest(chatSessionId);
    } catch (error) {
      logger?.warn("built_in_browser.handoff_attention_clear_failed", {
        sessionId: chatSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    void services.agentChatService
      ?.emitAdeCard({
        sessionId: chatSessionId,
        card: buildHandoffHandBackCard({
          tabId: event.tabId,
          startedAt: event.handoff.startedAt,
          reason: event.handoff.reason,
          endedBy: event.endedBy,
          durationMs: event.durationMs,
          expiresAt: event.handoff.expiresAt,
          laneId: event.handoff.requestedByLaneId ?? null,
        }),
      })
      .catch((error: unknown) => {
        logger?.warn("built_in_browser.handoff_card_failed", {
          sessionId: chatSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    // The person signed in after the agent's turn ended: nothing waits on
    // `daex browser handoff` any more. A running turn has that command's answer.
    if (event.endedBy !== "human" && event.endedBy !== "auto-offer") return;
    try {
      services.agentChatService?.noteHandBack({
        sessionId: chatSessionId,
        note: `The person handed the browser tab back (tab ${event.tabId}). You asked them: "${event.handoff.reason}". Look at the page before you act.`,
        onlyIfIdle: true,
      });
    } catch (error) {
      logger?.warn("built_in_browser.handoff_note_failed", {
        sessionId: chatSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

/** A tab handed to the person whose chat has not heard of its end. */
export type OpenBrowserHandoff = Pick<BuiltInBrowserHandoffLifecycleEvent, "tabId" | "handoff">;
export type OpenBrowserHandoffStore = { read: () => OpenBrowserHandoff[]; write: (next: OpenBrowserHandoff[]) => void };

const FORGET_HANDOFF_AFTER_MS = 3 * 24 * 60 * 60_000;
const BRAIN_SEND_WAITS_MS = [0, 3_000, 15_000, 60_000];

function withoutHandoff(open: OpenBrowserHandoff[], event: OpenBrowserHandoff): OpenBrowserHandoff[] {
  return open.filter((entry) => entry.tabId !== event.tabId || entry.handoff.startedAt !== event.handoff.startedAt);
}

/** At start no tab is handed over: tell each chat that still waits on one from the last run. */
export function endBrowserHandoffsOfLastRun(
  left: OpenBrowserHandoff[],
  listener: (event: BuiltInBrowserHandoffLifecycleEvent) => void,
): void {
  for (const entry of left) {
    const event = readBuiltInBrowserHandoffEvent({ ...entry, kind: "ended", endedBy: "tab-closed" });
    if (event?.kind !== "ended") continue;
    listener({ ...event, durationMs: Math.max(0, Date.now() - Date.parse(event.handoff.startedAt)) || 0 });
  }
}

const HANDOFF_ENDED_BY: ReadonlySet<string> = new Set<BuiltInBrowserHandoffEndedBy>(["human", "auto-offer", "tab-closed", "timeout"]);

/** A hand-off event as the desktop sent it to the brain; null when it is not one, or no chat asked for it. */
export function readBuiltInBrowserHandoffEvent(value: unknown): BuiltInBrowserHandoffLifecycleEvent | null {
  const event = asObject(value);
  const handoff = asObject(event?.handoff);
  const text = (entry: unknown): string | null => (typeof entry === "string" && entry.trim() ? entry : null);
  const tabId = text(event?.tabId);
  const reason = text(handoff?.reason);
  const startedAt = text(handoff?.startedAt);
  const expiresAt = text(handoff?.expiresAt);
  const requestedByChatSessionId = text(handoff?.requestedByChatSessionId);
  if (!event || !handoff || !tabId || !reason || !startedAt || !expiresAt || !requestedByChatSessionId) return null;
  const previousOwner = asObject(handoff.previousOwner);
  const parsed = {
    tabId,
    handoff: {
      reason,
      startedAt,
      expiresAt,
      requestedByChatSessionId,
      requestedByLaneId: text(handoff.requestedByLaneId),
      startedAtOrigin: text(handoff.startedAtOrigin),
      previousOwner: { laneId: text(previousOwner?.laneId), chatSessionId: text(previousOwner?.chatSessionId) },
    },
  };
  if (event.kind === "started") return { kind: "started", ...parsed };
  if (event.kind !== "ended" || typeof event.endedBy !== "string" || !HANDOFF_ENDED_BY.has(event.endedBy)) return null;
  const durationMs = typeof event.durationMs === "number" && Number.isFinite(event.durationMs) ? Math.max(0, event.durationMs) : 0;
  return { kind: "ended", ...parsed, endedBy: event.endedBy as BuiltInBrowserHandoffEndedBy, durationMs };
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
