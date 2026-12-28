import fs from "node:fs";
import path from "node:path";
import type { WorkspacePolicy } from "../../../../desktop/src/shared/types/workspaceSync";
import { parseWorkspacePath } from "../../../../desktop/src/main/services/remoteWork/workspaceApplyPath";

/**
 * Read from the source machine only. A checkout, a tool's arguments and the
 * other computer cannot opt a user into sending their ignored files.
 */
export function readWorkspaceGrants(home: string, laneId: string, machineKey: string): WorkspacePolicy | undefined {
  const file = path.join(home, "remote-work", "grants.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const invalid = () => new Error("Check the workspace grants in " + file + ". No files were sent.");
  if (!stat.isFile() || stat.size > 256 * 1024) throw invalid();
  let rows: unknown;
  try {
    rows = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(rows)) throw invalid();
  const matches = rows.filter((row) => row?.laneId === laneId && row?.machineKey === machineKey);
  if (!matches.length) return undefined;
  if (matches.length !== 1) throw invalid();
  const paths = (list: unknown) => {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > 128) throw invalid();
    for (const name of list) {
      if (typeof name !== "string" || name !== name.trim()) throw invalid();
      try { parseWorkspacePath(name); } catch { throw invalid(); }
    }
    return [...new Set<string>(list)].sort();
  };
  return { privateFiles: paths(matches[0].privateFiles), artifacts: paths(matches[0].artifacts) };
}
