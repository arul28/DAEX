import type { McpAccessRow } from "../../../../shared/mcpProjectAccess";
import { checkMcpSettingSize, MCP_EDIT_CONFLICT } from "../../../../shared/mcpRegistration";
import { isAdeAvailable } from "../../../lib/adeAvailability";

/** All changes are conditional on what the person saw. A rejected edit never
 * retries with a stale copy of the entire list. */
export function mcpSettingsStore(owner: string | null) {
  const settings = window.ade?.accountSettings;
  if (!isAdeAvailable(settings)) throw new Error("Open Settings on your computer to change MCP access.");
  return {
    async get(row: McpAccessRow): Promise<unknown> {
      const result = await settings.get(row);
      if (!result.ok) throw new Error(result.message);
      return result.value;
    },
    async remove(row: McpAccessRow, expectedValue: unknown): Promise<void> {
      if (!isAdeAvailable(settings.remove)) throw new Error("Reload Integrations and check project access.");
      const result = await settings.remove({ ...row, expectedValue, expectedAccountUserId: owner ?? undefined });
      if (!result.ok) throw new Error("rejected" in result ? MCP_EDIT_CONFLICT : result.message);
    },
    async set(row: McpAccessRow, value: unknown, expectedValue: unknown): Promise<void> {
      checkMcpSettingSize(value);
      const result = await settings.set({
        ...row, value, expectedValue: expectedValue ?? null, expectedAccountUserId: owner ?? undefined,
      });
      if (!result.ok) throw new Error("rejected" in result ? MCP_EDIT_CONFLICT : result.message);
    },
  };
}
