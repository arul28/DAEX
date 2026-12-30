import type {
  AgentChatHandoffArgs,
  AgentChatHandoffResult,
  AutomationRuleDraft,
  AutomationRuleSummary,
  OpenProjectBinding,
  SessionSettleOverride,
  TerminalSessionSummary,
} from "../../../shared/types";
import { isAccountAnsweredPin } from "../../../shared/adeCloud/binding";
import { cliSessionRoute } from "../../../shared/cliSessionRoute";
import { isFreeModelId } from "../../../shared/freeModels";
import { sameMachineKey } from "../../../shared/machineAddress";
import { getModelById, getRuntimeModelRefForDescriptor } from "../../../shared/modelRegistry";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../shared/types/apiCredentials";
import { CLI_HANDOFF_CREATED_WARNING } from "../../../shared/types/chat";
import { isTurnInFlightError } from "../../../shared/codedError";
import { errorMessage, isRemoteCallNotSentError, isRemoteMachineAwayError, isRemoteOutcomeUnknownError } from "../../../shared/runtimeErrors";
import { READABLE_TOAST_DURATION_MS, dismissToast, showToast } from "../app/toast/toastStore";
import { ADE_FREE_MODELS_REPORTING_CHANGE_MESSAGE } from "../../../shared/adeFreeModels";
import { confirmDialog, promptDialog } from "../ui/dialog";
import {
  canonicalInputFromSummary,
  sessionNeedsYou,
} from "../../lib/terminalAttention";
import { CURSOR_CLOUD_RENAME_BLOCKED_MESSAGE, cursorOwnsSessionName, isChatToolType } from "../../lib/sessions";
import {
  snoozeConfirmationLabel,
  snoozeDeadlineIso,
  type SnoozeDurationKey,
} from "../../lib/sessionSnooze";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { assertConnectionApplied } from "../../lib/connectionLaunch";
import { machineErrorText } from "../../lib/machineErrorText";
import {
  awakeSessionPin,
  cloudMachineKeyAtRest,
  machineOnline,
  sendWithCloudWakeMark,
  subscribeCloudConnectionOnline,
} from "../../state/cloudSavedChatsSync";
import { PartialSavedChatsSettleError, editSavedCloudSessions, savedDeleteFamily, settleSavedCloudChats } from "../../state/cloudSavedSessionEdits";
import { savedTerminalAddress } from "../../state/cloudSavedTerminals";
import { cloudConnectionMachineKey } from "../../state/cloudSavedChats";
import { isAdeCloudComputer } from "../../state/adeCloudLaneIndex";
import { remoteTargetMachineKeyNow } from "../../state/projectMachines";
import type { CloudSessionEdit } from "../../../shared/cloudSavedChats";
import { requireChatPin, withChatPin } from "../chat/chatMachinePin";
import { cancelCrossMachineOptimisticChatSession, requestCloudSavedChatsRead } from "../../state/crossMachineLanes";
import {
  SupersededLifecycleWriteError,
  withOptimisticLifecycle,
  type LifecycleWriteAction,
} from "../../state/sessionLifecycleOptimism";
import {
  CLEAR_WOKE_LIFECYCLE_PATCH,
  settleLifecyclePatch,
  settleOverrideLifecyclePatch,
  snoozeLifecyclePatch,
  unsettleLifecyclePatch,
  wakeLifecyclePatch,
  type SessionLifecyclePatch,
} from "../../lib/sessionLifecycleOverlay";
import { BRAND } from "../../../shared/brand";

/**
 * One place for every write the Work tab's menus make against a session: the
 * lifecycle writes (snooze/wake/settle/keep-active), the rename and spawn-kind
 * writes, and the auto-handoff rules the chat menu arms through the automations
 * surface. The sidebar row menu, the row context menu and the composer
 * lifecycle pill all route through here, so none of
 * them can disagree about what an action does — or about the copy it confirms
 * with, which is why the toasts live here rather than at each call site.
 */

const UNDO_TOAST_MS = 5_000;

/**
 * Every lifecycle write below goes through here: the row shows the change at
 * once, the write goes to the session's own machine by its pin (to the account
 * while that is a resting DAEX Cloud computer), and a failed write puts the row
 * back before the caller reports it. Snooze, wake,
 * keep-active and the woke clear answer `false` when the machine changed
 * nothing (the row was already woken, say), which puts the row back too.
 */
function lifecycleWrite<T extends boolean | void>(
  action: LifecycleWriteAction,
  sessionId: string,
  patch: SessionLifecyclePatch,
  pin: OpenProjectBinding | null | undefined,
  write: (target: OpenProjectBinding) => Promise<T>,
): Promise<T> {
  return withOptimisticLifecycle([sessionId], patch, () => withChatPin(pin, write), {
    action,
    applied: (result) => (result === false ? [] : [sessionId]),
  });
}

/**
 * The same write for a row whose DAEX Cloud computer is not awake: the account
 * keeps it and the computer makes it at its next wake. Null when the row's
 * machine takes the write itself; false when nothing changed.
 */
async function writeAtRest(target: OpenProjectBinding, sessionId: string, edit: CloudSessionEdit): Promise<boolean | null> {
  const machineKey = cloudMachineKeyAtRest(target);
  if (!machineKey) return null;
  return (await editSavedCloudSessions(machineKey, [sessionId], edit, target)).includes(sessionId);
}

const settleWrite = (
  sessionId: string,
  options: { dismissPendingInput?: boolean } | undefined,
  pin?: OpenProjectBinding | null,
) =>
  lifecycleWrite("settle", sessionId, settleLifecyclePatch(options ?? {}), pin, async (target) => {
    const savedMachineKey = cloudMachineKeyAtRest(target);
    if (savedMachineKey) {
      try {
        // `false` puts the row back: the server named no change, so it is not settled.
        const changed = await settleSavedCloudChats(savedMachineKey, [sessionId], true, target);
        return changed.includes(sessionId) ? undefined : false;
      } catch (error) {
        // A group's later batch can fail after this row reached the account:
        // keep the row settled, and report the rows that did not.
        if (error instanceof PartialSavedChatsSettleError && error.changed.includes(sessionId)) return undefined;
        throw error;
      }
    }
    await window.ade.sessions.settle(sessionId, options, target);
  });

