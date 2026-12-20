import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import { POPOUT_COPY, popoutKey, type PopoutSize, type PopoutTarget } from "../../../shared/popout";
import { getStoredZoomLevel, zoomFactorForDisplay } from "../../lib/zoom";
import { showToast } from "../app/toast/toastStore";

/**
 * Popping a chat out into its own window (`main/services/popout/`), for every
 * place that offers it. Only the desktop app has windows: on the web client
 * `popoutOffered()` is false and no place shows it.
 */

/** Which chats are popped out now, as main last said. Asked once, at the first place that shows it. */
let openKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let started = false;

function publish(keys: readonly string[]): void {
  openKeys = new Set(keys);
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const api = window.ade?.popout;
  if (api && !started) {
    started = true;
    api.onOpenKeys(publish);
    void api.openKeys().then(publish).catch(() => {
      // Main says it again at the next change.
    });
  }
  return () => listeners.delete(listener);
}

export function popoutOffered(): boolean {
  return typeof window !== "undefined" && typeof window.ade?.popout?.open === "function";
}

/**
 * The adoption fact (`docs/logging.md`): a person popped out a chat or a Scout.
 * Only which of the two; once a day each. A Scout's window that opens by
 * itself counts as its `screen_control_session`.
 */
function capturePoppedOut(kind: PopoutTarget["kind"]): void {
  const outcome = kind === "scout" ? "popout_scout" : "popout_chat";
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "work", action: "chat_popped_out", outcome, source: "renderer_route" },
    dedupeKey: `chat_popped_out:${outcome}`,
    minimumIntervalMs: 24 * 60 * 60_000,
  }).catch(() => undefined);
}

/** Opens the chat's window, or brings the one it has forward. */
export async function popOutChat(target: PopoutTarget): Promise<void> {
  const result = await window.ade.popout?.open(target, zoomFactorForDisplay(getStoredZoomLevel())).catch(() => null);
  if (result?.ok) capturePoppedOut(target.kind);
  else showToast({ tone: "error", title: POPOUT_COPY.openFailed });
}

export type PopoutAction = { label: string; isOpen: boolean; run: () => void };

/** The chats popped out now, for a menu that names many chats. */
export function usePoppedOutKeys(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => openKeys, () => openKeys);
}

/** The one action that each place shows for a chat; null where it cannot pop out. */
export function usePopoutAction(target: PopoutTarget | null): PopoutAction | null {
  const key = target && popoutOffered() ? popoutKey(target) : null;
  const isOpen = useSyncExternalStore(subscribe, () => key != null && openKeys.has(key), () => false);
  const run = useCallback(() => {
    if (target) void popOutChat(target);
  }, [target]);
  return useMemo(
    () => (key ? { label: isOpen ? POPOUT_COPY.focus : POPOUT_COPY.popOut, isOpen, run } : null),
    [isOpen, key, run],
  );
}

/** One more row for the prompt box's `⋯` menu, from the page around the chat. */
export type ChatHostMenuItem = { id: string; label: string; icon: React.ReactNode; disabled?: boolean; title?: string; restoreFocus?: boolean; onSelect: () => void };

/**
 * What the page around a chat pane says about it. A Work chat needs nothing:
 * its pane knows its own chat. A Scout's page and a personal chat name theirs.
 */
export type ChatHost = {
  target: PopoutTarget | null;
  menuItems?: readonly ChatHostMenuItem[];
  /** Hears the chat's title, now and when it changes. */
  onTitle?: (title: string) => void;
};

export const ChatHostContext = createContext<ChatHost | null>(null);

export function useChatHost(): ChatHost | null {
  return useContext(ChatHostContext);
}

/** The popped-out window around this page; null in every other window. */
export type PopoutFrame = {
  size: PopoutSize;
  setSize: (size: PopoutSize) => void;
  dock: () => void;
  close: () => void;
};

export const PopoutFrameContext = createContext<PopoutFrame | null>(null);

export function usePopoutFrame(): PopoutFrame | null {
  return useContext(PopoutFrameContext);
}
