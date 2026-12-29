import { providerKeyEligible } from "../../shared/types/apiCredentials";
import { isAdeAvailable } from "./adeAvailability";
import { isWebClientMode } from "./webClientMode";

export type CloudKeyStatus = "loading" | "saved" | "manual" | "elsewhere" | "rejected" | "absent" | "unknown";
type NativeKey = "codex" | "claude";
type CloudKeySummary = { id: string; saved: boolean; rejectedAt?: string | null;
  useWhenSignedOut?: boolean; eligibleForExplicitUse?: boolean; eligibleForAutomaticUse?: boolean };

/** Account-level reads only. Looking at a draft or a sleeping chat never wakes a lane. */
export async function readCloudKeys(): Promise<Record<NativeKey, CloudKeyStatus>> {
  const web = isWebClientMode();
  const [shared, legacy] = await Promise.all([
    isAdeAvailable(window.ade.apiCredentials?.listAccount)
      ? window.ade.apiCredentials.listAccount().catch(() => null) : null,
    (async (): Promise<CloudKeySummary[] | null> => {
      if (web) {
        const answer = await window.ade.cloudLaunches?.signIns?.();
        return !answer || answer.unknown ? null : answer.signIns;
      }
      const answer = await window.ade.cloud?.cloudSignInStatus?.();
      return !answer || answer.unknown ? null : answer.saved;
    })().catch(() => null),
  ]);
  function status(id: NativeKey): CloudKeyStatus {
    const key = shared?.find(row => row.provider === (id === "claude" ? "anthropic" : "openai"));
    const row = legacy?.find(entry => entry.id === id);
    if (key && !key.availableOnCloud) return "elsewhere";
    if (key?.rejectedAt || row?.rejectedAt) return "rejected";
    if (web && row && !row.saved) return "absent";
    if (!key && !row?.saved) return legacy || shared ? "absent" : "unknown";
    if (row?.eligibleForExplicitUse === false) return "unknown";
    return row?.eligibleForAutomaticUse === false || !providerKeyEligible(key ?? row ?? {}) ? "manual" : "saved";
  }
  return { claude: status("claude"), codex: status("codex") };
}
