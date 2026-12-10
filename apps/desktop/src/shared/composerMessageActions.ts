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
 * The desktop, web and iPhone composers read this one table (the iPhone keeps
 * a copy in `WorkComposerMessageActions.swift`).
 */

import { chatProfileFor } from "./providerCapabilities";
import { isSupported } from "./providerSupport";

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
  /** Set when the chip shows but cannot be used here: the short reason. */
  unavailableReason: string | null;
};

const command = (name: string): ComposerMessageActionTrigger => ({ kind: "command", command: `/${name}` });

const GOAL_DESCRIPTION = "Works until your goal is met.";

const PROVIDER_NAMES: Record<string, string> = {
  claude: "Claude", codex: "Codex", cursor: "Cursor", droid: "Droid", opencode: "OpenCode", pi: "Pi",
  muse: "Muse", qwen: "Qwen", kimi: "Kimi", grok: "Grok", copilot: "Copilot", devin: "Devin", antigravity: "Antigravity",
};

function goalAction(provider: string): ComposerMessageAction {
  const supported = isSupported(chatProfileFor(provider).goals);
  return {
    id: "goal",
    label: "Goal",
    description: GOAL_DESCRIPTION,
    trigger: command("goal"),
    unavailableReason: supported ? null : `${PROVIDER_NAMES[provider] ?? "This agent"} has no goals yet.`,
  };
}

/** The actions for a chat's provider, in the order the box shows them. */
export function composerMessageActionsFor(provider: string | null | undefined): ComposerMessageAction[] {
  const key = String(provider ?? "").trim().toLowerCase();
  if (!key) return [];
  switch (key) {
    case "antigravity":
      return [
        {
          id: "swarm",
          label: "Swarm",
          description: "A team of agents. Uses a lot of quota.",
          trigger: command("swarm"),
          unavailableReason: null,
        },
        {
          id: "boost",
          label: "Boost",
          description: "Extra agents for a hard task.",
          trigger: command("boost"),
          unavailableReason: null,
        },
        {
          id: "teamwork",
          label: "Teamwork",
          description: "A team takes on a large project.",
          trigger: command("teamwork"),
          unavailableReason: null,
        },
        {
          id: "workflow",
          label: "Workflow",
          description: "A script splits the work across agents.",
          trigger: command("run-workflow"),
          unavailableReason: null,
        },
        goalAction(key),
      ];
    case "claude":
      return [
        {
          id: "workflow",
          label: "Workflow",
          description: "Runs as a workflow of many agents.",
          trigger: { kind: "keyword", keyword: "ultracode" },
          unavailableReason: null,
        },
        {
          id: "batch",
          label: "Batch",
          description: "Background agents each open a PR.",
          trigger: command("batch"),
          unavailableReason: null,
        },
        goalAction(key),
      ];
    case "codex":
      return [
        {
          id: "review",
          label: "Review",
          description: "Reviews this lane's changes.",
          trigger: command("review"),
          unavailableReason: null,
        },
        goalAction(key),
      ];
    default:
      return PROVIDER_NAMES[key] ? [goalAction(key)] : [];
  }
}

// ── Draft text ──────────────────────────────────────────────────────────────

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function leadingCommandPattern(commandText: string): RegExp {
  return new RegExp(`^(\\s*)${escapeRegExp(commandText)}(?=\\s|$)`, "i");
}

function keywordPattern(keyword: string): RegExp {
  return new RegExp(`\\b${escapeRegExp(keyword)}\\b`, "i");
}

/** Whether the draft already carries the action (typed or added by its chip). */
export function draftHasMessageAction(draft: string, action: Pick<ComposerMessageAction, "trigger">): boolean {
  return action.trigger.kind === "command"
    ? leadingCommandPattern(action.trigger.command).test(draft)
    : keywordPattern(action.trigger.keyword).test(draft);
}

/**
 * The draft with the action added or removed. A command goes first and
 * replaces another action's command; a keyword goes first, or after a
 * leading command so the command still starts the message.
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
    if (!enabled) return draft.replace(own, "$1").replace(/^(\s*) /, "$1");
    if (own.test(draft)) return draft;
    let rest = draft;
    for (const other of allActions) {
      if (other.trigger.kind !== "command") continue;
      const pattern = leadingCommandPattern(other.trigger.command);
      if (pattern.test(rest)) {
        rest = rest.replace(pattern, "").replace(/^\s+/, "");
        break;
      }
    }
    return rest ? `${trigger.command} ${rest.replace(/^\s+/, "")}` : `${trigger.command} `;
  }
  const pattern = keywordPattern(trigger.keyword);
  if (!enabled) {
    return draft.replace(new RegExp(`\\b${escapeRegExp(trigger.keyword)}\\b:?[ \\t]?`, "gi"), "");
  }
  if (pattern.test(draft)) return draft;
  const leading = draft.match(/^\s*\/\S+/);
  if (leading) {
    const head = leading[0];
    const tail = draft.slice(head.length);
    return `${head} ${trigger.keyword}${tail.startsWith(" ") ? "" : " "}${tail}`.replace(/ {2,}/g, " ");
  }
  return draft ? `${trigger.keyword} ${draft}` : `${trigger.keyword} `;
}
