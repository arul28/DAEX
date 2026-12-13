import fs from "node:fs";
import path from "node:path";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isForeignUncPath, resolveWithinAllowedRoots } from "../shared/utils";

/** Resolve from the trusted worktree, never the runtime process's cwd. */
export function appleWorkspacePath(root: string, input: string, kind: "directory" | "file" = "directory"): string {
  const refusal = "Path escapes the workspace root.";
  if (!input.trim()) throw new AdeExpectedError("Specify a path.", "user");
  if (isForeignUncPath(root, input) || (/^[a-z]:/i.test(input) && !path.isAbsolute(input))
    || (process.platform !== "win32" && input.includes("\\"))) {
    throw new AdeExpectedError(refusal, "user");
  }
  const resolved = resolveWithinAllowedRoots([root], input, refusal);
  const stat = fs.statSync(resolved);
  if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) {
    throw new AdeExpectedError(`Expected a ${kind}: ${input}`, "user");
  }
  return resolved;
}

export async function applePlanWorkspace(
  host: { projectRoot: string | null; resolveLaneRoot?: (laneId: string) => Promise<string | null> },
  laneId: string | null,
): Promise<string> {
  const root = laneId ? await host.resolveLaneRoot?.(laneId) : host.projectRoot;
  if (!root?.trim()) throw new AdeExpectedError(laneId ? `Lane not found: ${laneId}` : "No project folder.", "user");
  return root;
}
