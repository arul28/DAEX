import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { OpenProjectBinding } from "../../shared/types";
import type { AdeCardToolHold } from "../../shared/adeCard";
import { holdAppliesToChat, type ToolHold, type ToolHoldChangedEvent, type ToolHoldKind } from "../../shared/types/toolHolds";

/**
 * The renderer's copy of which chat tools a person holds (`shared/types/toolHolds.ts`).
 *
 * The brain that runs the chat owns the truth. Three feeds keep this copy:
 * a read when a surface that shows the chat's tools opens (`listHolds`), the
 * brain's `tool_hold_changed` event (desktop), and the chat's own hand-off
 * card (every surface, the web client included, which hears no runtime
 * stream). Nothing here polls.
 */

type Snapshot = ReadonlyMap<string, ReadonlyMap<ToolHoldKind, ToolHold>>;

let holdsByChat: Snapshot = new Map();
const listeners = new Set<() => void>();
/** Hold ids already ended, so a late card or a stale read cannot bring one back. */
const endedHoldIds = new Set<string>();
/** Bumped on every change to a chat's holds, so a read that started earlier can tell it is older. */
const chatVersions = new Map<string, number>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function setChat(chatSessionId: string, next: Map<ToolHoldKind, ToolHold>): void {
  chatVersions.set(chatSessionId, (chatVersions.get(chatSessionId) ?? 0) + 1);
  const copy = new Map(holdsByChat);
  if (next.size) copy.set(chatSessionId, next);
  else copy.delete(chatSessionId);
  holdsByChat = copy;
  emit();
}

function rememberEnded(holdId: string): void {
  endedHoldIds.add(holdId);
  if (endedHoldIds.size > 256) {
    const oldest = endedHoldIds.values().next().value;
    if (oldest) endedHoldIds.delete(oldest);
  }
}

export function noteToolHold(hold: ToolHold): void {
  if (endedHoldIds.has(hold.holdId)) return;
  const current = holdsByChat.get(hold.chatSessionId);
  const existing = current?.get(hold.kind);
  if (existing && existing.holdId === hold.holdId && existing.phase === hold.phase && existing.expiresAt === hold.expiresAt) return;
  const next = new Map(current ?? []);
  next.set(hold.kind, hold);
  setChat(hold.chatSessionId, next);
}

/**
 * A hold is over. `remember` false: only a read missed it, so a later answer
 * that has it again may bring it back; an event or a card's end is final.
 */
export function noteToolHoldEnded(
  chatSessionId: string,
  kind: ToolHoldKind,
  holdId: string | null,
  options: { remember?: boolean } = {},
): void {
  if (holdId && options.remember !== false) rememberEnded(holdId);
  const current = holdsByChat.get(chatSessionId);
  const existing = current?.get(kind);
  if (!existing || (holdId && existing.holdId !== holdId)) return;
  const next = new Map(current);
  next.delete(kind);
  setChat(chatSessionId, next);
}

function applyToolHoldEvent(event: ToolHoldChangedEvent): void {
  if (event.hold) noteToolHold(event.hold);
  else noteToolHoldEnded(event.chatSessionId, event.kind, event.ended?.hold.holdId ?? null);
}

/**
 * A whole read of one chat's holds replaces what this copy had for it, unless
 * an event or an answer changed the chat while the read was out (`readVersion`):
 * then the read only adds what it has, and what came later stands.
 */
function replaceChatToolHolds(chatSessionId: string, holds: readonly ToolHold[], readVersion: number): void {
  if ((chatVersions.get(chatSessionId) ?? 0) !== readVersion) {
    for (const hold of holds) {
      if (hold.chatSessionId === chatSessionId && !holdsByChat.get(chatSessionId)?.has(hold.kind)) noteToolHold(hold);
    }
    return;
  }
  const next = new Map<ToolHoldKind, ToolHold>();
  for (const hold of holds) {
    if (hold.chatSessionId !== chatSessionId || endedHoldIds.has(hold.holdId)) continue;
    next.set(hold.kind, hold);
  }
  setChat(chatSessionId, next);
}

/** What a chat's hand-off card says about its hold. */
export function noteToolHoldCard(chatSessionId: string, card: AdeCardToolHold): void {
  if (card.phase === "ended") {
    if (card.tabId != null) endBrowserSignIn(chatSessionId, card.holdId);
    noteToolHoldEnded(chatSessionId, card.kind, card.holdId);
    return;
  }
  // A browser sign-in hand-off lives on the desktop's tab, not in the brain's table.
  if (card.tabId != null) return noteBrowserSignIn(chatSessionId, card);
  noteToolHold({
    holdId: card.holdId,
    kind: card.kind,
    chatSessionId,
    laneId: card.laneId,
    origin: card.origin,
    phase: card.phase,
    reason: card.reason,
    startedAt: card.startedAt,
    takenAt: card.takenAt,
    expiresAt: card.expiresAt,
  });
}

/** Chats whose browser tab the agent handed over for a sign-in, from that hand-off's card. */
let signInsByChat: ReadonlyMap<string, { holdId: string; expiresAt: string }> = new Map();

function noteBrowserSignIn(chatSessionId: string, card: AdeCardToolHold): void {
  // A card can stay live when the desktop quit before it could end it.
  if (endedHoldIds.has(card.holdId) || Date.parse(card.expiresAt) <= Date.now()) return;
  if (signInsByChat.get(chatSessionId)?.holdId === card.holdId) return;
  signInsByChat = new Map(signInsByChat).set(chatSessionId, { holdId: card.holdId, expiresAt: card.expiresAt });
  emit();
}

