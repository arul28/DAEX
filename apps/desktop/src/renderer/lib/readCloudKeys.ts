import { isCloudKeyVersion } from "../../../../account-directory/src/cloud/contract";
import type { CloudProviderKeySummary } from "../../shared/cloudSignIns";
import { cloudProviderKeyEligible, nativeKeyProvider } from "../../shared/types/apiCredentials";
import { readAccountKeysOnWeb } from "./accountKeyHosts";
import { isAdeAvailable } from "./adeAvailability";
import { isWebClientMode } from "./webClientMode";

export type CloudKeyStatus = "loading" | "saved" | "manual" | "elsewhere" | "rejected" | "absent" | "unknown";
type NativeKey = "codex" | "claude" | "antigravity" | "grok";

/** Older sign-in lists include retired integration keys and omit Claude. */
export async function readCloudProviderKeys(): Promise<CloudProviderKeySummary[] | null> {
  let rows: CloudProviderKeySummary[] | null;
  if (isWebClientMode()) {
    const answer = await window.ade.cloudLaunches?.signIns?.();
    rows = !answer || answer.unknown ? null : answer.signIns;
  } else {
    rows = await window.ade.cloud?.providerKeys?.() ?? null;
  }
  const current = rows?.filter(row => typeof row.useForCloudChats === "boolean"
    && typeof row.eligibleForExplicitUse === "boolean");
  return current?.length ? current : null;
}

/** Account-level reads only. Looking at a draft or a sleeping chat never wakes a lane. */
export async function readCloudKeys(): Promise<Record<NativeKey, CloudKeyStatus> & { versions: Partial<Record<NativeKey, string>> }> {
  const oldHost = !isWebClientMode() && !isAdeAvailable(window.ade.cloud?.providerKeys);
  const [shared, cloud] = await Promise.all([
    isAdeAvailable(window.ade.apiCredentials?.listAccount)
      ? (isWebClientMode() ? readAccountKeysOnWeb({ waitMs: 0 }).then(({ rows }) => rows) : window.ade.apiCredentials.listAccount())
        .catch(() => null) : null,
    readCloudProviderKeys().catch(() => null),
  ]);
  const versions: Partial<Record<NativeKey, string>> = {};
  function status(id: NativeKey): CloudKeyStatus {
    const key = shared?.find(row => row.provider === nativeKeyProvider(id));
    const matches = cloud?.filter(entry => entry.id === id);
    if (matches && matches.length > 1) return "unknown";
    const row = matches?.[0];
    // The Cloud service also sees legacy Cloud-only slots. Never combine a
    // personal key's consent or rejection with a different Cloud key.
    if (row?.saved) {
      if (row.rejectedAt) return "rejected";
      if (!row.eligibleForExplicitUse || !isCloudKeyVersion(row.keyVersion)) return "unknown";
      versions[id] = row.keyVersion;
      return row.eligibleForAutomaticUse && cloudProviderKeyEligible(row) ? "saved" : "manual";
    }
    if (key?.settingsIssue) return "unknown";
    if (key?.availableOnCloud === false) return "elsewhere";
    // Only Claude has a single slot. A failed current read (including an
    // account change) must never fall back to a different source of consent.
    if (oldHost && id === "claude" && key?.availableOnCloud === true) {
      if (key.rejectedAt) return "rejected";
      if (!isCloudKeyVersion(key.keyVersion)) return "unknown";
      versions[id] = key.keyVersion;
      return cloudProviderKeyEligible(key) ? "saved" : "manual";
    }
    // The current server only includes Claude when it has a key.
    if (!key && (row?.saved === false || (cloud && id === "claude"))) return "absent";
    return "unknown";
  }
  return { claude: status("claude"), codex: status("codex"), antigravity: status("antigravity"), grok: status("grok"), versions };
}