const snoozeWrite = (sessionId: string, untilIso: string, pin?: OpenProjectBinding | null) =>
  lifecycleWrite("snooze", sessionId, snoozeLifecyclePatch(untilIso), pin, async (target) =>
    await writeAtRest(target, sessionId, { snoozedUntil: untilIso }) ?? await window.ade.sessions.snoozeSession(sessionId, untilIso, target));

const wakeWrite = (sessionId: string, pin?: OpenProjectBinding | null) =>
  lifecycleWrite("wake", sessionId, wakeLifecyclePatch("manual"), pin, async (target) =>
    await writeAtRest(target, sessionId, { snoozedUntil: null }) ?? await window.ade.sessions.wakeSession(sessionId, "manual", target));

const unsettleWrite = (
  session: Pick<TerminalSessionSummary, "id" | "settleOverride">,
  pin?: OpenProjectBinding | null,
) =>
  lifecycleWrite("unsettle", session.id, unsettleLifecyclePatch(session.settleOverride), pin, async (target) => {
    const savedMachineKey = cloudMachineKeyAtRest(target);
    if (savedMachineKey) {
      try {
        const changed = await settleSavedCloudChats(savedMachineKey, [session.id], false, target);
        return changed.includes(session.id) ? undefined : false;
      } catch (error) {
        if (error instanceof PartialSavedChatsSettleError && error.changed.includes(session.id)) return undefined;
        throw error;
      }
    }
    await window.ade.sessions.unsettle(session.id, target);
  });

export type AtRestDelete = {
  /** False once the computer was deleted: its saved copy was all there was. */
  recoverable: boolean;
  /** Takes the delete back at the account. False when the computer woke and already deleted it. */
  takeBack: () => Promise<boolean>;
};

/**
 * Deletes a session whose DAEX Cloud computer is not awake: it leaves every
 * list now, and the computer deletes its own at its next wake, into its
 * Recently deleted. Null when the session's machine is awake to do it itself.
 * `permanent`: the person confirmed a delete that can't be undone. Without it,
 * a computer deleted while the question was open makes the account refuse.
 */
export async function deleteAtRest(sessionId: string, pin: OpenProjectBinding, permanent: boolean): Promise<AtRestDelete | null> {
  const machineKey = cloudMachineKeyAtRest(pin);
  if (!machineKey) return null;
  await editSavedCloudSessions(machineKey, [sessionId], { deleted: true, ...(permanent ? { permanent } : {}) }, pin);
  // Rows kept from an opened link or an older page would list again once the computer is back.
  for (const id of savedDeleteFamily(sessionId)) cancelCrossMachineOptimisticChatSession(pin, id);
  requestCloudSavedChatsRead();
  return {
    recoverable: !permanent,
    takeBack: async () => {
      const restored = await editSavedCloudSessions(machineKey, [sessionId], { deleted: false }, pin);
      requestCloudSavedChatsRead();
      return restored.includes(sessionId);
    },
  };
}

/**
 * Deletes multiple sessions whose DAEX Cloud computer is not awake in one
 * batched account edit (chunked at 200 ids by `editSavedCloudSessions`).
 * Returns false when the computer is awake to do the delete itself.
 */
export async function deleteManyAtRest(
  sessionIds: readonly string[],
  pin: OpenProjectBinding,
  permanent: boolean,
): Promise<boolean> {
  const machineKey = cloudMachineKeyAtRest(pin);
  if (!machineKey) return false;
  const ids = [...new Set(sessionIds.filter(Boolean))];
  if (ids.length === 0) return true;
  const finalize = (deletedIds: readonly string[]) => {
    for (const sessionId of deletedIds) {
      for (const id of savedDeleteFamily(sessionId)) cancelCrossMachineOptimisticChatSession(pin, id);
    }
    if (deletedIds.length > 0) requestCloudSavedChatsRead();
  };
  try {
    await editSavedCloudSessions(machineKey, ids, { deleted: true, ...(permanent ? { permanent } : {}) }, pin);
  } catch (error) {
    if (error instanceof PartialSavedChatsSettleError) {
      finalize(error.changed);
    }
    throw error;
  }
  finalize(ids);
  return true;
}

const CHAT_DELETE_RETRY_WAITS_MS = [800, 1_500, 3_000] as const;

function isTransientChatDeleteRetryError(error: unknown): boolean {
  if (isRemoteOutcomeUnknownError(error) || isRemoteCallNotSentError(error) || isRemoteMachineAwayError(error)) return true;
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (
      code === "not_connected"
      || code === "disconnected"
      || code === "host_unavailable"
      || code === "restoration_missing"
      || code === "timeout"
    ) return true;
  }
  return false;
}

function waitForReconnectOrDelay(targetId: string | null, delayMs: number): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  if (targetId && machineOnline(targetId)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    if (targetId) {
      unsubscribe = subscribeCloudConnectionOnline(() => {
        if (machineOnline(targetId)) finish();
      });
    }
  });
}

export type ChatDeleteRetryPreflight = "proceed" | "already_deleted";

