import { createKeyedPendingStore } from "../../lib/pendingRequestChannel";
import { showToast } from "../app/toast/toastStore";

/**
 * One-shot "start a live DAEX Voice call once this chat or Scout mounts" queue.
 *
 * Set by `type=call` deeplinks (`daex://call/bot/<id>`, `daex://call/session/<id>`,
 * `https://ade-app.dev/open?type=call&...`), consumed once by `AgentChatComposer`
 * within a short TTL so a stale link never starts a surprise call later. A
 * request nothing took by then says so: no composer that takes calls ever came
 * on screen (a terminal session, a grid, a chat that is gone).
 */
export const PENDING_VOICE_CALL_TTL_MS = 20_000;

export type PendingVoiceCallTarget =
  | { kind: "session"; sessionId: string }
  | { kind: "bot"; botId: string };

type PendingVoiceCallEntry = {
  requestedAt: number;
};

const pendingCalls = createKeyedPendingStore<PendingVoiceCallEntry>();
const listenersByKey = new Map<string, Set<() => void>>();

function keyForTarget(target: PendingVoiceCallTarget): string {
  return target.kind === "bot" ? `bot:${target.botId.trim()}` : `session:${target.sessionId.trim()}`;
}

/**
 * `requestedAt` is when the link was opened. A caller that passes a request on
 * later (a list that was still loading) keeps the first time, so the wait never
 * turns into a call that starts by surprise.
 */
export function requestPendingVoiceCall(target: PendingVoiceCallTarget, requestedAt = Date.now()): void {
  const key = keyForTarget(target);
  if (key.endsWith(":")) return;
  if (Date.now() - requestedAt > PENDING_VOICE_CALL_TTL_MS) return;
  const entry: PendingVoiceCallEntry = { requestedAt };
  pendingCalls.set(key, entry);
  setTimeout(() => {
    if (pendingCalls.peek(key) !== entry) return;
    pendingCalls.take(key);
    showToast({
      id: "voice-call-not-started",
      title: "The call did not start",
      message: "That chat is not open here, or it can't take voice calls.",
      tone: "warning",
    });
  }, requestedAt + PENDING_VOICE_CALL_TTL_MS - Date.now());
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function takePendingVoiceCall(target: PendingVoiceCallTarget): boolean {
  const key = keyForTarget(target);
  const entry = pendingCalls.take(key);
  if (!entry) return false;
  return Date.now() - entry.requestedAt <= PENDING_VOICE_CALL_TTL_MS;
}

export function subscribePendingVoiceCall(
  target: PendingVoiceCallTarget,
  listener: () => void,
): () => void {
  const key = keyForTarget(target);
  if (key.endsWith(":")) return () => {};
  let listeners = listenersByKey.get(key);
  if (!listeners) {
    listeners = new Set();
    listenersByKey.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByKey.delete(key);
  };
}
