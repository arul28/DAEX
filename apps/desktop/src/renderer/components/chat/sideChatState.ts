import { createContext, useSyncExternalStore } from "react";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { AgentChatSideChatReuse, AgentChatStartSideChatResult, OpenProjectBinding } from "../../../shared/types";
import { showToast } from "../app/toast/toastStore";
import { confirmDialog } from "../ui/dialog";
import { withChatPin } from "./chatMachinePin";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";
import { borrowedLead } from "../cloudLane/borrowedLead";
import { borrowedRunnersWarningForChats, readBorrowersOnce } from "../cloudLane/cloudRunnerDeleteNotice";

/**
 * Which side chat each main chat has, as this window last heard it.
 *
 * The session row (`TerminalSessionSummary.sideChatSessionId`) is the durable
 * answer, but it arrives with the next list refresh. A `/side` that just opened
 * a side chat, a `session_meta_updated` from the brain, or an End answered here
 * must show at once, so this holds the newer answer per main chat: a side
 * chat's id, an ended one, or a start still in flight. Once the row has had
 * time to catch up (`SIDE_CHAT_TRUST_MS`), a row that disagrees wins, so a
 * side chat another client ended or replaced shows as it is.
 */
type SideChatEntry =
  | { kind: "open"; sideSessionId: string; at: number }
  /** The side chat this window ended (null when it did not know which). */
  | { kind: "ended"; sideSessionId: string | null; at: number }
  /** `replacedEnded`: a fresh start in flight that already ended the side chat it replaces. */
  | { kind: "starting"; prompt: string; error?: string; replacedEnded?: true };

/**
 * How long this window's own answer outranks a session row that disagrees:
 * the time a row needs to catch up. After it, the row wins, so a side chat
 * another client ended or replaced shows as it is. iOS uses the same window.
 */
const SIDE_CHAT_TRUST_MS = 30_000;

const entries = new Map<string, SideChatEntry>();
// Only the newest start for a chat can publish its result or return a refused draft.
const pendingStarts = new Map<string, {
  holdsQuestion: boolean;
  target: string | null;
  // A pointer change rules out updates to the side chat, but the composer may still need its draft.
  sideChanged: boolean;
}>();

/**
 * What this window last heard of each main chat's side chat while it runs:
 * answering or not, and how far behind (`session_meta_updated`). Newer than
 * the row, which catches up at the next list refresh.
 */
type HeardSideChatStatus = { answering?: boolean; turnsBehind?: number };
/**
 * Heard values beat the row only for `SIDE_CHAT_TRUST_MS` after they were
 * heard: the row refreshes on every one of these events, so after that it is
 * as new, and it is right again after a link that dropped one.
 */
const liveStatus = new Map<string, HeardSideChatStatus & { at: number }>();

/**
 * A side chat that is behind its main chat, waiting for the person to pick
 * Continue or Start fresh (`reuse: "ask"` answered `needsChoice`). `prompt`
 * is the held question; empty when they only opened the side chat.
 */
export type SideChatChoice = {
  prompt: string;
  sideSessionId: string;
  turnsBehind: number;
  runtimePin: OpenProjectBinding | null;
  /** Why the last pick failed, shown on the card. */
  error?: string;
};
const choices = new Map<string, SideChatChoice>();

/**
 * A question that did not reach a side chat that did open (its send failed
 * after the fork): kept so the Side chat tool can send it again.
 */
export type SideChatUnsent = { prompt: string; error: string; runtimePin: OpenProjectBinding | null };
const unsentQuestions = new Map<string, SideChatUnsent>();

export function sideChatUnsentNow(mainSessionId: string): SideChatUnsent | undefined {
  return unsentQuestions.get(mainSessionId);
}

export function sideChatChoiceNow(mainSessionId: string): SideChatChoice | undefined {
  return choices.get(mainSessionId);
}

/** The question waiting to be sent again to the main chat's side chat, if any. */
export function useSideChatUnsent(mainSessionId: string | null | undefined): SideChatUnsent | null {
  return useEntry(unsentQuestions, mainSessionId) ?? null;
}

/** Drop the kept question. */
export function dismissSideChatUnsent(mainSessionId: string): void {
  if (unsentQuestions.delete(mainSessionId)) emit();
}
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Each hook reads its own entry as the store's snapshot and computes from it.
 * Entries are replaced, never mutated, so the snapshot changes exactly when
 * the answer can. (Reading a module map beside a discarded version number is
 * not enough: the React Compiler caches a call by its arguments, so a change
 * only this window knows of would never redraw.)
 */
