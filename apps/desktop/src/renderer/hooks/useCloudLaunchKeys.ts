import { useEffect, useState } from "react";
import { isFreeModelId } from "../../shared/freeModels";
import { DAEX_CLOUD_WHERE_KEY } from "../../shared/whereScope";
import { useCloudKeyStatus } from "../components/chat/useCloudChatRecovery";
import { implicitCloudKeyProblem, payerForChoice } from "../components/chat/workDraftConnections";
import type { ModelPickerConnections } from "../components/shared/ModelPicker/pickerConnections";
import { nativeKeyConnection } from "../lib/connectionLaunch";
import { useAccountScope } from "../state/accountScopedStorage";

const providers = ["claude", "codex", "antigravity", "grok"] as const;
type Versions = Partial<Record<typeof providers[number], string>>;

/** A refresh updates the picker, but cannot substitute a new key for one
 * already offered automatically in this form. Explicit picks use the picker. */
export function useCloudLaunchKeys(scope: string | null) {
  const account = useAccountScope();
  const keys = useCloudKeyStatus(scope);
  const [seen, setSeen] = useState<{ scope: string; versions: Versions } | null>(null);
  const owner = scope && account ? JSON.stringify([scope, account]) : null;
  const versions = seen && seen.scope === owner ? seen.versions : undefined;
  const { claude, codex, antigravity, grok, versions: current } = keys;
  useEffect(() => {
    if (!owner) {
      setSeen(null);
      return;
    }
    if (!current) return;
    const status = { claude, codex, antigravity, grok };
    const next = { ...versions };
    for (const provider of providers) {
      if (status[provider] === "saved" && current[provider]) next[provider] ??= current[provider];
    }
    if (providers.some(provider => next[provider] !== versions?.[provider])) setSeen({ scope: owner, versions: next });
  }, [antigravity, claude, codex, current, grok, owner, versions]);

  // Only for a new, unbound Cloud chat after checking for a Settings default.
  function automaticKey(picker: ModelPickerConnections | undefined, provider: string, modelId: string) {
    if ((provider !== "claude" && provider !== "codex" && provider !== "antigravity" && provider !== "grok")
      || !modelId || isFreeModelId(modelId)) return null;
    const status = keys[provider];
    if (status === "loading" || picker?.loading) return { problem: "Checking accounts and keys…" };
    if (!picker || !owner || picker.error || status === "unknown") {
      return { problem: picker?.error || "Couldn’t verify the Cloud API key. Check the key or choose another connection." };
    }
    const prior = versions?.[provider];
    const version = current?.[provider];
    if (prior && (status !== "saved" || prior !== version)) {
      return { problem: "The Cloud API key changed. Choose the account or key again in the model picker." };
    }
    if (status === "manual") {
      return provider === "grok" ? null : { problem: "Choose the account or key in the model picker to confirm Cloud billing." };
    }
    if (status !== "saved") return null;
    const problem = implicitCloudKeyProblem(picker, provider, version, modelId);
    if (problem) return { problem };
    if (provider === "grok") {
      if (!version) return { problem: "Couldn’t verify the Cloud API key. Check the key or choose another connection." };
      return {
        problem: null,
        start: {
          payer: {
            brain: {},
            automaticCloudKey: { provider: "grok" as const, version },
            grokMachineKey: DAEX_CLOUD_WHERE_KEY,
            baseModelId: modelId,
            homeDefault: "automaticKey" as const,
          },
          modelId,
        },
      };
    }
    const payer = payerForChoice({
      connection: nativeKeyConnection(provider, version), machineKey: DAEX_CLOUD_WHERE_KEY, by: "default",
    });
    return { problem: null, start: { payer, modelId } };
  }

  return { keys, automaticKey };
}
