import { useCallback, useEffect, useRef, useState } from "react";
import { accountReadStamp, isAccountReadCurrent } from "../../../state/accountScopedStorage";
import { useAccountUserId } from "../../../lib/account";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { captureProblem } from "../../../../shared/sentry/capture";
import { plainErrorText } from "../../../lib/plainError";
import type { AccountSettingRow } from "../../../../shared/types/accountSettings";
import {
  DEFAULT_MCP_PROJECT_ACCESS, MCP_PROJECT_ACCESS_KEY, mcpAccessRow, readMcpProjectAccess,
  type McpProjectAccess,
} from "../../../../shared/mcpProjectAccess";
import {
  MCP_OFF_SETTING_KEY, MCP_SERVERS_SETTING_KEY, normalizeMcpOffList, normalizeMcpRegistry,
} from "../../../../shared/mcpRegistry";
import { isPendingMcpRegistration, MCP_EDIT_CONFLICT } from "../../../../shared/mcpRegistration";
import { mcpSettingsStore } from "./mcpSettingsStore";

/**
 * A projection of account settings only. No credentials, provider scans, device
 * calls or connection checks. Index once per change, never once per project.
 */
export function indexMcpSettings(rows: readonly AccountSettingRow[]) {
  const byKey = new Map<string, unknown>();
  for (const row of rows) {
    if (row.key === MCP_SERVERS_SETTING_KEY || row.key === MCP_OFF_SETTING_KEY
      || row.key.endsWith(`.${MCP_OFF_SETTING_KEY}`) || row.key.startsWith(MCP_PROJECT_ACCESS_KEY)) {
      byKey.set(`${row.scope}\0${row.key}`, row.value);
    }
  }
  const get = (scope: string, key: string) => byKey.get(`${scope}\0${key}`);
  const rawServers = get("all", MCP_SERVERS_SETTING_KEY);
  return {
    get, rawServers,
    servers: normalizeMcpRegistry(rawServers).filter((server) => !isPendingMcpRegistration(server)),
    access: (keys: readonly string[], unproven?: readonly string[]) => readMcpProjectAccess(get, keys, unproven) ?? DEFAULT_MCP_PROJECT_ACCESS,
    off: (keys: readonly string[]) => {
      for (const key of keys) {
        const value = get(key, MCP_OFF_SETTING_KEY);
        if (value != null) return normalizeMcpOffList(value);
      }
      return [];
    },
  };
}

export type McpSettingsIndex = ReturnType<typeof indexMcpSettings>;

async function readProjectMcpSettings() {
  const settings = window.ade?.accountSettings;
  if (!isAdeAvailable(settings?.list)) throw new Error("Open Settings on your computer to view MCP connections.");
  const result = await settings.list();
  if (!result.ok) throw new Error(result.message);
  return indexMcpSettings(result.value);
}

export function useProjectMcpSettings() {
  const owner = useAccountUserId();
  const generation = useRef(0);
  const invalidate = useCallback(() => { generation.current += 1; }, []);
  const [snapshot, setSnapshot] = useState<{ owner: string | null; index: McpSettingsIndex } | null>(null);
  const index = snapshot?.owner === owner ? snapshot.index : null;
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    const stamp = accountReadStamp();
    const request = ++generation.current;
    try {
      const latest = await readProjectMcpSettings();
      if (generation.current !== request || !isAccountReadCurrent(stamp)) return;
      setSnapshot({ owner, index: latest });
      setError(null);
    } catch (cause) {
      if (generation.current !== request || !isAccountReadCurrent(stamp)) return;
      captureProblem("mcp_project_read_failed", { fingerprint: ["mcp_registry", "project_read"] });
      setError(plainErrorText(cause, "Couldn’t read project connections."));
    }
  }, [owner]);
  useEffect(() => {
    setSnapshot(null);
    setError(null);
    void refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settings = window.ade?.accountSettings;
    const stop = isAdeAvailable(settings?.onChanged) && settings.onChanged(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 200);
    });
    return () => { invalidate(); clearTimeout(timer); if (typeof stop === "function") stop(); };
  }, [invalidate, owner, refresh]);
  const save = async (projectKeys: readonly string[], access: McpProjectAccess, original: McpSettingsIndex) => {
    const stamp = accountReadStamp();
    const row = mcpAccessRow(projectKeys[0] ?? "");
    if (!row) throw new Error("Publish this project before choosing connections.");
    // Do not commit a draft made against renamed/removed accounts or an
    // inherited rule that changed on another machine. The conditional write
    // below also guards the primary row during the final settings round trip.
    const latest = await readProjectMcpSettings();
    if (!isAccountReadCurrent(stamp)) throw new Error(MCP_EDIT_CONFLICT);
    if (JSON.stringify(original.servers) !== JSON.stringify(latest.servers)
      || JSON.stringify(original.access(projectKeys)) !== JSON.stringify(latest.access(projectKeys))) {
      await refresh();
      throw new Error(MCP_EDIT_CONFLICT);
    }
    await mcpSettingsStore(owner).set(row, access, original.get(row.scope, row.key));
    if (isAccountReadCurrent(stamp)) await refresh();
  };
  return { owner, index, error, refresh, save };
}
