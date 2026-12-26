import type { PendingInputRequest } from "../../../shared/types/chat";

/**
 * The key "Allow for this session" is remembered by, from a card's own
 * provider metadata. Exact: the same command, the same file root or set of
 * files, the same OpenCode action on the same resources. Null for a card with
 * nothing to key, which is then never answered from a grant.
 */
export function sessionApprovalGrantKey(request: PendingInputRequest | null | undefined): string | null {
  const meta = request?.providerMetadata;
  if (!request || !meta) return null;
  if (request.source === "codex") {
    // The command where it runs and with what extra access: the same command
    // asking for more, or somewhere else, is a new question. So is Codex's
    // retry of it without the sandbox (0.179).
    if (typeof meta.command === "string" && meta.command.trim()) {
      return `codex:command:${JSON.stringify([
        meta.command, meta.cwd ?? null, meta.additionalPermissions ?? null, ...(meta.sandboxRetry === true ? ["sandbox-retry"] : []),
      ])}`;
    }
    if (typeof meta.grantRoot === "string" && meta.grantRoot.trim()) return `codex:file_root:${meta.grantRoot}`;
    // Like Codex's own "don't ask again for these files": the same set of files.
    // A list this build could not read whole names no set: a later request may
    // hold a file this one did not show, so never remember or reuse it.
    const paths = Array.isArray(meta.paths) ? meta.paths.filter((entry): entry is string => typeof entry === "string") : [];
    if (paths.length && meta.pathsComplete !== false) return `codex:file_change:${JSON.stringify([...new Set(paths)].sort())}`;
    return null;
  }
  if (request.source === "opencode" && typeof meta.type === "string") {
    if (meta.persistenceSupported !== true) return null;
    // An ask that names no resource names nothing to match: no grant.
    const resources = Array.isArray(meta.resources) ? meta.resources.filter((entry): entry is string => typeof entry === "string") : [];
    if (!resources.length) return null;
    return `opencode:${JSON.stringify([meta.type, [...new Set(resources)].sort()])}`;
  }
  return null;
}

/**
 * The key one tool call's "allow for this chat" is remembered by, for the
 * providers DAEX remembers it for itself (Claude, Cursor, Pi). A shell call is
 * keyed by its exact command, as Codex and Copilot key theirs: allowing
 * `npm test` for the chat never allows `rm -rf`. Any other tool is keyed by
 * its name, so the grant covers that tool for the chat. Null for a shell call
 * with no command, which is then never remembered.
 */
export function toolSessionApprovalKey(toolKey: string, input: unknown, isShell: boolean): string | null {
  if (!isShell) return toolKey;
  const record = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
  const raw = typeof record?.command === "string" ? record.command : typeof record?.cmd === "string" ? record.cmd : "";
  // The text exactly as it runs: trailing whitespace can change what a shell
  // does (`rm build\ ` names `build `), so only emptiness is judged trimmed.
  return raw.trim() ? `${toolKey}:command:${JSON.stringify(raw)}` : null;
}
