export const USAGE_STATS_TIMEOUT = "Usage statistics read timed out.";

// The last milestone the parent observed. A busy parent can receive the
// worker's ready message late, so this cannot identify a slow SQL statement.
type UsageStatsPhase = "init" | "read" | "close";

export function markUsageStatsPhase(error: Error, phase: UsageStatsPhase): void {
  Object.defineProperty(error, "usageStatsPhase", { value: phase });
}

/** Only the fixed timeout and these literal phases may cross the reporting boundary. */
export function readUsageStatsPhase(value: unknown): UsageStatsPhase | undefined {
  if (!value || typeof value !== "object") return;
  if (Object.getOwnPropertyDescriptor(value, "message")?.value !== USAGE_STATS_TIMEOUT) return;
  const phase = Object.getOwnPropertyDescriptor(value, "usageStatsPhase")?.value;
  return phase === "init" || phase === "read" || phase === "close" ? phase : undefined;
}
