import { useCallback, useSyncExternalStore } from "react";
import { isDaexHostedRemote } from "../../../shared/codeHost";
import type { CopyRequest } from "../../../shared/projectCopyPlan";
import {
  CopyDestinationChangedError,
  copyDestinationOf,
  sameCopyDestination,
  type CopyDestination,
} from "./copyDestination";
import { captureError } from "../../../shared/sentry/capture";
import { arePathsEqual } from "../../lib/pathUtils";
import { ensurePlannedCopy, type CopyRun } from "./useCopyPlan";
import { showToast } from "../app/toast/toastStore";
import {
  describeCopyFailure,
  isUserFixableCopyFailure,
  type CopyFailure,
  type CopyOpenTarget,
} from "./projectCopies";


/**
 * The clones that put a copy of a repository on a machine, one job per
 * repository and machine, for the whole window.
 *
 * Every surface that adds a copy (the Add project form, the copies menu on a
 * tab, the start page) starts and reads its jobs here, so:
 * - a second start for a repository and machine whose clone still runs joins
 *   it instead of cloning twice (a form closed and opened again shows the
 *   clones it started);
 * - each job keeps its machine: a retry goes to the machine the first try
 *   went to;
 * - one job failing never touches another.
 *
 * A job lives while something shows it. When a job ends with nothing showing
 * its repository, a failure is told with a toast that names the machine, and
 * the job is dropped; when the last surface showing a repository closes, the
 * finished jobs of that repository are dropped.
 */

export type CopyJobStatus = "cloning" | "ready" | "failed";

export type CopyJobMachine = {
  machineId: string;
  name: string;
  /** Null for this computer. Every call of the job goes to this target. */
  targetId: string | null;
};

export type CopyJob = {
  key: string;
  repoKey: string;
  url: string;
  /** Folder name on the machine. */
  name: string;
  /** Parent folder on the machine; null lets the machine use its default. */
  parentDir: string | null;
  planId?: string;
  /** When the plan ends; past it the computer is asked again. */
  planExpiresAt?: number | null;
  /** What the plan was asked with, so a new one asks the same thing. */
  request?: CopyRequest | null;
  /** The folder the person agreed to. A new plan that names another one stops the job. */
  destination?: CopyDestination | null;
  /** The copy to `destination` started once already. */
  tried?: boolean;
  /** Exact existing checkout path picked from a `choose` plan. */
  chosenMatch?: string | null;
  displayName: string;
  machine: CopyJobMachine;
  status: CopyJobStatus;
  failure: CopyFailure | null;
  result: CopyOpenTarget | null;
};

export type StartCopyJobInput = Omit<CopyJob, "key" | "status" | "failure" | "result">;

type ReadyCallback = (target: CopyOpenTarget) => void;

type JobRun = CopyRun & {
  /** A surface asked for this copy for itself, so a send that joined it cannot cancel it. */
  wanted: boolean;
};

const jobs = new Map<string, CopyJob>();
/** The current run of each job, so a stale run's answer is ignored. */
const runs = new Map<string, JobRun>();
const readyCallbacks = new Map<string, Set<ReadyCallback>>();
const watchersByRepo = new Map<string, number>();
const listeners = new Set<() => void>();
const readyListeners = new Set<(job: CopyJob) => void>();
const EMPTY: readonly CopyJob[] = Object.freeze([]);
let listsByRepo = new Map<string, readonly CopyJob[]>();

export function copyJobKey(repoKey: string, machineId: string): string {
  return `${repoKey}\u0000${machineId}`;
}

