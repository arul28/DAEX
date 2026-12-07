/**
 * Shared pending-input card guards for chat ingress edges (`bots.call`,
 * `personalChats.call`, and `adeRpcServer`).
 *
 * Fail closed: non-user callers cannot answer user-only consent cards (even if
 * `itemId` is missing or `isUserOnlyPendingInput` is absent on the service),
 * and cannot clear `unattributed` on `respondToInput`.
 */

export type UserOnlyPendingInputCheck = {
  isUserOnlyPendingInput?: (args: { sessionId: string; itemId: string }) => boolean;
};

/**
 * Returns whether a non-user caller is blocked from answering or dismissing a
 * pending-input card:
 * - `"missing_item_id"` when `itemId` is absent/blank (fail closed).
 * - `"user_only"` when `isUserOnlyPendingInput` is missing or does not return
 *   explicit `false`.
 * - `null` when the caller is a verified user client or the card is explicitly
 *   not user-only.
 */
export function nonUserConsentCardBlockReason(
  service: UserOnlyPendingInputCheck,
  sessionId: string,
  args: Record<string, unknown>,
  userClient: boolean,
): "missing_item_id" | "user_only" | null {
  if (userClient) return null;
  const itemId = typeof args.itemId === "string" ? args.itemId.trim() : "";
  if (!itemId) return "missing_item_id";
  return service.isUserOnlyPendingInput?.({ sessionId, itemId }) === false ? null : "user_only";
}

/**
 * Strip any caller-sent `unattributed` flag from `respondToInput` arguments and
 * stamp `unattributed: true` whenever the caller is not a verified user client.
 */
export function withRespondToInputAttribution<T extends Record<string, unknown>>(
  args: T,
  byUserClient: boolean,
): Omit<T, "unattributed"> & { unattributed?: true } {
  const { unattributed: _callerSent, ...answerArgs } = args;
  return byUserClient ? answerArgs : { ...answerArgs, unattributed: true };
}
