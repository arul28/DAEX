/**
 * The per-message actions a chat's agent offers under the effort levels:
 * features DAEX has its own screens for (the team board, workflow cards, the
 * Goal card, a review run), started the way the agent itself starts them.
 *
 * An action is text in the draft, as Claude's Ultrathink is: a command the
 * agent reads at the start of the message (`/swarm `) or a keyword it reads
 * anywhere (`ultracode`). The draft is the only state, so typing the command
 * by hand turns the chip on, and sending clears it with the draft. A message
 * starts with at most one command, so command actions replace each other.
 *
 * The desktop, web and iPhone composers read this one table. The iPhone's
 * copy, `apps/ios/ADE/Views/Work/WorkMessageActionsCatalog.swift`, is written
 * from it by `apps/desktop/scripts/generate-ios-message-actions.mjs` (CI checks
 * that it is current).
 */

import { providerDisplayName } from "./pendingInputLabels";
import { chatProfileFor, isProfileProvider } from "./providerCapabilities";
import { isSupported, profileKey } from "./providerSupport";

export type ComposerMessageActionId =
  | "swarm"
  | "boost"
  | "teamwork"
  | "workflow"
  | "batch"
  | "review"
  | "goal";

/** How the action reaches the agent: a leading command, or a keyword anywhere. */
export type ComposerMessageActionTrigger =
  | { kind: "command"; command: string }
  | { kind: "keyword"; keyword: string };

export type ComposerMessageAction = {
  id: ComposerMessageActionId;
  label: string;
  /** One short line (it never wraps): what the agent does differently. */
  description: string;
  trigger: ComposerMessageActionTrigger;
  /** Shown but not usable here: the short reason. */
  unavailableReason: string | null;
  /** On for every message by a chat setting (it cannot be switched off here): why. */
  lockedReason: string | null;
};

const command = (name: string): ComposerMessageActionTrigger => ({ kind: "command", command: `/${name}` });

type ActionRow = Omit<ComposerMessageAction, "unavailableReason" | "lockedReason">;

const GOAL: ActionRow = {
  id: "goal",
  label: "Goal",
  description: "Works until your goal is met.",
  trigger: command("goal"),
};

/** Each agent's actions, in the order the box shows them; Goal ends every list. */
const PROVIDER_ACTIONS: Readonly<Record<string, readonly ActionRow[]>> = {
  antigravity: [
    { id: "swarm", label: "Swarm", description: "A team of agents. Uses a lot of quota.", trigger: command("swarm") },
    { id: "boost", label: "Boost", description: "Extra agents for a hard task.", trigger: command("boost") },
    { id: "teamwork", label: "Teamwork", description: "A team takes on a large project.", trigger: command("teamwork") },
    { id: "workflow", label: "Workflow", description: "A script splits the work across agents.", trigger: command("run-workflow") },
  ],
  claude: [
    { id: "workflow", label: "Workflow", description: "Runs as a workflow of many agents.", trigger: { kind: "keyword", keyword: "ultracode" } },
    { id: "batch", label: "Batch", description: "Background agents each open a PR.", trigger: command("batch") },
  ],
  codex: [
    { id: "review", label: "Review", description: "Reviews this lane's changes.", trigger: command("review") },
  ],
};

/** Actions a chat's effort turns on for every message (Claude's Ultracode runs each one as a workflow). */
export const MESSAGE_ACTION_EFFORT_LOCKS: readonly {
  provider: string;
  id: ComposerMessageActionId;
  effort: string;
  reason: string;
}[] = [
  { provider: "claude", id: "workflow", effort: "ultracode", reason: "On: the effort is Ultracode." },
];

function lockedReasonFor(provider: string, id: ComposerMessageActionId, effort: string | null | undefined): string | null {
  return MESSAGE_ACTION_EFFORT_LOCKS.find((lock) => lock.provider === provider && lock.id === id && lock.effort === effort)?.reason ?? null;
}

/** The actions for a chat's agent, in the order the box shows them. */
export function composerMessageActionsFor(
  provider: string | null | undefined,
  options: { effort?: string | null } = {},
): ComposerMessageAction[] {
  const key = profileKey(provider);
  if (!isProfileProvider(key)) return [];
  const goalsSupported = isSupported(chatProfileFor(key).goals);
  return [...(PROVIDER_ACTIONS[key] ?? []), GOAL].map((row) => ({
    ...row,
    unavailableReason: row.id === "goal" && !goalsSupported ? `${providerDisplayName(key)} has no goals yet.` : null,
    lockedReason: lockedReasonFor(key, row.id, options.effort),
  }));
}

// ── Draft text ──────────────────────────────────────────────────────────────

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function leadingCommandPattern(commandText: string): RegExp {
  return new RegExp(`^(\\s*)${escapeRegExp(commandText)}(?=\\s|$)`, "i");
}

/** The keyword as a word of its own: never inside `ultracode-style` or `xultracode`. */
function keywordPattern(keyword: string, flags = "i"): RegExp {
  return new RegExp(`(?<![\\w-])${escapeRegExp(keyword)}(?![\\w-])`, flags);
}

/** Whether the draft already carries the action (typed or added by its chip). */
export function draftHasMessageAction(draft: string, action: Pick<ComposerMessageAction, "trigger">): boolean {
  return action.trigger.kind === "command"
    ? leadingCommandPattern(action.trigger.command).test(draft)
    : keywordPattern(action.trigger.keyword).test(draft);
}

/**
 * The draft with the action added or removed. A command goes first and
 * replaces another action's command. A keyword goes where Ultrathink's does:
 * first, or at the end when the draft starts with a command (so the command
 * still starts the message). Nothing else in the draft moves.
 */
export function setMessageActionInDraft(
  draft: string,
  action: Pick<ComposerMessageAction, "trigger">,
  enabled: boolean,
  allActions: readonly Pick<ComposerMessageAction, "trigger">[],
): string {
  const { trigger } = action;
  if (trigger.kind === "command") {
    const own = leadingCommandPattern(trigger.command);
    if (!enabled) return own.test(draft) ? draft.replace(own, "").replace(/^[ \t]*\n?/, "") : draft;
    if (own.test(draft)) return draft;
    let rest = draft;
    for (const other of allActions) {
      if (other.trigger.kind !== "command") continue;
      const pattern = leadingCommandPattern(other.trigger.command);
      if (pattern.test(rest)) {
        rest = rest.replace(pattern, "");
        break;
      }
    }
    rest = rest.replace(/^\s+/, "");
    return rest ? `${trigger.command} ${rest}` : `${trigger.command} `;
  }
  if (!enabled) {
    return draft.replace(new RegExp(`${keywordPattern(trigger.keyword).source}:?[ \\t]?`, "gi"), "");
  }
  if (keywordPattern(trigger.keyword).test(draft)) return draft;
  if (draft.trimStart().startsWith("/")) return /\s$/.test(draft) ? `${draft}${trigger.keyword}` : `${draft} ${trigger.keyword}`;
  return `${trigger.keyword} ${draft}`;
}
