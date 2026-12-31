import { deletedAccountKey } from "./deletedAccount";
import { CloudProviderError, type CloudProvider } from "./provider";
import type { CreateComputerExtras, CreateComputerOutcome } from "./createOutcome";
import { SAVED_DELETE_CLAIM_STALE_MS, logCloud, reportCloudFailure, type CloudEnv, type ComputerRow } from "./store";

/**
 * ADE Cloud jobs the server runs on its own (migration 0049, `cloud_jobs`):
 * long work on the account's computers that no client has to stay open for,
 * run a step at a time. A request starts a job and may run its first step
 * after its answer (`waitUntil`); the minute cron runs every due job one or
 * two steps a tick (`runCloudJobs`), so no request and no tick holds a long
 * step. Each kind (`moves.ts`, `frees.ts`, `copies.ts`) says what its steps do.
 *
 * - A runner takes a job with a lease (`claimJob`): only that runner writes it
 *   until the lease ends (every write names the lease), so a tick that died
 *   mid-step leaves the job to a later one, which runs the same step again.
 *   So every step must be safe to run twice.
 * - A step answers what comes next: the next step now (`next`), the same step
 *   later (`wait`, a poll), the end (`end`), or a failure (`fail`) with the
 *   sentence the person reads. A step that throws is tried again with a
 *   backoff, then fails.
 * - A failure runs the kind's undo in the same lease; an undo that can't
 *   finish (a provider that refuses a delete) is tried again on later ticks.
 * - A cancel is asked for on the row (`cancel_requested_at`) and done by the
 *   runner between two steps, only while the kind says the step allows it.
 */

/** The record states a job ends in. */
export const FINAL_JOB_STATES: ReadonlySet<string> = new Set(["done", "failed", "cancelled"]);
/** The step of a failed or cancelled job whose undo still has work left. */
export const UNDO_STEP = "undo";
/** The step of a job with nothing left to do. */
export const END_STEP = "end";
/** Longer than the longest step (a create waits up to five minutes for the provider). */
const LEASE_MS = 7 * 60_000;
/**
 * A run a request started after its answer lives at most 30 s more
 * (`waitUntil`): its lease ends soon after, so a step it couldn't finish is
 * picked up by the next minute's cron, not seven minutes later.
 */
const REQUEST_LEASE_MS = 60_000;
/** Most jobs one tick runs, and most steps each, so a tick stays short. */
const JOBS_PER_TICK = 5;
const STEPS_PER_RUN = 2;
/** A step that throws this many times in a row fails its job. */
const MAX_STEP_ATTEMPTS = 5;
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;
/** An undo that can't finish is tried this often, then given up (and reported). */
const UNDO_RETRY_MS = 2 * 60_000;
const MAX_UNDO_ATTEMPTS = 30;
/** A finished job's record stays this long, then the cron deletes it. */
export const JOB_RECORD_TTL_MS = 7 * 24 * 60 * 60_000;
const EXPIRE_PER_TICK = 50;

export type JobRow = {
  job_id: string;
  kind: string;
  user_id: string;
  source_instance_id: string | null;
  source_name: string | null;
  source_machine_key: string | null;
  target_instance_id: string | null;
  target_launch_id: string | null;
  target_machine_key: string | null;
  params_json: string | null;
  state: string;
  step: string;
  message: string | null;
  error: string | null;
  approval_url: string | null;
  source_deleted: number | null;
  facts_json: string | null;
  attempts: number;
  step_started_at: number | null;
  next_at: number;
  lease_id: string | null;
  lease_until: number | null;
  cancel_requested_at: number | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
};

/** What a step may change on its job's row. */
export type JobPatch = Partial<Pick<JobRow,
  "state" | "message" | "error" | "approval_url" | "source_deleted" | "source_instance_id" | "target_instance_id" | "target_launch_id" | "target_machine_key" | "facts_json"
>>;

export type StepResult =
  /** Go on to `step`, now (or after `delayMs`). */
  | { kind: "next"; step: string; patch?: JobPatch; delayMs?: number }
  /** Run the same step again after `delayMs` (a poll). */
  | { kind: "wait"; delayMs: number; patch?: JobPatch }
  /**
   * The job failed: the kind's undo runs, and `error` is what the person reads.
   * `refused` marks the person's own state (an agent still working, a lane
   * still being set up), not ADE's failure: logged, never a Sentry event.
   * `reported` marks a failure the step already sent to Sentry, so the runner
   * logs `cloud.job_failed` without emitting a duplicate Sentry issue.
   * `code` is a closed code for which failure it was, tagged on the event.
   */
  | { kind: "fail"; error: string; code?: string; refused?: true; reported?: never }
  | { kind: "fail"; error: string; code?: string; reported: true; refused?: never }
  /** Nothing is left to do: `patch` names the end (`done`). */
  | { kind: "end"; patch: JobPatch };

