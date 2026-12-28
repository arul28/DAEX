/**
 * The one reading of "which of the provider's own options does this answer
 * mean", for every provider that answers an approval with an option: ACP
 * agents, Muse, Droid, Pi, OpenCode, Cursor, Copilot and Claude.
 *
 * Each provider's options are first normalized to four kinds (`allow_once`,
 * `allow_always`, `reject_once`, `reject_always`), in the order the provider
 * prefers them. Then one set of rules picks:
 *
 * - An explicit pick of an offered option wins, but a decline never selects an
 *   allow, and a reject pick sent beside an accept stays a reject: a
 *   contradictory answer fails closed.
 * - Otherwise `accept_for_session` prefers an "always" allow, `accept` requires
 *   a "once" allow, and `decline` prefers a "once" reject.
 * - With nothing that fits, the answer is null: the caller cancels or denies.
 *   Never a silent approve.
 *
 * `explicitOnly` options (Copilot's whole-site allow, Droid's spec choices,
 * Muse's abort) are answered only when picked by id; no generic button falls
 * back onto them.
 *
 * The full-access gate (`fullAccessAllowOption`) reads the same kinds, so
 * DAEX's own auto-answer can only ever choose an allow.
 */
import type { AgentChatApprovalDecision, PendingInputRequest } from "./types/chat";

export type ProviderOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export type ProviderOption = {
  /** The value the provider expects back (an ACP option id, a Droid `selectedOption`). */
  id: string;
  kind: ProviderOptionKind;
  /** Answered only when picked by id; never a fallback for a generic button. */
  explicitOnly?: boolean;
};

/**
 * An option that switches the agent's mode instead of answering this call
 * (Devin's `switch_bypass`, "Yes, switch to bypass mode"). No card offers it:
 * an approval allows or denies the one call, and modes change in the picker.
 * An id names it (`switch_*`, `change_*`, or one naming bypass/yolo); a label
 * says it in its own words ("switch to … mode", "bypass mode"). A command the
 * label quotes in backticks (Devin's "Yes, allow `mkdir bypass` commands")
 * is the call, not the option, so it never counts.
 */
