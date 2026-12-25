import type { ChatProviderId } from "../../desktop/src/shared/types/chat";

/** Imports no code, so the CLI, its launch parser and the outside-app tools can all read it. */
const CHAT_PROVIDER_ALIASES = new Map<string, ChatProviderId>([
  ["gemini", "antigravity"],
]);

/**
 * A provider as a person types it, as the id the brain compares: trimmed,
 * lower-cased, aliases resolved. Null when blank. A word that is no provider
 * comes back as typed, for a caller with its own list or its own message; one
 * that starts a chat uses `requireChatProvider`, which refuses it.
 */
export function canonicalizeChatProvider(raw: string | null | undefined): string | null {
  const value = raw?.trim().toLowerCase();
  return value ? CHAT_PROVIDER_ALIASES.get(value) ?? value : null;
}