function useEntry<T>(map: Map<string, T>, key: string | null | undefined): T | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (key ? map.get(key) : undefined),
    () => (key ? map.get(key) : undefined),
  );
}

/** The main chat's side chat as this window just learned it; null for "ended". */
export function noteSideChat(mainSessionId: string, sideSessionId: string | null): void {
  const previous = entries.get(mainSessionId);
  // A late answer about a replaced chat must not put its question on the new one.
  const pending = pendingStarts.get(mainSessionId);
  if (pending?.target && pending.target !== sideSessionId) pending.sideChanged = true;
  // Another side chat (or none): what was heard of the last one is moot.
  if (previous?.kind === "open" && previous.sideSessionId !== sideSessionId) liveStatus.delete(mainSessionId);
  if (previous?.kind !== "open" && sideSessionId) liveStatus.delete(mainSessionId);
  const choice = choices.get(mainSessionId);
  if (choice && choice.sideSessionId !== sideSessionId) choices.delete(mainSessionId);
  if (!sideSessionId) {
    // A fresh start ends the old side chat before it forks the new one: the
    // start in flight stays on screen, not "none" (which would close its tab).
    if (previous?.kind === "starting") {
      liveStatus.delete(mainSessionId);
      entries.set(mainSessionId, { ...previous, replacedEnded: true });
      emit();
      return;
    }
    noteSideChatEnded(mainSessionId, previous?.kind === "open" ? previous.sideSessionId : null);
    return;
  }
  entries.set(mainSessionId, { kind: "open", sideSessionId, at: Date.now() });
  emit();
}

/** This window ended `endedSessionId` (the id `endSideChat` answered). */
export function noteSideChatEnded(mainSessionId: string, endedSessionId: string | null): void {
  const pending = pendingStarts.get(mainSessionId);
  if (pending) pending.sideChanged = true;
  entries.set(mainSessionId, { kind: "ended", sideSessionId: endedSessionId, at: Date.now() });
  liveStatus.delete(mainSessionId);
  choices.delete(mainSessionId);
  unsentQuestions.delete(mainSessionId);
  emit();
}

/** The main chat's side chat started or stopped answering, or fell further behind. */
export function noteSideChatStatus(mainSessionId: string, patch: HeardSideChatStatus): void {
  const current = liveStatus.get(mainSessionId);
  const next = { ...current, ...patch, at: Date.now() };
  liveStatus.set(mainSessionId, next);
  if (next.answering !== current?.answering || next.turnsBehind !== current?.turnsBehind) emit();
}

export type SideChatStatus = { answering: boolean; turnsBehind: number };

/** What a main chat's row says of its side chat (`TerminalSessionSummary.sideChatAnswering` / `sideChatTurnsBehind`). */
export type SideChatRowStatus = { answering?: boolean | null; turnsBehind?: number | null };

/** Answering and lag of the main chat's side chat: this window's newer answer, else the row's. */
export function sideChatStatusNow(mainSessionId: string | null | undefined, row: SideChatRowStatus | null | undefined): SideChatStatus {
  return sideChatStatusFrom(mainSessionId ? liveStatus.get(mainSessionId) : undefined, row);
}

function sideChatStatusFrom(
  heardEntry: (HeardSideChatStatus & { at: number }) | undefined,
  row: SideChatRowStatus | null | undefined,
): SideChatStatus {
  const heard = heardEntry && Date.now() - heardEntry.at < SIDE_CHAT_TRUST_MS ? heardEntry : undefined;
  return {
    answering: heard?.answering ?? row?.answering === true,
    turnsBehind: Math.max(0, heard?.turnsBehind ?? row?.turnsBehind ?? 0),
  };
}

export function useSideChatStatus(mainSessionId: string | null | undefined, row: SideChatRowStatus | null | undefined): SideChatStatus {
  return sideChatStatusFrom(useEntry(liveStatus, mainSessionId), row);
}

/** The choice waiting on the main chat's side chat, if any. */
export function useSideChatChoice(mainSessionId: string | null | undefined): SideChatChoice | null {
  return useEntry(choices, mainSessionId) ?? null;
}

/** Drop the waiting choice (the person cancelled it). */
export function dismissSideChatChoice(mainSessionId: string): void {
  if (choices.delete(mainSessionId)) emit();
}

/**
 * Open the main chat's side chat with `prompt` (empty only opens it), on the
 * main chat's machine. `reuse: "ask"` holds the prompt as a choice when the
 * side chat is behind; the Side chat tool draws it. A start that makes a new
 * side chat shows as "starting" meanwhile, and its failure stays there.
 * Rejects with the error, for a caller that has a draft to put back.
 */
