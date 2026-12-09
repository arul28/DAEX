import type { ProductAnalyticsService } from "./productAnalyticsService";

/** One fact per outcome every four hours: the question is whether people take tools over, not how often. */
const TOOL_HOLD_ANALYTICS_DEDUPE_MS = 4 * 60 * 60_000;

/**
 * Take over and hand back (`feature: "work"`, `action: "tool_hold"`), from the
 * brain's machine-wide hold table: an agent asked (`started`), a person took a
 * tool on their own (`opened`) or took an agent's hand-off (`approved`), and how
 * it ended (`completed`, `timeout`, `cancelled`). Never the tool, the chat, the
 * reason, the note, or the machine.
 */
export function reportToolHold(
  service: Pick<ProductAnalyticsService, "captureInternal"> | null | undefined,
  fact: {
    outcome: "started" | "opened" | "approved" | "completed" | "timeout" | "cancelled";
    mode: "manual" | "automatic";
  },
): void {
  service?.captureInternal({
    event: "ade_feature_used",
    surface: "api",
    properties: { feature: "work", action: "tool_hold", outcome: fact.outcome, mode: fact.mode },
    dedupeKey: `tool_hold:${fact.outcome}`,
    minimumIntervalMs: TOOL_HOLD_ANALYTICS_DEDUPE_MS,
  });
}
