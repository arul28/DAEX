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

import { compareChatMentionRanks } from "./chatMentions";
import { BRAND } from "./brand";
import {
  modelPermissionLabel,
  nativePermissionToCliMode,
  resolveModelPermissionValue,
} from "./modelPermissions";
import {
  decodeMentionConnection,
  decodeMentionModelRef,
  isMentionConnection,
  mentionLaunchFields,
  type MentionModelRefMachine,
} from "./mentionConnection";
import { isOpenCodeConnectionModel } from "./connectionRoute";
import type { ThinkingLevel } from "./types/models";
import { DAEX_CLOUD_WHERE_KEY } from "./whereScope";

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

/** Extra context available at send time when expanding cross-machine or foreign chips. */
export type ModelMentionExpandContext = {
  /** Current computer's machineKey (or DAEX_CLOUD_WHERE_KEY on DAEX Cloud). */
  machineKey?: string | null;
  /**
   * Connected DAEX machines known to have this model/provider (distinguishing
   * online vs offline last-known, respecting `keptSeparate` / `whereAllowsMachine`).
   */
  otherMachines?: readonly MentionModelRefMachine[];
  /**
   * For a pasted `pick.v1.*` bound to another computer, that machine's resolved
   * name and online state when known from the account directory.
   */
  sourceMachine?: MentionModelRefMachine | null;
  /**
   * True when the host's plan switch (`providerPlans.ts`) is off and refuses Chat mode
   * for this bound DAEX Cloud subscription (`claude`/`codex` `account:*`), so
   * expansion emits `daex new cli` instead of `ade new chat --mode chat`.
   */
  cloudCliOnly?: boolean;
};

function isCloudMachineHint(machine: MentionModelRefMachine): boolean {
  return machine.machineKey === DAEX_CLOUD_WHERE_KEY || machine.name === BRAND.CLOUD_NAME;
}

function sanitizeMachineHintName(name: string): string {
  const escaped = name
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .trim();
  return escaped || "another machine";
}

function formatMachineHint(machine: MentionModelRefMachine): string {
  return `${sanitizeMachineHintName(machine.name)} (${machine.online ? "online" : "offline, last-known"})`;
}