export async function requestSideChat(args: {
  mainSessionId: string;
  prompt: string;
  runtimePin: OpenProjectBinding | null;
  reuse: AgentChatSideChatReuse;
  /** The side chat this window shows now, if any. */
  shownSideSessionId: string | null;
  /** Only for a current request whose question the side chat did not keep. */
  onUnsent?: () => void;
}): Promise<AgentChatStartSideChatResult | undefined> {
  const { mainSessionId, prompt, runtimePin, reuse, shownSideSessionId } = args;
  const openOnly = reuse === "ask" && !prompt;
  const active = pendingStarts.get(mainSessionId);
  // Showing the panel needs no second call while a start already owns the answer.
  if (active && !active.sideChanged && openOnly) return;
  if (active?.holdsQuestion && !active.sideChanged) {
    // Only the running request can restore the question it took off the card or banner.
    if (reuse === "ask") args.onUnsent?.();
    throw new AdeExpectedError("Wait for the current side chat request to finish.", "user");
  }
  const startsNew = !shownSideSessionId || reuse === "fresh";
  const previousChoice = sideChatChoiceNow(mainSessionId);
  const previousUnsent = prompt ? sideChatUnsentNow(mainSessionId) : undefined;
  const token = {
    holdsQuestion: reuse !== "ask" || Boolean(prompt && (previousChoice || previousUnsent)),
    target: startsNew ? null : shownSideSessionId,
    sideChanged: false,
  };
  pendingStarts.set(mainSessionId, token);
  const hadChoice = !openOnly && choices.delete(mainSessionId);
  if (previousUnsent) unsentQuestions.delete(mainSessionId);
  if (startsNew) noteSideChatStarting(mainSessionId, prompt);
  else if (hadChoice || previousUnsent) emit();
  try {
    const result = await withChatPin(runtimePin, (chatPin) => window.ade.agentChat.startSideChat({
      sessionId: mainSessionId,
      text: prompt,
      reuse,
      ...(reuse === "fresh" && shownSideSessionId ? { expectedSideSessionId: shownSideSessionId } : {}),
    }, chatPin));
    if (pendingStarts.get(mainSessionId) !== token) return result;
    if (token.sideChanged) {
      // A choice means the host did not send the question. The old card is no longer valid.
      if (result.needsChoice && reuse === "ask" && prompt) args.onUnsent?.();
      return result;
    }
    noteSideChat(mainSessionId, result.session.id);
    noteSideChatStatus(mainSessionId, { turnsBehind: result.turnsBehind });
    if (result.needsChoice) {
      // An empty refresh keeps the live question and its machine, unless cancelled.
      const held = openOnly && sideChatChoiceNow(mainSessionId);
      if (openOnly && previousChoice && !held) return result;
      choices.set(mainSessionId, held
        ? { ...held, turnsBehind: result.turnsBehind }
        : { prompt, sideSessionId: result.session.id, turnsBehind: result.turnsBehind, runtimePin });
      emit();
    } else if (openOnly) dismissSideChatChoice(mainSessionId);
    return result;
  } catch (error) {
    if (pendingStarts.get(mainSessionId) !== token) throw error;
    if (token.sideChanged) {
      if (reuse === "ask" && prompt) args.onUnsent?.();
      throw error;
    }
    const message = plainErrorText(error, `${BRAND.NAME} couldn't open the side chat.`);
    // The side chat opened (its pointer arrived) but the question did not go:
    // keep showing it, and say so, rather than cover it with a failed start.
    const entry = entries.get(mainSessionId);
    const opened = startsNew && entry?.kind === "open";
    if (opened) {
      // The side chat opened but the question did not go: keep it to send again.
      if (prompt) {
        unsentQuestions.set(mainSessionId, { prompt, error: message, runtimePin });
        emit();
      } else {
        showToast({ tone: "error", title: "Couldn't open the side chat", message });
      }
    } else if (reuse === "fresh" && shownSideSessionId && entry?.kind === "starting" && !entry.replacedEnded) {
      // A fresh start that failed before it ended the old side chat (it could
      // not fork): the old one is still there, and so is the choice.
      entries.set(mainSessionId, { kind: "open", sideSessionId: shownSideSessionId, at: Date.now() });
      if (previousChoice) choices.set(mainSessionId, { ...previousChoice, error: message });
      emit();
    } else if (startsNew) noteSideChatStartFailed(mainSessionId, prompt, message);
    // A Continue that failed puts the choice back, with its question, so the
    // card can say why instead of the question vanishing.
    else if (hadChoice && previousChoice && !choices.has(mainSessionId)) {
      choices.set(mainSessionId, { ...previousChoice, error: message });
      emit();
    } else if (previousUnsent && !unsentQuestions.has(mainSessionId)) {
      // "Send again" failed too: keep the question, with the new reason.
      unsentQuestions.set(mainSessionId, { ...previousUnsent, error: message });
      emit();
    }
    if (!opened && reuse === "ask") args.onUnsent?.();
    throw error;
  } finally {
    if (pendingStarts.get(mainSessionId) === token) pendingStarts.delete(mainSessionId);
  }
}

