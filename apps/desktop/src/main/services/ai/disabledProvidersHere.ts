import { ACCOUNT_SCOPE_ALL, accountDeviceSettingKey } from "../../../shared/accountSettingsScope";
import { disabledProviderSet } from "../../../shared/providerEnablement";
import { accountSettingsCacheValue, readAccountSettingsCacheRows } from "../account/accountSettingsCacheFile";
import { readLocalDeviceId } from "../mcp/mcpRegistryCache";

/**
 * The providers switched off in Settings for this computer, for a reader with
 * no project open and so no project config. Read from the account settings
 * saved on this computer; empty when there are none (signed out, or a list
 * that only a project's own file holds).
 */
export function readDisabledProvidersHere(adeHome: string): ReadonlySet<string> {
  const key = accountDeviceSettingKey(readLocalDeviceId(adeHome), "ai.disabledProviders");
  const rows = key ? readAccountSettingsCacheRows(adeHome) : null;
  const value = key && rows ? accountSettingsCacheValue(rows, ACCOUNT_SCOPE_ALL, key) : null;
  return disabledProviderSet({
    disabledProviders: Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [],
  });
}
