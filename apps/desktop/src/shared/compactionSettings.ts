/**
 * ADE-owned overrides. Missing fields inherit the harness's own defaults.
 * Compaction itself is always on: a chat that cannot compact only overflows.
 * An `enabled: false` saved before that is dropped on read.
 */
export type ProviderCompactionSettings = {
  atTokens?: number | null;
  /** Claude only: where subagents compact. It can only lower the main chat's window. */
  subagentAtTokens?: number | null;
  reserveTokens?: number;
  keepRecentTokens?: number;
  idleMode?: "ask" | "always" | "never";
};

/**
 * The Compact first mode a provider runs with when nothing is stored. Claude
 * has shown the offer since it shipped; every other provider starts at `never`,
 * so nobody who never opened the setting meets one. One definition, read by the
 * brain and by the Settings select, so the shown default and the effective
 * default cannot drift.
 */
export function compactionIdleModeDefault(provider: string | null | undefined): "ask" | "never" {
  return provider === "claude" ? "ask" : "never";
}

export function normalizeCompactionSettings(value: unknown): ProviderCompactionSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const out: ProviderCompactionSettings = {};
  if (raw.atTokens === null) out.atTokens = null;
  if (raw.subagentAtTokens === null) out.subagentAtTokens = null;
  for (const key of ["atTokens", "subagentAtTokens", "reserveTokens", "keepRecentTokens"] as const) {
    const n = raw[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) out[key] = n;
  }
  if (raw.idleMode === "ask" || raw.idleMode === "always" || raw.idleMode === "never") out.idleMode = raw.idleMode;
  return out;
}

/** Claude Code accepts an auto-compact window from 100k to 1M; ADE clamps the same way everywhere it shows it. */
export function claudeCompactWindow(atTokens: number | null | undefined): number | undefined {
  return atTokens != null ? Math.max(100_000, Math.min(1_000_000, atTokens)) : undefined;
}

/**
 * How far below its window Claude auto-compacts: the CLI keeps this many
 * tokens free (its `autocompact_buffer` row). Measured on CLI 2.1.x with the
 * Agent SDK 0.3.310, the same for every model, for a set window and for Auto.
 * Claude reports the real point (`autoCompactThreshold`) in each context
 * snapshot, which replaces this estimate.
 */
const CLAUDE_AUTOCOMPACT_BUFFER_TOKENS = 33_000;

/** The estimated token count where Claude auto-compacts in a window of `windowTokens`. */
export function claudeEstimatedCompactAt(windowTokens: number): number {
  return windowTokens > CLAUDE_AUTOCOMPACT_BUFFER_TOKENS ? windowTokens - CLAUDE_AUTOCOMPACT_BUFFER_TOKENS : windowTokens;
}

export function claudeCompactionSettings(settings: ProviderCompactionSettings): { autoCompactWindow?: number } {
  const window = claudeCompactWindow(settings.atTokens);
  return window !== undefined ? { autoCompactWindow: window } : {};
}

/**
 * A subagent window at or above the main chat's never applies: the SDK only
 * lets a subagent compact earlier than the window it inherits. Unknown when
 * the main chat is on Auto, whose window depends on the model.
 */
export function claudeSubagentWindowIneffective(settings: ProviderCompactionSettings): boolean {
  const main = claudeCompactWindow(settings.atTokens);
  const subagent = claudeCompactWindow(settings.subagentAtTokens);
  return main !== undefined && subagent !== undefined && subagent >= main;
}

/**
 * OpenAI bills a whole request at 2x once its prompt passes this many tokens
 * (GPT-5.4 and later; see the long-context tiers in `usagePricing.ts`).
 */
export const OPENAI_LONG_CONTEXT_PRICING_TOKENS = 272_000;

/**
 * Where a Codex chat on Auto compacts when its model's window reaches past
 * the 2x line: 32k below it, room for one turn's tool output to land before
 * the next request would cross.
 */
export const CODEX_DEFAULT_AUTO_COMPACT_TOKENS = 240_000;

/**
 * The compaction point DAEX sets when the person left "Compact at" on Auto,
 * or undefined to leave the harness's own default.
 *
 * Only Codex needs one. Left alone it compacts near 95% of the window, and on
 * a ~475k window that ran most of a long chat's tokens past 272k, every one of
 * them billed at twice the rate against the weekly quota. A window DAEX does
 * not know gets the same point, since it may well reach past the line. A
 * known window at or under the line keeps Codex's default: a limit above a
 * small window would never fire. Claude (flat pricing on its long windows,
 * and a 100k floor on the window it accepts), Copilot (per request) and
 * Pi/OpenCode (a reserve, not a point) have no cliff this can guard.
 */
export function defaultAutoCompactAtTokens(provider: string | null | undefined, windowTokens: number | null | undefined): number | undefined {
  if (provider !== "codex") return undefined;
  if (typeof windowTokens !== "number" || !Number.isFinite(windowTokens) || windowTokens <= 0) return CODEX_DEFAULT_AUTO_COMPACT_TOKENS;
  if (windowTokens <= OPENAI_LONG_CONTEXT_PRICING_TOKENS) return undefined;
  return CODEX_DEFAULT_AUTO_COMPACT_TOKENS;
}

/**
 * Codex's `model_auto_compact_token_limit` for a thread: the person's
 * "Compact at" when set (never above the window), else the default above.
 */
export function codexAutoCompactTokenLimit(
  settings: ProviderCompactionSettings,
  windowTokens: number | null | undefined,
): { tokens: number; source: "setting" | "default" } | undefined {
  if (settings.atTokens) {
    return { tokens: windowTokens ? Math.min(settings.atTokens, windowTokens) : settings.atTokens, source: "setting" };
  }
  const fallback = defaultAutoCompactAtTokens("codex", windowTokens);
  return fallback !== undefined ? { tokens: fallback, source: "default" } : undefined;
}

/**
 * The settings a running process was started with. Only fields the provider's
 * process reads count, so changing `idleMode` (a send-time choice) never
 * restarts a runtime. Codex's thread limit also follows the model's window
 * on Auto (`codexAutoCompactTokenLimit`), so a move onto a window past the
 * 2x line picks the guard up.
 */
export function compactionRuntimeSignature(
  provider: string,
  settings: ProviderCompactionSettings,
  windowTokens?: number | null,
): string {
  switch (provider) {
    case "claude": return JSON.stringify([claudeCompactWindow(settings.atTokens), claudeCompactWindow(settings.subagentAtTokens)]);
    case "codex": return JSON.stringify([codexAutoCompactTokenLimit(settings, windowTokens)?.tokens]);
    case "copilot": return JSON.stringify([settings.atTokens]);
    case "pi":
    case "opencode": return JSON.stringify([settings.reserveTokens, settings.keepRecentTokens]);
    default: return "";
  }
}
