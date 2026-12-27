import type { PendingInputRequest } from "./types/chat";

/**
 * What "allow for this chat" covers, said plainly on the button. A shell call
 * is remembered by its exact command; any other tool by its name, for the
 * whole chat.
 */
export function toolSessionAllowLabel(toolName: string | null | undefined, isShell: boolean): string | null {
  if (isShell) return "Allow this command for this chat";
  const tool = toolName?.trim();
  return tool ? `Allow ${tool} for this chat` : null;
}

/**
 * What DAEX remembers when an ACP agent offers only a one-time allow
 * (Antigravity, and Devin for its `computer` tool), carried as
 * `providerMetadata.sessionGrant`. The host sets it (`acpSessionGrantFor`), so
 * the card names exactly what the grant covers.
 */
export type AcpSessionGrantScope =
  | { kind: "command" }
  /** Every file the call changes. */
  | { kind: "files"; files: string[] }
  | { kind: "tool"; tool: string }
  /** Every use of the agent's tool that controls the screen, mouse and keyboard. */
  | { kind: "computer" };

export function readAcpSessionGrantScope(meta: Record<string, unknown> | null | undefined): AcpSessionGrantScope | null {
  const grant = meta?.sessionGrant;
  if (!grant || typeof grant !== "object") return null;
  const { kind, files, tool } = grant as { kind?: unknown; files?: unknown; tool?: unknown };
  if (kind === "command" || kind === "computer") return { kind };
  if (kind === "files" && Array.isArray(files) && files.length && files.every((file): file is string => typeof file === "string")) {
    return { kind, files };
  }
  return kind === "tool" && typeof tool === "string" && tool ? { kind, tool } : null;
}

/**
 * The project rule Muse saves when its only lasting choice outlives the chat
 * (`providerMetadata.savesProjectRule`, set by the host), or null. `command` is
 * the command start the rule covers, when Muse named one.
 */
export function readSavedProjectRule(meta: Record<string, unknown> | null | undefined): { command: string | null } | null {
  const rule = meta?.savesProjectRule;
  return rule && typeof rule === "object" ? { command: text((rule as { command?: unknown }).command) } : null;
}

/** The shell tools of Claude and Pi, lowercased: both name them `bash` and `powershell`. */
const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The session-allow button's label for one card, for the providers whose
 * session grant DAEX keys itself (Claude, Cursor, Pi, ACP) and Codex's command
 * grant, and for Muse when its answer saves a project rule. Null for any other
 * card, which keeps its generic label.
 */
export function sessionAllowButtonLabel(request: Pick<PendingInputRequest, "source" | "providerMetadata"> | null | undefined): string | null {
  const meta = request?.providerMetadata;
  if (!request || !meta) return null;
  switch (request.source) {
    case "claude": {
      const tool = text(meta.tool);
      return toolSessionAllowLabel(tool, SHELL_TOOLS.has(tool?.toLowerCase() ?? ""));
    }
    case "cursor":
      return meta.cursorSdk === true ? toolSessionAllowLabel(text(meta.toolName), meta.risk === "shell") : null;
    case "pi": {
      const tool = meta.origin === "approval" ? text(meta.sourceId) : null;
      return tool ? toolSessionAllowLabel(tool, SHELL_TOOLS.has(tool.toLowerCase())) : null;
    }
    case "codex":
      return text(meta.command) ? toolSessionAllowLabel(null, true) : null;
    case "muse": {
      const rule = readSavedProjectRule(meta);
      return rule ? `Always allow ${rule.command ?? "this"} in this project` : null;
    }
    case "acp": {
      const grant = readAcpSessionGrantScope(meta);
      // The card's title already says what the answer is about.
      if (grant?.kind === "computer") return "Allow for this chat";
      if (grant?.kind !== "files") return grant ? toolSessionAllowLabel(grant.kind === "tool" ? grant.tool : null, grant.kind === "command") : null;
      return `Allow changes to ${grant.files.length === 1 ? "this file" : `these ${grant.files.length} files`} for this chat`;
    }
    default:
      return null;
  }
}