function endBrowserSignIn(chatSessionId: string, holdId: string): void {
  if (signInsByChat.get(chatSessionId)?.holdId !== holdId) return;
  const next = new Map(signInsByChat);
  next.delete(chatSessionId);
  signInsByChat = next;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const EMPTY: ReadonlyMap<ToolHoldKind, ToolHold> = new Map();
const EMPTY_SNAPSHOT: Snapshot = new Map();

/**
 * The holds on one chat's tools, by tool. With its lane, a lane-mate's hold on
 * a screen or device of the lane counts too: the brain stops this chat's agent
 * on it as well (`holdsBlocking`). The browser is each chat's own.
 */
export function useChatToolHolds(chatSessionId: string | null, laneId: string | null = null): ReadonlyMap<ToolHoldKind, ToolHold> {
  const snapshot = useSyncExternalStore(subscribe, () => holdsByChat, () => EMPTY_SNAPSHOT);
  return useMemo(() => {
    if (!chatSessionId) return EMPTY;
    const own = snapshot.get(chatSessionId) ?? EMPTY;
    if (!laneId) return own;
    let merged: Map<ToolHoldKind, ToolHold> | null = null;
    for (const [chatId, holds] of snapshot) {
      if (chatId === chatSessionId) continue;
      for (const [kind, hold] of holds) {
        if (own.has(kind) || merged?.has(kind) || !holdAppliesToChat(hold, chatSessionId, laneId)) continue;
        merged ??= new Map(own);
        merged.set(kind, hold);
      }
    }
    return merged ?? own;
  }, [chatSessionId, laneId, snapshot]);
}

/**
 * The holds this window took (`takeOverChatTool`), with the brain each is on.
 * Only the window that took a tool drives its picture at once: another device
 * showing the same tool must not take the pointer from it.
 */
let takenHere: ReadonlyMap<string, OpenProjectBinding | null> = new Map();

export function noteToolHoldTakenHere(holdId: string, pin: OpenProjectBinding | null): void {
  const kept = [...takenHere].filter(([id]) => !endedHoldIds.has(id));
  takenHere = new Map([...kept, [holdId, pin]]);
  emit();
}

/** The person's hold on this tool of the chat, when this window took it. */
export function useToolHoldTakenHere(
  chatSessionId: string | null,
  laneId: string | null,
  kind: ToolHoldKind,
): { hold: ToolHold; pin: OpenProjectBinding | null } | null {
  const hold = useChatToolHolds(chatSessionId, laneId).get(kind);
  const taken = useSyncExternalStore(subscribe, () => takenHere, () => takenHere);
  return useMemo(
    () => (hold?.phase === "held" && taken.has(hold.holdId) ? { hold, pin: taken.get(hold.holdId) ?? null } : null),
    [hold, taken],
  );
}

/** The brain each chat's holds were last read from. Absent until something that shows its tools opened. */
let brainPinByChat: ReadonlyMap<string, OpenProjectBinding | null> = new Map();

/** The agent's open request for a person on this tool of the chat, with the brain it is on. */
export function useToolHoldWaiting(
  chatSessionId: string | null,
  laneId: string | null,
  kind: ToolHoldKind,
): { hold: ToolHold; pin: OpenProjectBinding | null } | null {
  const hold = useChatToolHolds(chatSessionId, laneId).get(kind);
  const pins = useSyncExternalStore(subscribe, () => brainPinByChat, () => brainPinByChat);
  return useMemo(
    () => (chatSessionId && hold?.phase === "waiting" && pins.has(chatSessionId)
      ? { hold, pin: pins.get(chatSessionId) ?? null }
      : null),
    [chatSessionId, hold, pins],
  );
}

/** Whether the chat's agent waits for a sign-in in the browser tab it handed over. */
export function useBrowserSignInWaiting(chatSessionId: string | null): boolean {
  const waiting = useSyncExternalStore(subscribe, () => signInsByChat, () => signInsByChat);
  const entry = chatSessionId ? waiting.get(chatSessionId) : undefined;
  return entry != null && Date.parse(entry.expiresAt) > Date.now();
}

/**
 * Keep one chat's holds current while a surface that shows its tools is open:
 * one read, then the brain's events (`pin` null: this window's own brain). `enabled` false reads nothing, so a
 * resting cloud computer is never asked (its card still carries any hold).
 */
export function useToolHoldFeed(
  chatSessionId: string | null,
  pin: OpenProjectBinding | null,
  enabled = true,
  /** The chat's lane: a lane-mate's hold on the lane's screen or devices is read too. */
  laneId: string | null = null,
): void {
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  useEffect(() => {
    // No pin: the chat runs on this window's own brain.
    if (!enabled || !chatSessionId) return undefined;
    const pin = pinRef.current;
    if (!brainPinByChat.has(chatSessionId) || brainPinByChat.get(chatSessionId)?.key !== pin?.key) {
      brainPinByChat = new Map(brainPinByChat).set(chatSessionId, pin);
      emit();
    }
    const api = window.ade?.workTools;
    if (!api?.listHolds) return undefined;
    let cancelled = false;
    const readVersion = chatVersions.get(chatSessionId) ?? 0;
    void api.listHolds({ chatSessionId, ...(laneId ? { laneId } : {}) }, pin)
      .then((result) => {
        if (cancelled) return;
        const holds = result?.holds ?? [];
        replaceChatToolHolds(chatSessionId, holds, readVersion);
        for (const hold of holds) if (hold.chatSessionId !== chatSessionId) noteToolHold(hold);
      })
      .catch(() => {});
    const stop = api.onHoldChanged?.((event) => {
      if (event.chatSessionId === chatSessionId || event.laneId) applyToolHoldEvent(event);
    }, pin);
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [chatSessionId, enabled, laneId, pinKey]);
}

