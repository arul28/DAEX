import { getModelById } from "./modelRegistry";

export type ClaudeCliModelAlias =
  | "claude-fable-5-2"
  | "claude-fable-5-1"
  | "claude-opus-5-6"
  | "claude-opus-5-5"
  | "claude-opus-5"
  | "claude-sonnet-5-6"
  | "claude-sonnet-5-5"
  | "claude-sonnet-5"
  | "claude-haiku-5-5";

export const CLAUDE_CLI_MODEL_ALIAS_MAP: Readonly<Record<string, ClaudeCliModelAlias>> = {
  "claude-fable-5-2": "claude-fable-5-2",
  "anthropic/claude-fable-5-2": "claude-fable-5-2",
  "anthropic/claude-fable-5-2-api": "claude-fable-5-2",
  fable: "claude-fable-5-1",
  "fable-5.1": "claude-fable-5-1",
  "fable-5-1": "claude-fable-5-1",
  "fable-5": "claude-fable-5-1",
  "fable-5.0": "claude-fable-5-1",
  "claude-fable-5-1": "claude-fable-5-1",
  "anthropic/claude-fable-5-1": "claude-fable-5-1",
  "anthropic/claude-fable-5-1-api": "claude-fable-5-1",
  "claude-fable-5": "claude-fable-5-1",
  "anthropic/claude-fable-5": "claude-fable-5-1",
  "anthropic/claude-fable-5-api": "claude-fable-5-1",
  opus: "claude-opus-5-6",
  "opus-5.6": "claude-opus-5-6",
  "opus-5-6": "claude-opus-5-6",
  "claude-opus-5-6": "claude-opus-5-6",
  "anthropic/claude-opus-5-6": "claude-opus-5-6",
  "anthropic/claude-opus-5-6-api": "claude-opus-5-6",
  "opus-5.5": "claude-opus-5-5",
  "opus-5-5": "claude-opus-5-5",
  "claude-opus-5-5": "claude-opus-5-5",
  "anthropic/claude-opus-5-5": "claude-opus-5-5",
  "anthropic/claude-opus-5-5-api": "claude-opus-5-5",
  "opus-5": "claude-opus-5",
  "opus-5.0": "claude-opus-5",
  "opus-5-0": "claude-opus-5",
  "claude-opus-5": "claude-opus-5",
  "anthropic/claude-opus-5": "claude-opus-5",
  "anthropic/claude-opus-5-api": "claude-opus-5",
  "opus-4.8": "claude-opus-5",
  "opus-4-8": "claude-opus-5",
  "opus-4.8-1m": "claude-opus-5",
  "opus-4.8[1m]": "claude-opus-5",
  "opus-4-8-1m": "claude-opus-5",
  "claude-opus-4-8": "claude-opus-5",
  "claude-opus-4-8-1m": "claude-opus-5",
  "claude-opus-4-8[1m]": "claude-opus-5",
  "anthropic/claude-opus-4-8": "claude-opus-5",
  "anthropic/claude-opus-4-8-1m": "claude-opus-5",
  "anthropic/claude-opus-4-8-api": "claude-opus-5",
  "opus-4-7": "claude-opus-5",
  "claude-opus-4-7": "claude-opus-5",
  "anthropic/claude-opus-4-7": "claude-opus-5",
  "anthropic/claude-opus-4-7-api": "claude-opus-5",
  "opus[1m]": "claude-opus-5",
  "opus-1m": "claude-opus-5",
  "opus-4-7-1m": "claude-opus-5",
  "claude-opus-4-7[1m]": "claude-opus-5",
  "claude-opus-4-7-1m": "claude-opus-5",
  "anthropic/claude-opus-4-7-1m": "claude-opus-5",
  sonnet: "claude-sonnet-5-6",
  "sonnet-5.6": "claude-sonnet-5-6",
  "sonnet-5-6": "claude-sonnet-5-6",
  "claude-sonnet-5-6": "claude-sonnet-5-6",
  "anthropic/claude-sonnet-5-6": "claude-sonnet-5-6",
  "anthropic/claude-sonnet-5-6-api": "claude-sonnet-5-6",
  "sonnet-5.5": "claude-sonnet-5-5",
  "sonnet-5-5": "claude-sonnet-5-5",
  "claude-sonnet-5-5": "claude-sonnet-5-5",
  "anthropic/claude-sonnet-5-5": "claude-sonnet-5-5",
  "anthropic/claude-sonnet-5-5-api": "claude-sonnet-5-5",
  "sonnet-5": "claude-sonnet-5",
  "claude-sonnet-5": "claude-sonnet-5",
  "anthropic/claude-sonnet-5": "claude-sonnet-5",
  "anthropic/claude-sonnet-5-api": "claude-sonnet-5",
  "sonnet-4-6": "claude-sonnet-5",
  "sonnet-4-5": "claude-sonnet-5",
  "claude-sonnet-4-6": "claude-sonnet-5",
  "claude-sonnet-4-5": "claude-sonnet-5",
  "claude-sonnet-4-5-20241022": "claude-sonnet-5",
  "anthropic/claude-sonnet-4-6": "claude-sonnet-5",
  "anthropic/claude-sonnet-4-6-api": "claude-sonnet-5",
  haiku: "claude-haiku-5-5",
  "haiku-5.5": "claude-haiku-5-5",
  "haiku-5-5": "claude-haiku-5-5",
  "claude-haiku-5-5": "claude-haiku-5-5",
  "anthropic/claude-haiku-5-5": "claude-haiku-5-5",
  "anthropic/claude-haiku-5-5-api": "claude-haiku-5-5",
  "haiku-4.5": "claude-haiku-5-5",
  "haiku-4-5": "claude-haiku-5-5",
  "claude-haiku-4-5": "claude-haiku-5-5",
  "claude-haiku-4-5-20251001": "claude-haiku-5-5",
  "anthropic/claude-haiku-4-5": "claude-haiku-5-5",
  "anthropic/claude-haiku-4-5-api": "claude-haiku-5-5",
};

