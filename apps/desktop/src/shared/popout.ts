/**
 * Pop-out chat: one chat or one Scout in its own small window that stays over
 * every app (`main/services/popout/`, `renderer/popout/`). A real window with
 * DAEX's own page, never a portal of another window, so copy, selection,
 * dictation, menus and a live Call work there as they do in DAEX.
 */

import { BRAND } from "./brand";
import { sanitizeRendererProjectBinding } from "./projectBinding";
import type { QuickPromptOpenInMain } from "./quickPrompt";
import { isBotId, type BotId } from "./types/bots";
import type { OpenProjectBinding } from "./types";

/**
 * What a window shows:
 * - `chat`: a chat of a project, on the machine of `pin`.
 * - `scout`: a Scout's own chat, on its home (the page resolves it).
 * - `personal`: a chat with no project, on one machine.
 */
export type PopoutTarget =
  | { kind: "chat"; sessionId: string; laneId: string; pin: OpenProjectBinding; provider: string | null; title: string }
  | { kind: "scout"; botId: BotId; title: string }
  | { kind: "personal"; sessionId: string; machineId: string; machineName: string | null; title: string };

/** `chat`: the conversation and the prompt box. `bar`: one capsule with the prompt alone. */
export type PopoutSize = "chat" | "bar";

/** The two sizes as a new window opens, in the page's own pixels (main multiplies by the zoom). */
export const POPOUT_CHAT_SIZE = { width: 380, height: 480 } as const;
export const POPOUT_BAR_SIZE = { width: 380, height: 54 } as const;
export const POPOUT_MIN_WIDTH = 320;
export const POPOUT_MIN_CHAT_HEIGHT = 320;
/** The bar's window grows this far, for more lines of text or a menu over the capsule. */
export const POPOUT_BAR_MAX_HEIGHT = 480;

/** What the window's page reads when it starts, and hears on each change. */
export type PopoutWindowState = { target: PopoutTarget; size: PopoutSize };

export const POPOUT_COPY = {
  popOut: "Pop out chat",
  focus: "Focus popped-out window",
  dock: `Back to ${BRAND.NAME}`,
  collapse: "Collapse to a bar",
  expand: "Show the chat",
  close: "Close",
  openFailed: "The chat did not pop out. Try again.",
  dockFailed: `${BRAND.NAME} couldn't open it. Try again, or find it in the Work tab.`,
} as const;

/** One window per chat and per Scout. */
export function popoutKey(target: Pick<PopoutTarget, "kind"> & { sessionId?: string; botId?: string }): string {
  return target.kind === "scout" ? `scout:${target.botId}` : `chat:${target.sessionId}`;
}

const MAX_ID_CHARS = 200;

function readText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text && text.length <= max ? text : null;
}

/** A target from a renderer, read field by field; null when it is not one. */
export function readPopoutTarget(value: unknown): PopoutTarget | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const title = (typeof raw.title === "string" ? raw.title.trim().slice(0, 300) : "") || "Chat";
  if (raw.kind === "scout") return isBotId(raw.botId) ? { kind: "scout", botId: raw.botId, title } : null;
  const sessionId = readText(raw.sessionId, MAX_ID_CHARS);
  if (!sessionId) return null;
  if (raw.kind === "personal") {
    const machineId = readText(raw.machineId, MAX_ID_CHARS);
    return machineId ? { kind: "personal", sessionId, machineId, machineName: readText(raw.machineName, MAX_ID_CHARS), title } : null;
  }
  if (raw.kind !== "chat") return null;
  const laneId = readText(raw.laneId, MAX_ID_CHARS);
  const pin = sanitizeRendererProjectBinding(raw.pin, () => null);
  const key = readText((raw.pin as { key?: unknown } | null)?.key, 2_000);
  if (!laneId || !pin || !key) return null;
  // The key its window knows it by, as with the quick prompt's opens.
  return { kind: "chat", sessionId, laneId, pin: { ...pin, key }, provider: readText(raw.provider, 80), title };
}

/** What a project window opens when the pop-out docks: that exact chat or Scout. */
export function popoutDockOpen(target: PopoutTarget): QuickPromptOpenInMain {
  switch (target.kind) {
    case "chat":
      return { kind: "chat", sessionId: target.sessionId, laneId: target.laneId, pin: target.pin, projectKey: target.pin.key };
    case "scout":
      return { kind: "route", route: `/bots/${encodeURIComponent(target.botId)}`, projectKey: null };
    case "personal":
      return { kind: "route", route: `/bots/chat/${encodeURIComponent(target.machineId)}/${encodeURIComponent(target.sessionId)}`, projectKey: null };
  }
}