async function reconcileOrRetryChatDelete(
  args: { sessionId: string; keepSubagents?: boolean },
  livePin: OpenProjectBinding,
  originalError: unknown,
  options?: { retryWaitsMs?: readonly number[]; beforeRetry?: () => Promise<void | ChatDeleteRetryPreflight> },
): Promise<{ recoverable?: boolean } | null> {
  const retryWaitsMs = options?.retryWaitsMs ?? CHAT_DELETE_RETRY_WAITS_MS;
  const targetId = livePin.kind === "remote" ? livePin.targetId : null;
  const listDeleted = window.ade.agentChat?.listDeleted;
  for (const waitMs of retryWaitsMs) {
    await waitForReconnectOrDelay(targetId, waitMs);
    // Check Recently Deleted first so a chat already deleted before the socket
    // dropped succeeds immediately and preserves Undo (`recoverable: true`).
    if (typeof listDeleted === "function") {
      try {
        const listed = await listDeleted({}, livePin);
        if (Array.isArray(listed?.chats) && listed.chats.some((chat) => chat.id === args.sessionId)) {
          return { recoverable: true };
        }
      } catch (listError) {
        if (!isTransientChatDeleteRetryError(listError)) {
          console.warn("[sessionLifecycle] checking Recently Deleted after lost delete reply failed", {
            sessionId: args.sessionId,
            error: listError,
          });
        }
      }
    }
    try {
      // Re-verify caller ownership/membership before replaying a delete whose
      // initial send may never have reached the host (e.g. helper reparented during reconnect).
      if (options?.beforeRetry) {
        const preflight = await options.beforeRetry();
        if (preflight === "already_deleted") {
          return { recoverable: true };
        }
      }
      // Host `deleteSession` is idempotent: a repeat after a dropped reply either
      // completes the delete or sees it is already gone.
      const replayed = await window.ade.agentChat.delete(args, livePin) ?? null;
      // If Attempt 1 already deleted the chat, the host's absent-session replay
      // returns `{ recoverable: false }`. Re-check Recently Deleted so Undo isn't lost.
      if (replayed?.recoverable === false && typeof listDeleted === "function") {
        try {
          const listed = await listDeleted({}, livePin);
          if (Array.isArray(listed?.chats) && listed.chats.some((chat) => chat.id === args.sessionId)) {
            return { recoverable: true };
          }
        } catch (recheckError) {
          // Best-effort Undo recovery; the delete itself already succeeded.
          console.warn("[sessionLifecycle] re-checking Recently Deleted after chat.delete replay failed", {
            sessionId: args.sessionId,
            error: recheckError,
          });
        }
      }
      return replayed;
    } catch (retryError) {
      if (!isTransientChatDeleteRetryError(retryError)) throw retryError;
    }
  }
  // If the final replay's reply was also lost, check Recently Deleted one last
  // time so a completed delete still succeeds and preserves Undo.
  if (retryWaitsMs.length > 0 && typeof listDeleted === "function") {
    await waitForReconnectOrDelay(targetId, retryWaitsMs[0] ?? 800);
    try {
      const listed = await listDeleted({}, livePin);
      if (Array.isArray(listed?.chats) && listed.chats.some((chat) => chat.id === args.sessionId)) {
        return { recoverable: true };
      }
    } catch (listError) {
      if (!isTransientChatDeleteRetryError(listError)) {
        console.warn("[sessionLifecycle] final Recently Deleted check after lost delete reply failed", {
          sessionId: args.sessionId,
          error: listError,
        });
      }
    }
  }
  throw originalError;
}

/**
 * Deletes a chat on the machine that has it, or at the account while that
 * computer rests. A saved delete always takes the chat's subagents with it, so
 * `keepSubagents` wakes the computer and lets it delete only the chat unless
 * `allowAtRest` explicitly permits deleting at rest (when no child on that
 * sleeping computer is being kept).
 */
export async function deleteChatOrThrow(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  options: {
    permanent: boolean;
    keepSubagents?: boolean;
    allowAtRest?: boolean;
    retryWaitsMs?: readonly number[];
    beforeRetry?: () => Promise<void | ChatDeleteRetryPreflight>;
  },
): Promise<{ recoverable?: boolean; takeBack?: AtRestDelete["takeBack"] } | null> {
  return await withChatPin(pin, async (target): Promise<{ recoverable?: boolean; takeBack?: AtRestDelete["takeBack"] } | null> => {
    if (!options.keepSubagents || options.allowAtRest) {
      const atRest = await deleteAtRest(sessionId, target, options.permanent);
      if (atRest) return atRest;
    }
    const args = { sessionId, ...(options.keepSubagents ? { keepSubagents: true } : {}) };
    const livePin = await awakeSessionPin(target, sessionId);
    try {
      return await window.ade.agentChat.delete(args, livePin) ?? null;
    } catch (error) {
      if (!isRemoteOutcomeUnknownError(error)) throw error;
      return await reconcileOrRetryChatDelete(args, livePin, error, {
        retryWaitsMs: options.retryWaitsMs,
        beforeRetry: options.beforeRetry,
      });
    }
  });
}

/** What pinning does, said where the user pins and where a pin shows. */
export const SESSION_PIN_TOOLTIP = "Keep this chat at the top of its lane and of the Work list, on every machine";
export const SESSION_UNPIN_TOOLTIP = "Let this chat move with the rest of the list again";
export const SESSION_PINNED_TOOLTIP = "Pinned: stays at the top of its lane and of the Work list, on every machine";

/** Rename either a chat or a terminal through its owning runtime binding. */
export async function renameSession(
  session: Pick<TerminalSessionSummary, "id" | "toolType" | "cursorCloudAgentId">,
  title: string,
  pin?: OpenProjectBinding | null,
): Promise<void> {
  if (cursorOwnsSessionName(session)) {
    throw new Error(CURSOR_CLOUD_RENAME_BLOCKED_MESSAGE);
  }
  const input = { sessionId: session.id, title, manuallyNamed: true };
  await withChatPin(pin, async (target) => {
    if (await writeAtRest(target, session.id, { title }) !== null) return;
    // A T3 Code copy has no live chat behind it: its row holds the name.
    if (isChatToolType(session.toolType) && session.toolType !== "t3-chat") {
      await window.ade.agentChat.updateSession(input, target);
      return;
    }
    await window.ade.sessions.updateMeta(input, target);
  });
}

