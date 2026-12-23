import { createKeyedPendingStore } from "../../lib/pendingRequestChannel";

/**
 * One-shot "start a live DAEX Voice call once this chat or Scout mounts" queue.
 *
 * Set by `type=call` deeplinks (`daex://call/bot/<id>`, `daex://call/session/<id>`,
 * `https://ade-app.dev/open?type=call&...`), consumed once by `AgentChatComposer`
 * within a short TTL so a stale link never starts a surprise call later.
 */
const PENDING_VOICE_CALL_TTL_MS = 20_000;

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

export function requestPendingVoiceCall(target: PendingVoiceCallTarget): void {
  const key = keyForTarget(target);
  if (key.endsWith(":")) return;
  pendingCalls.set(key, { requestedAt: Date.now() });
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function hasPendingVoiceCall(target: PendingVoiceCallTarget): boolean {
  const key = keyForTarget(target);
  const entry = pendingCalls.peek(key);
  if (!entry) return false;
  if (Date.now() - entry.requestedAt > PENDING_VOICE_CALL_TTL_MS) {
    pendingCalls.take(key);
    return false;
  }
  return true;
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
