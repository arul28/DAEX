import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { ChatLaunchKind, ChatLaunchSnapshot } from "../../../../shared/types";
import type { DraftLaunchSnapshot } from "../../../lib/draftLaunchJobs";

/**
 * Hand-off from a closed launch back to Work — the one channel for it.
 *
 * Cancel and Delete can be pressed from the thread, the Launches slide-out or
 * a sidebar row, none of which own Work's tabs or the draft composer. They
 * post a close notice here: Work closes the launch's tab and shows the draft
 * of that kind again, and (when asked to) the prompt is left for that draft
 * composer to pick up (on mount, or immediately if it is already on screen)
 * and merge into whatever is already typed, so nothing the user wrote is lost.
 * A launch handed back to the legacy create-lane chain posts a notice without
 * a prompt, and so does the launch store when a host snapshot reports a launch
 * cancelled (from any device) — the one path that closes its tab everywhere.
 */
export type ChatLaunchProjectScope = {
  bindingKey?: string | null;
  projectRoot?: string | null;
};

export type ChatLaunchDraftRestoreRequest = {
  launchId: string;
  kind: ChatLaunchKind;
  /** Project binding key that started/owns this launch; prevents cross-project restore fan-out. */
  bindingKey?: string | null;
  /** Fallback project root when a consumer has not hydrated a binding key yet. */
  projectRoot?: string | null;
  /** Full composer snapshot when this window started the launch. */
  draftSnapshot: DraftLaunchSnapshot | null;
  /** Fallback for launches started elsewhere: the prompt as the host knows it. */
  prompt: Pick<ChatLaunchSnapshot["prompt"], "text" | "attachments" | "contextAttachments">;
};

/** A launch that was removed: its tab closes and Work goes back to the draft of its kind. */
export type ChatLaunchClosedNotice = {
  launchId: string;
  sessionId: string | null;
  kind: ChatLaunchKind;
  /** Project binding key that owns this launch; prevents closing/switching tabs in other projects. */
  bindingKey?: string | null;
  projectRoot?: string | null;
  /** Set on delivery: this notice hands the prompt back to a draft composer. */
  restoresPrompt?: boolean;
};

/**
 * Matches a launch restore/close event to a project surface or composer.
 * Events with a `bindingKey` only match consumers with the same `bindingKey`
 * (or the same `projectRoot` when the consumer has no `bindingKey` yet).
 */
export function matchesChatLaunchProjectScope(
  target: ChatLaunchProjectScope,
  consumer: ChatLaunchProjectScope,
): boolean {
  const targetBindingKey = target.bindingKey?.trim() || null;
  const targetProjectRoot = target.projectRoot?.trim() || null;
  if (!targetBindingKey && !targetProjectRoot) return true;
  const consumerBindingKey = consumer.bindingKey?.trim() || null;
  const consumerProjectRoot = consumer.projectRoot?.trim() || null;
  if (targetBindingKey) {
    if (consumerBindingKey) return consumerBindingKey === targetBindingKey;
    return Boolean(targetProjectRoot && consumerProjectRoot && consumerProjectRoot === targetProjectRoot);
  }
  return Boolean(consumerProjectRoot && consumerProjectRoot === targetProjectRoot);
}

type RestoreState = {
  requests: ChatLaunchDraftRestoreRequest[];
  /** The latest close notice; subscribers react to each new object. */
  lastClosed: ChatLaunchClosedNotice | null;
};

const restoreStore = createStore<RestoreState>(() => ({ requests: [], lastClosed: null }));

/** Hand the prompt back to the draft without closing the launch's tab. */
export function queueChatLaunchDraftRestore(restore: ChatLaunchDraftRestoreRequest): void {
  restoreStore.setState((state) => ({
    requests: [...state.requests.filter((entry) => entry.launchId !== restore.launchId), restore],
  }));
}

/** Close a launch's tab in Work and, with `restore`, hand its prompt back to the draft — in one update. */
export function announceChatLaunchClosed(
  notice: ChatLaunchClosedNotice,
  restore: ChatLaunchDraftRestoreRequest | null = null,
): void {
  restoreStore.setState((state) => ({
    requests: restore
      ? [...state.requests.filter((entry) => entry.launchId !== restore.launchId), restore]
      : state.requests,
    lastClosed: { ...notice, restoresPrompt: Boolean(restore) },
  }));
}

/** Called once for every close notice posted after subscribing. */
export function subscribeChatLaunchClosed(listener: (notice: ChatLaunchClosedNotice) => void): () => void {
  return restoreStore.subscribe((state, previous) => {
    if (state.lastClosed && state.lastClosed !== previous.lastClosed) listener(state.lastClosed);
  });
}

/**
 * Atomically claims and removes a pending draft restore by `launchId`.
 * Returns `true` only to the single caller that actually claimed it, so two
 * mounted composers in the same commit phase can never double-apply one restore.
 */
export function consumeChatLaunchDraftRestore(launchId: string): boolean {
  let claimed = false;
  restoreStore.setState((state) => {
    if (!state.requests.some((entry) => entry.launchId === launchId)) return state;
    claimed = true;
    return { requests: state.requests.filter((entry) => entry.launchId !== launchId) };
  });
  return claimed;
}

/** Oldest pending restore for a draft of this kind matching the project scope, or null. */
export function useChatLaunchDraftRestore(
  kind: ChatLaunchKind | null,
  scope?: ChatLaunchProjectScope,
): ChatLaunchDraftRestoreRequest | null {
  const bindingKey = scope?.bindingKey ?? null;
  const projectRoot = scope?.projectRoot ?? null;
  const hasScope = scope !== undefined;
  return useStore(restoreStore, (state) => {
    if (!kind) return null;
    return state.requests.find((entry) => (
      entry.kind === kind
      && (!hasScope || matchesChatLaunchProjectScope(entry, { bindingKey, projectRoot }))
    )) ?? null;
  });
}

export function resetChatLaunchDraftRestoreForTests(): void {
  restoreStore.setState({ requests: [], lastClosed: null });
}