/**
 * A failed write, said as the machine's own sentence ("Can't reach …. It may
 * be asleep …"), never Electron's "Error invoking remote method …" wrapper.
 * `retry` adds Try again: a chat's computer that was waking is often back a
 * few seconds later.
 */
function reportFailure(action: string, sessionId: string, error: unknown, retry?: () => void): void {
  // The user acted on the row again before this write finished; the row shows
  // that later action, and a "failed" toast (with a Try again that would undo
  // it) would be wrong.
  if (error instanceof SupersededLifecycleWriteError) {
    console.info(`[sessionLifecycle] ${action} replaced by a later action`, { sessionId });
    return;
  }
  console.error(`[sessionLifecycle] ${action} failed`, { sessionId, error });
  showToast({
    // A retry that fails again replaces this toast instead of stacking a second.
    id: `session-lifecycle-failed:${action}:${sessionId}`,
    title: `${action} failed`,
    message: machineErrorText(error),
    tone: "error",
    ...(retry ? { actions: [{ label: "Try again", onClick: retry }] } : {}),
  });
}

/**
 * Snooze one session and offer a 5s undo. The deadline is computed here (client
 * side) and handed over as a concrete ISO instant — expiry is derived from it
 * everywhere, so no scheduler is involved.
 */
export async function snoozeSessionForDuration(
  session: Pick<TerminalSessionSummary, "id">,
  key: SnoozeDurationKey,
  nowMs: number = Date.now(),
  pin?: OpenProjectBinding | null,
): Promise<void> {
  const untilIso = snoozeDeadlineIso(key, nowMs);
  try {
    await snoozeWrite(session.id, untilIso, pin);
  } catch (error) {
    reportFailure("Snooze", session.id, error);
    return;
  }
  showToast({
    id: `session-snooze:${session.id}`,
    title: `Snoozed ${snoozeConfirmationLabel(key)}`,
    durationMs: UNDO_TOAST_MS,
    actions: [{
      label: "Undo",
      onClick: () => {
        void wakeWrite(session.id, pin)
          .catch((error: unknown) => reportFailure("Undo snooze", session.id, error));
      },
    }],
  });
}

export type BulkLifecycleTarget = {
  session: Pick<TerminalSessionSummary, "id"> & Partial<Pick<TerminalSessionSummary, "settleOverride">>;
  pin?: OpenProjectBinding | null;
};

let bulkToastSeq = 0;

/**
 * Run one lifecycle write over a multi-selection, each row on its own machine,
 * and report failures once. Per-row toasts would stack N copies of the same
 * message; one row failing must not stop the rest. Returns the rows that took.
 */
async function runBulkLifecycle(
  action: string,
  targets: ReadonlyArray<BulkLifecycleTarget>,
  write: (target: BulkLifecycleTarget) => Promise<unknown>,
): Promise<BulkLifecycleTarget[]> {
  const results = await Promise.allSettled(targets.map(write));
  // A row the user acted on again mid-write is not a failure (see `reportFailure`).
  const failed = (result: PromiseSettledResult<unknown>): result is PromiseRejectedResult =>
    result.status === "rejected" && !(result.reason instanceof SupersededLifecycleWriteError);
  const failedIndex = results.findIndex(failed);
  if (failedIndex >= 0) {
    const failure = results[failedIndex] as PromiseRejectedResult;
    const failedCount = results.filter(failed).length;
    reportFailure(
      targets.length > 1 ? `${action} (${failedCount} of ${targets.length})` : action,
      targets[failedIndex]!.session.id,
      failure.reason,
    );
  }
  return targets.filter((_, index) => results[index]?.status === "fulfilled");
}

function sessionCount(count: number): string {
  return `${count} session${count === 1 ? "" : "s"}`;
}

/**
 * Snooze a multi-selection to one shared deadline, with one toast and one Undo
 * for the whole batch.
 */
export async function snoozeSessionsForDuration(
  targets: ReadonlyArray<BulkLifecycleTarget>,
  key: SnoozeDurationKey,
  nowMs: number = Date.now(),
): Promise<void> {
  if (!targets.length) return;
  const untilIso = snoozeDeadlineIso(key, nowMs);
  const snoozed = await runBulkLifecycle("Snooze", targets, ({ session, pin }) => snoozeWrite(session.id, untilIso, pin));
  if (!snoozed.length) return;
  showToast({
    // Unique per batch: two batches snoozed to the same deadline each keep
    // their own Undo.
    id: `session-snooze-bulk:${++bulkToastSeq}`,
    title: `Snoozed ${sessionCount(snoozed.length)} ${snoozeConfirmationLabel(key)}`,
    durationMs: UNDO_TOAST_MS,
    actions: [{ label: "Undo", onClick: () => { void wakeSessions(snoozed); } }],
  });
}

/** Wake every snoozed row in a selection. */
export async function wakeSessions(targets: ReadonlyArray<BulkLifecycleTarget>): Promise<void> {
  await runBulkLifecycle("Wake", targets, ({ session, pin }) => wakeWrite(session.id, pin));
}

/**
 * Settle a selection of at-rest rows, with one Undo. Like the sidebar header's
 * bulk settle, it never dismisses pending input: callers leave needs-you rows
 * out, and none of these writes carries `dismissPendingInput`.
 */
export async function settleSessions(targets: ReadonlyArray<BulkLifecycleTarget>): Promise<void> {
  const settled = await runBulkLifecycle("Settle", targets, ({ session, pin }) => settleWrite(session.id, undefined, pin));
  if (!settled.length) return;
  showToast({
    id: `session-settle-bulk:${++bulkToastSeq}`,
    title: `Settled ${sessionCount(settled.length)}`,
    durationMs: UNDO_TOAST_MS,
    actions: [{ label: "Undo", onClick: () => { void unsettleSessions(settled); } }],
  });
}