/** A start in flight for `prompt`. */
function noteSideChatStarting(mainSessionId: string, prompt: string): void {
  entries.set(mainSessionId, { kind: "starting", prompt });
  emit();
}

/** The start for `prompt` failed; the panel shows `error` beside it. */
function noteSideChatStartFailed(mainSessionId: string, prompt: string, error: string): void {
  entries.set(mainSessionId, { kind: "starting", prompt, error });
  emit();
}

/**
 * True inside the Side chat tool's transcript, where an assistant reply's
 * `<send_to_main>` block is drawn as a "Sent to the main chat" note. Other
 * transcripts show a reply as written.
 */
export const SideChatTranscriptContext = createContext(false);

export type SideChatView =
  | { kind: "none" }
  | { kind: "open"; sideSessionId: string }
  | { kind: "starting"; prompt: string; error: string | null };

/** The main chat's side chat: this window's newer answer, else the row's. */
export function resolveSideChatView(
  mainSessionId: string | null | undefined,
  rowSideSessionId: string | null | undefined,
  now = Date.now(),
): SideChatView {
  if (!mainSessionId) return { kind: "none" };
  return sideChatViewFrom(entries.get(mainSessionId), rowSideSessionId, now);
}

function sideChatViewFrom(
  entry: SideChatEntry | undefined,
  rowSideSessionId: string | null | undefined,
  now: number,
): SideChatView {
  const row = rowSideSessionId?.trim() || null;
  const fromRow = (): SideChatView => (row ? { kind: "open", sideSessionId: row } : { kind: "none" });
  if (!entry) return fromRow();
  if (entry.kind === "starting") return { kind: "starting", prompt: entry.prompt, error: entry.error ?? null };
  const trusted = now - entry.at < SIDE_CHAT_TRUST_MS;
  if (entry.kind === "open") {
    return row === entry.sideSessionId || trusted ? { kind: "open", sideSessionId: entry.sideSessionId } : fromRow();
  }
  // Ended here: the row still naming that chat (or, unknown which, any chat
  // during the trust window) is the row not having caught up.
  if (!row || row === entry.sideSessionId || (entry.sideSessionId == null && trusted)) return { kind: "none" };
  return fromRow();
}

export function useSideChatView(
  mainSessionId: string | null | undefined,
  rowSideSessionId: string | null | undefined,
): SideChatView {
  const entry = useEntry(entries, mainSessionId);
  if (!mainSessionId) return { kind: "none" };
  return sideChatViewFrom(entry, rowSideSessionId, Date.now());
}

/**
 * End the main chat's side chat for good, after asking (it cannot be undone),
 * on the main chat's machine. Closing the Side chat tab only hides it.
 */
export async function endSideChatWithConfirm(args: {
  mainSessionId: string;
  runtimePin: OpenProjectBinding | null;
  /** The side chat on screen when End was pressed: the only one this may end. */
  shownSideSessionId: string;
}): Promise<boolean> {
  const { mainSessionId, runtimePin, shownSideSessionId } = args;
  if (!(await readBorrowersOnce(runtimePin))) return false;
  const runnerWarning = borrowedRunnersWarningForChats([shownSideSessionId], "sideChat");
  const end = await confirmDialog({
    title: "End the side chat?",
    message: borrowedLead(runnerWarning, "It is deleted for good. You can start a new one from the chat's actions."),
    confirmLabel: "End side chat",
    destructive: true,
  });
  if (!end) return false;
  try {
    // The main chat's id: the brain ends whichever side chat it has.
    // The side chat shown when End was pressed: if another client replaced
    // it, even while the confirm was open, the brain refuses rather than
    // deleting one the user never saw here.
    const result = await withChatPin(runtimePin, (chatPin) => window.ade.agentChat.endSideChat(
      { sessionId: mainSessionId, expectedSideSessionId: shownSideSessionId },
      chatPin,
    ));
    noteSideChatEnded(mainSessionId, result.endedSessionId);
    return true;
  } catch (error) {
    showToast({
      tone: "error",
      title: "Couldn't end the side chat",
      message: plainErrorText(error, `${BRAND.NAME} couldn't end the side chat.`),
    });
    return false;
  }
}