function dedupeMachineHints(machines: readonly MentionModelRefMachine[]): MentionModelRefMachine[] {
  const seen = new Set<string>();
  const out: MentionModelRefMachine[] = [];
  for (const machine of machines) {
    const key = machine.machineKey ? `key:${machine.machineKey}` : `name:${machine.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(machine);
  }
  return out;
}

function requestedSettingsClause(
  modelId: string,
  effort: string | null,
  nativePermission: string | null,
): string {
  const parts = [`model (${modelId})`];
  if (effort) parts.push(`thinking level (${effort})`);
  if (nativePermission) parts.push(`permission mode (${nativePermission})`);
  return parts.join(", ");
}

/**
 * Detail for one `<ade-mention kind="model">` block. The block states the exact
 * ids and the flags for the commands an agent uses to start work on another
 * model, or clear cross-machine / sign-in guidance when the model is not signed
 * in on this computer.
 */
export function buildModelMentionDetail(
  mention: ModelMention,
  info: ModelMentionModelInfo | null,
  machineKeyOrContext?: string | null | ModelMentionExpandContext,
): {
  kind: "model";
  id: string;
  title: string;
  attributes: Array<[string, string]>;
  hint: string;
} {
  const ctx: ModelMentionExpandContext = typeof machineKeyOrContext === "string" || machineKeyOrContext == null
    ? { machineKey: machineKeyOrContext ?? null }
    : machineKeyOrContext;
  const machineKey = ctx.machineKey ?? null;
  const bound = isMentionConnection(mention.modelId);
  const pick = bound ? decodeMentionConnection(mention.modelId) : null;
  const ref = bound && !pick ? decodeMentionModelRef(mention.modelId) : null;

  // Unbound cross-machine or not-signed-in model reference (`pick.ref.v1.*`).
  if (ref) {
    const provider = info?.provider ?? ref.harness;
    const displayName = info?.displayName ?? ref.modelId.split("/").pop() ?? ref.modelId;
    const effort = mention.effort && (info == null || info.reasoningTiers === null || info.reasoningTiers.includes(mention.effort))
      ? mention.effort : null;
    const nativePermission = resolveModelPermissionValue(provider, mention.permission);
    const machines = dedupeMachineHints(ctx.otherMachines !== undefined ? ctx.otherMachines : (ref.machines ?? []));
    const hasOffline = machines.some((m) => !m.online);
    const hasCloud = machines.some(isCloudMachineHint);
    const requested = requestedSettingsClause(ref.modelId, effort, nativePermission);
    const attributes: Array<[string, string]> = [
      ["provider", provider],
      ["availability", ref.reason],
      ["effort", effort ?? ""],
      ["permissions", nativePermission ?? ""],
      ["resolved", "false"],
    ];
    if (ref.reason === "other-machine") {
      return {
        kind: "model",
        id: ref.modelId,
        title: displayName,
        attributes,
        hint: [
          `The user tagged ${displayName} (${ref.modelId} on ${modelMentionHarnessLabel(provider)}), which is not signed in on this computer.`,
          machines.length
            ? `Connected machine(s) with this provider: ${machines.map(formatMachineHint).join(", ")}.`
            : "No other connected machine currently reports this provider available.",
          hasOffline
            ? "Offline machines are from last-known cached metadata; do not wake an offline machine unless the user confirms."
            : null,
          `- Check whether the user wants to run on one of those machines (using \`--machine "<name>"\`${hasCloud ? " or `--machine cloud`" : ""}, following DAEX machine approval rules) OR wants to sign in on this computer first (offer to put up a sign-in flow here).`,
          `- Preserve the requested ${requested}. NEVER silently substitute a different model, switch accounts, or bill an unchosen API key.`,
        ].filter(Boolean).join("\n"),
      };
    }
    return {
      kind: "model",
      id: ref.modelId,
      title: displayName,
      attributes,
      hint: [
        `The user tagged ${displayName} (${ref.modelId} on ${modelMentionHarnessLabel(provider)}), which is not signed in on this computer.`,
        machines.length
          ? `Connected machine(s) that report this provider: ${machines.map(formatMachineHint).join(", ")}.`
          : null,
        hasOffline
          ? "Offline machines are from last-known cached metadata; do not wake an offline machine unless the user confirms."
          : null,
        `- Tell the user this model is not signed in on this computer and offer to put up the sign-in card/flow here, or ask if they want to run it on another machine${machines.length ? ` (\`--machine "<name>"\`${hasCloud ? " or `--machine cloud`" : ""}, following DAEX machine approval rules)` : ""} or use a different model.`,
        `- Preserve the requested ${requested}. NEVER silently substitute a different model or bill an unchosen API key.`,
      ].filter(Boolean).join("\n"),
    };
  }

  // A pasted `pick.v1.*` bound to another machine: never emit local launch flags
  // or leak another machine's connection fields; guide the agent clearly instead.
  if (pick && pick.machineKey !== machineKey) {
    const provider = info?.provider ?? pick.harness;
    const displayName = info?.displayName ?? pick.modelId.split("/").pop() ?? pick.modelId;
    const effort = mention.effort && (info == null || info.reasoningTiers === null || info.reasoningTiers.includes(mention.effort))
      ? mention.effort : null;
    const nativePermission = resolveModelPermissionValue(provider, mention.permission);
    const sourceHint: MentionModelRefMachine | null = ctx.sourceMachine
      ?? (pick.machineKey === DAEX_CLOUD_WHERE_KEY
        ? { machineKey: DAEX_CLOUD_WHERE_KEY, name: BRAND.CLOUD_NAME, online: false }
        : null);
    const machines = dedupeMachineHints([
      ...(sourceHint ? [sourceHint] : []),
      ...(ctx.otherMachines ?? []),
    ]);
    const hasOffline = machines.some((m) => !m.online);
    const hasCloud = machines.some(isCloudMachineHint);
    const requested = requestedSettingsClause(pick.modelId, effort, nativePermission);
    return {
      kind: "model",
      id: pick.modelId,
      title: displayName,
      attributes: [
        ["provider", provider],
        ["availability", "other-machine"],
        ["effort", effort ?? ""],
        ["permissions", nativePermission ?? ""],
        ["resolved", "false"],
      ],
      hint: [
        sourceHint
          ? `The user referenced ${displayName} (${pick.modelId} on ${modelMentionHarnessLabel(provider)}), which is bound to ${formatMachineHint(sourceHint)}, not signed in on this computer.`
          : `The user referenced ${displayName} (${pick.modelId} on ${modelMentionHarnessLabel(provider)}), which is bound to another computer, not this one.`,
        machines.length
          ? `Connected machine(s) with this provider: ${machines.map(formatMachineHint).join(", ")}.`
          : null,
        hasOffline
          ? "Offline machines are from last-known cached metadata; do not wake an offline machine unless the user confirms."
          : null,
        `- Check whether the user wants to run on that other machine (using \`--machine "<name>"\`${hasCloud ? " or `--machine cloud`" : ""}, following DAEX machine approval rules) OR wants to sign in / pick a connection on this computer first.`,
        `- Preserve the requested ${requested}. NEVER reuse another machine's connection fields here, NEVER silently substitute a different model, and NEVER bill an unchosen API key.`,
      ].filter(Boolean).join("\n"),
    };
  }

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
  const cloudCliOnly = Boolean(
    ctx.cloudCliOnly
    && pick
    && pick.machineKey === DAEX_CLOUD_WHERE_KEY
    && pick.id.startsWith("account:")
    && (info.provider === "claude" || info.provider === "codex"),
  );
  const instanceId = fields && "instanceId" in fields ? fields.instanceId : undefined;
  const flags = [
    `--provider ${shellQuote(info.provider)}`,
    `--model ${shellQuote(modelId)}`,
    fields ? `--input-json ${shellQuote(JSON.stringify(fields))}` : null,
    effort ? `--reasoning-effort ${shellQuote(effort)}` : null,
    cliPermission ? `--permissions ${shellQuote(cliPermission)}` : null,
  ].filter(Boolean).join(" ");
  const cliFlags = [
    `--provider ${shellQuote(info.provider)}`,
    `--model ${shellQuote(modelId)}`,
    instanceId ? `--instance ${shellQuote(instanceId)}` : null,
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
      cloudCliOnly
        ? `- To have this model do work (the default): \`daex new cli ${cliFlags} --prompt "<task>"\`. On ${BRAND.CLOUD_NAME}, ${info.provider === "codex" ? "ChatGPT/Codex" : "Claude"} subscriptions run only in a tracked CLI session right now.`
        : `- To have this model do work (the default): \`ade new chat --mode chat ${flags} --prompt "<task>"\`. It runs as your subagent in this lane and reports back to you when it finishes.`,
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
  /** Unencoded underlying model id for search (when `modelId` is an opaque `pick.*` token). */
  searchModelId?: string;
  /** User-facing connection/key label for search (e.g. "Work", "Personal"). */
  connectionLabel?: string;
};