/** What every kind's steps get. */
export type CloudJobDeps = {
  provider: CloudProvider | null;
  /** The one way a computer is made (`createComputer` in routes.ts). */
  createComputer: (userId: string, provider: CloudProvider, extras: CreateComputerExtras) => Promise<CreateComputerOutcome>;
  /** The one way a computer is copied (`forkComputer` in routes.ts); a copy's fork step waits without it. */
  forkComputer?: (source: ComputerRow, provider: CloudProvider, extras: Pick<CreateComputerExtras, "body" | "onMade">) => Promise<CreateComputerOutcome>;
  /** The clock (a test sets its own). */
  clock?: () => number;
};

export type JobContext = {
  provider: CloudProvider;
  deps: CloudJobDeps;
  now: number;
  /** Writes facts mid-step, under the runner's lease (a step that must note something before a provider call). */
  save: (patch: JobPatch) => Promise<void>;
};

export type CloudJobKind = {
  /** Runs `job.step` once. */
  run: (env: CloudEnv, job: JobRow, ctx: JobContext) => Promise<StepResult>;
  /** Closed failure code when a step still throws after its last retry. */
  stepExceptionCode?: string;
  /** The row's fields for a failure with `error` (its state, the person's sentence). */
  failed: (job: JobRow, error: string) => JobPatch;
  /** Undoes what the job did, for a failure or a cancel. True once nothing is left to undo. */
  undo: (env: CloudEnv, job: JobRow, ctx: JobContext, why: "failed" | "cancelled") => Promise<boolean>;
  /** The undo's tries ran out (`MAX_UNDO_ATTEMPTS`): lets go of what it held, and answers what the row says of what stays. */
  undoGaveUp?: (env: CloudEnv, job: JobRow, ctx: JobContext) => Promise<JobPatch>;
  /** Whether a cancel may still stop the job at this step. */
  cancellable: (step: string) => boolean;
  /** The row's fields once a cancel stopped it. */
  cancelled: (job: JobRow) => JobPatch;
};

const KINDS = new Map<string, CloudJobKind>();

/** Each kind's module registers itself once (`moves.ts`). */
export function registerJobKind(kind: string, handler: CloudJobKind): void {
  KINDS.set(kind, handler);
}

export async function readJob(env: CloudEnv, jobId: string): Promise<JobRow | null> {
  return await env.DB.prepare("select * from cloud_jobs where job_id = ?").bind(jobId).first<JobRow>();
}

/** Whether the runner has something to do with this row: a live job, or an undo left over. */
export const jobIsDue = (job: Pick<JobRow, "state" | "step">): boolean =>
  !FINAL_JOB_STATES.has(job.state) || job.step === UNDO_STEP;

/** Takes the job for one run, or null when another runner holds it (or it has nothing to do). */
async function claimJob(env: CloudEnv, jobId: string, now: number, leaseMs: number): Promise<string | null> {
  const leaseId = crypto.randomUUID();
  const claimed = await env.DB.prepare(`
    update cloud_jobs set lease_id = ?, lease_until = ?
    where job_id = ? and (lease_until is null or lease_until <= ?)
      and (state not in ('done', 'failed', 'cancelled') or step = ?)
  `).bind(leaseId, now + leaseMs, jobId, now, UNDO_STEP).run();
  return (claimed.meta?.changes ?? 0) === 1 ? leaseId : null;
}

const PATCH_COLUMNS = ["state", "message", "error", "approval_url", "source_deleted", "source_instance_id", "target_instance_id", "target_launch_id", "target_machine_key", "facts_json"] as const;

