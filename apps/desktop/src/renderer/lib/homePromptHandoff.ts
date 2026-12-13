import type { FastTier } from "../../shared/modelRegistry";
import type { QuickPromptProjectPick } from "../../shared/quickPrompt";
import type { ModelPickerSelection } from "../components/shared/ModelPicker/ModelPickerContent";
import type { NativeControlState } from "./draftLaunchJobs";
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

export type HomePromptLaunch = ModelPickerSelection & {
  pick: QuickPromptProjectPick | null;
  laneMode: "new-lane" | "primary" | null;
  reasoningEffort: string | null;
  fastTier: FastTier | null;
  // Preserve provider-specific modes that cannot round-trip through a generic tier.
  permissionMode: {
    provider: string;
    value: string;
    controls: Partial<NativeControlState>;
  } | null;
};

export type HomePromptHandoff = {
  id: string;
  text: string;
  modelId: string | null;
  launch?: HomePromptLaunch;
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
  launch?: HomePromptLaunch;
  files?: readonly File[];
  target: HomePromptHandoffTarget;
}): HomePromptHandoff {
  handoffSeq += 1;
  const entry: HomePromptHandoff = {
    id: `home-handoff-${Date.now().toString(36)}-${handoffSeq}`,
    text: input.text,
    modelId: input.modelId,
    launch: input.launch ?? (input.files ? worktreeLaunches.get(input.files) : undefined),
    files: input.files ? [...input.files] : [],
    target: input.target,
    createdAt: Date.now(),
  };
  if (input.files) worktreeLaunches.delete(input.files);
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
  // Pin to the exact binding when named, so a parked DAEX Cloud tab for the
  // same account project can never claim a local or remote machine send.
  if (target.bindingKey) {
    return Boolean(scope.bindingKey && target.bindingKey === scope.bindingKey);
  }
  if (target.rootPath) {
    if (scope.accountProjectId) return false;
    return Boolean(scope.rootPath && arePathsEqual(target.rootPath, scope.rootPath));
  }
  if (target.accountProjectId) {
    return Boolean(scope.accountProjectId && target.accountProjectId === scope.accountProjectId);
  }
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

export type PendingWorktreeHomeSend = {
  parentRoot: string | null;
  worktreeRoot: string | null;
  text: string;
  modelId: string | null;
  launch?: HomePromptLaunch;
  files: readonly File[];
  onConsumed?: () => void;
};

// WorktreeOpenDialog forwards the original file list (even for a text-only
// send). Associate its launch only with that specific deferred submission.
const worktreeLaunches = new WeakMap<readonly File[], HomePromptLaunch>();

let pendingWorktreeHomeSend: PendingWorktreeHomeSend | null = null;

export function setPendingWorktreeHomeSend(entry: PendingWorktreeHomeSend | null): void {
  pendingWorktreeHomeSend = entry ? { ...entry, files: [...entry.files] } : null;
}

export function consumePendingWorktreeHomeSend(activeRootPath: string | null): PendingWorktreeHomeSend | null {
  const pending = pendingWorktreeHomeSend;
  pendingWorktreeHomeSend = null;
  if (!pending || !activeRootPath) return null;
  const matchesParent = Boolean(pending.parentRoot && arePathsEqual(activeRootPath, pending.parentRoot));
  const matchesWorktree = Boolean(pending.worktreeRoot && arePathsEqual(activeRootPath, pending.worktreeRoot));
  if (!matchesParent && !matchesWorktree) return null;
  if (pending.launch) worktreeLaunches.set(pending.files, pending.launch);
  return pending;
}