/** Each chat provider's display name. */
export const HARNESS_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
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
  /**
   * True when the menu is explicitly in models-only mode (e.g. `@@` shortcut
   * or the Models filter tab). Allows empty and 1-char queries and subtitle
   * matches without requiring the `model ` keyword prefix.
   */
  allowEmptyOrShortQuery?: boolean;
};

function searchableModelIdForRank(model: ComposerModelSuggestion): string | null {
  if (model.searchModelId?.trim()) return model.searchModelId.trim();
  if (isMentionConnection(model.modelId)) {
    return decodeMentionConnection(model.modelId)?.modelId
      ?? decodeMentionModelRef(model.modelId)?.modelId
      ?? null;
  }
  return model.modelId || null;
}

/**
 * Contiguous match for a model search field: exact (0) > prefix / word-prefix
 * (1) > contiguous substring or multi-word prefix match (2). Deliberately never
 * falls back to scattered-character subsequences so queries like `@@opus` or
 * `@@neon` never match unrelated models across `"OpenRouter"` or `"Pi Studio"`.
 */
function matchContiguousModelField(
  haystack: string | null | undefined,
  lowered: string,
  allowTrailingProse = false,
): { score: number; titlePrefixLength: number } | null {
  if (!haystack) return null;
  const target = haystack.trim().toLowerCase();
  if (!target) return null;
  if (!lowered) return { score: 0, titlePrefixLength: 0 };
  if (target === lowered) return { score: 0, titlePrefixLength: 0 };
  if (allowTrailingProse && lowered.startsWith(`${target} `)) {
    return { score: 1, titlePrefixLength: target.length };
  }
  if (target.startsWith(lowered)) return { score: 1, titlePrefixLength: 0 };
  const words = target.split(/[\s/_-]+/).filter(Boolean);
  if (words.some((word) => word.startsWith(lowered))) {
    return { score: 1, titlePrefixLength: 0 };
  }
  if (target.includes(lowered)) return { score: 2, titlePrefixLength: 0 };
  const queryWords = lowered.split(/\s+/).filter(Boolean);
  if (
    queryWords.length > 1
    && queryWords.every((qWord) => words.some((word) => word.startsWith(qWord)))
  ) {
    return { score: 2, titlePrefixLength: 0 };
  }
  return null;
}

