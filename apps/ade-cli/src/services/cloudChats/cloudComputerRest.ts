/**
 * What an ADE Cloud computer does around its rest, in one place for
 * `runServe`:
 *
 * - the save before it sleeps, stops or is deleted (`cloudRestSave.ts`), at
 *   the idle step, in `prepare-stop`, and for the server's idle cleanup
 *   (`ade cloud save-for-rest`);
 * - the queue of messages sent to its chats while it slept
 *   (`cloudChatMessageQueue.ts`), drained at start, at a wake and on the
 *   server's `ade cloud messages drain`, right after what people did to its
 *   chats while it slept (`applySavedCloudChanges`: a chat deleted then gets
 *   no message and no timer);
 * - the person's use during the server's idle cleanup (`/use`): once the
 *   server has started the delete, remote work is refused, so nothing new
 *   is lost with the computer. Outside it, once an hour: on the Free plan a
 *   timer's wake is not use, so the server needs to hear of a person's.
 *
 * The save and the queue are made later than this object (they need the
 * registries and the sign-in runners), and `attach` hands them in.
 */

import type { CloudBackupSaveSummary, CloudSaveForRestReport } from "../../../../account-directory/src/cloud/contract";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import type { CloudChatMessageQueue, CloudChatQueueDrainResult } from "./cloudChatMessageQueue";
import type { CloudRestSave } from "./cloudRestSave";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { cloudFreezeHolds } from "../power/cloudDeleteFreeze";
import type { HoldCloudWork } from "../power/cloudKeepAwake";

type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

/** The server's idle cleanup runs on the computer for at most this long after its push or save. */
const CLEANUP_WINDOW_MS = 10 * 60_000;
/** A person's use is reported at most this often during the cleanup. */
const USE_REPORT_EVERY_MS = 30_000;
/** Outside the cleanup, a person's use is reported at most this often (kept well under the server's 90m idle backstop). */
const PERSON_USE_REPORT_EVERY_MS = 10 * 60_000;
/** A use the server didn't take goes again after each of these, then with the next use. */
const USE_RETRIES_MS = [2_000, 10_000, 30_000];
/** The person's work waits at most this long for the `/use` answer. */
const USE_REPORT_WAIT_MS = 5_000;
/** The server's drain exec gets its answer by then; the drain goes on after it. */
const DRAIN_ANSWER_MS = 25_000;
/**
 * The idle step's save, lane backups first. The pings of the idle step hold the
 * provider's own 5-minute sleep back while it runs (`CLOUD_REST_STEPS_PING_MS`);
 * a save that sleep cuts short is not current.
 */
const IDLE_SAVE_BUDGET_MS = 90_000;
/** The cleanup's save: inside the server's 4-minute exec, with room for the brain's start. */
const CLEANUP_SAVE_BUDGET_MS = 200_000;
const CLEANUP_SAVE_HOLD_MS = 5 * 60_000;

/** Said to a person whose work reaches the computer after the server started its delete; a later send continues the lane. */
const CLOUD_COMPUTER_DELETING_SENTENCE = `${BRAND.CLOUD_NAME} is saving this lane. Send it again in a moment; it continues where it left off.`;

export type CloudComputerRestDeps = {
  instanceId: string;
  /** The account server's client, as this brain's signed-in account; null signed out. */
  api: () => Promise<CloudApiClient | null>;
  logger: Logger;
  /** Holds the computer awake for one named step (`holdCloudWork`); null on a brain with no keep-awake. Read when used. */
  holdFor: () => HoldCloudWork | null;
  now?: () => number;
};

