// Grammar + send-time expansion for composer @-mentions of models.
//
// A model mention names a model, a thinking level, and a permission mode in one
// chip, so a user can write "start an agent in this lane with <chip>" and the
// agent receives the exact ids and CLI flags instead of guessing them.
//
// Token form (what the draft, the transcript, and every surface store):
//
//   @model:<model-id>?effort=<level>&perm=<mode>
//
// `effort` and `perm` are optional. The token is pure text, so copy, paste,
// prompt history and saved drafts keep it with no side table. Like chat
// mentions, the transcript keeps the raw token and only the provider-bound
// prompt text carries the expanded `<ade-mention kind="model">` block.

import { compareChatMentionRanks, scoreChatMentionCandidate } from "./chatMentions";
import {
  modelPermissionLabel,
  nativePermissionToCliMode,
  resolveModelPermissionValue,
} from "./modelPermissions";
import { decodeMentionConnection, isMentionConnection, mentionLaunchFields } from "./mentionConnection";
import { isOpenCodeConnectionModel } from "./connectionRoute";
import type { ThinkingLevel } from "./types/models";

/** Permission modes a model chip can carry. Mirrors `--permissions` on `ade chat create`. */
export const MODEL_MENTION_PERMISSION_MODES = ["default", "auto", "plan", "edit", "full-auto"] as const;
export type ModelMentionPermissionMode = (typeof MODEL_MENTION_PERMISSION_MODES)[number];

/**
 * Label for a stored permission value. `provider` selects the per-provider
 * vocabulary (Claude's "Bypass", OpenCode's "Full auto"); without it the legacy
 * generic labels are used.
 */
export function modelMentionPermissionLabel(mode: string | null | undefined, provider?: string | null): string {
  if (provider) return modelPermissionLabel(provider, mode);
  if (!mode) return "Default";
  return isModelMentionPermissionMode(mode) ? LEGACY_PERMISSION_LABELS[mode] : mode;
}

const LEGACY_PERMISSION_LABELS: Record<ModelMentionPermissionMode, string> = {
  default: "Default",
  auto: "Auto",
  plan: "Plan",
  edit: "Edit",
  "full-auto": "Full access",
};

export function isModelMentionPermissionMode(value: string | null | undefined): value is ModelMentionPermissionMode {
  return typeof value === "string" && (MODEL_MENTION_PERMISSION_MODES as readonly string[]).includes(value);
}

const EFFORT_LABELS: Record<ThinkingLevel, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
  ultracode: "Ultracode",
  persistent: "Persistent",
};

export function modelMentionEffortLabel(effort: string | null | undefined): string {
  if (!effort) return "Default";
  return EFFORT_LABELS[effort as ThinkingLevel] ?? effort;
}

export type ModelMention = {
  modelId: string;
  effort: string | null;
  permission: string | null;
};

export type ParsedModelMention = ModelMention & {
  /** The matched token text. */
  token: string;
  /** Offset of the `@` within the source text. */
  start: number;
  end: number;
};

// Model ids are registry ids such as `opencode/opencode-go/deepseek-v4.1-flash`
// or `anthropic/claude-opus-5`: letters, digits, `.`, `_`, `-`, `/` and `:`.
// An OpenCode id encodes its provider's model id, so it also carries `%`
// (`opencode/openrouter/anthropic%2Fclaude-opus-4.7`); omitting it truncated
// every such chip at the `%`. The query only carries simple `key=value` pairs.
// The token must start at a word boundary so an email or a URL never matches.
const MODEL_ID_CHARS = "A-Za-z0-9._/:%+-";
const MODEL_TOKEN_SOURCE =
  `(?:^|[\\s(\\[{,])@model:([${MODEL_ID_CHARS}]+)(?:\\?([A-Za-z0-9=&._-]+))?`;

// A sentence can end right after a chip ("use @model:x."). The id never ends in
// punctuation, so trailing dots and dashes belong to the prose, not the id.
const TRAILING_PROSE_RE = /[.:-]+$/;

