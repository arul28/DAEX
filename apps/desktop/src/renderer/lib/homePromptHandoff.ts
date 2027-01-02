import type { FastTier } from "../../shared/modelRegistry";
import type { CloudSizeId } from "../../shared/cloudTiers";
import type { AgentChatFileRef, OpenProjectBinding } from "../../shared/types";
import type { QuickPromptProjectPick } from "../../shared/quickPrompt";
import type { ModelPickerSelection } from "../components/shared/ModelPicker/ModelPickerContent";
import type { NativeControlState } from "./draftLaunchJobs";
import { attachmentMachinesOf, rememberAttachmentMachines } from "../components/chat/draftAttachmentSources";
import { askBeforeLeaving } from "./askBeforeLeaving";
import { arePathsEqual } from "./pathUtils";
import { isWebClientMode } from "./webClientMode";
import { captureError } from "../../shared/sentry/capture";
import type { HomeDraftDestination } from "../components/home/homeLayout";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";
import { accountScope } from "../state/accountScopedStorage";
import { accountProjectListUserId } from "../state/accountProjectListClient";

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
  /** A named payer was chosen for this exact destination, even after a redirect. */
  connectionMachineKey?: string;
  /** Work must recheck this Settings default. It isn't a one-time billing choice. */
  connectionDefaultModelId?: string;
  /** Home previewed the key's automatic Cloud setting, with no Settings pin. */
  connectionAutomaticKey?: true;
  /** Pinned Cloud xAI key revision when Home previewed automatic Cloud Grok billing. */
  grokAutomaticCloudKeyVersion?: string;
  /** Explicit reviewed xAI API key revision chosen in Home's Grok Build billing switcher. */
  grokKeyVersion?: string;
  /** Home submitted a Grok Build sign-in chat; keeps automatic xAI keys off across handoff. */
  grokAccount?: true;
  pick: QuickPromptProjectPick | null;
  laneMode: "new-lane" | "primary" | null;
  /** Optional operation id generated per submit so retries never duplicate project/launch creation. */
  operationId?: string | null;
  /** Explicit execution destination chosen in Home, independent of storage preference. */
  executionDestination?: "local" | "cloud" | null;
  /** Explicit DAEX Cloud size pinned from Home (e.g. "small" on Enter #1). */
  cloudSizeId?: CloudSizeId | null;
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
  /** What Home's pickers named, so a prompt that comes back goes to the same place. */
  homeDestination?: HomeDraftDestination | null;
  createdAt: number;
  /** Fired once the destination pane holds the prompt and has submitted it: Home can clear its box. */
  onLaunchAccepted?: () => void;
  /** Fired if the destination pane rejects or cancels automatic submission. */
  onLaunchRejected?: (reason: string | null) => void;
};

const PENDING_OP_STORAGE_PREFIX = "ade:home:pending-op:v2:";
const PENDING_HANDOFF_STORAGE_PREFIX = "ade:home:pending-handoff:v1:";
const PENDING_OP_TTL_MS = 24 * 60 * 60_000;

function pendingOpKey(accountUserId: string | null | undefined): string {
  return `${PENDING_OP_STORAGE_PREFIX}${accountUserId?.trim() || "anon"}`;
}

function pendingHandoffKey(): string {
  return `${PENDING_HANDOFF_STORAGE_PREFIX}${accountProjectListUserId() || "anon"}`;
}

/** `owner`: whose prompt it is. `machines`: where its files were saved, by path. */
type StoredHandoff = HomePromptHandoff & { owner?: string | null; machines?: Record<string, OpenProjectBinding> };

/** Whether the stored copy holds the handoff that waits now. */
let pendingHandoffStored = false;

function persistPendingHandoff(entry: HomePromptHandoff | null): void {
  pendingHandoffStored = false;
  if (typeof window === "undefined") return;
  try {
    const key = pendingHandoffKey();
    if (!entry) {
      window.sessionStorage.removeItem(key);
      return;
    }
    const { onLaunchAccepted: _a, onLaunchRejected: _r, ...serializable } = entry;
    // Whose prompt it is: the key can say "anon" before the project list names the account.
    window.sessionStorage.setItem(key, JSON.stringify({
      ...serializable,
      owner: accountScope(),
      machines: attachmentMachinesOf(entry.attachments),
    }));
    pendingHandoffStored = true;
  } catch (error) {
    // Storage may be unavailable in restricted contexts.
    if (entry) captureError(error, { level: "warning", handled: true, fingerprint: ["home-prompt", "keep-handoff"] });
  }
}

