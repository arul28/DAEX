import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";

/** Retire pass accounts once at startup. Keep their history and any native default. */
export function retireClaudePassAccounts() {
  getMachineProviderInstanceStore().syncCloudPasses({
    passes: [],
    defaultId: null,
    preserveLocalDefault: true,
  });
}