/** One write under the lease; false when the lease was lost (another runner took the job). */
async function writeJob(
  env: CloudEnv,
  jobId: string,
  leaseId: string,
  now: number,
  write: { patch?: JobPatch; step?: string; nextAt?: number; attempts?: number; stepStarted?: boolean; release?: boolean; clearCancel?: boolean },
): Promise<boolean> {
  const sets: string[] = [];
  const binds: Array<string | number | null> = [];
  for (const column of PATCH_COLUMNS) {
    if (write.patch && Object.hasOwn(write.patch, column)) {
      sets.push(`${column} = ?`);
      binds.push(write.patch[column] ?? null);
    }
  }
  if (write.step !== undefined) {
    sets.push("step = ?");
    binds.push(write.step);
  }
  if (write.stepStarted) {
    sets.push("step_started_at = ?");
    binds.push(now);
  }
  if (write.nextAt !== undefined) {
    sets.push("next_at = ?");
    binds.push(write.nextAt);
  }
  if (write.attempts !== undefined) {
    sets.push("attempts = ?");
    binds.push(write.attempts);
  }
  if (write.release) sets.push("lease_id = null", "lease_until = null");
  if (write.clearCancel) sets.push("cancel_requested_at = null");
  sets.push("updated_at = ?");
  binds.push(now);
  const written = await env.DB.prepare(`update cloud_jobs set ${sets.join(", ")} where job_id = ? and lease_id = ?`)
    .bind(...binds, jobId, leaseId).run();
  return (written.meta?.changes ?? 0) === 1;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A sentence's end: what a step threw, as the person reads it. */
const asSentence = (text: string): string => {
  const trimmed = text.trim() || "Something went wrong.";
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

/**
 * Runs one job for up to `STEPS_PER_RUN` steps, if no other runner holds it.
 * Safe to call from a request (after its answer) and from the cron at once:
 * only one of them gets the lease.
 */
export async function runJob(env: CloudEnv, jobId: string, deps: CloudJobDeps, options: { fromRequest?: boolean } = {}): Promise<void> {
  const clock = deps.clock ?? (() => Date.now());
  const claimedAt = clock();
  const leaseId = await claimJob(env, jobId, claimedAt, options.fromRequest ? REQUEST_LEASE_MS : LEASE_MS);
  if (!leaseId) return;
  let released = false;
  try {
    for (let run = 0; run < STEPS_PER_RUN; run += 1) {
      if (run > 0) {
        // Each step gets the whole lease: a long one before it doesn't shorten it.
        const leaseMs = options.fromRequest ? REQUEST_LEASE_MS : LEASE_MS;
        const extended = await env.DB.prepare("update cloud_jobs set lease_until = ? where job_id = ? and lease_id = ?").bind(clock() + leaseMs, jobId, leaseId).run();
        if ((extended.meta?.changes ?? 0) !== 1) {
          released = true;
          return;
        }
      }
      const job = await readJob(env, jobId);
      if (!job || job.lease_id !== leaseId) {
        released = true;
        return;
      }
      const kind = KINDS.get(job.kind);
      if (!kind || !jobIsDue(job)) break;
      if (!deps.provider) break;
      const now = clock();
      const ctx: JobContext = {
        provider: deps.provider,
        deps,
        now,
        save: async (patch) => {
          if (!(await writeJob(env, jobId, leaseId, clock(), { patch }))) throw new Error("DAEX Cloud lost track of this job for a moment.");
        },
      };
      // An undo left over from a failure or a cancel: tried until nothing is left.
      if (job.step === UNDO_STEP) {
        const why = job.state === "cancelled" ? "cancelled" : "failed";
        const done = await kind.undo(env, job, ctx, why).catch((error: unknown) => {
          reportCloudFailure("cloud.job_undo_failed", { jobId, job: job.kind, message: errorText(error) });
          return false;
        });
        const attempts = job.attempts + 1;
        const giveUp = !done && attempts >= MAX_UNDO_ATTEMPTS;
        if (giveUp) reportCloudFailure("cloud.job_undo_gave_up", { jobId, job: job.kind });
        // Read again: the try just now may have saved what it did (`ctx.save`), and `job` is from before it.
        const patch = giveUp ? await readJob(env, jobId).then((latest) => kind.undoGaveUp?.(env, latest ?? job, ctx)).catch((error: unknown) => {
          reportCloudFailure("cloud.job_undo_failed", { jobId, job: job.kind, message: errorText(error) });
          return undefined;
        }) : undefined;
        await writeJob(env, jobId, leaseId, now, done || giveUp
          ? { patch, step: END_STEP, attempts: 0, release: true }
          : { attempts, nextAt: now + UNDO_RETRY_MS, release: true });
        released = true;
        return;
      }
      // A blocked account's live job never runs another forward step: route
      // cancellable steps to UNDO_STEP so temporary target computers or snapshot
      // forks are cleaned up, and end post-handoff non-cancellable steps directly
      // so undo never deletes a computer that already holds the landed lane.
      const blocked = await env.DB.prepare("select 1 as one from cloud_blocks where user_id in (?, ?) limit 1")
        .bind(job.user_id, await deletedAccountKey(job.user_id)).first<{ one: number }>();
      if (blocked != null) {
        const canUndo = kind.cancellable(job.step);
        await writeJob(env, jobId, leaseId, now, {
          patch: kind.failed(job, "DAEX Cloud is turned off for this account. Contact DAEX support if you think this is a mistake."),
          step: canUndo ? UNDO_STEP : END_STEP,
          attempts: 0,
          nextAt: now,
          clearCancel: true,
          ...(canUndo ? {} : { release: true }),
        });
        logCloud("cloud.job_blocked", { jobId, job: job.kind, step: job.step, undo: canUndo });
        if (!canUndo) {
          released = true;
          return;
        }
        continue;
      }
      // A cancel asked for since the last step: done now, if the step still allows it.
      if (job.cancel_requested_at != null) {
        if (kind.cancellable(job.step)) {
          await writeJob(env, jobId, leaseId, now, { patch: kind.cancelled(job), step: UNDO_STEP, attempts: 0, nextAt: now, clearCancel: true });
          logCloud("cloud.job_cancelled", { jobId, job: job.kind, step: job.step });
          continue;
        }
        await writeJob(env, jobId, leaseId, now, { clearCancel: true });
      }
      let result: StepResult;
      try {
        result = await kind.run(env, job, ctx);
      } catch (error) {
        const attempts = job.attempts + 1;
        logCloud("cloud.job_step_threw", { jobId, job: job.kind, step: job.step, attempts, message: errorText(error) });
        if (attempts < MAX_STEP_ATTEMPTS) {
          const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (attempts - 1));
          await writeJob(env, jobId, leaseId, clock(), { attempts, nextAt: clock() + delay, release: true });
          released = true;
          return;
        }
        result = { kind: "fail", code: kind.stepExceptionCode ?? "step_exception", error: asSentence(errorText(error)) };
      }
      const after = clock();
      if (result.kind === "fail") {
        if (result.refused) logCloud("cloud.job_refused", { jobId, job: job.kind, step: job.step, ...(result.code ? { code: result.code } : {}), message: result.error });
        else if (result.reported) logCloud("cloud.job_failed", { jobId, job: job.kind, step: job.step, code: result.code, message: result.error });
        else reportCloudFailure("cloud.job_failed", {
          jobId, job: job.kind, step: job.step, code: result.code ?? "step_failed", message: result.error,
          reason: result.code === "step_exception" ? "retries_exhausted" : "step_failed", outcome: "failed",
        });
        await writeJob(env, jobId, leaseId, after, { patch: kind.failed(job, result.error), step: UNDO_STEP, attempts: 0, nextAt: after });
        continue;
      }
      if (result.kind === "end") {
        await writeJob(env, jobId, leaseId, after, { patch: result.patch, step: END_STEP, attempts: 0, release: true });
        logCloud("cloud.job_ended", { jobId, job: job.kind, state: result.patch.state ?? job.state });
        released = true;
        return;
      }
      if (result.kind === "wait") {
        await writeJob(env, jobId, leaseId, after, { patch: result.patch, nextAt: after + result.delayMs, attempts: 0, release: true });
        released = true;
        return;
      }
      const delay = result.delayMs ?? 0;
      await writeJob(env, jobId, leaseId, after, { patch: result.patch, step: result.step, stepStarted: true, attempts: 0, nextAt: after + delay });
      if (delay > 0) break;
    }
  } finally {
    if (!released) {
      await env.DB.prepare("update cloud_jobs set lease_id = null, lease_until = null where job_id = ? and lease_id = ?").bind(jobId, leaseId).run()
        .catch((error: unknown) => reportCloudFailure("cloud.job_release_failed", { jobId, message: errorText(error) }));
    }
  }
}

/**
 * The minute cron's share: the due jobs, a few a tick, one after another (each
 * step is a few provider calls); then the records past their week. One
 * indexed read when there are none.
 */
export async function runCloudJobs(env: CloudEnv, deps: CloudJobDeps): Promise<number> {
  const now = (deps.clock ?? (() => Date.now()))();
  const due = (await env.DB.prepare(`
    select job_id from cloud_jobs
    where next_at <= ? and (state not in ('done', 'failed', 'cancelled') or step = ?) and (lease_until is null or lease_until <= ?)
    order by next_at limit ?
  `).bind(now, UNDO_STEP, now, JOBS_PER_TICK).all<{ job_id: string }>()).results ?? [];
  for (const row of due) {
    try {
      await runJob(env, row.job_id, deps);
    } catch (error) {
      reportCloudFailure("cloud.job_run_failed", { jobId: row.job_id, message: errorText(error) });
    }
  }
  await env.DB.prepare(`
    delete from cloud_jobs where job_id in (
      select job_id from cloud_jobs where expires_at < ? and state in ('done', 'failed', 'cancelled') and step = ? limit ?
    )
  `).bind(now, END_STEP, EXPIRE_PER_TICK).run();
  return due.length;
}

/**
 * The computers a job works on (its source and its new computer), its undo
 * too: the minute cron's no-check-in sleep and 0-hours stop leave them alone,
 * since a move pauses its source's ADE (no check-ins) while it copies.
 */
export async function computersInJobs(env: CloudEnv): Promise<Set<string>> {
  const rows = (await env.DB.prepare(`
    select source_instance_id as a, target_instance_id as b from cloud_jobs j where ${liveJobSql("j")}
  `).all<{ a: string | null; b: string | null }>()).results ?? [];
  const out = new Set<string>();
  for (const row of rows) {
    if (row.a) out.add(row.a);
    if (row.b) out.add(row.b);
  }
  return out;
}

/** The words of every refusal of a computer a job or a move works on. */
export const COMPUTER_IN_JOB_MESSAGE = "This computer is being moved, copied or saved. Try again when that's done.";
export const COMPUTER_IN_MOVE_MESSAGE = "This computer is in the middle of a move. Try again when the move is done.";
/** The other way round: a move of a computer whose resize is still on its way (`disk_reserved_at`). */
export const COMPUTER_RESIZING_MESSAGE = "This computer is changing its size or disk. Try again in a few minutes.";
export const COMPUTER_UPDATING_MESSAGE = "This computer is already updating. Try again in a few minutes.";

/** A server move's first step while it waits for its agents (`timing: "idle"`, up to a day): it does nothing to either computer yet. */
export const MOVE_WAIT_STEP = "wait_idle";

/**
 * SQL: the `cloud_computers` row `alias` is on neither end of a running move,
 * a server's or an app's. `moving_from` says so only while the old computer
 * is there: the move that deleted it is over, whenever the row is cleared.
 */
export const notMovingSql = (alias: string): string => `not exists (select 1 from cloud_computers ms where ms.instance_id = ${alias}.moving_from and ms.deleted_at is null)
  and not exists (select 1 from cloud_computers mv where mv.moving_from = ${alias}.instance_id and mv.deleted_at is null)`;

/** `waitingMoveOk`: a move that still waits for its agents is no reason to say no. */
type JobBusyOptions = { waitingMoveOk?: boolean };
/** SQL: the job still works on its computers. One that ended but whose undo still runs does: it starts the old computer's ADE again, and may delete the new one. */
export const liveJobSql = (alias: string, { waitingMoveOk }: JobBusyOptions = {}): string =>
  `(${alias}.state not in ('done', 'failed', 'cancelled') or ${alias}.step = '${UNDO_STEP}')${waitingMoveOk ? ` and ${alias}.step <> '${MOVE_WAIT_STEP}'` : ""}`;
/** The jobs a person's delete or rest of a computer waits for (`serverJobHolds`). */
const HOLDS_COMPUTER: JobBusyOptions = { waitingMoveOk: true };

/**
 * SQL: the `cloud_computers` row `alias` is in no move (either end) and no
 * live job. For a write that must hold it, so nothing slips in between a read
 * and the write.
 */
export const notInJobSql = (alias: string, options: JobBusyOptions = {}): string => `${notMovingSql(alias)}
  and ${notHeldByJobSql(alias, options)}`;

/** SQL: the `cloud_computers` row `alias` is on neither end of a move, an app's or a server's: one that only waits for its agents is none yet, and one whose undo still runs is one. */
export const notInMoveSql = (alias: string): string => `${notMovingSql(alias)}
  and not exists (select 1 from cloud_jobs jm where jm.kind = 'move' and ${liveJobSql("jm", HOLDS_COMPUTER)}
    and (jm.source_instance_id = ${alias}.instance_id or jm.target_instance_id = ${alias}.instance_id))`;

/** SQL: no live job of the server's works on the `cloud_computers` row `alias`. */
const notHeldByJobSql = (alias: string, options: JobBusyOptions, also = ""): string => `not exists (select 1 from cloud_jobs jb where ${liveJobSql("jb", options)} ${also}
    and (jb.source_instance_id = ${alias}.instance_id or jb.target_instance_id = ${alias}.instance_id))`;

/** SQL: `serverJobHolds` says no, for the write that claims a delete. */
export const NOT_HELD_SQL = notHeldByJobSql("cloud_computers", HOLDS_COMPUTER);

/** SQL: no delete holds the `cloud_computers` row `alias` (`claimComputerDelete` and every other claim of one), and the sweep owes none, for the write that starts work on it. Binds `deleteClaimCutoff`. */
export const notDeletingSql = (alias: string): string => `(${alias}.mac_delete_after_save_at is null and (${alias}.idle_deleting_at is null or ${alias}.idle_deleting_at < ?))`;
export const deleteClaimCutoff = (now: number): number => now - SAVED_DELETE_CLAIM_STALE_MS;

/**
 * `notDeletingSql`'s answer for a row read already: a claim that still counts, or a delete the sweep owes
 * (`owedDeletes.ts`), however long that waits. The person deleted that computer, so nothing may save, keep or change it.
 */
export const isDeleting = (row: Pick<ComputerRow, "idle_deleting_at" | "mac_delete_after_save_at"> | null | undefined, now: number): boolean =>
  row != null && (row.mac_delete_after_save_at != null || (row.idle_deleting_at ?? 0) >= deleteClaimCutoff(now));

/** SQL: no update of the `cloud_computers` row `alias` waits for its boot report, nor a rollback of one (`isUpdateOrRollbackInFlight`): either restarts it. */
export const notUpdatingSql = (alias: string): string => `(coalesce(${alias}.update_state, '') <> 'updating'
  and not (coalesce(${alias}.update_state, '') = 'failed' and coalesce(${alias}.update_reason, '') in ('rollback', 'wake_rollback') and ${alias}.update_started_at is not null))`;

/**
 * SQL: the computer is there, and no resize, update, delete, move or other job
 * works on it, for the write that starts a job on it (`jobStartRefusal` says
 * which one did). An update's rollback waits for the job, so a job never waits
 * for the update. `cloud_jobs_one_live` holds only a job's source to one, not
 * its new computer. Binds its id and `deleteClaimCutoff`.
 */
export const jobMayStartSql = (): string =>
  `exists (select 1 from cloud_computers c where c.instance_id = ? and c.deleted_at is null and c.disk_reserved_at is null and ${notUpdatingSql("c")} and ${notDeletingSql("c")} and ${notInJobSql("c")})`;

export const COMPUTER_ALREADY_DELETING_MESSAGE = "DAEX Cloud is deleting this computer already. Nothing else was deleted.";

const deletingRow = (env: CloudEnv, instanceId: string): Promise<Pick<ComputerRow, "idle_deleting_at" | "mac_delete_after_save_at"> | null> =>
  env.DB.prepare("select idle_deleting_at, mac_delete_after_save_at from cloud_computers where instance_id = ? and deleted_at is null").bind(instanceId).first();

/** Why `jobMayStartSql` held a job back, or an update couldn't take the computer (`startCloudUpdate`); null when nothing it names does (any more). */
export async function jobStartRefusal(env: CloudEnv, instanceId: string, now: number): Promise<{ code: "computer_busy" | "computer_deleting" | "update_in_progress"; message: string } | null> {
  if (isDeleting(await deletingRow(env, instanceId), now)) return { code: "computer_deleting", message: COMPUTER_ALREADY_DELETING_MESSAGE };
  const busy = await computerJobBusy(env, instanceId);
  return busy ? { code: "computer_busy", message: busy } : await changeInFlight(env, instanceId);
}

/** SQL: no resize, update or move (an app's too) of the `cloud_computers` row `alias` is on its way. */
const notChangingSql = (alias: string): string => `${alias}.disk_reserved_at is null and ${notUpdatingSql(alias)} and ${notMovingSql(alias)}`;

async function changeInFlight(env: CloudEnv, instanceId: string): Promise<{ code: "computer_busy" | "update_in_progress"; message: string } | null> {
  const row = await env.DB.prepare(`
    select c.disk_reserved_at is not null as resizing, not ${notUpdatingSql("c")} as updating from cloud_computers c where c.instance_id = ? and c.deleted_at is null
  `).bind(instanceId).first<{ resizing: number; updating: number }>();
  if (row?.resizing) return { code: "computer_busy", message: COMPUTER_RESIZING_MESSAGE };
  return row?.updating ? { code: "update_in_progress", message: COMPUTER_UPDATING_MESSAGE } : null;
}

/** The work a delete nobody asks for just now waits for: a job, a move, a resize or an update. */
const workInFlight = async (env: CloudEnv, instanceId: string): Promise<string | null> =>
  await computerJobBusy(env, instanceId, HOLDS_COMPUTER) ?? (await changeInFlight(env, instanceId))?.message ?? null;

/**
 * Why a delete nobody asks for just now waits (`claimComputerDelete`'s `waits`), before the minutes its save takes; null
 * when it may go on. Another delete is a reason too: that computer may be gone already with only its row still open
 * (`ComputerCloseError`), and a save would read "couldn't reach it" and report it as kept.
 */
export async function cleanupBusy(env: CloudEnv, instanceId: string, now = Date.now()): Promise<{ code: "computer_busy" | "computer_deleting"; message: string } | null> {
  if (isDeleting(await deletingRow(env, instanceId), now)) return { code: "computer_deleting", message: COMPUTER_ALREADY_DELETING_MESSAGE };
  const busy = await workInFlight(env, instanceId);
  return busy ? { code: "computer_busy", message: busy } : null;
}

/**
 * A delete's claim, in the same write that checks for a running move or copy
 * (`serverJobHolds`) and for another delete: a move that begins after it is
 * refused, and one that began first refuses the delete, so the two never work
 * on one computer; and a delete the provider refuses never gives back a claim
 * another one still holds. The refusal, or null when the delete may go on.
 * Given back with `unclaimComputerDelete` when nothing was deleted.
 * `claimed`: the caller took the claim itself, at this same `now` (two deletes
 * can read the same millisecond, so the time alone doesn't say so). `ownJob`:
 * the job that deletes it, which is no reason to say no. `waits`: nobody asks
 * for this delete just now (a cleanup, the end of an automation's run), so it
 * waits for a resize, an update and an app's move too; a person's own delete
 * goes over those. `notUpdating`: the delete counts on the computer's rest, and
 * an update boots it. `also`: written right after the claim, in one batch.
 */
export async function claimComputerDelete(
  env: CloudEnv,
  instanceId: string,
  now: number,
  { claimed: held = false, ownJob = null, waits = false, notUpdating = false }: { claimed?: boolean; ownJob?: string | null; waits?: boolean; notUpdating?: boolean } = {},
  also: D1PreparedStatement | null = null,
): Promise<{ code: "computer_busy" | "computer_deleting" | "update_in_progress"; message: string } | null> {
  const claim = env.DB.prepare(`
    update cloud_computers set idle_deleting_at = ?
    where instance_id = ? and deleted_at is null and (${notDeletingSql("cloud_computers")} or idle_deleting_at = ?)
      and ${notHeldByJobSql("cloud_computers", HOLDS_COMPUTER, "and jb.job_id is not ?")}${waits ? ` and ${notChangingSql("cloud_computers")}` : ""}${notUpdating ? ` and ${notUpdatingSql("cloud_computers")}` : ""}
  `).bind(now, instanceId, deleteClaimCutoff(now), held ? now : null, ownJob);
  const [claimed] = await env.DB.batch([claim, ...(also ? [also] : [])]);
  if (claimed?.meta.changes === 1) return null;
  const busy = await serverJobHolds(env, instanceId, null, ownJob) ?? (waits ? await workInFlight(env, instanceId) : null);
  if (busy) return { code: "computer_busy", message: busy };
  // Closed already: nothing to claim, and the delete finishes what is left.
  const open = await env.DB.prepare(`select ${notUpdatingSql("cloud_computers")} as steady from cloud_computers where instance_id = ? and deleted_at is null`).bind(instanceId).first<{ steady: number }>();
  if (notUpdating && open?.steady === 0) return { code: "update_in_progress", message: COMPUTER_UPDATING_MESSAGE };
  return open ? { code: "computer_deleting", message: COMPUTER_ALREADY_DELETING_MESSAGE } : null;
}

/** A delete that didn't happen gives its claim back, so the computer takes work again. `also`: in the same batch. */
export const unclaimComputerDelete = (env: CloudEnv, instanceId: string, now: number, also: D1PreparedStatement[] = []): Promise<unknown> =>
  env.DB.batch([env.DB.prepare("update cloud_computers set idle_deleting_at = null where instance_id = ? and idle_deleting_at = ?").bind(instanceId, now), ...also])
    .catch((error: unknown) => reportCloudFailure("cloud.saved_delete_unclaim_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" }));