function handoffExpired(handoff: HomePromptHandoff): boolean {
  return Date.now() - handoff.createdAt > HANDOFF_TTL_MS;
}

/**
 * The handoff a reload left, for its own account only. An expired one stays
 * until `pruneExpired` can put its words back on Home, so it also waits for
 * the account to be known.
 */
function restorePendingHandoffFromStorage(): HomePromptHandoff | null {
  if (typeof window === "undefined") return null;
  try {
    const key = pendingHandoffKey();
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredHandoff | null;
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.createdAt !== "number" || !parsed.target) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    const { owner: storedOwner, machines, ...handoff } = parsed;
    // Stored before the account was known, or by an older build: the key names it when it is not "anon".
    const owner = storedOwner === undefined ? accountProjectListUserId() ?? undefined : storedOwner;
    const account = accountScope();
    if (owner !== account && (handoffExpired(handoff) || (owner !== undefined && account !== undefined))) {
      // Another account's, or nobody's to give back. Before the account is known it waits.
      if (account !== undefined) window.sessionStorage.removeItem(key);
      return null;
    }
    // A send copies each file from the computer it was saved on.
    rememberAttachmentMachines(machines);
    return handoff;
  } catch {
    return null;
  }
}

/**
 * One send from Home that is not a running chat yet: the ids its tries share,
 * and the project it already made. A retry takes the project up again instead
 * of making a second one, also after a reload. It ends when the chat's
 * computer took the launch, on a cleared draft, or when the person asks for
 * something else (`projectKey`).
 */
export type PendingHomeOperation = {
  /** The launch's id: another prompt gets another one. */
  requestId: string;
  /** The project create's id: it stays while the project asked for is the same. */
  createRequestId: string;
  projectKey: string;
  launchKey: string;
  createdAt: number;
  phase: "started" | "creating" | "created" | "opened";
  /** The name settled for the project: a name made from the prompt can differ on a second ask. */
  projectName?: string;
  createdProject?: { id: string; name: string; remoteUrl: string };
  /** The project's folder on this computer. */
  rootPath?: string;
};

