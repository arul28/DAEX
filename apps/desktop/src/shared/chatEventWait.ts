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
  runId?: string;
  workflow?: string;
  branch?: string;
  sha?: string;
  issue?: string;
  state?: string;
  title?: string;
  prompt?: string;
  timeoutSeconds?: number;
};

export type MatchedWorkflowRun = {
  runId: string;
  runAttempt: number;
  workflowName?: string;
  workflowPath?: string;
  branch?: string;
  sha?: string;
  conclusion?: string;
  htmlUrl?: string;
};

export type ChatEventWait = CreateEventWaitArgs & {
  id: string;
  /** Comments can carry only the issue UUID. Keep the typed key for display. */
  linearIssueId?: string;
  hookId?: string;
  sessionTitle?: string;
  repo?: string;
  title: string;
  matched: number[];
  matchedRun?: MatchedWorkflowRun;
  /** Minimum eligible `run_attempt` for rerun waits (rejects delayed older attempts). */
  minRunAttempt?: number;
  /**
   * The `runId:runAttempt` pairs that had already woken this chat when the wait
   * was armed, newest first: a completion among them never wakes it again. Empty
   * for none. Only a workflow-run wait saved before this field existed lacks it.
   */
  suppressedRunAttempts?: string[];
  /** True when the initial run-ID REST verification failed (so unverified relay events require registration-time freshness). */
  initialReadFailed?: boolean;
  /** Non-fatal warning from initial REST verification (separate from Cloud coverage `error`). */
  warning?: string;
  match: "all" | "any";
  status: "waiting" | "ready" | "delivering" | "delivered" | "expired" | "cancelled" | "failed";
  createdAt: string;
  deliveredAt?: string;
  /** When it failed. Absent on a wait an older host failed. */
  failedAt?: string;
  expiresAt: string;
  error?: string;
};

export type CreatedEventWait = ChatEventWait & { webhookUrl?: string };
export type ListEventWaitsArgs = { sessionId?: string; includeHistory?: boolean };
export type CancelEventWaitArgs = { sessionId: string; id: string };

export type EventWaitApi = {
  createEventWait(args: CreateEventWaitArgs): Promise<CreatedEventWait>;
  listEventWaits(args?: ListEventWaitsArgs): ChatEventWait[];
  cancelEventWait(args: CancelEventWaitArgs): ChatEventWait;
};
