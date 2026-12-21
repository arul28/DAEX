import type { ExternalSessionProvider } from "../../../shared/types";

const UUID_EXTERNAL_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const CLI_EXTERNAL_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/u;

/** The id's shape only: no separators, so it cannot address a path outside the store. */
export function isWellFormedExternalSessionId(provider: ExternalSessionProvider, id: string): boolean {
  const pattern = provider === "claude" || provider === "codex" || provider === "muse"
    ? UUID_EXTERNAL_SESSION_ID
    : CLI_EXTERNAL_SESSION_ID;
  return pattern.test(id.trim());
}

const CLAUDE_CHILD_SESSION_ID = /^([0-9a-f-]{36}):([A-Za-z0-9_-]{1,240})$/iu;

/**
 * A Claude subagent has no session id of its own: its transcript belongs to
 * the session that spawned it. Recovery names it `<parent session id>:<agent id>`.
 */
export function claudeChildSessionId(parentSessionId: string, agentId: string): string {
  return `${parentSessionId}:${agentId}`;
}

/** The parts of a {@link claudeChildSessionId}, or null for any other id. Neither part can hold a path separator. */
export function parseClaudeChildSessionId(id: string | null | undefined): { parentSessionId: string; agentId: string } | null {
  const match = CLAUDE_CHILD_SESSION_ID.exec(id?.trim() ?? "");
  if (!match || !UUID_EXTERNAL_SESSION_ID.test(match[1]!)) return null;
  return { parentSessionId: match[1]!, agentId: match[2]! };
}

/** {@link validateExternalSessionId}, for a recovery lookup: a Claude child id is valid too. */
export function validateRecoverySessionId(provider: ExternalSessionProvider, id: string): string {
  return provider === "claude" && parseClaudeChildSessionId(id) ? id.trim() : validateExternalSessionId(provider, id);
}

/**
 * The check for an id that is listed by exact id or imported. Discoverers join
 * the id into a store path, so an id with a separator could read a file outside
 * the provider's store. Detail lookups use {@link isWellFormedExternalSessionId}.
 */
export function validateExternalSessionId(provider: ExternalSessionProvider, id: string): string {
  const trimmed = id.trim();
  if (provider === "cursor" && trimmed.startsWith("agent-")) {
    throw new Error(
      "cursor external session id is not resumable by cursor-agent; refusing to import SDK-origin transcript.",
    );
  }
  if (!isWellFormedExternalSessionId(provider, trimmed)) {
    throw new Error(
      `${provider} external session id is invalid; refusing to import '${trimmed || "(empty)"}'.`,
    );
  }
  return trimmed;
}