/** Serialize one model mention into its chip/draft token form. */
export function formatModelMentionToken(mention: ModelMention): string {
  const params: string[] = [];
  if (mention.effort) params.push(`effort=${mention.effort}`);
  if (mention.permission) params.push(`perm=${mention.permission}`);
  return `@model:${mention.modelId}${params.length ? `?${params.join("&")}` : ""}`;
}

function parseParams(query: string | undefined): { effort: string | null; permission: string | null } {
  let effort: string | null = null;
  let permission: string | null = null;
  for (const pair of (query ?? "").split("&")) {
    const [key, value] = pair.split("=");
    if (!value) continue;
    if (key === "effort") effort = value;
    else if (key === "perm") permission = value;
  }
  return { effort, permission };
}

/** Find every model token in `text`, in document order. */
export function parseModelMentions(text: string): ParsedModelMention[] {
  if (!text || !text.includes("@model:")) return [];
  const re = new RegExp(MODEL_TOKEN_SOURCE, "g");
  const out: ParsedModelMention[] = [];
  for (const match of text.matchAll(re)) {
    let modelId = match[1]!;
    let query = match[2];
    if (!query) {
      const trimmed = modelId.replace(TRAILING_PROSE_RE, "");
      if (!trimmed) continue;
      modelId = trimmed;
    } else {
      query = query.replace(TRAILING_PROSE_RE, "");
    }
    const { effort, permission } = parseParams(query);
    const token = formatRawToken(modelId, query);
    const tokenStart = (match.index ?? 0) + match[0]!.indexOf("@model:");
    out.push({ modelId, effort, permission, token, start: tokenStart, end: tokenStart + token.length });
  }
  return out;
}

function formatRawToken(modelId: string, query: string | undefined): string {
  return `@model:${modelId}${query ? `?${query}` : ""}`;
}

/** Parse one token such as `@model:x?effort=high`. Null when it is not a model token. */
export function parseModelMentionToken(token: string): ModelMention | null {
  const [first] = parseModelMentions(token.trim());
  return first && first.start === 0 && first.end === token.trim().length
    ? { modelId: first.modelId, effort: first.effort, permission: first.permission }
    : null;
}

/** What the expansion needs to know about the model, from the caller's catalog. */
export type ModelMentionModelInfo = {
  displayName: string;
  /** Chat provider that runs it: claude, codex, opencode, cursor, ... */
  provider: string;
  /** Empty when there are none. Null when this machine has not loaded the catalog. */
  reasoningTiers: readonly string[] | null;
};

