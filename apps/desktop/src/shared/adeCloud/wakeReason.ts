/**
 * The only valid reasons a DAEX Cloud computer may wake.
 *
 * Opening, browsing, focusing, reading chats, opening a project, tapping cards,
 * closing tabs, or syncing status must never wake a cloud computer — every wake
 * passes through a guarded chokepoint that records one of these four reasons.
 */
export const CLOUD_WAKE_REASONS = [
  /** Explicit Wake / Start / Try again / Update / Move / Copy / Delete-check click. */
  "user_button",
  /** A person sending a chat message, CLI input, steer, approval, or scout ask. */
  "user_message",
  /** An explicit user-triggered command or write action that needs the computer running. */
  "user_command",
  /** Work an agent actually runs there (turn, scheduled run, automation, waking child/scout reply). */
  "agent_work",
] as const;

export type CloudWakeReason = (typeof CLOUD_WAKE_REASONS)[number];

export function isCloudWakeReason(value: unknown): value is CloudWakeReason {
  return typeof value === "string" && (CLOUD_WAKE_REASONS as readonly string[]).includes(value);
}