/**
 * Why nothing may restart, resize or move this computer now: a move copies
 * from it or into it (its row, or the one `moving_from` it: a move an app
 * runs has no job here), or a live job works on it. Null when it is free.
 */
export async function computerJobBusy(env: CloudEnv, instanceId: string, options: JobBusyOptions = {}): Promise<string | null> {
  const row = await env.DB.prepare(`
    select not (${notMovingSql("c")}) as moving, not (${notInJobSql("c", options)}) as working,
      exists (select 1 from cloud_jobs jm where jm.kind = 'move' and ${liveJobSql("jm", options)} and (jm.source_instance_id = c.instance_id or jm.target_instance_id = c.instance_id)) as move_job
    from cloud_computers c where c.instance_id = ? and c.deleted_at is null
  `).bind(instanceId).first<{ moving: number; working: number; move_job: number }>();
  if (row?.moving || row?.move_job) return COMPUTER_IN_MOVE_MESSAGE;
  return row?.working ? COMPUTER_IN_JOB_MESSAGE : null;
}

/**
 * Why a person may not delete (any live job) or rest (`kind: "move"`) this
 * computer now: a job of the server's works on it. A delete of either end of
 * a move or a copy can lose the files both hold in part, and a sleep stops the
 * transfer. A move that only waits for its agents holds neither, and an app's
 * own move has no job: it deletes its old computer through the same route. A
 * job's undo still counts: it deletes the new computer while the old one lives.
 */
