import type { DraftEntry, DraftStatus } from "../../../shared/types";

export type DraftVersionGuard = {
  expectedUpdatedAt?: string;
  expectedStatus: DraftStatus;
};

/**
 * Snapshot the version & status of a draft when an editor or schedule form
 * opens so later writes can prove the row has not moved on since.
 */
export function draftVersionGuard(
  entry: Pick<DraftEntry, "createdAt" | "updatedAt" | "kind" | "status">,
): DraftVersionGuard {
  const expectedUpdatedAt = entry.updatedAt?.trim() || entry.createdAt?.trim() || undefined;
  const expectedStatus: DraftStatus = entry.status
    ?? (entry.kind === "scheduled" ? "scheduled" : "draft");
  return {
    ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    expectedStatus,
  };
}
