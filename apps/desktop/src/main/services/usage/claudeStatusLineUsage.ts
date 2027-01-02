import { isRecord, safeJsonParse } from "../shared/utils";
import { noteLiveClaudeRateLimit } from "./usageTrackingService";

/**
 * https://code.claude.com/docs/en/statusline#available-data
 * The caller supplies the session's resolved instance. Ignore everything
 * outside rate_limits, including transcript paths and any claimed identity.
 */
export function ingestClaudeStatusLineUsage(instanceId: string, payload: unknown): boolean {
  const value = typeof payload === "string" ? safeJsonParse<unknown>(payload, null) : payload;
  if (!isRecord(value) || !isRecord(value.rate_limits)) return false;
  let accepted = false;
  for (const rateLimitType of ["five_hour", "seven_day"] as const) {
    const row = value.rate_limits[rateLimitType];
    if (!isRecord(row)) continue;
    const percent = row.used_percentage;
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    if (noteLiveClaudeRateLimit(instanceId, {
      rateLimitType, utilization: percent / 100, resetsAt: row.resets_at, status: "allowed",
    })) accepted = true;
  }
  return accepted;
}