function emit(): void {
  const next = new Map<string, CopyJob[]>();
  for (const job of jobs.values()) {
    const list = next.get(job.repoKey);
    if (list) list.push(job);
    else next.set(job.repoKey, [job]);
  }
  listsByRepo = new Map([...next].map(([repoKey, list]) => [repoKey, Object.freeze(list)]));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function isWatched(repoKey: string): boolean {
  return (watchersByRepo.get(repoKey) ?? 0) > 0;
}

function dropJob(key: string): void {
  jobs.delete(key);
  runs.delete(key);
  readyCallbacks.delete(key);
}

/** Stops a copy on its machine. The machine keeps one that another request joined. */
function cancelOnMachine(machineJobId: string): void {
  void window.ade?.projects?.cancelCopy?.(machineJobId).catch((error: unknown) => {
    captureError(error, { fingerprint: ["project-copy", "cancel"], level: "warning", handled: true });
  });
}

/** A cancelled run's job, named only after the cancel. A newer run that joined the same job keeps it. */
function cancelLateJob(key: string, machineJobId: string): void {
  if (runs.get(key)?.jobId !== machineJobId) cancelOnMachine(machineJobId);
}

async function cloneOnMachine(job: CopyJob, run: CopyRun): Promise<CopyOpenTarget> {
  const targetId = job.machine.targetId;
  const planCopy = window.ade?.projects?.planCopy;
  let planId = job.planId && (job.planExpiresAt == null || Date.now() < job.planExpiresAt) ? job.planId : null;
  let chosenMatch = job.chosenMatch ?? null;
  if (!planId) {
    if (!planCopy) throw new Error("Project copy is not available in this environment.");
    const plan = await planCopy(job.request ?? {
      targetId, source: { explicitCloneUrl: job.url }, reason: "copy", parentOverride: job.parentDir,
      // The machine names a DAEX-hosted project's folder from the account (as
      // `useDestination`): the name shown here can hold characters a folder can't.
      projectName: isDaexHostedRemote(job.url) ? null : job.name,
    });
    if (run.cancelled) throw new Error("The copy was cancelled.");
    const picked = job.chosenMatch;
    const match = picked ? plan.matches.find((path) => arePathsEqual(path, picked)) ?? null : null;
    if (job.destination) {
      if (plan.placement === "blocked") throw new Error(plan.reason ?? "Choose another folder.");
      const next = copyDestinationOf(plan, match);
      if (!next || !sameCopyDestination(job.destination, next, job.tried)) {
        throw new CopyDestinationChangedError(next, job.machine.targetId ? job.machine.name : "this computer");
      }
    }
    chosenMatch = plan.placement === "choose" ? match : null;
    planId = plan.planId;
  }
  const result = await ensurePlannedCopy(
    planId,
    targetId,
    chosenMatch,
    run,
    (machineJobId) => cancelLateJob(job.key, machineJobId),
  );
  const { rootPath, projectId } = result;
  return targetId ? { kind: "remote", targetId, projectId, rootPath, displayName: job.displayName }
    : { kind: "local", rootPath, displayName: job.displayName };
}

/** Whether the job's machine is still connected; asked once, when a clone fails. */
async function machineStillOnline(job: CopyJob): Promise<boolean> {
  const targetId = job.machine.targetId;
  if (!targetId) return true;
  try {
    const snapshot = await window.ade.remoteRuntime.getConnectionSnapshot();
    return snapshot.connections.find((entry) => entry.target.id === targetId)?.state === "connected";
  } catch {
    return true;
  }
}

function runJob(job: CopyJob, wanted: boolean): void {
  const run: JobRun = { cancelled: false, jobId: null, wanted };
  runs.set(job.key, run);
  const current = () => !run.cancelled && runs.get(job.key) === run;
  void cloneOnMachine(job, run).then(
    (result) => {
      if (!current()) return;
      const done: CopyJob = { ...job, status: "ready", result, failure: null };
      const callbacks = [...(readyCallbacks.get(job.key) ?? [])];
      readyCallbacks.delete(job.key);
      if (isWatched(job.repoKey)) jobs.set(job.key, done);
      else dropJob(job.key);
      emit();
      for (const listener of readyListeners) listener(done);
      for (const callback of callbacks) {
        try {
          callback(result);
        } catch {
          // An open that throws is the opener's to report.
        }
      }
    },
    async (error: unknown) => {
      if (!current()) return;
      const online = await machineStillOnline(job);
      if (!current()) return;
      const failure = describeCopyFailure(error, online);
      if (isWatched(job.repoKey)) {
        jobs.set(job.key, { ...afterFailedTry(job, error), status: "failed", failure, result: null });
      } else {
        dropJob(job.key);
        showToast({
          id: `project-copy:${job.key}`,
          tone: "error",
          // This computer reads "this computer" mid-sentence.
          title: `Couldn't add a copy on ${job.machine.targetId == null ? "this computer" : job.machine.name}`,
          message: failure.reason,
          report: isUserFixableCopyFailure(failure.kind)
            ? false
            : { surface: "project_copy", code: failure.kind, technicalDetail: failure.detail },
        });
      }
      emit();
    },
  );
}

/**
 * What a job asks for on its next try. Its plan is spent. A changed folder is
 * the one the failure names, so the Retry after it agrees to that folder.
 */
export function afterFailedTry<T extends StartCopyJobInput>(job: T, error: unknown): T {
  const next: T = { ...job, planId: undefined, planExpiresAt: null };
  if (!job.destination) return next;
  if (error instanceof CopyDestinationChangedError) {
    return error.destination ? { ...next, destination: error.destination, tried: false } : next;
  }
  return { ...next, tried: true };
}

/** Whether a job goes to another folder than `input` agreed to. A job with no agreed folder says nothing. */
function goesElsewhere(job: CopyJob, input: StartCopyJobInput): boolean {
  const path = job.result?.rootPath ?? job.destination?.path;
  return Boolean(input.destination && path && !arePathsEqual(path, input.destination.path));
}

/**
 * Starts the clone of a repository on one machine, or joins the one that is
 * already running there. A finished copy is not cloned again; a failed one is
 * tried again. `onReady` runs once the copy is there (at once when it already is).
 *
 * A copy that runs into another folder than the one agreed to is not joined:
 * the machine makes one copy of a repository at a time, so the running job
 * comes back and `onReady` does not run for it.
 */
export function startCopyJob(input: StartCopyJobInput, onReady?: ReadyCallback): CopyJob {
  return startOrJoin(input, true, onReady);
}

function startOrJoin(input: StartCopyJobInput, wanted: boolean, onReady?: ReadyCallback): CopyJob {
  const key = copyJobKey(input.repoKey, input.machine.machineId);
  const existing = jobs.get(key);
  if (existing?.status === "cloning") {
    if (!goesElsewhere(existing, input)) {
      if (onReady) addReadyCallback(key, onReady);
      const run = runs.get(key);
      if (run && wanted) run.wanted = true;
    }
    return existing;
  }
  if (existing?.status === "ready" && existing.result && !goesElsewhere(existing, input)) {
    onReady?.(existing.result);
    return existing;
  }
  const job: CopyJob = { ...input, key, status: "cloning", failure: null, result: null };
  jobs.set(key, job);
  if (onReady) addReadyCallback(key, onReady);
  runJob(job, wanted);
  emit();
  return job;
}

/**
 * Tries a failed job again, on the same machine. `parentDir` changes the
 * folder first (the person picked another one); without it the folder stays.
 */
export function retryCopyJob(key: string, change: { parentDir?: string | null } = {}): void {
  const existing = jobs.get(key);
  if (!existing || existing.status !== "failed") return;
  const job: CopyJob = {
    ...existing,
    // Another folder is a new choice: the plan and the folder agreed to before do not count for it.
    ...(change.parentDir !== undefined && change.parentDir !== existing.parentDir
      ? { parentDir: change.parentDir, request: null, destination: null, chosenMatch: null, tried: false }
      : {}),
    status: "cloning",
    failure: null,
    result: null,
  };
  jobs.set(key, job);
  runJob(job, true);
  emit();
}

/**
 * One copy as a promise, for a send that waits on it (the lane launch card's
 * first step). It joins a copy that already runs for the same repository and
 * machine, when that copy goes to the folder agreed to. A failure rejects with
 * the plain reason and shows no toast: the launch card says it.
 */
export async function runCopyJob(input: StartCopyJobInput): Promise<CopyOpenTarget> {
  const key = copyJobKey(input.repoKey, input.machine.machineId);
  const agreed = input.destination ?? null;
  const running = jobs.get(key);
  if (running?.status === "cloning" && goesElsewhere(running, input)) {
    throw new Error(`Another copy of this project is going to ${running.destination?.path}. Wait for it, then retry.`);
  }
  const release = watchCopyJobs(input.repoKey);
  try {
    const target = await new Promise<CopyOpenTarget>((resolve, reject) => {
      const settle = (): boolean => {
        const job = jobs.get(key);
        if (job?.status === "cloning") return false;
        unsubscribe();
        if (job?.status === "ready" && job.result) resolve(job.result);
        else if (job?.failure?.kind === "destination_changed" && job.destination && agreed && !sameCopyDestination(agreed, job.destination)) {
          reject(new CopyDestinationChangedError(job.destination, input.machine.targetId ? input.machine.name : "this computer"));
        } else reject(new Error(job?.failure?.reason ?? "The copy was cancelled."));
        return true;
      };
      const unsubscribe = subscribe(() => void settle());
      leaveBySend.set(input, () => {
        unsubscribe();
        release();
        reject(new Error("The copy was cancelled."));
      });
      startOrJoin(input, false);
      settle();
    });
    // A copy this send joined before its folder was known can end in another one.
    if (agreed && !arePathsEqual(target.rootPath, agreed.path)) {
      throw new CopyDestinationChangedError(
        { placement: "registered", path: target.rootPath },
        input.machine.targetId ? input.machine.name : "this computer",
      );
    }
    return target;
  } finally {
    leaveBySend.delete(input);
    release();
  }
}

/** Ends the wait of a send on its copy, by the job input the send passed to `runCopyJob`. */
const leaveBySend = new Map<StartCopyJobInput, () => void>();

/**
 * Stops the running copy of `input`, unless a surface asked for that copy too,
 * something besides the caller still shows it, or it goes to another folder.
 * A copy the machine has not named yet stops as soon as it does.
 */
export function cancelCopyJob(input: StartCopyJobInput): void {
  const { repoKey } = input;
  const key = copyJobKey(repoKey, input.machine.machineId);
  // The caller stops waiting in every case, so it never counts as someone who still wants the copy.
  leaveBySend.get(input)?.();
  const running = jobs.get(key);
  const run = runs.get(key);
  if (running?.status !== "cloning" || !run || run.wanted
    || goesElsewhere(running, input) || isWatched(repoKey)) return;
  run.cancelled = true;
  dropJob(key);
  emit();
  if (run.jobId) cancelOnMachine(run.jobId);
}

function addReadyCallback(key: string, callback: ReadyCallback): void {
  const set = readyCallbacks.get(key) ?? new Set<ReadyCallback>();
  set.add(callback);
  readyCallbacks.set(key, set);
}

/** Runs `callback` when the job's copy is there; at once when it already is. */
export function whenCopyJobReady(key: string, callback: ReadyCallback): void {
  const job = jobs.get(key);
  if (job?.status === "ready" && job.result) {
    callback(job.result);
    return;
  }
  if (job) addReadyCallback(key, callback);
}

/**
 * Marks a repository as shown, for as long as the returned function is not
 * called. Finished jobs of a repository nobody shows are dropped.
 */
export function watchCopyJobs(repoKey: string): () => void {
  watchersByRepo.set(repoKey, (watchersByRepo.get(repoKey) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (watchersByRepo.get(repoKey) ?? 1) - 1;
    if (left > 0) {
      watchersByRepo.set(repoKey, left);
      return;
    }
    watchersByRepo.delete(repoKey);
    let changed = false;
    for (const job of [...jobs.values()]) {
      if (job.repoKey !== repoKey || job.status === "cloning") continue;
      dropJob(job.key);
      changed = true;
    }
    if (changed) emit();
  };
}

/** Called with each job that finishes with its copy in place. */
export function subscribeCopyJobReady(listener: (job: CopyJob) => void): () => void {
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}

/** The jobs of one repository, live. */
export function useCopyJobs(repoKey: string | null): readonly CopyJob[] {
  const getSnapshot = useCallback(
    () => (repoKey ? listsByRepo.get(repoKey) ?? EMPTY : EMPTY),
    [repoKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