function newOperationId(now: number): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `home-op-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The send this account has open in this browser tab, or null. */
export function readPendingHomeOperation(accountUserId: string | null | undefined): PendingHomeOperation | null {
  if (typeof window === "undefined") return null;
  try {
    const row = JSON.parse(window.sessionStorage.getItem(pendingOpKey(accountUserId)) ?? "null") as PendingHomeOperation | null;
    const age = typeof row?.createdAt === "number" ? Date.now() - row.createdAt : Number.POSITIVE_INFINITY;
    return row && row.requestId && row.createRequestId && row.projectKey && age < PENDING_OP_TTL_MS ? row : null;
  } catch {
    return null;
  }
}

function writePendingHomeOperation(accountUserId: string | null | undefined, operation: PendingHomeOperation): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(pendingOpKey(accountUserId), JSON.stringify(operation));
  } catch {
    // No session storage: a retry on this page still shares the ids it was given.
  }
}

/**
 * The operation a send belongs to. The same project and prompt take up the
 * open one. The same project with another prompt keeps the project, with a
 * new launch id, so the new words are never read as a repeat of the old ones.
 */
export function beginPendingHomeOperation(
  accountUserId: string | null | undefined,
  keys: { projectKey: string; launchKey: string },
): PendingHomeOperation {
  const now = Date.now();
  const open = readPendingHomeOperation(accountUserId);
  if (open?.projectKey === keys.projectKey && open.launchKey === keys.launchKey) return open;
  const requestId = newOperationId(now);
  const operation: PendingHomeOperation = open?.projectKey === keys.projectKey
    ? { ...open, requestId, launchKey: keys.launchKey, createdAt: now }
    : { requestId, createRequestId: requestId, ...keys, createdAt: now, phase: "started" };
  writePendingHomeOperation(accountUserId, operation);
  return operation;
}

/** Records how far the open send came. Another send's progress is left alone. */
export function notePendingHomeOperation(
  accountUserId: string | null | undefined,
  requestId: string | null | undefined,
  progress: Partial<Pick<PendingHomeOperation, "phase" | "projectName" | "createdProject" | "rootPath" | "createRequestId">>,
): void {
  const open = readPendingHomeOperation(accountUserId);
  if (!requestId || open?.requestId !== requestId) return;
  writePendingHomeOperation(accountUserId, { ...open, ...progress });
}

/** Ends the open send: its launch was taken, or the person gave it up. */
export function clearPendingHomeOperation(accountUserId: string | null | undefined, requestId?: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const key = pendingOpKey(accountUserId);
    if (requestId) {
      const raw = window.sessionStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as { requestId?: unknown } | null;
        if (parsed && parsed.requestId !== requestId) return;
      }
    }
    window.sessionStorage.removeItem(key);
  } catch {
    // Ignore storage access errors.
  }
}

let pendingHandoff: HomePromptHandoff | null = null;
// DAEX Web: only this tab has the words and files until the project's box takes them. Reads the saved copy too: after a reload nothing else does before that box is there.
if (isWebClientMode()) {
  askBeforeLeaving(() => {
    const waiting = pendingHandoff ?? restorePendingHandoffFromStorage();
    return Boolean(waiting && !handoffExpired(waiting) && (waiting.text.trim() || waiting.attachments.length));
  });
}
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
  persistPendingHandoff(null);
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  expired.onLaunchRejected?.("expired");
  for (const listener of expiredListeners) listener(expired);
}

function pruneExpired(): void {
  if (!pendingHandoff) {
    const restored = restorePendingHandoffFromStorage();
    // Expired with nobody to hand it to yet: it stays stored until Home is here to take it back.
    if (!restored || (handoffExpired(restored) && expiredListeners.size === 0)) return;
    pendingHandoff = restored;
    pendingHandoffStored = true;
    armExpiry(restored);
  }
  if (handoffExpired(pendingHandoff)) expirePending();
}

function armExpiry(handoff: HomePromptHandoff): void {
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = setTimeout(pruneExpired, Math.max(0, handoff.createdAt + HANDOFF_TTL_MS - Date.now()) + 50);
}

export function queueHomePromptHandoff(input: {
  text: string;
  modelId: string | null;
  launch: HomePromptLaunch;
  laneId?: string | null;
  action?: HomePromptHandoffAction;
  attachments?: readonly AgentChatFileRef[];
  target: HomePromptHandoffTarget;
  homeDestination?: HomeDraftDestination | null;
  onLaunchAccepted?: () => void;
  onLaunchRejected?: (reason: string | null) => void;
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
    ...(input.homeDestination ? { homeDestination: input.homeDestination } : {}),
    createdAt: Date.now(),
    ...(input.onLaunchAccepted ? { onLaunchAccepted: input.onLaunchAccepted } : {}),
    ...(input.onLaunchRejected ? { onLaunchRejected: input.onLaunchRejected } : {}),
  };
  pendingHandoff = entry;
  persistPendingHandoff(entry);
  armExpiry(entry);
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

/**
 * Whether a sent prompt has not reached its chat yet and outlives this page
 * without Home's copy: stored here, or already in its chat's own draft.
 */
export function homePromptKeptByHandoff(): boolean {
  const waiting = peekHomePromptHandoff();
  if (waiting) return !waiting.action && pendingHandoffStored;
  return sendCover?.phase === "claimed";
}

export function peekHomePromptHandoff(): HomePromptHandoff | null {
  pruneExpired();
  return pendingHandoff;
}

// A prompt queued under one account never reaches, or restores into, another's.
registerAccountOwnedCache("homePromptHandoff", () => {
  pendingHandoff = null;
  persistPendingHandoff(null);
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  if (sendCover) setHomeSendCover(null);
});

export function clearHomePromptHandoff(id?: string): void {
  if (!pendingHandoff) {
    if (!id) persistPendingHandoff(null);
    return;
  }
  if (id && pendingHandoff.id !== id) return;
  pendingHandoff = null;
  persistPendingHandoff(null);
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
  persistPendingHandoff(null);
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