export function isModeSwitchOption(id: string, label: string): boolean {
  const words = (value: string) => value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const idWords = words(id);
  if (idWords[0] === "switch" || idWords[0] === "change" || idWords.includes("bypass") || idWords.includes("yolo")) return true;
  const labelWords = words(label.replace(/`[^`]*`/g, " "));
  if (!labelWords.includes("mode")) return false;
  return labelWords.some((word) => word === "switch" || word === "change" || word === "bypass" || word === "yolo");
}

export function isAllowOptionKind(kind: ProviderOptionKind): boolean {
  return kind === "allow_once" || kind === "allow_always";
}

/** The decision a picked option stands for: the receipt's word and the grant scope. */
export function decisionForOptionKind(kind: ProviderOptionKind): AgentChatApprovalDecision {
  if (kind === "allow_always") return "accept_for_session";
  if (kind === "allow_once") return "accept";
  return "decline";
}

/**
 * Approval chips and CLI `--option` travel in the original answers. A note
 * cannot grant permission, even when it names an offered option. Keep a
 * typed refusal from older clients that send it only in responseText.
 * Pass the offered options when reading a response that includes text.
 */
export function pickedOptionCandidates(response: {
  answers?: Readonly<Record<string, string | readonly string[]>> | null;
  responseText?: string | null;
}, options: readonly ProviderOption[] = []): string[] {
  const out: string[] = [];
  const text = typeof response.responseText === "string" ? response.responseText.trim() : "";
  if (text && options.some((option) => option.id === text && !isAllowOptionKind(option.kind))) out.push(text);
  for (const value of Object.values(response.answers ?? {})) {
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (typeof entry === "string" && entry.trim()) out.push(entry.trim());
    }
  }
  return out;
}

function firstOfKind<T extends ProviderOption>(options: readonly T[], kind: ProviderOptionKind): T | undefined {
  return options.find((option) => option.kind === kind && !option.explicitOnly);
}

/**
 * The provider option an answer selects, or null when nothing fits (the
 * caller then cancels or denies; it never approves).
 */
export function chooseProviderOption<T extends ProviderOption>(
  options: readonly T[],
  decision: AgentChatApprovalDecision | null | undefined,
  picked?: string | readonly (string | null | undefined)[] | null,
): T | null {
  const resolved = decision ?? "decline";
  if (resolved === "cancel") return null;
  const allowing = resolved === "accept" || resolved === "accept_for_session";
  const candidates = (typeof picked === "string" ? [picked] : picked ?? [])
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  const pickedOptions = candidates
    .map((value) => options.find((option) => option.id === value))
    .filter((option): option is T => option !== undefined);
  // A reject named anywhere in the answer wins: "accept" plus a "Reject"
  // chip is a refusal, never an allow.
  const pickedReject = pickedOptions.find((option) => !isAllowOptionKind(option.kind));
  if (pickedReject) return pickedReject;
  if (allowing && pickedOptions.length) {
    // A one-use pick wins in either order. Two different remembered scopes
    // (for example, Copilot's exact site and its parent) need a fresh choice.
    const once = pickedOptions.find((option) => option.kind === "allow_once");
    if (once) return once;
    const first = pickedOptions[0]!;
    return pickedOptions.every((option) => option.id === first.id) ? first : null;
  }
  if (resolved === "accept_for_session") {
    return firstOfKind(options, "allow_always") ?? firstOfKind(options, "allow_once") ?? null;
  }
  if (resolved === "accept") {
    return firstOfKind(options, "allow_once") ?? null;
  }
  return firstOfKind(options, "reject_once") ?? firstOfKind(options, "reject_always") ?? null;
}

/**
 * The decision an answer really carries once its picks are read: what a
 * receipt records and what a decision-only provider (Claude's canUseTool) is
 * told. A cancel stays a cancel; nothing that fits is a decline.
 */
export function chosenDecision(
  options: readonly ProviderOption[],
  decision: AgentChatApprovalDecision,
  picked?: readonly string[],
): AgentChatApprovalDecision {
  if (decision === "cancel") return decision;
  const chosen = chooseProviderOption(options, decision, picked);
  return chosen ? decisionForOptionKind(chosen.kind) : "decline";
}

/**
 * The option DAEX sends when it answers an approval itself at full access (or
 * for its own internal tools): a "once" allow, else an "always" allow. Never a
 * reject and never the first option blindly; null means show the card.
 */
export function fullAccessAllowOption<T extends ProviderOption>(options: readonly T[]): T | null {
  return firstOfKind(options, "allow_once") ?? firstOfKind(options, "allow_always") ?? null;
}

// ── Each provider's options, normalized ──────────────────────────────────────

/** Claude's tool approval (`buildClaudeToolApprovalOptions`). */
const CLAUDE_KINDS: Readonly<Record<string, ProviderOptionKind>> = {
  allow: "allow_once",
  allow_session: "allow_always",
  deny: "reject_once",
};

/** Copilot's permission card values. The whole-site allow is broader than "this chat", so only a pick sends it. */
const COPILOT_KINDS: Readonly<Record<string, ProviderOption>> = {
  "approve-once": { id: "approve-once", kind: "allow_once" },
  "approve-for-session": { id: "approve-for-session", kind: "allow_always" },
  "approve-parent-domain": { id: "approve-parent-domain", kind: "allow_always", explicitOnly: true },
  reject: { id: "reject", kind: "reject_once" },
};

/** Cursor's permission card values. */
const CURSOR_KINDS: Readonly<Record<string, ProviderOptionKind>> = {
  allow_once: "allow_once",
  allow_always: "allow_always",
  reject_once: "reject_once",
};

/** Pi's approval values (`PI_APPROVAL_ALLOW`, `PI_APPROVAL_ALLOW_SESSION`); a refusal is `{ ok: false }`. */
export const PI_APPROVAL_OPTIONS: readonly ProviderOption[] = [
  { id: "allow", kind: "allow_once" },
  { id: "allow_session", kind: "allow_always" },
];

/** OpenCode's permission replies. */
export const OPENCODE_APPROVAL_OPTIONS: ReadonlyArray<ProviderOption & { id: "once" | "always" | "reject" }> = [
  { id: "once", kind: "allow_once" },
  { id: "always", kind: "allow_always" },
  { id: "reject", kind: "reject_once" },
];

/**
 * Droid's `selectedOption` values, in the order a generic answer prefers them:
 * a remembered allow before raising Droid's whole autonomy level. Spec and
 * mission choices (`proceed_edit`, `proceed_new_session*`, …) are answered only
 * when picked.
 */
export function droidProviderOptions(values: readonly string[]): ProviderOption[] {
  const rank = (value: string): number => {
    if (value === "proceed_once") return 0;
    if (value === "proceed_always") return 1;
    if (value.startsWith("proceed_always")) return 2;
    if (value === "proceed_auto_run") return 3;
    if (value === "cancel") return 4;
    return 5;
  };
  return [...values]
    .sort((a, b) => rank(a) - rank(b))
    .map((value): ProviderOption => {
      if (value === "proceed_once") return { id: value, kind: "allow_once" };
      if (value === "proceed_always" || value === "proceed_auto_run") return { id: value, kind: "allow_always" };
      if (value === "cancel") return { id: value, kind: "reject_once" };
      return value.startsWith("proceed_always") || value.startsWith("proceed_auto_run")
        ? { id: value, kind: "allow_always", explicitOnly: true }
        : { id: value, kind: value.startsWith("proceed") ? "allow_once" : "reject_once", explicitOnly: true };
    });
}

/**
 * Muse's server-minted choices, by their decision and scope, in the order a
 * generic answer prefers them (a session allow before a persistent one).
 * Anything that is neither an approve nor a deny (`abort`) is picked only by id.
 */
export function museProviderOptions(
  choices: ReadonlyArray<{ choiceId: string; decision: string; scope?: string | null }>,
): ProviderOption[] {
  const scopeRank = (scope: string | null | undefined): number => (scope === "once" ? 0 : scope === "session" ? 1 : 2);
  return [...choices]
    .sort((a, b) => scopeRank(a.scope) - scopeRank(b.scope))
    .map((choice): ProviderOption => {
      const decision = String(choice.decision);
      const once = choice.scope === "once";
      if (decision.startsWith("approved")) return { id: choice.choiceId, kind: once ? "allow_once" : "allow_always" };
      if (decision.startsWith("denied")) return { id: choice.choiceId, kind: once && decision === "denied" ? "reject_once" : "reject_always" };
      return { id: choice.choiceId, kind: "reject_always", explicitOnly: true };
    });
}

function fromTable(values: readonly string[], table: Readonly<Record<string, ProviderOptionKind>>): ProviderOption[] {
  return values.flatMap((value) => (Object.prototype.hasOwnProperty.call(table, value) ? [{ id: value, kind: table[value]! }] : []));
}

export function claudeProviderOptions(values: readonly string[]): ProviderOption[] {
  return fromTable(values, CLAUDE_KINDS);
}

export function copilotProviderOptions(values: readonly string[]): ProviderOption[] {
  return values.flatMap((value) => (Object.prototype.hasOwnProperty.call(COPILOT_KINDS, value) ? [COPILOT_KINDS[value]!] : []));
}

export function cursorProviderOptions(values: readonly string[]): ProviderOption[] {
  return fromTable(values, CURSOR_KINDS);
}

const PROVIDER_OPTION_KINDS: ReadonlySet<string> = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);

/** `providerMetadata.optionKinds` as the ACP and Muse cards carry it. */
function optionKindsFromMetadata(value: unknown): ProviderOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
    const id = typeof record?.optionId === "string" ? record.optionId : null;
    const kind = typeof record?.kind === "string" && PROVIDER_OPTION_KINDS.has(record.kind) ? record.kind as ProviderOptionKind : null;
    if (!id || !kind) return [];
    return [{ id, kind, ...(record?.explicitOnly === true ? { explicitOnly: true } : {}) }];
  });
}

export type RequestProviderOption = ProviderOption & { label: string };

/**
 * A card's own options with their kinds, read from the request alone, so a
 * client can draw every choice the provider offers and send it back by id.
 * Also tells where a picked value goes (`answers[questionId]`).
 */
export function requestProviderOptions(
  request: Pick<PendingInputRequest, "source" | "options" | "questions" | "providerMetadata">,
): { questionId: string; options: RequestProviderOption[] } {
  const question = request.questions?.find((entry) => entry.options?.length) ?? null;
  const offered = (question?.options?.length ? question.options : request.options) ?? [];
  const labelOf = (id: string): string => offered.find((option) => option.value === id)?.label ?? id;
  const values = offered.map((option) => option.value);
  const meta = request.providerMetadata;
  let options: ProviderOption[];
  switch (request.source) {
    case "acp":
    case "muse":
      options = optionKindsFromMetadata(meta?.optionKinds);
      break;
    case "claude":
      options = claudeProviderOptions(values);
      break;
    case "copilot":
      options = copilotProviderOptions(values);
      break;
    case "cursor":
      options = cursorProviderOptions(values);
      break;
    case "droid":
      options = droidProviderOptions(values);
      break;
    default:
      options = [];
  }
  return {
    questionId: question?.id ?? "decision",
    options: options
      .filter((option) => values.includes(option.id))
      .map((option) => ({ ...option, label: labelOf(option.id) })),
  };
}