/**
 * Pin or unpin a selection. Written to each row's synced `pinned` column on the
 * machine that owns it, so the pin follows the user to every machine and the
 * phone. No undo toast: pinning again is the undo. Returns the rows written.
 */
export async function setSessionsPinned(
  targets: ReadonlyArray<BulkLifecycleTarget>,
  pinned: boolean,
): Promise<BulkLifecycleTarget[]> {
  return runBulkLifecycle(pinned ? "Pin" : "Unpin", targets, ({ session, pin }) => withChatPin(pin, async (target) => {
    if (await writeAtRest(target, session.id, { pinned }) === null) await window.ade.sessions.updateMeta({ sessionId: session.id, pinned }, target);
  }));
}

/** Lift the settle on every settled row in a selection. */
export async function unsettleSessions(targets: ReadonlyArray<BulkLifecycleTarget>): Promise<void> {
  await runBulkLifecycle("Unsettle", targets, ({ session, pin }) => unsettleWrite(session, pin));
}

/** Wake a snoozed row right now (the user asked, so the reason is "manual"). */
export async function wakeSessionNow(
  session: Pick<TerminalSessionSummary, "id">,
  pin?: OpenProjectBinding | null,
): Promise<void> {
  try {
    await wakeWrite(session.id, pin);
  } catch (error) {
    reportFailure("Wake", session.id, error);
  }
}

/**
 * Pin a session's lifecycle. `"active"` is the keep-active pin that suppresses
 * a declared settle until real activity clears the override.
 */
export async function setSessionSettleOverride(
  session: Pick<TerminalSessionSummary, "id">,
  override: SessionSettleOverride,
  pin?: OpenProjectBinding | null,
): Promise<void> {
  try {
    await lifecycleWrite("settle_override", session.id, settleOverrideLifecyclePatch(override), pin, (target) =>
      window.ade.sessions.setSettleOverride(session.id, override, target));
  } catch (error) {
    reportFailure(override === "active" ? "Keep active" : "Settle", session.id, error);
  }
}

/**
 * Settle one session through the binding-aware endpoint. Needs-you rows require
 * an explicit dismissal flag so resolving their attention and filing them away
 * remains one atomic lifecycle action.
 */
export async function settleSession(
  session: TerminalSessionSummary,
  pin?: OpenProjectBinding | null,
): Promise<void> {
  const options = sessionNeedsYou(canonicalInputFromSummary(session))
    ? { dismissPendingInput: true }
    : undefined;
  try {
    await settleWrite(session.id, options, pin);
  } catch (error) {
    reportFailure("Settle", session.id, error, () => { void settleSession(session, pin); });
  }
}

/**
 * Lift a declared settle. Both the Work row menu and the chat header chip route
 * through here, so the branch can never drift apart — and a failed write is
 * reported instead of swallowed.
 */
export async function unsettleSession(
  session: Pick<TerminalSessionSummary, "id" | "settledAt"> & Partial<Pick<TerminalSessionSummary, "settleOverride">>,
  pin?: OpenProjectBinding | null,
): Promise<void> {
  try {
    await unsettleWrite(session, pin);
  } catch (error) {
    reportFailure("Unsettle", session.id, error, () => { void unsettleSession(session, pin); });
  }
}

/** Drop a row's "woke" marker once the user has actually looked at it. */
export function clearSessionWokeMarker(
  sessionId: string,
  pin?: OpenProjectBinding | null,
): void {
  const clear = window.ade.sessions?.clearWokeMarker;
  if (!clear) return;
  if (!pin) return;
  void lifecycleWrite("clear_woke", sessionId, CLEAR_WOKE_LIFECYCLE_PATCH, pin, (target) => clear(sessionId, target))
    .catch((error: unknown) => {
      console.error("[sessionLifecycle] clearWokeMarker failed", { sessionId, error });
    });
}

/**
 * Auto-handoff rules ride the EXISTING automations surface: there is no chat
 * -menu IPC channel. `saveDraft` upserts by rule id, `list` reads them back and
 * `deleteRule` removes them, so the Work menu can add, edit and remove one
 * without the Automations tab ever being open.
 */
export function automationRulesReadable(): boolean {
  return typeof window.ade?.automations?.list === "function";
}

/**
 * Reads the automations rules. `null` means the read itself failed (or the
 * surface is absent) and is deliberately distinct from `[]` ("authoritatively
 * no rules"): the auto-handoff editor deletes conditions the user turned off by
 * their deterministic ids, so a failed read treated as "no rules" would delete
 * rules it never saw. `pin` targets the chat's own machine when it is not this
 * tab's bound project.
 */
export async function listAutomationRules(
  pin?: OpenProjectBinding | null,
): Promise<AutomationRuleSummary[] | null> {
  const list = window.ade?.automations?.list;
  if (!list) return null;
  try {
    return await withChatPin(pin, (chatPin) => list(chatPin));
  } catch (error) {
    console.error("[sessionLifecycle] automations.list failed", error);
    return null;
  }
}

/**
 * Writes one rule per selected condition and deletes the ones the user turned
 * off. Writes run FIRST: `saveDraft` upserts by id, so the worst a partial
 * write can leave behind is the old rule next to the new one, whereas deleting
 * first and then throwing on the second draft leaves the user with the rules
 * they had removed and only half of what they asked for. Resolves `false` when
 * anything failed — including a delete — so the caller keeps the modal open on
 * the user's input.
 */
