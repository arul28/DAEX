import { ROUTINE_EVENT_TYPES } from "./routineEventFilter";

// Only typed deliveries available from the existing relays. Agent delegation
// has its own acknowledgement and routing contract.
export const CHAT_WAIT_EVENTS = ROUTINE_EVENT_TYPES.filter((type) =>
  type !== "github-webhook" && !type.startsWith("linear.agent_"));

export type CreateEventWaitArgs = {
  sessionId: string;
  event: string;
  numbers?: number[];
  match?: "all" | "any";
  targetBranch?: string;
  issue?: string;
  state?: string;
  title?: string;
  prompt?: string;
  timeoutSeconds?: number;
};

export type ChatEventWait = CreateEventWaitArgs & {
  id: string;
  hookId?: string;
  sessionTitle?: string;
  repo?: string;
  title: string;
  matched: number[];
  match: "all" | "any";
  status: "waiting" | "ready" | "delivering" | "delivered" | "expired" | "cancelled" | "failed";
  createdAt: string;
  expiresAt: string;
  error?: string;
};

export type EventWaitApi = {
  createEventWait(args: CreateEventWaitArgs): Promise<ChatEventWait & { webhookUrl?: string }>;
  listEventWaits(args?: { sessionId?: string; includeHistory?: boolean }): ChatEventWait[];
  cancelEventWait(args: { sessionId: string; id: string }): ChatEventWait;
};