export async function serverJobHolds(env: CloudEnv, instanceId: string, kind: "move" | null = null, ownJob: string | null = null): Promise<string | null> {
  const row = await env.DB.prepare(`
    select kind from cloud_jobs j where ${liveJobSql("j", HOLDS_COMPUTER)} and (? is null or kind = ?) and job_id is not ? and (source_instance_id = ? or target_instance_id = ?) limit 1
  `).bind(kind, kind, ownJob, instanceId, instanceId).first<{ kind: string }>();
  if (!row) return null;
  return row.kind === "move" ? COMPUTER_IN_MOVE_MESSAGE : COMPUTER_IN_JOB_MESSAGE;
}

/**
 * A read of a job by a caller that watches it (`GET /cloud/moves/:id`,
 * `GET /cloud/frees/:id`) runs its due step after the answer, so a watched
 * job goes on in seconds, not at the next minute's cron. Nothing when no step
 * is due or another runner holds it (the lease decides).
 */
export function nudgeJob(env: CloudEnv, job: JobRow, deps: CloudJobDeps, waitUntil: ((promise: Promise<unknown>) => void) | undefined, now: number): void {
  if (!waitUntil || !deps.provider || !jobIsDue(job) || job.next_at > now) return;
  if (job.lease_until != null && job.lease_until > now) return;
  waitUntil(runJob(env, job.job_id, deps, { fromRequest: true }).catch(() => undefined));
}

/** Asks a live job to stop at its next step boundary (`runJob` does the cancel). */
export async function requestJobCancel(env: CloudEnv, jobId: string, now: number): Promise<void> {
  await env.DB.prepare("update cloud_jobs set cancel_requested_at = ?, next_at = min(next_at, ?) where job_id = ? and state not in ('done', 'failed', 'cancelled')")
    .bind(now, now, jobId).run();
}

/**
 * Runs a best-effort cleanup command only when the box is currently running, so releasing an expiring hold never
 * wakes a sleeping box. `rowStatus`: the box's own row, to go by when the provider doesn't say.
 */
export async function tryExecIfRunning(
  ctx: JobContext,
  instanceId: string,
  command: string,
  timeoutMs: number,
  logEvent: string,
  rowStatus: string | null = null,
): Promise<{ exitCode: number; stdout: string } | null> {
  const status = await ctx.provider.getInstance(instanceId).then((live) => live.status, () => rowStatus);
  if (status !== "running") return null;
  try {
    return await ctx.provider.exec(instanceId, command, timeoutMs);
  } catch (error) {
    logCloud(logEvent, { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" });
    return null;
  }
}
