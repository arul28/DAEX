/**
 * What a person saw on a Chat Actions row, sent with their change. The chat's
 * computer compares it with its own item in the same step as the change, so a
 * window whose list is a moment too old cannot change another item. A computer
 * older than this field ignores it.
 */

import type { AgentChatScheduledWorkIdentity } from "./types/chat";

export const CHANGED_WHILE_ASLEEP_MESSAGE = "This changed while the computer slept. Look again.";
export const CHANGED_WHILE_WAKING_MESSAGE = "This changed while the computer woke up. Look again.";

/** The identity a request carries, or undefined when it carries none. */
export function readScheduledWorkIdentity(value: unknown): AgentChatScheduledWorkIdentity | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { kind, createdAt, cron, nextRunAt } = value as Record<string, unknown>;
  if ((kind !== "wakeup" && kind !== "cron" && kind !== "loop") || typeof createdAt !== "string") return undefined;
  return {
    kind,
    createdAt,
    ...(typeof cron === "string" ? { cron } : {}),
    ...(typeof nextRunAt === "string" ? { nextRunAt } : {}),
  };
}

/**
 * Whether `now` is the schedule the person saw. An auto-resume keeps its id
 * and creation time when it is armed again, so its run time tells the two
 * apart. The run time of a cron moves with each run, so its rule is compared.
 */
export function isScheduledWorkUnchanged(now: AgentChatScheduledWorkIdentity, seen: AgentChatScheduledWorkIdentity): boolean {
  return now.kind === seen.kind
    && now.createdAt === seen.createdAt
    && (now.cron ?? null) === (seen.cron ?? null)
    && (now.cron != null || (now.nextRunAt ?? null) === (seen.nextRunAt ?? null));
}