export async function saveAutoHandoffRules(args: {
  drafts: readonly AutomationRuleDraft[];
  staleRuleIds: readonly string[];
  sessionId: string;
  pin?: OpenProjectBinding | null;
}): Promise<boolean> {
  const automations = window.ade?.automations;
  if (!isAdeAvailable(automations?.saveDraft)) {
    reportFailure("Auto handoff", args.sessionId, new Error("Automations are unavailable in this window."));
    return false;
  }
  try {
    for (const draft of args.drafts) {
      await withChatPin(args.pin, (chatPin) => automations.saveDraft({ draft }, chatPin));
    }
    // A delete that failed for anything other than "already gone" leaves the
    // rule the user just turned off still ARMED, so its result decides the
    // outcome instead of being discarded under a "saved" toast.
    const { failure } = await deleteAutomationRules(args.staleRuleIds, args.pin);
    if (failure) {
      reportFailure(
        "Auto handoff",
        args.sessionId,
        new Error("The conditions you turned off could not be removed, so they are still armed."),
      );
      return false;
    }
    showToast({
      id: `auto-handoff:${args.sessionId}`,
      title: args.drafts.length ? "Auto handoff saved" : "Auto handoff removed",
      message: args.drafts.length
        ? `${args.drafts.length} condition${args.drafts.length === 1 ? "" : "s"} armed.`
        : undefined,
    });
    return true;
  } catch (error) {
    reportFailure("Auto handoff", args.sessionId, error);
    return false;
  }
}

/**
 * Deletes rules by id and says nothing about it — no toast, no error report.
 * Missing ids are not an error: "Remove auto handoff" must succeed even when
 * one of the conditions was already retired by a one-shot run.
 *
 * Returns the first real failure so the caller decides how to phrase it.
 * `attempted` is false when there was nothing to delete (or no automations
 * surface at all), which is what keeps the toasting wrapper from announcing a
 * removal that never happened.
 */
export async function deleteAutomationRules(
  ruleIds: readonly string[],
  pin?: OpenProjectBinding | null,
): Promise<{ attempted: boolean; failure: unknown }> {
  const deleteRule = window.ade?.automations?.deleteRule;
  if (!isAdeAvailable(deleteRule) || ruleIds.length === 0) return { attempted: false, failure: null };
  let failure: unknown = null;
  for (const id of ruleIds) {
    try {
      await withChatPin(pin, (chatPin) => deleteRule({ id }, chatPin));
    } catch (error) {
      // `deleteRule` throws for an id that is not in the local config. A rule
      // this menu armed can retire itself (one-shot, or `maxRuns` reached), so
      // "already gone" is the success case, not a failure to report.
      const message = error instanceof Error ? error.message : String(error);
      if (/not found/i.test(message)) continue;
      failure = failure ?? error;
    }
  }
  return { attempted: true, failure };
}

/**
 * `deleteAutomationRules` plus the user-facing half: a confirmation toast, or
 * the error report. This is the "Remove auto handoff" menu item.
 *
 * Split from the core rather than gated by a `silent` flag, because the flag
 * suppressed the toast AND the error report together — so `saveAutoHandoffRules`,
 * which folds a failed sweep into its own message, had to ask for silence to get
 * the one behaviour it wanted, and one call site's needs were spelled as a
 * negation of the other's.
 */
export async function removeAutomationRules(
  ruleIds: readonly string[],
  pin?: OpenProjectBinding | null,
): Promise<boolean> {
  const { attempted, failure } = await deleteAutomationRules(ruleIds, pin);
  if (failure) {
    reportFailure("Remove auto handoff", ruleIds[0] ?? "", failure);
    return false;
  }
  if (attempted) {
    showToast({ id: `auto-handoff-remove:${ruleIds[0]}`, title: "Auto handoff removed" });
  }
  return true;
}

/**
 * Whether a chat started by another chat reports back to it: `subagent`
 * reports, `peer` (the stored name) does not. `parentName` is how the toast
 * names the parent chat.
 */
export async function setChatSpawnKind(
  session: Pick<TerminalSessionSummary, "id">,
  spawnKind: "subagent" | "peer",
  pin?: OpenProjectBinding | null,
  parentName = "the chat that started it",
): Promise<void> {
  const reports = spawnKind === "subagent";
  try {
    await withChatPin(pin, (target) => window.ade.agentChat.updateSession({ sessionId: session.id, spawnKind }, target));
    showToast({
      title: reports ? `Reports back to ${parentName}` : `Released from ${parentName}`,
      tone: "success",
    });
  } catch (error) {
    // The free-model rule is an answer, not a failure: the person takes the
    // chat over or starts a new one. It is said as it is, with no "failed" and
    // no Report. The text is the match: an error's kind does not cross IPC.
    if (machineErrorText(error).includes(ADE_FREE_MODELS_REPORTING_CHANGE_MESSAGE)) {
      showToast({
        id: `session-spawn-kind-refused:${session.id}`,
        tone: "info",
        title: "This chat can't report back",
        message: ADE_FREE_MODELS_REPORTING_CHANGE_MESSAGE,
        durationMs: READABLE_TOAST_DURATION_MS,
      });
      return;
    }
    reportFailure(reports ? "Report back" : "Release", session.id, error);
  }
}

/** Ends a chat's reports to its parent. Throws what went wrong and shows nothing: the caller sums up. */
export async function releaseChatFromParentOrThrow(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
): Promise<void> {
  await withChatPin(pin, async (target) =>
    window.ade.agentChat.updateSession({ sessionId, spawnKind: "peer" }, await awakeSessionPin(target, sessionId)));
}

/** The pin of the session's computer once it is awake. Says so in the action's own toast while it wakes one. */
async function wakeForAction(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  toastId: string,
): Promise<OpenProjectBinding> {
  const target = requireChatPin(pin);
  if (!cloudMachineKeyAtRest(target)) return target;
  showToast({ id: toastId, busy: true, title: `Waking the ${BRAND.CLOUD_NAME} computer…`, durationMs: 0 });
  return awakeSessionPin(target, sessionId);
}

/** Wakes the session's cloud computer when it sleeps, then runs `run` with the pin it answers on. */
export async function runOnAwakeComputer(
  action: string,
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  run: (awakePin: OpenProjectBinding) => void,
): Promise<void> {
  const toastId = `session-wake:${sessionId}`;
  try {
    const awakePin = await wakeForAction(sessionId, pin, toastId);
    dismissToast(toastId);
    run(awakePin);
  } catch (error) {
    dismissToast(toastId);
    reportFailure(action, sessionId, error);
  }
}

