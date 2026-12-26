import type { WorkerSandboxConfig } from "../../../../shared/types";

export const DEFAULT_WORKER_SANDBOX_CONFIG: WorkerSandboxConfig = {
  protectedFiles: [
    "\\.env$",
    "\\.env\\.",
    "secrets?\\.json$",
    "credentials\\.json$",
    "\\.pem$",
    "\\.key$",
    "/\\.git/",
  ],
  allowedPaths: ["./"],
};

const CLAUDE_READ_ONLY_NATIVE_TOOLS = [
  "Read",
  "Glob",
  "Grep",
] as const;

export function buildClaudeReadOnlyWorkerAllowedTools(extraToolNames: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of [...CLAUDE_READ_ONLY_NATIVE_TOOLS, ...extraToolNames]) {
    const trimmed = entry.trim();
    if (!trimmed.length || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
