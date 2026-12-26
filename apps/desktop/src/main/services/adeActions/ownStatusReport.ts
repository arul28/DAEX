import { crossMachineMoveRelation } from "../../../shared/crossMachineHandoff";
import { AdeExpectedError } from "../../../shared/expectedError";

/**
 * An agent's reports about its own chat: `daex chat note`, `ask`, `no-reply`,
 * `lead-update` and `activity`. A planning or read-only chat may still run
 * them, so who may name which chat is decided here, on the server: a check on
 * the command text alone is one missed flag away from letting a chat rewrite
 * another chat's row or wake that chat's Lead.
 */
const OWN_STATUS_ACTIONS: ReadonlySet<string> = new Set([
  "session.requestSessionAttention",
  "session.setSessionStatusNote",
  "session.setSessionActivity",
  "chat.clearAsk",
  "chat.leadUpdate",
  "chat.leadSilent",
]);

export function isOwnStatusAction(domain: string, action: string): boolean {
  return OWN_STATUS_ACTIONS.has(`${domain}.${action}`);
}

/**
 * The action's arguments with `callerSessionId` set to the chat this connection
 * is bound to, or gone when it is bound to none. The RPC server knows that from
 * the connection; a value in the arguments is only a claim, so it never stays.
 */
export function withOwnStatusCaller(args: Record<string, unknown>, boundSessionId: string | null | undefined): Record<string, unknown> {
  const { callerSessionId: _claimed, ...report } = args;
  return boundSessionId ? { ...report, callerSessionId: boundSessionId } : report;
}

/** What the check reads about chats. A reader that is missing knows of no such chat. */
export type OwnStatusChats = {
  isSideChat?: (sessionId: string) => boolean;
  parentSessionId?: (sessionId: string) => string | null | undefined;
  /** The chat a tracked terminal belongs to. */
  terminalChatSessionId?: (sessionId: string) => string | null | undefined;
};

/**
 * Refuses a report on a chat that is not the caller's own. With no caller (the
 * person's terminal, an automation) any chat may be named, as before.
 *
 * Two reports reach further on purpose: `clearAsk` also for a chat the caller
 * started, whose question it may have answered itself, and `setSessionActivity`
 * also for the caller's own terminal. A side chat reports nothing, from either
 * end: it is a read-only fork with no Work row and no Lead of its own.
 */
export function assertOwnStatusReport(
  args: { action: string; sessionId: string; callerSessionId: unknown },
  chats: OwnStatusChats,
): void {
  const { action, sessionId } = args;
  const caller = typeof args.callerSessionId === "string" ? args.callerSessionId.trim() : "";
  if ([sessionId, caller].some((id) => id && chats.isSideChat?.(id) === true)) {
    throw new AdeExpectedError("A side chat is read-only and has no status of its own to report.", "user");
  }
  if (!caller || caller === sessionId) return;
  if (action === "setSessionActivity" && chats.terminalChatSessionId?.(sessionId) === caller) return;
  if (action === "clearAsk"
    && crossMachineMoveRelation(caller, sessionId, (id) => chats.parentSessionId?.(id)) === "descendant") return;
  throw new AdeExpectedError("A chat may only report on itself, not on another chat.", "user");
}
