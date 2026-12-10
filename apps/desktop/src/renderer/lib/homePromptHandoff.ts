import { arePathsEqual } from "./pathUtils";

/**
 * Carries a prompt submitted from the Home composer into the destination chat
 * pane (Work tab for local/remote/DAEX Cloud projects, or `/bots` for a
 * project-less personal chat).
 *
 * Pure in-memory state with a short expiry so a cancelled or failed navigation
 * can never deliver a stale prompt into an unrelated chat later.
 */

export const HOME_PROMPT_HANDOFF_EVENT = "ade:home:prompt-handoff";
export const FIRST_RUN_PREFERRED_PROJECT_EVENT = "ade:home:first-run-preferred-project";

const HANDOFF_TTL_MS = 60_000;

export type HomePromptHandoffTarget =
  | {
      kind: "project";
      rootPath?: string | null;
      bindingKey?: string | null;
      accountProjectId?: string | null;
    }
  | {
      kind: "personal";
    };

export type HomePromptHandoff = {
  id: string;
  text: string;
  modelId: string | null;
  files: readonly File[];
  target: HomePromptHandoffTarget;
  createdAt: number;
};

let pendingHandoff: HomePromptHandoff | null = null;
let handoffSeq = 0;

function pruneExpired(): void {
  if (pendingHandoff && Date.now() - pendingHandoff.createdAt > HANDOFF_TTL_MS) {
    pendingHandoff = null;
  }
}

export function queueHomePromptHandoff(input: {
  text: string;
  modelId: string | null;
  files?: readonly File[];
  target: HomePromptHandoffTarget;
}): HomePromptHandoff {
  handoffSeq += 1;
  const entry: HomePromptHandoff = {
    id: `home-handoff-${Date.now().toString(36)}-${handoffSeq}`,
    text: input.text,
    modelId: input.modelId,
    files: input.files ? [...input.files] : [],
    target: input.target,
    createdAt: Date.now(),
  };
  pendingHandoff = entry;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(HOME_PROMPT_HANDOFF_EVENT, { detail: { id: entry.id } }));
  }
  return entry;
}

export function peekHomePromptHandoff(): HomePromptHandoff | null {
  pruneExpired();
  return pendingHandoff;
}

export function clearHomePromptHandoff(id?: string): void {
  if (!pendingHandoff) return;
  if (id && pendingHandoff.id !== id) return;
  pendingHandoff = null;
}

export function matchesHomePromptProjectTarget(
  target: HomePromptHandoffTarget,
  scope: {
    rootPath?: string | null;
    bindingKey?: string | null;
    accountProjectId?: string | null;
  },
): boolean {
  if (target.kind !== "project") return false;
  if (target.bindingKey && scope.bindingKey && target.bindingKey === scope.bindingKey) return true;
  if (target.accountProjectId && scope.accountProjectId && target.accountProjectId === scope.accountProjectId) return true;
  if (target.rootPath && scope.rootPath && arePathsEqual(target.rootPath, scope.rootPath)) return true;
  return false;
}

export function claimHomePromptHandoff(
  predicate: (handoff: HomePromptHandoff) => boolean,
): HomePromptHandoff | null {
  pruneExpired();
  if (!pendingHandoff) return null;
  if (!predicate(pendingHandoff)) return null;
  const claimed = pendingHandoff;
  pendingHandoff = null;
  return claimed;
}

let firstRunPreferredProjectRoot: string | null = null;

/**
 * Remembers the top project added during desktop first-run setup so Chat-First
 * Home pre-selects it in the Project Picker on arrival.
 */
export function rememberFirstRunPreferredProject(rootPath: string | null): void {
  firstRunPreferredProjectRoot = rootPath?.trim() || null;
  if (firstRunPreferredProjectRoot && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(FIRST_RUN_PREFERRED_PROJECT_EVENT));
  }
}

export function peekFirstRunPreferredProject(): string | null {
  return firstRunPreferredProjectRoot;
}

export function clearFirstRunPreferredProject(): void {
  firstRunPreferredProjectRoot = null;
}