/** Ranked model matches with their scores, for the sectioned `@` menu. */
export function rankComposerModelMatches<T extends ComposerModelSuggestion>(
  models: T[],
  rawQuery: string,
  options: ComposerModelRankOptions = {},
): { entries: Array<{ model: T; score: number }>; bestScore: number | null } {
  const query = rawQuery.trim();
  const keyword = /^models?(?:[:\s]+|$)/i.exec(query);
  const effectiveQuery = keyword ? query.slice(keyword[0].length).trim() : query;
  const explicitModelsMode = Boolean(keyword || options.allowEmptyOrShortQuery);
  if (!explicitModelsMode && effectiveQuery.length < MIN_MODEL_QUERY_LENGTH) return { entries: [], bestScore: null };
  const lowered = effectiveQuery.toLowerCase();
  const scored: Array<{ item: { id: string; model: T }; score: number; titlePrefixLength: number }> = [];
  for (const model of models) {
    if (!lowered) {
      scored.push({ item: { id: model.modelId, model }, score: 0, titlePrefixLength: 0 });
      continue;
    }
    // 1. Title match (exact / prefix / word-prefix / contiguous substring / multi-word prefix).
    let match = matchContiguousModelField(model.title, lowered, true);
    // 2. Underlying model id match — NEVER match raw opaque `pick.*` base64 tokens.
    if (!match) {
      const searchableId = searchableModelIdForRank(model);
      const idMatch = matchContiguousModelField(searchableId, lowered);
      if (idMatch) match = { score: Math.max(2, idMatch.score), titlePrefixLength: 0 };
    }
    // 3. In explicit models-only mode (`@@` or `@model ...`), also allow contiguous
    //    subtitle or connection-label hits (ranked strictly below title/id hits).
    if (!match && explicitModelsMode) {
      const subtitleMatch = matchContiguousModelField(model.subtitle, lowered)
        ?? matchContiguousModelField(model.connectionLabel, lowered);
      if (subtitleMatch) match = { score: subtitleMatch.score + 4, titlePrefixLength: 0 };
    }
    if (!match) continue;
    if (!explicitModelsMode && match.score > MAX_MODEL_MATCH_SCORE) continue;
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