/** Short chip label: `DeepSeek V4.1 Flash · High · Full auto`. */
export function modelMentionChipLabel(mention: ModelMention, displayName: string, provider?: string | null): string {
  return [
    displayName,
    mention.effort ? modelMentionEffortLabel(mention.effort) : null,
    modelMentionPermissionLabel(mention.permission, provider),
  ].filter(Boolean).join(" · ");
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9._/:=-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Detail for one `<ade-mention kind="model">` block. The block states the exact
 * ids and the flags for the three commands an agent uses to start work on
 * another model, so the agent copies them instead of guessing.
 */
export function buildModelMentionDetail(
  mention: ModelMention,
  info: ModelMentionModelInfo | null,
  machineKey?: string | null,
): {
  kind: "model";
  id: string;
  title: string;
  attributes: Array<[string, string]>;
  hint: string;
} {
  const bound = isMentionConnection(mention.modelId);
  const pick = bound ? decodeMentionConnection(mention.modelId) : null;
  const fields = pick && pick.machineKey === machineKey && pick.harness === info?.provider
    ? mentionLaunchFields(pick) : null;
  // A pasted registry id names a saved key but cannot prove which revision
  // the person picked. A replacement must not inherit the old chip's consent.
  if (isOpenCodeConnectionModel(mention.modelId) || (bound && !fields)) {
    return {
      kind: "model", id: "unavailable", title: "(connection unavailable)",
      attributes: [["resolved", "false"]],
      hint: "This exact connection cannot be used here. Ask the user to choose again. Do not launch with a different account, key or model.",
    };
  }
  if (!info) {
    return {
      kind: "model",
      id: mention.modelId,
      title: "(unavailable)",
      attributes: [["resolved", "false"]],
      hint:
        `No model with id ${mention.modelId} is available on this machine. `
        + "Do not guess a replacement. Ask the user which model to use.",
    };
  }
  const effort = mention.effort && (info.reasoningTiers === null || info.reasoningTiers.includes(mention.effort))
    ? mention.effort : null;
  // The chip stores the provider's own mode (`bypassPermissions`, `auto-high`).
  // `--permissions` speaks the generic vocabulary, so map it back for the flags.
  const nativePermission = resolveModelPermissionValue(info.provider, mention.permission);
  const cliPermission = nativePermissionToCliMode(info.provider, nativePermission);
  const modelId = pick?.modelId ?? mention.modelId;
  const flags = [
    `--provider ${shellQuote(info.provider)}`,
    `--model ${shellQuote(modelId)}`,
    fields ? `--input-json ${shellQuote(JSON.stringify(fields))}` : null,
    effort ? `--reasoning-effort ${shellQuote(effort)}` : null,
    cliPermission ? `--permissions ${shellQuote(cliPermission)}` : null,
  ].filter(Boolean).join(" ");
  const handoffFlags = [
    `--model ${shellQuote(mention.modelId)}`,
    effort ? `--effort ${shellQuote(effort)}` : null,
    cliPermission ? `--permissions ${shellQuote(cliPermission)}` : null,
  ].filter(Boolean).join(" ");
  const ignored: string[] = [];
  if (mention.effort && !effort) ignored.push(`thinking level "${mention.effort}" (this model does not accept it)`);
  if (mention.permission && !nativePermission) {
    ignored.push(`permission mode "${mention.permission}" (not a ${info.provider} mode)`);
  }
  return {
    kind: "model",
    id: modelId,
    title: info.displayName,
    attributes: [
      ["provider", info.provider],
      ["effort", effort ?? ""],
      ["permissions", nativePermission ?? ""],
    ],
    hint: [
      "The user picked this model, thinking level, and permission mode. Use these exact values.",
      effort && info.reasoningTiers === null
        ? `- Before starting, verify the requested effort with \`daex chat models --provider ${shellQuote(info.provider)} --json\`. The catalog has not loaded here. If the effort is unavailable, report that instead of dropping it.`
        : null,
      `- To have this model do work (the default): \`ade new chat --mode chat ${flags} --prompt "<task>"\`. It runs as your subagent in this lane and reports back to you when it finishes.`,
      !fields && info.provider === "claude"
        ? "- If you are a Claude chat, use your native Agent tool with this model instead; it is a subagent in the same chat."
        : null,
      fields
        ? "- Use this exact connection on this computer only. If the launch fails, stop and report it. Never retry without those fields or use a handoff."
        : `- Only if the user asks to move this chat to the model: \`ade chat handoff <session> ${handoffFlags} --note "<instructions>"\``,
      ignored.length ? `Ignored from the chip: ${ignored.join("; ")}.` : null,
    ].filter(Boolean).join("\n"),
  };
}

/**
 * A model row in an `@` menu. Every surface (desktop, iOS) lists models
 * with the same shape and the same match rule.
 */
export type ComposerModelSuggestion = {
  modelId: string;
  title: string;
  /** Harness and route, e.g. "OpenCode · OpenCode Go". */
  subtitle: string;
  /** Chat runtime provider that runs the model: claude, codex, opencode, … */
  provider?: string;
  reasoningTiers: string[];
  defaultEffort: string | null;
  /** The provider's default permission mode for a fresh chip. */
  defaultPermission?: string;
  // Marks for the `@` menu row (maker logo + harness/route logos).
  modelFamily?: string;
  cliCommand?: string;
  providerModelId?: string;
  openCodeProviderId?: string;
  /** A distinct route key for the right-hand mark, or null when none. */
  routeKey?: string | null;
  routeLabel?: string | null;
};

/** Each chat provider's display name. */
export const HARNESS_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  droid: "Droid",
  pi: "Pi",
  muse: "Muse Code",
  qwen: "Qwen Code",
  kimi: "Kimi",
  grok: "Grok Build",
  copilot: "Copilot",
  devin: "Devin",
  antigravity: "Antigravity",
};

/** The harness that runs a provider group, e.g. "opencode" → "OpenCode". */
export function modelMentionHarnessLabel(group: string): string {
  return HARNESS_LABELS[group] ?? group;
}

