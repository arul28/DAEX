/**
 * Shared token-usage parsers for provider CLI invocations (`codex exec --json`
 * and `claude -p --output-format json`).
 *
 * Both normalize `inputTokens` to **uncached** input so every caller agrees:
 * Codex reports `input_tokens` including `cached_input_tokens`, so cached reads
 * are subtracted out; Claude already reports `input_tokens` uncached.
 */

export type CliTokenUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
};

export function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

/** Claude `-p --output-format json` result object carrying `usage`. */
export function extractClaudeCliUsage(stdout: string): CliTokenUsage | null {
  let found: CliTokenUsage | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const usage = parsed.usage && typeof parsed.usage === "object" ? parsed.usage as Record<string, unknown> : null;
      if (!usage) continue;
      if (parsed.type !== undefined && parsed.type !== "result") continue;
      found = {
        inputTokens: tokenCount(usage.input_tokens),
        outputTokens: tokenCount(usage.output_tokens),
        cacheReadTokens: tokenCount(usage.cache_read_input_tokens),
      };
    } catch {
      // Non-JSON status lines in CLI stdout are expected and ignored.
      continue;
    }
  }
  return found;
}

/**
 * `codex exec --json` JSONL: the last `turn.completed` event's `usage`, with
 * `cached_input_tokens` subtracted from `input_tokens`.
 */
export function extractCodexExecUsage(jsonl: string): CliTokenUsage | null {
  let usage: CliTokenUsage | null = null;
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>;
      if (event.type !== "turn.completed") continue;
      const raw = event.usage && typeof event.usage === "object" ? event.usage as Record<string, unknown> : null;
      if (!raw) continue;
      const input = tokenCount(raw.input_tokens);
      const cached = tokenCount(raw.cached_input_tokens);
      usage = {
        inputTokens: input == null ? null : Math.max(0, input - (cached ?? 0)),
        outputTokens: tokenCount(raw.output_tokens),
        cacheReadTokens: cached,
      };
    } catch {
      // Non-JSON status lines in CLI stdout are expected and ignored.
      continue;
    }
  }
  return usage;
}