/** A versioned Claude name: `anthropic/claude-opus-5-6-api`, `claude-opus-6`, `opus-5.6`, dated, `-1m` or `[1m]`. */
const VERSIONED_CLAUDE_MODEL = /^(?:anthropic\/)?(?:claude-)?(fable|opus|sonnet|haiku)-(\d{1,2})(?:[-.](\d{1,2}))?(-\d{8})?(?:-api)?(-1m|\[1m\])?$/;

/** The model a longer name holds, as Bedrock and Vertex spell it: `us.anthropic.claude-opus-6-v1:0`, `claude-opus-6@20270101`. */
const NAMED_CLAUDE_MODEL = /(fable|opus|sonnet|haiku)-(\d{1,2})(?:[-.](\d{1,2}))?(?!\d)/;

/** The newest generation of each family this build has a row for, as major * 100 + minor. */
const NEWEST_KNOWN_CLAUDE_GENERATION: ReadonlyMap<string, number> = Object.values(CLAUDE_CLI_MODEL_ALIAS_MAP)
  .reduce((newest, model) => {
    const [, family = "", major, minor] = VERSIONED_CLAUDE_MODEL.exec(model) ?? [];
    return newest.set(family, Math.max(newest.get(family) ?? 0, Number(major) * 100 + Number(minor ?? 0)));
  }, new Map<string, number>());

/**
 * The wire id of a Claude model released after this build (another vendor's
 * spelling of one stays as written), or null for any other name. A newer app
 * can ask a computer on an older build for such a model; it runs under its own
 * id, and Claude refuses it out loud if it can't. Matching it to the nearest
 * known row would answer on an older model without a word.
 */
function newerClaudeCliModelId(model: string | null | undefined): string | null {
  const raw = String(model ?? "").trim();
  const versioned = VERSIONED_CLAUDE_MODEL.exec(raw.toLowerCase());
  const match = versioned ?? NAMED_CLAUDE_MODEL.exec(raw.toLowerCase());
  if (!match) return null;
  const [, family = "", major, minor, date = "", context = ""] = match;
  if (Number(major) * 100 + Number(minor ?? 0) <= (NEWEST_KNOWN_CLAUDE_GENERATION.get(family) ?? 0)) return null;
  if (!versioned) return raw;
  return `claude-${family}-${major}${minor ? `-${minor}` : ""}${date}${context ? "[1m]" : ""}`;
}

export function resolveClaudeCliModelAlias(
  model: string | null | undefined,
  emptyFallback: string | null,
): string | null {
  const raw = String(model ?? "").trim();
  const normalized = raw.toLowerCase();
  if (!normalized.length) return emptyFallback;

  const mapped = CLAUDE_CLI_MODEL_ALIAS_MAP[normalized];
  if (mapped) return mapped;

  // Anything the registry knows — including models the model manifest added
  // after this build shipped — resolves to its own wire id instead of being
  // snapped to the nearest family below.
  const known = getModelById(raw);
  if (known?.providerRoute === "claude-cli") return known.providerModelId;

  const newer = newerClaudeCliModelId(raw);
  if (newer) return newer;

  if (/fable[\s._-]*5[._-]2/.test(normalized)) return "claude-fable-5-2";
  if (normalized.includes("fable")) return "claude-fable-5-1";
  // A generation-qualified Sonnet id resolves to the generation it names: only
  // the unqualified `sonnet` takes the newest row. Without this a dated
  // Sonnet 5 id (`claude-sonnet-5-20260501`) would snap forward and run a
  // different model than the caller asked for.
  if (normalized.includes("sonnet-5-6") || normalized.includes("sonnet-5.6")) return "claude-sonnet-5-6";
  if (normalized.includes("sonnet-5-5") || normalized.includes("sonnet-5.5")) return "claude-sonnet-5-5";
  if (normalized.includes("sonnet-5")) return "claude-sonnet-5";
  if (normalized.includes("sonnet")) return "claude-sonnet-5-6";
  if (
    normalized.includes("opus-5-6")
    || normalized.includes("opus-5.6")
    || normalized.includes("opus 5.6")
  ) {
    return "claude-opus-5-6";
  }
  if (
    normalized.includes("opus-5-5")
    || normalized.includes("opus-5.5")
    || normalized.includes("opus 5.5")
  ) {
    return "claude-opus-5-5";
  }
  if (normalized.includes("opus-5") || normalized.includes("opus 5")) return "claude-opus-5";
  if (normalized.includes("opus")) return "claude-opus-5";
  if (normalized.includes("haiku")) return "claude-haiku-5-5";

  // Preserve custom IDs for forward compatibility.
  return raw;
}

// Each 5.6 model's predecessor (the 5.5 rows' `successorId` in modelRegistry.ts).
const CLAUDE_REPLACED_MODEL_FALLBACKS: Readonly<Record<string, ClaudeCliModelAlias>> = {
  "claude-opus-5-6": "claude-opus-5-5",
  "claude-sonnet-5-6": "claude-sonnet-5-5",
};

/**
 * The model a 5.6 chat falls back to when its account cannot run 5.6: the
 * 5.5 model it replaced. Passed to Claude Code as its fallback model, so it
 * answers on it, and says so, instead of failing every turn. Null for every
 * other model: they fail as before.
 */
export function claudeReplacedModelFallback(cliModel: string | null | undefined): ClaudeCliModelAlias | null {
  return CLAUDE_REPLACED_MODEL_FALLBACKS[String(cliModel ?? "").trim().toLowerCase()] ?? null;
}
