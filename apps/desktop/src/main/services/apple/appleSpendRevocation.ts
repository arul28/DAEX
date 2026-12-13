import type { AppleSpendConsentResource } from "../../../shared/applePlan";
import type { ApplePlanPrefsStore, ApplePlanPrefWriteAuth } from "./applePlanPrefs";

/** A lane grant shadows a project grant. Never silently remove the latter
 * from other lanes, or claim that automatic use stopped while it applies. */
export function revokeAppleSpendGrant(
  store: ApplePlanPrefsStore,
  scope: { projectId: string; laneId: string | null; resource: AppleSpendConsentResource },
  auth: ApplePlanPrefWriteAuth,
) {
  const { cleared } = store.clearSpendConsent(scope, auth);
  const remaining = cleared && scope.laneId ? store.getSpendConsent(scope) : null;
  return { cleared, inheritedProjectGrant: remaining?.scope === "project" && !remaining.expired };
}
