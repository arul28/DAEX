/**
 * True for a `session_meta_updated` event that carries `field` and nothing
 * else (apart from its `type` and the keys in `alsoAllowed`). Such an event patches one piece of client
 * state; it is not chat activity, so it moves no chat up a list.
 */
export function isSessionMetaOnly(event: { type: string }, field: string, alsoAllowed: readonly string[] = []): boolean {
  if (event.type !== "session_meta_updated" || (event as Record<string, unknown>)[field] === undefined) return false;
  return Object.keys(event).every((key) => key === "type" || key === field || alsoAllowed.includes(key));
}

/**
 * True for a `session_meta_updated` that carries nothing but its type: the
 * nudge a durable scheduled-work transition sends when the row's status did not
 * change (a quiet routine check), so summary readers reload.
 */
export function isBareSessionMetaNudge(event: { type: string }): boolean {
  return event.type === "session_meta_updated" && Object.keys(event).every((key) => key === "type");
}

/** The keys of the `session_meta_updated` that names a chat's model. */
const SESSION_MODEL_META_KEYS = ["provider", "modelId", "presetId", "reasoningEffort", "fellBackToModelId", "openCodeRecovery"] as const;

/**
 * True for a `session_meta_updated` that only names the chat's model, preset
 * and effort (the host sends it when a save carries a new one). It changes
 * what the chat's open copies show. It is not chat activity, so it moves no
 * chat up a list.
 */
export function isSessionModelOnlyMetaEvent(event: { type: string }): boolean {
  return isSessionMetaOnly(event, "model", SESSION_MODEL_META_KEYS);
}

/** The keys of the `session_meta_updated` that updates a chat's active or queued account/connection. */
const ACCOUNT_CONNECTION_META_KEYS: readonly string[] = [
  "instanceId",
  "credentialId",
  "presetId",
  "antigravityGoogle",
  "connectionKeyVersion",
  "openCodeSelection",
  "pendingAccountSwitch",
];

/**
 * True for a `session_meta_updated` that only updates the chat's active or
 * queued account/connection. Not chat activity, so it moves no chat up a list.
 */
export function isAccountConnectionOnlyMetaEvent(event: { type: string }): boolean {
  if (event.type !== "session_meta_updated") return false;
  const keys = Object.keys(event).filter((key) => key !== "type");
  return keys.length > 0 && keys.every((key) => ACCOUNT_CONNECTION_META_KEYS.includes(key));
}

/** The keys of the `session_meta_updated` that says how a chat's side chat is doing. */
const SIDE_CHAT_STATUS_META_KEYS: readonly string[] = ["sideChatAnswering", "sideChatTurnsBehind"];

/**
 * True for a `session_meta_updated` that only says the chat's side chat
 * started or stopped answering, or fell further behind. The row's side-chat
 * mark reads it; it is not the main chat's activity, so it moves no chat up a
 * list.
 */
export function isSideChatStatusOnlyMetaEvent(event: { type: string }): boolean {
  if (event.type !== "session_meta_updated") return false;
  const keys = Object.keys(event).filter((key) => key !== "type");
  return keys.length > 0 && keys.every((key) => SIDE_CHAT_STATUS_META_KEYS.includes(key));
}