/** "Harness · route" subtitle; the route is dropped when it repeats the harness. */
export function modelMentionSubtitle(harness: string, route: string | null | undefined): string {
  const trimmed = route?.trim();
  return trimmed && trimmed !== harness ? `${harness} · ${trimmed}` : harness;
}

const MAX_MODEL_RESULTS = 6;
/** Below this many characters a query is too short to mean a model. */
const MIN_MODEL_QUERY_LENGTH = 2;
/** Exact, prefix, and substring hits only; a subsequence hit is noise here. */
const MAX_MODEL_MATCH_SCORE = 2;

/**
 * Rank model rows for an @ query. A model shows only when the query names it
 * (word-prefix, prefix, or substring of the name, 2+ characters). `@model`
 * alone lists every model, and `@model deep` filters by the rest of the query.
 */
export function rankComposerModelSuggestions<T extends ComposerModelSuggestion>(
  models: T[],
  rawQuery: string,
  limit = MAX_MODEL_RESULTS,
  options: ComposerModelRankOptions = {},
): { rows: T[]; bestScore: number | null } {
  const { entries, bestScore } = rankComposerModelMatches(models, rawQuery, options);
  return { rows: entries.slice(0, Math.max(0, limit)).map((entry) => entry.model), bestScore };
}

export type ComposerModelRankOptions = {
  /**
   * Model ids the user picked recently, most recent first (the model picker's
   * synced recents). Among models that match the query equally well, recent
   * ones lead, newest first, so the route you always pick is the top row
   * instead of one behind "+ N more". A better match still wins: "@de" puts
   * DeepSeek above a recent Claude model that only contains "de".
   */
  recentModelIds?: readonly string[];
};

/** Ranked model matches with their scores, for the sectioned `@` menu. */
export function rankComposerModelMatches<T extends ComposerModelSuggestion>(
  models: T[],
  rawQuery: string,
  options: ComposerModelRankOptions = {},
): { entries: Array<{ model: T; score: number }>; bestScore: number | null } {
  const query = rawQuery.trim();
  const keyword = /^models?(?:[:\s]+|$)/i.exec(query);
  const effectiveQuery = keyword ? query.slice(keyword[0].length).trim() : query;
  if (!keyword && effectiveQuery.length < MIN_MODEL_QUERY_LENGTH) return { entries: [], bestScore: null };
  const lowered = effectiveQuery.toLowerCase();
  const scored: Array<{ item: { id: string; model: T }; score: number; titlePrefixLength: number }> = [];
  for (const model of models) {
    // "opus" names "Claude Opus 5" as surely as "claude" does: a hit at the
    // start of any word in the name counts as a prefix hit.
    const wordPrefix = lowered.length > 0
      && model.title.toLowerCase().split(/[\s/._-]+/).some((word) => word.startsWith(lowered));
    const match = (wordPrefix ? { score: 1, titlePrefixLength: 0 } : null)
      ?? scoreChatMentionCandidate({ title: model.title, subtitle: model.subtitle }, effectiveQuery)
      ?? scoreChatMentionCandidate({ title: model.modelId }, effectiveQuery);
    if (!match) continue;
    if (!keyword && match.score > MAX_MODEL_MATCH_SCORE) continue;
    scored.push({ item: { id: model.modelId, model }, score: match.score, titlePrefixLength: match.titlePrefixLength });
  }
  scored.sort(compareChatMentionRanks);
  const recentRank = new Map<string, number>();
  options.recentModelIds?.forEach((id, index) => {
    if (!recentRank.has(id)) recentRank.set(id, index);
  });
  // Stable: within one match score, recents lead in recency order and the
  // rest keep their rank order.
  const ordered = recentRank.size
    ? [...scored].sort((a, b) =>
      (a.score - b.score)
      || ((recentRank.get(a.item.id) ?? recentRank.size) - (recentRank.get(b.item.id) ?? recentRank.size)))
    : scored;
  return {
    entries: ordered.map((entry) => ({ model: entry.item.model, score: entry.score })),
    bestScore: scored[0]?.score ?? null,
  };
}
