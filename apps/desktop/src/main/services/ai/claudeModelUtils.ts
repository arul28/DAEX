import { resolveClaudeCliModelAlias } from "../../../shared/claudeCliModels";

/**
 * Normalize arbitrary Claude model strings into CLI-safe values accepted by
 * Claude Code (`claude-fable-5-2`, `claude-fable-5-1`, `claude-opus-5-6`, `claude-opus-5-5`, `claude-opus-5`,
 * `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-sonnet-5`, `claude-haiku-5-5`) where possible. Retired Opus 4.8 ids resolve to Opus 5,
 * and retired Haiku 4.5 ids to Haiku 5.5.
 */
export function resolveClaudeCliModel(model: string | null | undefined): string {
  return resolveClaudeCliModelAlias(model, "claude-sonnet-5") ?? "claude-sonnet-5";
}
