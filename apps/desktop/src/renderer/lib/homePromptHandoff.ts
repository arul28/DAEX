import type { FastTier } from "../../shared/modelRegistry";
import type { AgentChatFileRef } from "../../shared/types";
import type { QuickPromptProjectPick } from "../../shared/quickPrompt";
import type { ModelPickerSelection } from "../components/shared/ModelPicker/ModelPickerContent";
import type { NativeControlState } from "./draftLaunchJobs";
import { arePathsEqual } from "./pathUtils";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";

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
  /** Optional operation id generated per submit so retries never duplicate project/launch creation. */
  operationId?: string | null;
  /** Explicit DAEX Cloud size pinned from Home (e.g. "small" on Enter #1). */
  cloudSizeId?: string | null;
  /** Explicit DAEX Cloud OS pinned from Home ("linux" or "mac"). */
  cloudOs?: "linux" | "mac" | null;
  reasoningEffort: string | null;
  fastTier: FastTier | null;
  // Preserve provider-specific modes that cannot round-trip through a generic tier.
  permissionMode: {
    provider: string;
    value: string;
    controls: Partial<NativeControlState>;
  } | null;
};

export type HomePromptHandoffAction = "shell" | "import";

export type HomePromptHandoff = {
  id: string;
  text: string;
  modelId: string | null;
  launch: HomePromptLaunch;
  laneId?: string | null;
  /** Opens a draft shelf tool (Shell or Import) instead of submitting a chat prompt. */
  action?: HomePromptHandoffAction;
  /** Files the Home composer already saved, the same refs a Work draft holds. */
  attachments: readonly AgentChatFileRef[];
  target: HomePromptHandoffTarget;
  createdAt: number;
};

let pendingHandoff: HomePromptHandoff | null = null;
let handoffSeq = 0;

const expiredListeners = new Set<(handoff: HomePromptHandoff) => void>();
let expiryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Hears a prompt no pane took before it expired, so Home can put it back
 * instead of losing it (the person left Work, or its draft never settled).
 */
export function subscribeHomePromptHandoffExpired(listener: (handoff: HomePromptHandoff) => void): () => void {
  expiredListeners.add(listener);
  return () => {
    expiredListeners.delete(listener);
  };
}

function expirePending(): void {
  const expired = pendingHandoff;
  if (!expired) return;
  pendingHandoff = null;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  for (const listener of expiredListeners) listener(expired);
}

function pruneExpired(): void {
  if (pendingHandoff && Date.now() - pendingHandoff.createdAt > HANDOFF_TTL_MS) expirePending();
}

export function queueHomePromptHandoff(input: {
  text: string;
  modelId: string | null;
  launch: HomePromptLaunch;
  laneId?: string | null;
  action?: HomePromptHandoffAction;
  attachments?: readonly AgentChatFileRef[];
  target: HomePromptHandoffTarget;
}): HomePromptHandoff {
  handoffSeq += 1;
  const entry: HomePromptHandoff = {
    id: `home-handoff-${Date.now().toString(36)}-${handoffSeq}`,
    text: input.text,
    modelId: input.modelId,
    launch: input.launch,
    laneId: input.laneId?.trim() || null,
    ...(input.action ? { action: input.action } : {}),
    attachments: input.attachments ? [...input.attachments] : [],
    target: input.target,
    createdAt: Date.now(),
  };
  pendingHandoff = entry;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = setTimeout(pruneExpired, HANDOFF_TTL_MS + 50);
  if (!input.action) setHomeSendCover({ handoff: entry, phase: "waiting" });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(HOME_PROMPT_HANDOFF_EVENT, { detail: { id: entry.id } }));
  }
  return entry;
}

/**
 * The prompt on its way from Home, shown by its destination pane as the new
 * chat's first message until the chat starts. Kept here, not in the pane, so a
 * pane that remounts while it switches computer or lane keeps showing it.
 */
export type HomeSendCoverPhase = "waiting" | "claimed" | "submitted";
type HomeSendCover = { handoff: HomePromptHandoff; phase: HomeSendCoverPhase };

// How long the cover may stay in each phase. A send that stalls shows the
// draft (and its reason) instead of a cover that never lifts.
const COVER_LIMIT_MS: Record<HomeSendCoverPhase, number> = {
  waiting: 10_000,
  claimed: 20_000,
  // A launch can take a while (a new lane, files to copy): the cover also
  // lifts as soon as the pane shows why it stopped (`stopped` in the hook).
  submitted: 20_000,
};

let sendCover: HomeSendCover | null = null;
let sendCoverTimer: ReturnType<typeof setTimeout> | null = null;
const sendCoverListeners = new Set<() => void>();

function setHomeSendCover(next: HomeSendCover | null): void {
  if (sendCoverTimer) clearTimeout(sendCoverTimer);
  sendCoverTimer = null;
  sendCover = next;
  if (next) {
    const id = next.handoff.id;
    sendCoverTimer = setTimeout(() => clearHomeSendCover(id), COVER_LIMIT_MS[next.phase]);
  }
  for (const listener of sendCoverListeners) listener();
}

export function subscribeHomeSendCover(listener: () => void): () => void {
  sendCoverListeners.add(listener);
  return () => {
    sendCoverListeners.delete(listener);
  };
}

export function getHomeSendCover(): HomeSendCover | null {
  return sendCover;
}

export function setHomeSendCoverPhase(id: string, phase: HomeSendCoverPhase): void {
  if (sendCover?.handoff.id !== id || sendCover.phase === phase) return;
  setHomeSendCover({ handoff: sendCover.handoff, phase });
}

export function clearHomeSendCover(id: string): void {
  if (sendCover?.handoff.id === id) setHomeSendCover(null);
}

export function peekHomePromptHandoff(): HomePromptHandoff | null {
  pruneExpired();
  return pendingHandoff;
}

// A prompt queued under one account never reaches, or restores into, another's.
registerAccountOwnedCache("homePromptHandoff", () => {
  pendingHandoff = null;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  if (sendCover) setHomeSendCover(null);
});

export function clearHomePromptHandoff(id?: string): void {
  if (!pendingHandoff) return;
  if (id && pendingHandoff.id !== id) return;
  pendingHandoff = null;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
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
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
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
  launch: HomePromptLaunch;
  action?: HomePromptHandoffAction;
  attachments: readonly AgentChatFileRef[];
  onConsumed?: () => void;
};

let pendingWorktreeHomeSend: PendingWorktreeHomeSend | null = null;

export function setPendingWorktreeHomeSend(entry: PendingWorktreeHomeSend | null): void {
  pendingWorktreeHomeSend = entry ? { ...entry, attachments: [...entry.attachments] } : null;
}

export function consumePendingWorktreeHomeSend(activeRootPath: string | null): PendingWorktreeHomeSend | null {
  const pending = pendingWorktreeHomeSend;
  if (!pending || !activeRootPath) return null;
  const matchesParent = Boolean(pending.parentRoot && arePathsEqual(activeRootPath, pending.parentRoot));
  const matchesWorktree = Boolean(pending.worktreeRoot && arePathsEqual(activeRootPath, pending.worktreeRoot));
  // Another project opened first: keep the held prompt for its own project
  // instead of dropping it unseen. Cancel clears it explicitly.
  if (!matchesParent && !matchesWorktree) return null;
  pendingWorktreeHomeSend = null;
  return pending;
}