/**
 * "Restart agent session": stop the chat's provider process and keep the
 * conversation, so the next message starts a fresh process that picks up new
 * skills, plugins, and MCP servers. A running turn is not stopped silently —
 * the user confirms first. A sleeping cloud computer wakes for it.
 */
export async function restartAgentSession(
  session: Pick<TerminalSessionSummary, "id">,
  pin?: OpenProjectBinding | null,
): Promise<void> {
  const toastId = `restart-agent-session:${session.id}`;
  try {
    const awakePin = await wakeForAction(session.id, pin, toastId);
    const call = (stopFirst: boolean) => {
      const args = { sessionId: session.id, ...(stopFirst ? { stopFirst: true } : {}) };
      return withChatPin(awakePin, (target) => window.ade.agentChat.restartSession(args, target));
    };
    let result;
    try {
      result = await call(false);
    } catch (error) {
      if (!isTurnInFlightError(error)) throw error;
      // Awake by now: the question, and a "no" to it, stand without the waking toast.
      dismissToast(toastId);
      const confirmed = await confirmDialog({
        title: "Stop the turn and restart?",
        message: "The agent is mid-turn. Restarting stops this turn and any background jobs it started. The conversation is kept.",
        confirmLabel: "Stop and restart",
        tone: "warning",
      });
      if (!confirmed) return;
      result = await call(true);
    }
    const stopped = result.backgroundJobsStopped > 0
      ? ` ${result.backgroundJobsStopped === 1 ? "1 background job" : `${result.backgroundJobsStopped} background jobs`} stopped.`
      : "";
    showToast({
      id: toastId,
      title: "Agent session restarted",
      message: `Your next message starts a fresh process with the current skills, plugins, and MCP servers.${stopped}`,
    });
  } catch (error) {
    dismissToast(toastId);
    reportFailure("Restart agent session", session.id, error);
  }
}

/**
 * Set a chat's goal through the shared `chat.setGoal` action, on the chat's
 * own machine: the brain picks the provider's engine (Codex's goal API,
 * Claude's and the ACP agents' `/goal`, OpenCode's goal plugin, Muse's MSP).
 * The agent keeps working across turns until the goal is met.
 */
export async function setChatGoal(
  session: Pick<TerminalSessionSummary, "id" | "toolType">,
  pin?: OpenProjectBinding | null,
): Promise<void> {
  const objective = (await promptDialog({
    title: "Set a goal",
    message: "The agent keeps working across turns until this is true. Edit or clear it from the Goal section of the chat actions drawer.",
    placeholder: "e.g. All tests pass and the PR is merged",
    confirmLabel: "Set goal",
  }))?.replace(/\s*[\r\n]+\s*/g, " ").trim();
  if (!objective) return;
  try {
    await sendWithCloudWakeMark(session.id, pin, () => withChatPin(pin, (target) => window.ade.agentChat.goal.set({ sessionId: session.id, objective }, target)));
    showToast({ id: `chat-goal:${session.id}`, title: "Goal set", message: objective });
  } catch (error) {
    reportFailure("Set goal", session.id, error);
  }
}

/**
 * Archive an agent CLI (Claude Code, Codex, …) on the machine that owns it,
 * like a chat: one at its prompt stops and resumes later; one mid-turn
 * finishes first. Settings › Deleted & Archived › Archive brings it back.
 */
export async function archiveAgentCliSession(
  session: Pick<TerminalSessionSummary, "id">,
  pin?: OpenProjectBinding | null,
): Promise<boolean> {
  try {
    await window.ade.agentChat.archive({ sessionId: session.id }, requireChatPin(pin));
    if (pin) cancelCrossMachineOptimisticChatSession(pin, session.id);
    showToast({
      id: `archive-cli:${session.id}`,
      title: "CLI session archived",
      message: "Restore it from Settings › Deleted & Archived › Archived.",
    });
    return true;
  } catch (error) {
    reportFailure("Archive", session.id, error);
    return false;
  }
}

function subscriptionCli(row: TerminalSessionSummary): boolean {
  if (!row.tracked || row.archivedAt) return false;
  const provider = row.toolType === "claude" || row.toolType === "claude-orchestrated" ? "claude"
    : row.toolType === "codex" || row.toolType === "codex-orchestrated" ? "codex" : null;
  if (!provider || (row.resumeMetadata && row.resumeMetadata.provider !== provider)) return false;
  const route = cliSessionRoute(row);
  return !route.inheritedUnattended && !route.credentialId && !route.presetId && !route.requiresLocalKey
    && !route.openCodeSelection && !route.connectionKeyVersion && row.resumeMetadata?.openCodeSelection === undefined;
}