export type CloudComputerRest = {
  attach: (parts: { save: CloudRestSave | null; queue: CloudChatMessageQueue | null; applySavedChanges: () => Promise<number> }) => void;
  /** Does what people did to its chats while it slept. Bounded, and never throws. */
  applySavedChanges: () => Promise<void>;
  /**
   * The idle step's save, capsules too; stops early once someone uses the
   * computer. Answers the backup report id when every lane is saved: the
   * computer's sleep request names it, so it rests with those backups.
   */
  saveAtIdle: (stillIdle: () => boolean) => Promise<string | null>;
  /** The save in `prepare-stop`, in the time left after the chats. `backupsOnly`: the one at a push's end. */
  saveBeforeStop: ((budgetMs: number, backupsOnly?: boolean) => Promise<{ sessions: number; git: number; backups: CloudBackupSaveSummary | null }>) | null;
  /** `ade cloud save-for-rest [--capsules]`: the server's idle cleanup. Every save makes capsules; the flag names the cleanup. */
  saveForCleanup: (capsules: boolean) => Promise<CloudSaveForRestReport>;
  /** One drain round, started and left to run (start, wake). */
  drain: (reason: string) => void;
  /** `ade cloud messages drain`: starts a round and answers within `DRAIN_ANSWER_MS`. */
  drainAnswer: () => Promise<Record<string, unknown>>;
  /** The server's idle cleanup claimed the computer. */
  noteCleanupStarted: () => void;
  /**
   * A launch's provider sign-in wait began (true) or ended (false). While it
   * runs, the first remote work is reported at once (`/use`): the wait is free
   * time on the server only until someone uses the computer (`signInWait.ts`).
   */
  noteSignInWait: (waiting: boolean) => void;
  /**
   * A person's remote work reached the computer. During the cleanup it is
   * reported (`/use`) before it goes on, and otherwise once an hour in the
   * background. Answers the refusal sentence once the delete started.
   * Typing (`report: false`) is refused the same way but never reported: it
   * must not count as use for the idle cleanup. `signInUse: false`: work the
   * idle cleanup counts but a sign-in wait doesn't (watching a read-only tool,
   * a tool called by its name).
   * `person: false`: work no person sent (another chat's completion wake), told
   * only during the cleanup, so nothing new is lost with the computer.
   */
  noteRemoteWork: (options?: { report?: boolean; signInUse?: boolean; person?: boolean }) => Promise<string | null>;
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createCloudComputerRest(deps: CloudComputerRestDeps): CloudComputerRest {
  const { logger, instanceId } = deps;
  const now = deps.now ?? Date.now;
  let save: CloudRestSave | null = null;
  let queue: CloudChatMessageQueue | null = null;
  let applyChanges: (() => Promise<number>) | null = null;
  let cleanupUntil = 0;
  let lastUseReportAt = 0;
  /** The cleanup's own: an hourly report just before it never stands in for the use the server must hear of now. */
  let lastCleanupReportAt = 0;
  /** The last `/use` the server took. */
  let lastUseTakenAt = 0;
  /** The server answered `/use` with `computer_deleting`. */
  let deleting = false;
  /** A launch's sign-in wait runs (`noteSignInWait`), and whether its first work went to the server. */
  let signInWaiting = false;
  let signInUseReported = false;
  /** Counts the waits: a report still under way says nothing about a later one. */
  let signInWaits = 0;

  const applySavedChanges = async (): Promise<void> => {
    try {
      const applied = await applyChanges?.() ?? 0;
      if (applied > 0) logger.info("cloud.saved_changes_applied", { applied });
    } catch (error) {
      logger.warn("cloud.saved_changes_apply_failed", { error: errorText(error) });
    }
  };

  const startDrain = (reason: string): Promise<CloudChatQueueDrainResult> | null => {
    // Going to sleep (`cloudDeleteFreeze.ts`): a message sent now would be
    // refused and fail. It stays queued on the server, which wakes the
    // computer for it; the drain runs when the freeze lifts (the wake, or
    // the sleep that did not happen: `cloudKeepAwake.ts`).
    if (cloudFreezeHolds("idle")) {
      logger.info("cloud.chat_queue_drain_held_for_sleep", { reason });
      return null;
    }
    const messages = queue;
    const round = messages ? applySavedChanges().then(() => messages.drain(reason)) : null;
    // A round that throws (a journal write, the hold) is logged here, never left unhandled.
    void round?.catch((error: unknown) => logger.warn("cloud.chat_queue_drain_failed", { reason, error: errorText(error) }));
    return round;
  };

  /** The `/use` report; false when the server doesn't have it. */
  const sendUse = async (): Promise<boolean> => {
    const api = await deps.api().catch(() => null);
    if (!api) return false;
    try {
      await api.recordComputerUse(instanceId);
      lastUseTakenAt = now();
      deleting = false;
      return true;
    } catch (error) {
      if (error instanceof CloudApiError && error.code === "computer_deleting") {
        deleting = true;
        return true;
      }
      logger.warn("cloud.use_report_failed", { error: errorText(error) });
      return false;
    }
  };

  /** `sendUse` again after each of `USE_RETRIES_MS` while the server doesn't have it and `wanted` holds; false when it never did. */
  const sendUseWithRetries = async (wanted: () => boolean): Promise<boolean> => {
    for (const delayMs of [0, ...USE_RETRIES_MS]) {
      if (delayMs) await new Promise<void>((resolve) => { setTimeout(resolve, delayMs).unref?.(); });
      if (!wanted()) return false;
      if (await sendUse()) return true;
    }
    return false;
  };

  /** The first use of a sign-in wait. Unreported, the wait's end could delete the computer with a file the person saved. */
  const reportSignInUse = async (): Promise<void> => {
    const wait = signInWaits;
    // The server can't tell which wait a report is for: a late one would end a newer wait's free time.
    const sent = await sendUseWithRetries(() => !signInWaiting || wait === signInWaits);
    if (!sent && wait === signInWaits) signInUseReported = false;
  };

  /** `sendUse` for work that waits for it. Its answer is read whenever it comes, so a slow `computer_deleting` still counts. */
  const reportUse = async (): Promise<void> => {
    await Promise.race([
      sendUse(),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, USE_REPORT_WAIT_MS);
        timer.unref?.();
      }),
    ]);
  };

  return {
    attach(parts) {
      save = parts.save;
      queue = parts.queue;
      applyChanges = parts.applySavedChanges;
    },
    applySavedChanges,
    async saveAtIdle(stillIdle) {
      const saved = await save?.save({ budgetMs: IDLE_SAVE_BUDGET_MS, reason: "idle", stillIdle });
      return saved?.backups?.state === "current" ? saved.backups.reportId : null;
    },
    get saveBeforeStop() {
      const current = save;
      if (!current) return null;
      return async (budgetMs: number, backupsOnly = false) => {
        const saved = await current.save({ budgetMs, reason: backupsOnly ? "push" : "prepare_stop", backupsOnly });
        return { sessions: saved.sessions, git: saved.git, backups: saved.backups ?? null };
      };
    },
    async saveForCleanup(capsules) {
      const current = save;
      const holdFor = deps.holdFor();
      if (!current || !holdFor) return { ok: false, capsules: 0, sessions: 0, git: 0, skipped: 0, error: "This computer can't save for rest." };
      cleanupUntil = now() + CLEANUP_WINDOW_MS;
      return await holdFor("save_for_rest", CLEANUP_SAVE_HOLD_MS, () => current.save({
        budgetMs: CLEANUP_SAVE_BUDGET_MS,
        reason: capsules ? "cleanup" : "command",
      }), { noteUse: false });
    },
    drain(reason) {
      startDrain(reason);
    },
    async drainAnswer() {
      const round = startDrain("command");
      if (!round) return { ok: false, started: false, ...(cloudFreezeHolds("idle") ? { sleeping: true } : {}) };
      return await Promise.race([
        round.then((result) => ({ ok: true, started: true, ...result }), (error: unknown) => ({ ok: false, started: true, error: errorText(error).slice(0, 200) })),
        new Promise<Record<string, unknown>>((resolve) => {
          const timer = setTimeout(() => resolve({ ok: true, started: true, running: true }), DRAIN_ANSWER_MS);
          timer.unref?.();
        }),
      ]);
    },
    noteCleanupStarted() {
      cleanupUntil = now() + CLEANUP_WINDOW_MS;
    },
    noteSignInWait(waiting) {
      signInWaiting = waiting;
      signInWaits += 1;
      signInUseReported = false;
    },
    async noteRemoteWork(options) {
      const at = now();
      // The sign-in wait's free time ends at the first work: told at once, without holding the work up.
      if (signInWaiting && !signInUseReported && options?.report !== false && options?.signInUse !== false) {
        signInUseReported = true;
        lastUseReportAt = at;
        void reportSignInUse();
      }
      const cleaning = at < cleanupUntil;
      // Never during a sign-in wait: the server ends its free time at any `/use`.
      const due = cleaning || (options?.person !== false && !signInWaiting && at - lastUseTakenAt >= PERSON_USE_REPORT_EVERY_MS);
      if (due && options?.report !== false && !(cleaning && deleting) && at - (cleaning ? lastCleanupReportAt : lastUseReportAt) > USE_REPORT_EVERY_MS) {
        lastUseReportAt = at;
        if (cleaning) lastCleanupReportAt = at;
        if (cleaning) await reportUse();
        else void sendUseWithRetries(() => !signInWaiting);
      }
      return cleaning && deleting ? CLOUD_COMPUTER_DELETING_SENTENCE : null;
    },
  };
}
