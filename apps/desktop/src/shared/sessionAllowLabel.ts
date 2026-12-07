import type { PendingInputRequest } from "./types/chat";
import { PI_SHELL_TOOLS } from "./piTools";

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

const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", ...PI_SHELL_TOOLS]);

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The session-allow button's label for one card, for the providers whose
 * session grant DAEX keys itself (Claude, Cursor, Pi) and Codex's command
 * grant. Null for any other card, which keeps its generic label.
 */
export function sessionAllowButtonLabel(request: PendingInputRequest | null | undefined): string | null {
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
    default:
      return null;
  }
}