function confirmsCliHandoff(args: AgentChatHandoffArgs, result: AgentChatHandoffResult, catalogModel?: string): boolean {
  const { targetConnection: choice, targetModelId: modelId, targetPresetId: presetId } = args;
  if (!choice && !modelId) return true; // Continue on the CLI's own model without a chooser.
  const { session } = result;
  if (!session?.id || session.id === args.sourceSessionId || !session.laneId || session.modelId !== modelId
    || session.presetId !== presetId || session.openCodeSelection !== undefined || session.fellBackToModelId
    || (args.mode === "fork" && (result.usedFallbackSummary !== false || result.cliContextSource !== "provider_transcript"))) return false;
  // Both Free sources run in OpenCode under the full registry id. Neither
  // may inherit a sign-in, API route, key revision or fallback model.
  if (!choice) return isFreeModelId(modelId) && !presetId && session.provider === "opencode" && session.model === modelId
    && !session.credentialId && !session.connectionKeyVersion && !session.instanceId && !session.antigravityGoogle;
  if (choice.harness === "codex") {
    if (session.permissionMode !== args.permissionMode || session.codexConfigSource !== "flags") return false;
    if (args.permissionMode === "plan") {
      if (session.codexSandbox !== "read-only" || session.codexApprovalPolicy !== "on-request") return false;
    } else if (args.permissionMode !== "full-auto" || session.codexSandbox !== "danger-full-access" || session.codexApprovalPolicy !== "never") {
      return false;
    }
  }
  // Native CLI tokens may be shorter than their canonical IDs. A direct
  // model is already raw, even when its spelling matches a registry entry.
  const descriptor = presetId ? undefined : getModelById(modelId);
  const runtimeModel = presetId ? modelId
    : descriptor?.id === modelId ? getRuntimeModelRefForDescriptor(descriptor) : catalogModel;
  if (session.provider !== choice.harness || !runtimeModel || session.model !== runtimeModel
    || session.credentialId !== (choice.id.startsWith("key:") ? DEFAULT_API_CREDENTIAL_ID : undefined)) return false;
  try {
    // A direct route carries the revision in the preset. A native key must
    // confirm it on the session, and a Google sign-in needs its explicit flag.
    assertConnectionApplied({ connection: choice, modelId }, session, choice.harness);
    if (presetId) assertConnectionApplied({ presetId, modelId }, session);
    return true;
  } catch {
    // The update helper's pre-send error would be misleading after handoff.
    return false;
  }
}

/** Both commands stay on the source computer. Only Cloud subscription CLIs need a new payer. */
export async function handoffAgentCliSession(
  session: TerminalSessionSummary,
  mode: "brief" | "fork",
  pin?: OpenProjectBinding | null,
): Promise<void> {
  const action = mode === "fork" ? "Fork into a chat" : "Hand off to a chat";
  const toastId = `cli-handoff:${session.id}`;
  try {
    const awakePin = await wakeForAction(session.id, pin, toastId);
    const saved = savedTerminalAddress(session.id);
    const sourceSessionId = saved?.sessionId ?? session.id;
    const submit = async (args: AgentChatHandoffArgs, catalogModel?: string) => {
      let created = false;
      const result = await window.ade.agentChat.handoff(args, awakePin).catch((error: unknown) => {
        if (!args.handoffRequestId) throw error;
        // Close the chooser after a partial handoff or a lost reply. Only
        // pre-creation refusals and rolled-back attempts can safely retry.
        created = errorMessage(error).includes(CLI_HANDOFF_CREATED_WARNING);
        // Web can also lose a reply when the active connection is replaced.
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (created || isRemoteOutcomeUnknownError(error) || code === "disconnected" || code === "timeout") return null;
        throw error;
      });
      if (!result || !confirmsCliHandoff(args, result, catalogModel)) {
        showToast({
          id: toastId, tone: "error", durationMs: READABLE_TOAST_DURATION_MS,
          title: "Couldn’t confirm the handoff",
          message: created ? CLI_HANDOFF_CREATED_WARNING : mode === "fork"
            ? "A chat may already exist. Check its history, model and billing in Work before trying again."
            : "The brief may already have been sent. Check the chat’s model and billing in Work before trying again.",
        });
        return;
      }
      window.dispatchEvent(new CustomEvent("ade:work:select-session", {
        detail: { sessionId: result.session.id, laneId: result.session.laneId, binding: awakePin },
      }));
      showToast({
        id: toastId,
        tone: "success",
        title: mode === "fork" ? "Forked into a chat" : "Handed off to a chat",
        message: result.cliContextSource === "terminal_output"
          ? `${BRAND.NAME} couldn't read the CLI's conversation, so the chat starts from its last terminal output.`
          : "The chat carries the CLI's conversation. The CLI is left as it was.",
      });
    };
    if (subscriptionCli(session) && (saved || (awakePin.kind === "remote" && isAdeCloudComputer({
      targetId: awakePin.targetId, hostname: awakePin.hostname, machineKey: remoteTargetMachineKeyNow(awakePin.targetId),
    })))) {
      if (awakePin.kind !== "remote" || isAccountAnsweredPin(awakePin)) {
        throw new Error(`Reconnect to this CLI’s ${BRAND.CLOUD_NAME} computer and try again.`);
      }
      const machineKey = cloudConnectionMachineKey(awakePin.targetId) ?? remoteTargetMachineKeyNow(awakePin.targetId);
      if (saved && !sameMachineKey(saved.machineKey, machineKey)) throw new Error("Couldn’t verify this CLI’s computer.");
      const { CLI_HANDOFF_UNSUPPORTED, openCloudCliHandoff, supportsCliHandoffChoice } = await import("./CloudCliHandoffDialog");
      // An older host can turn even a Free fork into a brief and send it.
      if (await supportsCliHandoffChoice(awakePin, sourceSessionId)) {
        dismissToast(toastId);
        openCloudCliHandoff({ awakePin, sourceSessionId, mode, submit });
        return;
      }
      // Both saved rows and stale sidebar summaries can omit the key.
      // Only a confirmed keyed CLI can continue without the chooser.
      const live = await window.ade.sessions.get(sourceSessionId, awakePin, { authoritative: true });
      if (!live || live.id !== sourceSessionId) throw new Error("Couldn’t find this CLI on its computer.");
      if (!live.tracked || live.archivedAt || live.toolType !== session.toolType
        || !(live.credentialId || live.presetId || live.resumeMetadata?.credentialId || live.resumeMetadata?.presetId
          || live.resumeMetadata?.launch?.credentialId || live.resumeMetadata?.launch?.presetId)) {
        throw new Error(CLI_HANDOFF_UNSUPPORTED);
      }
    }
    showToast({ id: toastId, title: mode === "fork" ? "Forking into a chat…" : "Handing off to a chat…" });
    await submit({ sourceSessionId, targetModelId: "", mode });
  } catch (error) {
    dismissToast(toastId);
    reportFailure(action, session.id, error);
  }
}
