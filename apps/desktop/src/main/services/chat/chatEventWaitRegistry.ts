import { randomUUID } from "node:crypto";
import { createEventWaitSchema } from "./eventWaitInput";
import type { ChatEventWait, CreateEventWaitArgs, MatchedWorkflowRun } from "../../../shared/chatEventWait";
import {
  normalizeWorkflowRunId,
  normalizeWorkflowSha,
  routineEventType,
  workflowRunFilterHasSelector,
  workflowRunMatchesFilter,
  type RoutineEventFilter,
} from "../../../shared/routineEventFilter";
import type { AutomationWebhookEndpoint } from "../../../shared/types/automations";
import { linearWaitFacts, type LinearAutomationDispatch } from "../automations/linearAutomationDispatch";
import type { AdeDb } from "../state/kvDb";
import type { Logger } from "../logging/logger";

const day = 86_400_000;
/** How far the relay's clock may run behind this machine's for a live workflow run to still count as after its wait. */
export const CLOCK_SKEW_SLACK_MS = 5_000;
/** The newest woken runs one wait remembers (`ChatEventWait.suppressedRunAttempts`): ten hours at the wake limit. */
const MAX_SUPPRESSED_RUN_ATTEMPTS = 200;
const active = "('waiting','ready','delivering')";
export type WaitSignal = {
  event: string;
  at: string;
  repo?: string;
  number?: number;
  targetBranch?: string;
  runId?: string;
  runAttempt?: number;
  workflowName?: string;
  workflowPath?: string;
  workflowEvent?: string;
  branch?: string | null;
  sha?: string;
  conclusion?: string;
  headRepo?: string | null;
  htmlUrl?: string;
  /** True when synthesized from a GitHub REST snapshot rather than a live relay webhook. */
  fromRest?: boolean;
  issue?: string;
  identifier?: string;
  state?: string;
  hookId?: string;
};

export type WorkflowRunSnapshot = {
  runId: string;
  runAttempt: number;
  status: string;
  conclusion?: string | null;
  workflowName?: string | null;
  workflowPath?: string | null;
  workflowEvent?: string | null;
  branch?: string | null;
  sha?: string | null;
  repo?: string | null;
  headRepo?: string | null;
  htmlUrl?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
};

export type WorkflowRunQuery = {
  runId?: string;
  sha?: string;
  branch?: string;
  workflow?: string;
  /** Skip `/actions/workflows/<file>/runs` narrowing so display-name matches on other files are found. */
  skipWorkflowFileQuery?: boolean;
  /** Called for every run read, page by page. True ends the scan: everything the caller looked for was found. */
  matchesSnapshot?: (snapshot: WorkflowRunSnapshot) => boolean;
};

export type WorkflowRunReadResult =
  | WorkflowRunSnapshot[]
  | {
    runs: WorkflowRunSnapshot[];
    /**
     * GitHub had more runs than it lists. Any of them may be the one: a run that
     * was in progress, or rerun, when the wait was armed was created before it.
     */
    truncated?: boolean;
    /** Only the named file's runs were read, and another workflow's display name equals that file name. */
    nameMatchesAnotherWorkflow?: boolean;
  };

const unpackWorkflowRunResult = (result: WorkflowRunReadResult): {
  runs: WorkflowRunSnapshot[];
  truncated: boolean;
  nameMatchesAnotherWorkflow: boolean;
} =>
  Array.isArray(result)
    ? { runs: result, truncated: false, nameMatchesAnotherWorkflow: false }
    : {
      runs: result.runs,
      truncated: Boolean(result.truncated),
      nameMatchesAnotherWorkflow: Boolean(result.nameMatchesAnotherWorkflow),
    };

/** Whether an event from before this GitHub wait can satisfy it: a named PR stays merged, and a named run or commit stays built. */
export const githubWaitIsStateful = (wait: Pick<ChatEventWait, "event" | "numbers" | "runId" | "sha">): boolean =>
  (wait.event === "github.pr_merged" && Boolean(wait.numbers?.length))
  || (wait.event === "github.workflow_run_completed" && Boolean(wait.runId || wait.sha));

const isCompletedRun = (snapshot: WorkflowRunSnapshot): boolean => snapshot.status.toLowerCase() === "completed";

const signalRunAttempt = (signal: WaitSignal): number =>
  typeof signal.runAttempt === "number" && Number.isSafeInteger(signal.runAttempt) && signal.runAttempt > 0
    ? signal.runAttempt
    : 1;

/** A run's facts as `workflowRunMatchesFilter` reads them. */
const workflowSignalFacts = (signal: WaitSignal, runId: string, repo: string | undefined) => ({
  repo: signal.repo ?? repo ?? null,
  headRepo: signal.headRepo,
  runId,
  runAttempt: signalRunAttempt(signal),
  workflowName: signal.workflowName ?? null,
  workflowPath: signal.workflowPath ?? null,
  workflowEvent: signal.workflowEvent,
  branch: signal.branch,
  sha: signal.sha ?? null,
  conclusion: signal.conclusion ?? null,
});

type EndpointService = {
  createEndpoint: (args: { label: string }) => Promise<AutomationWebhookEndpoint>;
  getEndpoint?: (hookId: string) => Promise<AutomationWebhookEndpoint>;
  retireEndpoint: (hookId: string) => Promise<boolean>;
};

type WaitOwner = {
  title?: string;
  repo?: string;
  /** Recheck ownership synchronously after repository or callback setup. */
  assertActive?: () => void;
  // One initial read per PR closes the subscribe vs already-merged race.
  readPr?: (number: number) => Promise<{ merged: boolean; closed: boolean; targetBranch?: string }>;
  /** Resolve a 7-39 character commit SHA prefix to a full 40-character lowercase SHA. */
  resolveCommitSha?: (sha: string) => Promise<string>;
  /** One initial REST read for workflow runs closes the subscribe vs already-completed race. */
  readWorkflowRuns?: (query: WorkflowRunQuery) => Promise<WorkflowRunReadResult>;
};

type Row = { payload: string };
const decode = (row: Row) => JSON.parse(row.payload) as ChatEventWait;
const same = (a?: string, b?: string) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());
const isHttpNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "status" in error && (error as { status?: unknown }).status === 404;

/**
 * A durable inbox for one-shot conditions. Only the chat owner delivers. The
 * existing ingress services own all connections and cursor catch-up. No timer
 * checks external state. A single timer handles expiry and deferred deliveries.
 */
export function createChatEventWaitRegistry(deps: {
  db: Pick<AdeDb, "get" | "all" | "run" | "runChanged">;
  projectId: string;
  logger: Logger;
  recoverPr?: (repo: string, number: number) => ReturnType<NonNullable<WaitOwner["readPr"]>>;
  recoverWorkflowRuns?: (repo: string, query: WorkflowRunQuery) => Promise<WorkflowRunReadResult>;
  changed: (sessionId: string) => void;
  deliver: (wait: ChatEventWait, recovering: boolean) => Promise<"delivered" | "deferred" | "cancelled" | "pending">;
}) {
  const { db, projectId } = deps;
  let checkAdmission: (() => void) | null = null;
  let linear: {
    prepare(): Promise<void>;
    activate(): void;
    resolveIssue(identifier: string): Promise<string | undefined>;
  } | undefined;
  let endpoints: EndpointService | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let draining = false;
  let retryMs = 0;
  let failures = 0;
  let repair: { repo: string; cursor: string | null; attempts: number; pending: Set<number> } | undefined;
  let workflowRepair: { repo: string; cursor: string | null; attempts: number; pendingKeys: Set<string> } | undefined;
  // A Linear or workflow_run delivery can cross async setup/lookup. Keep
  // normalized facts for setups in flight so no live delivery is missed.
  const armingLinear = new Map<string, { event: string; facts: WaitSignal[] }>();
  const armingWorkflow = new Map<string, { repo?: string; runId: string; facts: WaitSignal[]; overflowed: boolean }>();
  // Bounded expiry grace for SHA waits while their initial REST lookup is in flight.
  const initialReadInFlight = new Map<string, number>();
  const deferredSessions = new Set<string>();
  const reservations = new Map<string, string>();
  const pending = new Map<string, Promise<ChatEventWait & { webhookUrl?: string }>>();
  const read = (id: string) => {
    const row = db.get<Row>("select payload from chat_event_waits where project_id=? and id=?", [projectId, id]);
    return row && decode(row);
  };
  const rows = (condition: string, params: string[] = []) => db.all<Row>(
    `select payload from chat_event_waits where project_id=? and ${condition}`, [projectId, ...params],
  ).map(decode);
  const has = (family: "github" | "linear") => Boolean(db.get(
    "select 1 from chat_event_waits where project_id=? and status='waiting' and event glob ? limit 1",
    [projectId, family + ".*"],
  ));
  const list = ({ sessionId, includeHistory }: { sessionId?: string; includeHistory?: boolean } = {}) =>
    rows(`${sessionId ? "session_id=?" : "1=1"} and ${includeHistory ? "1=1" : "status in " + active} order by (status in ${active}) desc, updated_at desc limit 256`,
      sessionId ? [sessionId] : []);
  const filters = (): RoutineEventFilter[] => rows("status='waiting'").flatMap((wait) => {
    const type = routineEventType(wait.event);
    if (!type || Date.parse(wait.expiresAt) <= Date.now()) return [];
    if (type === "github.workflow_run_completed" && !workflowRunFilterHasSelector(wait)) return [];
    return [{
      type, repo: wait.repo, targetBranch: wait.targetBranch,
      ...(wait.runId ? { runId: wait.runId } : {}),
      ...(wait.minRunAttempt && wait.minRunAttempt > 1 ? { minRunAttempt: wait.minRunAttempt } : {}),
      ...(wait.workflow ? { workflow: wait.workflow } : {}),
      ...(wait.branch ? { branch: wait.branch } : {}),
      ...(wait.sha ? { sha: wait.sha } : {}),
      waitUntil: wait.expiresAt, linearIssue: wait.linearIssueId ?? wait.issue, linearState: wait.state,
      numbers: wait.numbers?.filter((n) => !wait.matched.includes(n)),
      ...(wait.hookId ? { webhook: { hookId: wait.hookId } } : {}),
    }];
  });

  const retire = (hookId: string) => {
    void endpoints?.retireEndpoint(hookId).catch((error) =>
      deps.logger.warn("chat.event_wait_retire_failed", { hookId, error: String(error) }));
  };

  // Comparing the entire previous payload also protects partial progress if
  // a sibling local runtime observes a second delivery at the same time.
  // The event deadline is fixed. Once matched, allow a busy chat a day
  // to accept delivery, independent of how little of the wait was left.
  const deadline = (wait: ChatEventWait) =>
    new Date(Date.parse(wait.expiresAt) + (wait.status === "waiting" ? 0 : day)).toISOString();
  const change = (old: ChatEventWait, wanted: ChatEventWait) => {
    const next = wanted.status === "failed" && !wanted.failedAt
      ? { ...wanted, failedAt: new Date().toISOString() }
      : wanted;
    if (!db.runChanged(
      "update chat_event_waits set status=?, payload=?, expires_at=?, updated_at=? where project_id=? and id=? and payload=?",
      [next.status, JSON.stringify(next), deadline(next), Date.now(), projectId, old.id, JSON.stringify(old)],
    )) return false;
    if (old.status === "waiting" && old.hookId && next.status !== "waiting") retire(old.hookId);
    if (next.status !== "delivering" && !(old.status === "delivering" && next.status === "ready")) deps.changed(next.sessionId);
    return true;
  };

  // Give a restarted or resumed computer a bounded chance to drain events
  // that arrived before expiry. Never extend the matching or Cloud wake window.
  // Ingress can still be processing a second page after a short freeze.
  // An active read defers expiry only. Event timestamps keep the original cutoff.
  let githubDrains = 0;
  let catchUpSince = 0;
  let catchUpUntil = 0;
  const beginCatchUp = () => {
    catchUpSince = Date.now();
    catchUpUntil = catchUpSince + 120_000;
  };
  // A relay page may arrive before a thawed timer runs. Notice the
  // missed deadline before that page can replace the timer.
  let nextDrainAt = Infinity;
  const checkForResume = () => {
    if (Date.now() > nextDrainAt + 5_000) beginCatchUp();
  };
  let readFailures = 0;
  type Wake = { expiry: string | null; ready: number; recovery: number | null };
  const armDrain = (timeout: number) => {
    nextDrainAt = Date.now() + timeout;
    timer = setTimeout(() => {
      checkForResume();
      nextDrainAt = Infinity;
      void drain().catch((error) => {
        deps.logger.warn("chat.event_wait_drain_failed", { error: String(error) });
      });
    }, timeout);
    timer.unref?.();
  };
  let urgent = false;
  const schedule = (immediate = false) => {
    if (stopped) return;
    if (draining) { urgent ||= immediate; return; }
    immediate ||= urgent;
    urgent = false;
    checkForResume();
    // A new short wait can expire before the catch-up window ends.
    const nowMs = Date.now();
    const activeGraces = [...initialReadInFlight.entries()].filter(([, until]) => until > nowMs);
    const catchUpSinceIso = new Date(catchUpSince).toISOString();
    const catchUpUntilIso = new Date(catchUpUntil).toISOString();
    let wake: Wake | undefined | null;
    try {
      if (activeGraces.length > 0) {
        const nowIso = new Date(nowMs).toISOString();
        const graceClauses: string[] = [];
        const graceParams: string[] = [];
        for (const [id, until] of activeGraces) {
          const untilIso = new Date(until).toISOString();
          graceClauses.push("when status='waiting' and id=? and expires_at<=? then max(?, case when expires_at<=? then ? else ? end)");
          graceParams.push(id, nowIso, untilIso, catchUpSinceIso, catchUpUntilIso, untilIso);
        }
        wake = db.get<Wake>(
          `select min(case ${graceClauses.join(" ")} when status='waiting' and expires_at<=? then ? else expires_at end) expiry,
            max(status='ready') ready,
            min(case when status='delivering' then updated_at end) recovery
            from chat_event_waits where project_id=? and status in ${active}`,
          [...graceParams, catchUpSinceIso, catchUpUntilIso, projectId],
        );
      } else {
        wake = db.get<Wake>(
          `select min(case when status='waiting' and expires_at<=? then ? else expires_at end) expiry,
            max(status='ready') ready,
            min(case when status='delivering' then updated_at end) recovery
            from chat_event_waits where project_id=? and status in ${active}`,
          [catchUpSinceIso, catchUpUntilIso, projectId],
        );
      }
    } catch (error) {
      // A match may already be committed. Replay then finds no waiting row.
      // Retry the drain locally, preserving a sooner timer and backing off.
      if (readFailures < 6) {
        const delay = 5000 * 2 ** readFailures++;
        if (nextDrainAt > Date.now() + delay) {
          clearTimeout(timer);
          armDrain(delay);
        }
      }
      throw error;
    }
    readFailures = 0;
    nextDrainAt = Infinity;
    clearTimeout(timer);
    if (!wake?.expiry) return;
    const expiry = Date.parse(wake.expiry);
    const delay = Math.min(expiry - Date.now(),
      wake.ready ? (immediate ? 0 : retryMs) : Infinity,
      wake.recovery == null ? Infinity : wake.recovery + 120_000 - Date.now());
    const backoff = failures ? Math.min(300_000, 5000 * 2 ** failures) : 0;
    const timeout = Math.max(backoff, Number.isFinite(delay) ? delay : 300_000);
    armDrain(timeout);
  };

  const drain = async () => {
    if (draining || stopped) return;
    draining = true;
    try {
      const now = Date.now();
      const batch = db.all<Row>(`select payload from chat_event_waits where project_id=? and status in ${active}
        and (status='ready' or expires_at<=? or (status='delivering' and updated_at<=?)) order by updated_at`,
        [projectId, new Date(now).toISOString(), now - 120_000]).map(decode);
      deferredSessions.clear();
      const busy = new Set<string>();
      let retry = false;
      for (const wait of batch) {
        if (stopped) return;
        if (wait.status === "waiting") {
          const expiry = Date.parse(wait.expiresAt);
          const inFlightGraceUntil = initialReadInFlight.get(wait.id);
          if (inFlightGraceUntil) {
            if (now < inFlightGraceUntil) continue;
            initialReadInFlight.delete(wait.id);
          }
          if (now < catchUpUntil && expiry <= catchUpSince) continue;
          if (githubDrains && wait.event.startsWith("github.") && expiry <= now) {
            beginCatchUp();
            continue;
          }
        }
        if (Date.parse(deadline(wait)) <= Date.now()) {
          change(wait, { ...wait, status: "expired" });
          continue;
        }
        if (busy.has(wait.sessionId)) {
          deferredSessions.add(wait.sessionId);
          retry = true;
          continue;
        }
        busy.add(wait.sessionId);
        // Normal chats and tracked CLIs need a fuse too. A turn can re-arm
        // itself with a different title or slightly different PR set.
        const wakes = db.get<{ total: number }>(
          "select count(*) total from chat_event_waits where project_id=? and session_id=? and status='delivered' and updated_at>=?",
          [projectId, wait.sessionId, now - 3_600_000],
        );
        if (wakes && wakes.total >= 20) {
          change(wait, { ...wait, status: "failed", error: "Too many event wakes in one hour. Review this chat before continuing." });
          continue;
        }
        const claimed = { ...wait, status: "delivering" as const, claim: randomUUID() };
        if (!change(wait, claimed)) continue;
        try {
          const result = await deps.deliver(claimed, wait.status === "delivering");
          if (stopped) return;
          // A chat accepted the send. Its transcript flush acknowledges the
          // claim independently, without blocking delivery to other chats.
          if (result === "pending") continue;
          // A fresh owner must still verify the previous delivery against the
          // transcript. Keep the claim and use the normal recovery delay.
          if (wait.status === "delivering" && result === "deferred") continue;
          if (result === "deferred") {
            deferredSessions.add(wait.sessionId);
            retry = true;
          }
          const nextStatus = result === "deferred" ? "ready" : result;
          change(claimed, {
            ...wait,
            status: nextStatus,
            ...(nextStatus === "delivered" ? { deliveredAt: new Date().toISOString() } : {}),
          });
        } catch (error) {
          if (stopped) return;
          change(claimed, { ...wait, status: "failed", error: error instanceof Error ? error.message : "Wake delivery failed." });
        }
      }
      retryMs = retry ? Math.min(300_000, Math.max(5000, retryMs * 2)) : 0;
      failures = 0;
    } catch (error) {
      failures = Math.min(6, failures + 1);
      throw error;
    } finally {
      draining = false;
      schedule();
    }
  };

  /** Newest first. A wake being delivered counts: its turn can arm the next wait before the transcript acknowledges it. */
  const deliveredWorkflowRowsForSession = (sessionId: string) =>
    db.all<{ payload: string; updated_at: number }>(
      "select payload, updated_at from chat_event_waits where project_id=? and session_id=? and event='github.workflow_run_completed' and status in ('delivering','delivered') and updated_at>=? order by updated_at desc",
      [projectId, sessionId, Date.now() - 7 * day],
    ).map(row => ({ wait: JSON.parse(row.payload) as ChatEventWait, updatedAt: row.updated_at }));

  const isWorkflowRunAttemptDeliveredOrDelivering = (
    sessionId: string,
    repo: string | undefined,
    runId: string,
    runAttempt: number,
    excludeWaitId?: string,
  ): boolean =>
    deliveredWorkflowRowsForSession(sessionId).some(({ wait: prior }) =>
      (!excludeWaitId || prior.id !== excludeWaitId)
      && (!repo || same(prior.repo, repo))
      && prior.matchedRun?.runId === runId
      && (prior.matchedRun.runAttempt ?? 1) === runAttempt,
    );

  /**
   * Only for waits saved before `suppressedRunAttempts`: true when an earlier delivered wait in this
   * chat already consumed `(runId, runAttempt)` BEFORE `beforeMs` (so two concurrent waits armed
   * before completion both fire, while a wait re-armed after delivery is suppressed).
   */
  const wasWorkflowRunAttemptDeliveredBefore = (
    sessionId: string,
    repo: string | undefined,
    runId: string,
    runAttempt: number,
    beforeMs: number,
    excludeWaitId?: string,
  ): boolean => {
    for (const { wait: prior, updatedAt } of deliveredWorkflowRowsForSession(sessionId)) {
      if (excludeWaitId && prior.id === excludeWaitId) continue;
      if (repo && !same(prior.repo, repo)) continue;
      if (prior.matchedRun?.runId !== runId || (prior.matchedRun.runAttempt ?? 1) !== runAttempt) continue;
      const deliveredMs = prior.deliveredAt ? Date.parse(prior.deliveredAt) : updatedAt;
      if (Number.isFinite(deliveredMs) && deliveredMs <= beforeMs) return true;
    }
    return false;
  };

  const maxDeliveredAttemptForRun = (sessionId: string, repo: string | undefined, runId: string): number => {
    let maxAttempt = 0;
    for (const { wait: prior } of deliveredWorkflowRowsForSession(sessionId)) {
      if (repo && !same(prior.repo, repo)) continue;
      if (prior.matchedRun?.runId !== runId) continue;
      const attempt = prior.matchedRun.runAttempt ?? 1;
      if (attempt > maxAttempt) maxAttempt = attempt;
    }
    return maxAttempt;
  };

  const snapshotToWorkflowSignal = (
    snapshot: WorkflowRunSnapshot,
    repo: string | undefined,
    at: string,
  ): WaitSignal => {
    // Preserve the requested repo alias (handles renamed GitHub repositories where REST returns
    // the canonical name while the local checkout's wait stores the original name).
    const effectiveRepo = repo ?? snapshot.repo ?? undefined;
    const sameHeadRepo = Boolean(snapshot.repo && snapshot.headRepo && snapshot.headRepo.toLowerCase() === snapshot.repo.toLowerCase());
    return {
      event: "github.workflow_run_completed",
      at,
      repo: effectiveRepo,
      runId: snapshot.runId,
      runAttempt: snapshot.runAttempt,
      workflowName: snapshot.workflowName ?? undefined,
      workflowPath: snapshot.workflowPath ?? undefined,
      workflowEvent: snapshot.workflowEvent ?? undefined,
      branch: snapshot.branch ?? null,
      sha: snapshot.sha ?? undefined,
      conclusion: snapshot.conclusion ?? undefined,
      // When the payload's own repository and head_repository differ, never pass
      // the foreign head string through (it could equal an aliased old repo name).
      headRepo: sameHeadRepo ? (effectiveRepo ?? null) : null,
      htmlUrl: snapshot.htmlUrl,
      fromRest: true,
    };
  };

  const initialRestSignalTime = (snapshot: WorkflowRunSnapshot, wait: Pick<ChatEventWait, "createdAt" | "expiresAt">): string | null => {
    const expiresMs = Date.parse(wait.expiresAt);
    // While we are still before the wait deadline, stamp with createdAt so local
    // clock lag cannot reject an already-completed run as post-expiry. If a slow
    // initial REST read crossed the deadline, require a parseable pre-deadline updatedAt.
    if (Date.now() < expiresMs) return wait.createdAt;
    const updatedMs = snapshot.updatedAt ? Date.parse(snapshot.updatedAt) : NaN;
    return Number.isFinite(updatedMs) && updatedMs < expiresMs ? new Date(updatedMs).toISOString() : null;
  };

  /** Whether this event is one the wait listens for, at a time it accepts. */
  const signalFits = (wait: ChatEventWait, signal: WaitSignal): boolean => {
    const isWorkflowRun = wait.event === "github.workflow_run_completed";
    // A private URL cannot predate its wait. A numbered merge or a verified runId/sha
    // workflow wait is stateful and would also satisfy an initial repository read.
    // When initial runId verification failed, unverified relay deliveries must still
    // postdate arming (with clock-skew slack) so stale older attempts cannot fire.
    const stateful = githubWaitIsStateful(wait) && (!isWorkflowRun || signal.fromRest === true || !wait.initialReadFailed);
    const occurred = Date.parse(signal.at);
    const createdMs = Date.parse(wait.createdAt);
    // Keep existing timestamp semantics untouched for non-workflow events; allow small
    // relay-vs-local clock skew only for live workflow_run webhooks.
    const minOccurred = (!isWorkflowRun || signal.fromRest) ? createdMs : createdMs - CLOCK_SKEW_SLACK_MS;
    return !(wait.status !== "waiting" || wait.event !== signal.event
      || (!wait.hookId && !stateful && occurred < minOccurred)
      || occurred >= Date.parse(wait.expiresAt)
      || (wait.repo && !same(wait.repo, signal.repo))
      || (wait.targetBranch && wait.targetBranch !== signal.targetBranch)
      || (wait.linearIssueId
        ? !same(wait.linearIssueId, signal.issue)
        : wait.issue && !same(wait.issue, signal.issue) && !same(wait.issue, signal.identifier))
      || (wait.state && !same(wait.state, signal.state))
      || (wait.hookId && wait.hookId !== signal.hookId));
  };

  /** The run this signal completes for the wait, or null when it is not one the wait accepts. Changes nothing. */
  const matchWorkflowRun = (wait: ChatEventWait, signal: WaitSignal): MatchedWorkflowRun | null => {
    if (!signalFits(wait, signal)) return null;
    const runId = normalizeWorkflowRunId(signal.runId);
    if (!runId) return null;
    const runAttempt = signalRunAttempt(signal);
    if (!workflowRunMatchesFilter(wait, workflowSignalFacts(signal, runId, wait.repo))) return null;
    // Reject (runId, runAttempt) pairs that had already woken this chat when the wait was armed,
    // while allowing both concurrent sibling waits and reruns whose `run_attempt` increments.
    // The saved set says so by cause. Times cannot: a sibling armed in the same millisecond
    // may have delivered since. Also re-verify the prior row is still delivering/delivered so a
    // delivery that later failed never permanently suppresses a new wait.
    if (Array.isArray(wait.suppressedRunAttempts)
      ? wait.suppressedRunAttempts.includes(`${runId}:${runAttempt}`)
        && isWorkflowRunAttemptDeliveredOrDelivering(wait.sessionId, wait.repo, runId, runAttempt, wait.id)
      : wasWorkflowRunAttemptDeliveredBefore(wait.sessionId, wait.repo, runId, runAttempt, Date.parse(wait.createdAt), wait.id)) {
      return null;
    }
    return {
      runId,
      runAttempt,
      ...(signal.workflowName ? { workflowName: signal.workflowName } : {}),
      ...(signal.workflowPath ? { workflowPath: signal.workflowPath } : {}),
      ...(signal.branch ? { branch: signal.branch } : {}),
      ...(signal.sha ? { sha: signal.sha } : {}),
      ...(signal.conclusion ? { conclusion: signal.conclusion } : {}),
      ...(signal.htmlUrl ? { htmlUrl: signal.htmlUrl } : {}),
    };
  };

  /** Ends a GitHub read once every one of these waits has its run among the snapshots read so far. */
  const scanUntilAllFound = (
    waits: readonly ChatEventWait[],
    signalFor: (snapshot: WorkflowRunSnapshot, wait: ChatEventWait) => WaitSignal | null,
  ) => {
    const missing = new Set(waits);
    return (snapshot: WorkflowRunSnapshot): boolean => {
      for (const wait of missing) {
        const found = signalFor(snapshot, wait);
        if (found && matchWorkflowRun(wait, found)) missing.delete(wait);
      }
      return missing.size === 0;
    };
  };

  function apply(wait: ChatEventWait, signal: WaitSignal, retryCoverage = true): boolean {
    if (wait.event === "github.workflow_run_completed") {
      const matchedRun = matchWorkflowRun(wait, signal);
      if (!matchedRun) return false;
      if (change(wait, { ...wait, matchedRun, status: "ready", error: undefined, warning: undefined })) return true;
      const current = read(wait.id);
      if (!current) return false;
      return retryCoverage && (current.error !== wait.error || current.warning !== wait.warning) && apply(current, signal, false);
    }
    if (!signalFits(wait, signal)) return false;

    const matched = [...wait.matched];
    if (wait.numbers && (!signal.number || !wait.numbers.includes(signal.number))) return false;
    if (signal.number) {
      if (matched.includes(signal.number)) return false;
      matched.push(signal.number);
    }
    const ready = !wait.numbers || wait.match === "any" || matched.length === wait.numbers.length;
    // A partial match may be the first sign of a short freeze. The next
    // page can still hold another on-time event even if the timer is barely late.
    if (!ready && Date.parse(wait.expiresAt) <= Date.now()) beginCatchUp();
    if (change(wait, { ...wait, matched, status: ready ? "ready" : "waiting", error: ready ? undefined : wait.error })) return true;
    const current = read(wait.id);
    if (!current) return false;
    if (current.matched.length > wait.matched.length) return apply(current, signal, retryCoverage);
    return retryCoverage && current.error !== wait.error && apply(current, signal, false);
  }

  const signal = (event: WaitSignal) => {
    // A false callback result permits logging the body and acknowledging the
    // request. Throw instead on shutdown so the relay holds it for a retry.
    if (stopped) throw new Error("This project is closing.");
    if (!Number.isFinite(Date.parse(event.at))) return false;
    if (event.event.startsWith("linear.")) {
      for (const setup of armingLinear.values()) {
        if (setup.event === event.event && setup.facts.length <= 256) setup.facts.push(event);
      }
    }
    if (event.event === "github.workflow_run_completed") {
      const eventRunId = normalizeWorkflowRunId(event.runId);
      for (const setup of armingWorkflow.values()) {
        if (!eventRunId || setup.runId !== eventRunId) continue;
        if (setup.repo && !same(setup.repo, event.repo)) continue;
        if (setup.facts.length < 256) setup.facts.push(event);
        else setup.overflowed = true;
      }
    }
    // Ingress commits its cursor only after the whole page succeeds.
    // Let storage errors propagate so a replay can finish partial matches.
    let changed = false;
    try {
      for (const wait of rows("status='waiting' and event=?", [event.event])) {
        if (apply(wait, event)) changed = true;
      }
    } finally {
      if (changed) schedule(true);
    }
    return changed;
  };

  const arm = async (input: CreateEventWaitArgs, owner: WaitOwner) => {
    const args = createEventWaitSchema.parse(input);
    const github = args.event.startsWith("github.");
    const pr = args.event.startsWith("github.pr_");
    const workflowRun = args.event === "github.workflow_run_completed";
    const webhook = args.event === "webhook";
    if (stopped) throw new Error("This project is closing.");
    if (github && !owner.repo) throw new Error("This chat needs a connected GitHub repository.");
    if (args.numbers && (!github || workflowRun)) {
      throw new Error(workflowRun ? "Use --run-id (not --numbers) with github.workflow_run_completed." : "Only GitHub events take numbers.");
    }
    if (args.targetBranch && (!pr || args.event === "github.pr_commented")) throw new Error("This event has no target branch.");
    if ((args.runId || args.workflow || args.branch || args.sha) && !workflowRun) {
      throw new Error("Use --run-id, --workflow, --branch, or --sha with github.workflow_run_completed.");
    }
    if (workflowRun && !workflowRunFilterHasSelector(args)) {
      throw new Error("github.workflow_run_completed requires at least one of --run-id, --workflow, --branch, or --sha.");
    }
    if (args.issue && !/^linear\.(issue_|comment_created)/.test(args.event)) throw new Error("Use issue with Linear issue or comment events.");
    if (args.state && args.event !== "linear.issue_status_changed") throw new Error("Use state with linear.issue_status_changed.");
    if (webhook && !endpoints) throw new Error("Webhook endpoints are unavailable here.");
    const numbers = args.numbers && [...new Set(args.numbers)].sort((a, b) => a - b);
    const runId = args.runId ? (normalizeWorkflowRunId(args.runId) ?? undefined) : undefined;
    const workflow = args.workflow?.trim() || undefined;
    const branch = args.branch?.trim() || undefined;
    let sha: string | undefined;
    if (args.sha) {
      const normalizedFull = normalizeWorkflowSha(args.sha);
      if (normalizedFull) {
        sha = normalizedFull;
      } else if (owner.resolveCommitSha) {
        const resolved = await owner.resolveCommitSha(args.sha);
        const checked = normalizeWorkflowSha(resolved);
        if (!checked) throw new Error(`Could not resolve commit SHA '${args.sha}' to a full 40-character SHA.`);
        sha = checked;
      } else {
        throw new Error("Pass a full 40-character commit SHA when commit resolution is unavailable.");
      }
    }
    const repo = github ? owner.repo : undefined;
    const summary = args.event.replace(/^github\./, "").replace(/^linear\./, "Linear ").replace(/^pr_/, "PR ").replaceAll("_", " ");
    const title = args.title ?? [
      summary,
      numbers?.map(n => "#" + n).join(", "),
      runId ? `run #${runId}` : undefined,
      workflow,
      branch,
      sha ? sha.slice(0, 7) : undefined,
      args.issue,
      args.state,
      args.targetBranch,
    ].filter(Boolean).join(" · ");
    const key = JSON.stringify([args.sessionId, args.event, repo, numbers, args.match, args.issue, args.state, args.targetBranch, runId, workflow, branch, sha, args.prompt, title]);
    const creating = pending.get(key);
    if (creating) return creating;
    const create = async (): Promise<ChatEventWait & { webhookUrl?: string }> => {
      const existing = list({ sessionId: args.sessionId });
      const duplicate = existing.find(w => JSON.stringify([w.sessionId, w.event, w.repo, w.numbers, w.match, w.issue, w.state, w.targetBranch, w.runId, w.workflow, w.branch, w.sha, w.prompt, w.title]) === key);
      if (duplicate) {
        if (duplicate.hookId && duplicate.status === "waiting") {
          const endpoint = await endpoints?.getEndpoint?.(duplicate.hookId);
          if (!endpoint?.url || endpoint.route === "local") throw new Error("This wait has no public URL. Check Automations.");
          return { ...duplicate, webhookUrl: endpoint.url };
        }
        return duplicate;
      }
      const reserved = [...reservations.values()].filter(id => id === args.sessionId).length;
      if (existing.length + reserved >= 20 || list().length + reservations.size >= 200) throw new Error("Event wait limit reached. Cancel unused waits first.");
      const now = Date.now();
      // A completed PR is still merged on every subsequent read. Refuse
      // re-arming the same condition from its own continuation, even if the
      // model changed the prompt. Also bound churn from failed/cancelled waits.
      const recent = rows("session_id=? and updated_at>=?", [args.sessionId, String(now - 60_000)]);
      if (numbers && (args.event === "github.pr_merged" || args.event === "github.pr_closed")) {
        const prior = rows("session_id=? and event=? and status='delivered' and updated_at>=?",
          [args.sessionId, args.event, String(now - 7 * day)]);
        if (prior.some(w => same(w.repo, repo) && w.numbers?.join() === numbers.join()
          && w.match === args.match && w.targetBranch === args.targetBranch)) {
          throw new Error("This PR condition already woke this chat. Do not re-arm it.");
        }
      }
      if (recent.length >= 20) throw new Error("Too many waits in one minute. Do not retry automatically.");
      const commentKey = args.event === "linear.comment_created" && args.issue && /^[a-z][a-z0-9_]*-\d+$/i.test(args.issue) ? args.issue : null;
      const isLinear = args.event.startsWith("linear.");
      const precheckWorkflowRunId = workflowRun && runId && owner.readWorkflowRuns ? runId : null;
      if (webhook || isLinear || precheckWorkflowRunId) reservations.set(key, args.sessionId);
      const facts: WaitSignal[] = [];
      const workflowSetupState = { repo, runId: precheckWorkflowRunId ?? "", facts: [] as WaitSignal[], overflowed: false };
      let minRunAttempt: number | undefined;
      let initialReadFailed = false;
      let initialWarning: string | undefined;
      let initialRunSnapshot: WorkflowRunSnapshot | null = null;
      // Snapshot delivered (runId, attempt) pairs BEFORE any async precheck so two sibling
      // waits armed within the same millisecond never suppress each other. Saved on the wait:
      // a relay delivery or a recovery read can match it much later.
      const deliveredBeforeArm = new Set<string>();
      if (workflowRun) {
        for (const { wait: { repo: priorRepo, matchedRun: prior } } of deliveredWorkflowRowsForSession(args.sessionId)) {
          if (deliveredBeforeArm.size >= MAX_SUPPRESSED_RUN_ATTEMPTS) break;
          if (!prior || (repo && !same(priorRepo, repo))) continue;
          // Another run or commit cannot match this wait at all.
          if ((runId && prior.runId !== runId) || (sha && prior.sha && prior.sha !== sha)) continue;
          deliveredBeforeArm.add(`${prior.runId}:${prior.runAttempt ?? 1}`);
        }
        if (runId) {
          const priorAttempt = maxDeliveredAttemptForRun(args.sessionId, repo, runId);
          if (priorAttempt > 0) minRunAttempt = priorAttempt + 1;
        }
      }
      if (isLinear) {
        armingLinear.set(key, { event: args.event, facts });
        await linear?.prepare();
      }
      if (precheckWorkflowRunId) {
        // Buffer only live deliveries for THIS repo + runId while reading REST so
        // unrelated repo traffic cannot overflow the buffer and a delayed attempt-1
        // webhook cannot consume a wait armed while attempt 2 is running.
        armingWorkflow.set(key, workflowSetupState);
        // A live completion that arrived during the read is newer than what GitHub's cached answer says.
        const hasBufferedCandidate = (): boolean => workflowSetupState.facts.some(fact => {
          const occurred = Date.parse(fact.at);
          return Number.isFinite(occurred)
            && occurred >= now - CLOCK_SKEW_SLACK_MS
            && occurred < now + args.timeoutSeconds * 1000
            && !deliveredBeforeArm.has(`${precheckWorkflowRunId}:${signalRunAttempt(fact)}`)
            && workflowRunMatchesFilter(
              { runId, minRunAttempt, workflow, branch, sha, repo },
              workflowSignalFacts(fact, precheckWorkflowRunId, repo),
            );
        });
        try {
          const { runs: snapshots } = unpackWorkflowRunResult(await owner.readWorkflowRuns!({ runId: precheckWorkflowRunId }));
          const match = snapshots.find(s => s.runId === precheckWorkflowRunId) ?? null;
          if (match) {
            // GitHub reruns preserve branch, SHA, workflow, and repository; fail fast on
            // immutable contradictions so the wait does not hang until timeout.
            const probeSignal = snapshotToWorkflowSignal(match, repo, new Date(now).toISOString());
            const selectorsMatch = workflowRunMatchesFilter(
              { runId, workflow, branch, sha, repo },
              workflowSignalFacts(probeSignal, match.runId, repo),
            );
            if (!selectorsMatch) {
              throw new Error(`Workflow run #${precheckWorkflowRunId} does not match the requested workflow/branch/SHA selectors.`);
            }
            if (!isCompletedRun(match)) {
              minRunAttempt = Math.max(minRunAttempt ?? 1, match.runAttempt);
            } else if (deliveredBeforeArm.has(`${match.runId}:${match.runAttempt}`)) {
              // A buffered rerun wakes this wait once it is saved.
              if (!hasBufferedCandidate()) throw new Error(`Workflow run #${match.runId} (attempt ${match.runAttempt}) already woke this chat. Do not re-arm it until a new attempt starts.`);
            } else {
              initialRunSnapshot = match;
            }
          }
        } catch (error) {
          armingWorkflow.delete(key);
          reservations.delete(key);
          if (error instanceof Error && (
            error.message.includes("does not match the requested")
            || error.message.includes("already woke this chat")
          )) {
            throw error;
          }
          initialReadFailed = true;
          const buffered = hasBufferedCandidate();
          if (isHttpNotFound(error) && !buffered) {
            throw new Error(`Workflow run #${precheckWorkflowRunId} was not found in ${repo}.`);
          }
          if (!buffered) {
            initialWarning = `Initial GitHub check failed (${error instanceof Error ? error.message : String(error)}); still listening on the webhook relay.`;
            deps.logger.warn("chat.event_wait_workflow_initial_read_failed", {
              repo,
              runId: precheckWorkflowRunId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        armingWorkflow.delete(key);
        if (workflowSetupState.overflowed) {
          reservations.delete(key);
          throw new Error("Too many workflow deliveries during setup. Retry.");
        }
      }
      const linearIssueId = commentKey ? await linear?.resolveIssue(commentKey) : undefined;
      const endpoint = webhook ? await endpoints!.createEndpoint({ label: title }) : undefined;
      armingLinear.delete(key);
      if (facts.length > 256) throw new Error("Too many Linear events during setup. Check recent activity and try again.");
      reservations.delete(key);
      if (stopped && !endpoint) throw new Error("This project is closing.");
      if (endpoint && (stopped || !endpoint.url || endpoint.route === "local")) {
        retire(endpoint.hookId);
        throw new Error(endpoint.setupError ?? "Connect a webhook relay first.");
      }
      try {
        owner.assertActive?.();
      } catch (error) {
        if (endpoint) retire(endpoint.hookId);
        throw error;
      }
      const wait: ChatEventWait = {
        ...args,
        numbers,
        runId,
        workflow,
        branch,
        sha,
        ...(minRunAttempt && minRunAttempt > 1 ? { minRunAttempt } : {}),
        ...(workflowRun ? { suppressedRunAttempts: [...deliveredBeforeArm] } : {}),
        ...(initialReadFailed ? { initialReadFailed: true } : {}),
        ...(initialWarning ? { warning: initialWarning } : {}),
        id: randomUUID(),
        title,
        sessionTitle: owner.title,
        repo,
        linearIssueId,
        hookId: endpoint?.hookId,
        status: "waiting",
        matched: [],
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + args.timeoutSeconds * 1000).toISOString(),
      };
      const activateLinear = isLinear && !has("linear");
      db.run(`delete from chat_event_waits where project_id=? and status not in ${active} and updated_at<?`, [projectId, now - 7 * day]);
      db.run("insert into chat_event_waits(id, project_id, session_id, event, status, expires_at, updated_at, payload) values(?,?,?,?,?,?,?,?)",
        [wait.id, projectId, wait.sessionId, wait.event, wait.status, wait.expiresAt, now, JSON.stringify(wait)]);
      // Evaluate the exact same per-topic filter budget as Cloud rest,
      // synchronously before this chat is told it has a working subscription.
      try {
        checkAdmission?.();
      } catch (error) {
        change(wait, { ...wait, status: "failed", error: String(error) });
        throw error;
      }
      // Linear waits and pre-checked runId waits have one condition. The first match consumes the wait.
      let matchedDuringSetup = facts.some(fact => apply(wait, fact));
      if (!matchedDuringSetup && initialRunSnapshot) {
        const at = initialRestSignalTime(initialRunSnapshot, wait);
        if (at) matchedDuringSetup = apply(wait, snapshotToWorkflowSignal(initialRunSnapshot, repo, at));
      }
      if (!matchedDuringSetup && workflowSetupState.facts.length > 0) {
        matchedDuringSetup = workflowSetupState.facts.some(fact => {
          const latest = read(wait.id);
          return Boolean(latest && apply(latest, fact));
        });
      }
      const willCheckSha = Boolean(workflowRun && owner.readWorkflowRuns && !runId && sha && !matchedDuringSetup);
      if (willCheckSha) {
        initialReadInFlight.set(wait.id, Date.parse(wait.expiresAt) + 120_000);
      }
      if (activateLinear && !matchedDuringSetup) linear?.activate();
      deps.changed(wait.sessionId);
      schedule(matchedDuringSetup);
      if (numbers && owner.readPr && (args.event === "github.pr_merged" || args.event === "github.pr_closed")) {
        // Subscribe before the read. A merge during it is harmless; apply
        // reloads the durable row and cannot count a number twice.
        try {
          let possible = numbers.length;
          for (const number of numbers) {
            const current = read(wait.id);
            if (!current || current.status !== "waiting") break;
            if (current.matched.includes(number)) continue;
            const snapshot = await owner.readPr(number);
            // The relay may have supplied a more recent result in flight.
            const latest = read(wait.id);
            if (!latest || latest.status !== "waiting") break;
            if (latest.matched.includes(number)) continue;
            if (snapshot.merged || snapshot.closed) {
              const event = snapshot.merged ? "github.pr_merged" : "github.pr_closed";
              if (event !== wait.event || (wait.targetBranch && snapshot.targetBranch !== wait.targetBranch)) {
                if (args.match === "all" || --possible === 0) throw new Error(`PR #${number} already ended outside this condition.`);
                continue;
              }
              apply(latest, { event, number, repo, targetBranch: snapshot.targetBranch, at: wait.createdAt });
            }
          }
        } catch (error) {
          const current = read(wait.id);
          if (current?.status === "waiting") {
            change(current, { ...current, status: "failed", error: String(error) });
            throw error;
          }
        } finally {
          schedule(true);
        }
      }
      if (willCheckSha) {
        // Subscribe before the REST check so a concurrent webhook is never missed.
        const initialSignal = (snapshot: WorkflowRunSnapshot, target: ChatEventWait): WaitSignal | null => {
          const at = isCompletedRun(snapshot) ? initialRestSignalTime(snapshot, target) : null;
          return at ? snapshotToWorkflowSignal(snapshot, repo, at) : null;
        };
        // Only stop page scanning early on a snapshot whose own `updatedAt` precedes `expiresAt`,
        // so crossing the wait deadline before `tryMatchShaSnapshots` runs can never reject the
        // matched run and drop earlier pre-deadline runs on later pages.
        const deadlineSafeSignal = (snapshot: WorkflowRunSnapshot, target: ChatEventWait): WaitSignal | null => {
          if (!isCompletedRun(snapshot)) return null;
          const updatedMs = snapshot.updatedAt ? Date.parse(snapshot.updatedAt) : NaN;
          if (!Number.isFinite(updatedMs) || updatedMs >= Date.parse(target.expiresAt)) return null;
          return snapshotToWorkflowSignal(snapshot, repo, new Date(updatedMs).toISOString());
        };
        const tryMatchShaSnapshots = (snapshots: WorkflowRunSnapshot[]): boolean => {
          const latest = read(wait.id);
          if (!latest || latest.status !== "waiting") return true;
          for (const snapshot of snapshots) {
            const sig = initialSignal(snapshot, latest);
            if (sig && apply(latest, sig)) return true;
          }
          return false;
        };
        const query = { sha, branch, workflow, matchesSnapshot: scanUntilAllFound([wait], deadlineSafeSignal) };
        // The project can close during any of these reads. Its database is gone then.
        try {
          const firstResult = unpackWorkflowRunResult(await owner.readWorkflowRuns!(query));
          if (stopped) return wait;
          let { truncated } = firstResult;
          let matched = tryMatchShaSnapshots(firstResult.runs);
          if (!matched && firstResult.nameMatchesAnotherWorkflow) {
            const fallbackResult = unpackWorkflowRunResult(await owner.readWorkflowRuns!({ ...query, skipWorkflowFileQuery: true }));
            if (stopped) return wait;
            truncated ||= fallbackResult.truncated;
            matched = tryMatchShaSnapshots(fallbackResult.runs);
          }
          if (!matched && truncated) {
            const current = read(wait.id);
            if (current?.status === "waiting") {
              change(current, {
                ...current,
                warning: "GitHub returned more than 1,000 workflow runs for this commit; a completed run may have been missed.",
              });
            }
          }
        } catch (error) {
          if (stopped) return wait;
          const current = read(wait.id);
          if (current?.status === "waiting") {
            const warnText = `Initial GitHub check failed (${error instanceof Error ? error.message : String(error)}); still listening on the webhook relay.`;
            change(current, { ...current, warning: warnText });
          }
          deps.logger.warn("chat.event_wait_workflow_initial_read_failed", {
            waitId: wait.id,
            repo,
            sha,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          initialReadInFlight.delete(wait.id);
          if (!stopped) {
            checkForResume();
            const current = read(wait.id);
            if (current?.status === "waiting") {
              const finishedMs = Date.now();
              const expiry = Date.parse(current.expiresAt);
              const protectedByCatchUp = (finishedMs < catchUpUntil && expiry <= catchUpSince) || (githubDrains > 0 && expiry <= finishedMs);
              if (expiry <= finishedMs && !protectedByCatchUp) {
                change(current, { ...current, status: "expired" });
              }
            }
            schedule(true);
          }
        }
      }
      return { ...(read(wait.id) ?? wait), ...(endpoint?.url ? { webhookUrl: endpoint.url } : {}) };
    };
    const task = create();
    pending.set(key, task);
    try { return await task; } finally { pending.delete(key); reservations.delete(key); armingLinear.delete(key); armingWorkflow.delete(key); }
  };

  const cancel = ({ sessionId, id }: { sessionId: string; id: string }) => {
    const wait = read(id);
    if (!wait || wait.sessionId !== sessionId) throw new Error("Event wait not found in this chat.");
    if (wait.status !== "waiting" && wait.status !== "ready") throw new Error("This wait has already started or ended.");
    const cancelled = { ...wait, status: "cancelled" as const };
    if (!change(wait, cancelled)) throw new Error("This wait changed. Refresh and try again.");
    initialReadInFlight.delete(id);
    schedule();
    return cancelled;
  };

  return {
    arm, cancel, signal, list, filters,
    has: (family: "github" | "linear") =>
      (family === "linear" && armingLinear.size > 0)
      || (family === "github" && armingWorkflow.size > 0)
      || has(family),
    /** A run-ID wait is being set up. It is not in `list` yet, and an event read now can be the one it waits for. */
    hasArmingWorkflow: () => armingWorkflow.size > 0,
    waitingHookIds: () => rows("status='waiting' and event='webhook'").flatMap(wait => wait.hookId ? [wait.hookId] : []),
    beginGithubDrain() {
      githubDrains++;
      return () => { githubDrains--; };
    },
    rearmAfterFreeze() {
      beginCatchUp();
      schedule(true);
    },
    onTurnFinished(sessionId: string) {
      // A busy turn can outlast the retry delay and leave a Cloud computer
      // idle. No database read on ordinary turn completions.
      if (!deferredSessions.delete(sessionId)) return;
      try {
        schedule(true);
      } catch (error) {
        // A best-effort nudge must never interrupt the finishing turn.
        deps.logger.warn("chat.event_wait_reschedule_failed", { error: String(error) });
      }
    },
    bindLinear(ingress: NonNullable<typeof linear>) { linear = ingress; },
    setAdmissionCheck(check: () => void) { checkAdmission = check; },
    setCloudCoverageProblem(error: string | null) {
      for (const wait of rows("status='waiting'")) {
        if ((wait.error ?? null) !== error) change(wait, { ...wait, error: error ?? undefined });
      }
    },
    hasActive: () => Boolean(db.get(`select 1 from chat_event_waits where project_id=? and status in ${active} limit 1`, [projectId])),
    // Only on a relay retention gap. Share one snapshot per distinct PR / workflow query.
    async reconcile(repo: string, cursor: string | null = null, createdBefore = Infinity) {
      if (stopped) return;
      if (deps.recoverPr) {
        const pending = rows("status='waiting' and event in ('github.pr_merged','github.pr_closed')")
          // A current snapshot cannot prove the merge preceded a past
          // deadline. Only timestamped relay deliveries can do that.
          .filter(wait => same(wait.repo, repo) && Date.parse(wait.createdAt) < createdBefore && Date.parse(wait.expiresAt) > Date.now());
        const numbers = new Set(pending.flatMap(wait => wait.numbers?.filter(n => !wait.matched.includes(n)) ?? []));
        // Retry only unresolved reads for this gap. Never fail an "any"
        // condition before checking its other candidates.
        const pass = repair?.repo === repo && repair.cursor === cursor
          ? repair
          : { repo, cursor, attempts: 0, pending: numbers };
        const failed = new Set<number>();
        let cause: unknown;
        for (const number of pass.pending) {
          if (!numbers.has(number)) continue;
          if (stopped) throw new Error("Event waits stopped during relay recovery.");
          let snapshot;
          try {
            snapshot = await deps.recoverPr(repo, number);
          } catch (error) {
            failed.add(number);
            cause = error;
            continue;
          }
          if (!snapshot.closed && !snapshot.merged) continue;
          const event = snapshot.merged ? "github.pr_merged" : "github.pr_closed";
          for (const wait of pending) {
            if (!wait.numbers?.includes(number)) continue;
            const current = read(wait.id);
            if (current && apply(current, { event, number, repo, targetBranch: snapshot.targetBranch, at: current.createdAt })) schedule(true);
          }
        }
        const retry = new Set<number>();
        for (const wait of failed.size ? pending : []) {
          const current = read(wait.id);
          if (current?.status !== "waiting") continue;
          const missing = current.numbers?.filter(n => failed.has(n) && !current.matched.includes(n));
          if (!missing?.length) continue;
          if (pass.attempts < 2) {
            for (const n of missing) retry.add(n);
          } else {
            change(current, { ...current, status: "failed", error: `Could not verify PR #${missing[0]} after a relay gap. Check GitHub access and retry.` });
          }
        }
        repair = undefined;
        if (retry.size) {
          repair = { repo, cursor, attempts: pass.attempts + 1, pending: retry };
          throw cause;
        }
      }
      if (deps.recoverWorkflowRuns) {
        const nowMs = Date.now();
        // Include still-waiting rows whose expiry a post-freeze catch-up or a relay drain holds, so
        // provably on-time completions (`snapshot.updatedAt < wait.expiresAt`) are still recovered.
        const pendingRuns = rows("status='waiting' and event='github.workflow_run_completed'")
          .filter(wait => {
            if (!same(wait.repo, repo) || !(Date.parse(wait.createdAt) < createdBefore)) return false;
            const exp = Date.parse(wait.expiresAt);
            return exp > nowMs || githubDrains > 0 || (nowMs < catchUpUntil && exp <= catchUpSince);
          });
        if (pendingRuns.length > 0) {
          // Deduplicate queries by (runId | sha | branch | workflow) so sibling waits share one REST scan.
          const queryGroups = new Map<string, { query: WorkflowRunQuery; waits: ChatEventWait[] }>();
          for (const wait of pendingRuns) {
            const baseQuery: WorkflowRunQuery = wait.runId
              ? { runId: wait.runId }
              : wait.sha
                ? { sha: wait.sha, ...(wait.branch ? { branch: wait.branch } : {}), ...(wait.workflow ? { workflow: wait.workflow } : {}) }
                : { ...(wait.branch ? { branch: wait.branch } : {}), ...(wait.workflow ? { workflow: wait.workflow } : {}) };
            const groupKey = JSON.stringify(baseQuery);
            const group = queryGroups.get(groupKey);
            if (group) group.waits.push(wait);
            else queryGroups.set(groupKey, { query: baseQuery, waits: [wait] });
          }
          const allKeys = new Set(queryGroups.keys());
          const pass = workflowRepair?.repo === repo && workflowRepair.cursor === cursor
            ? workflowRepair
            : { repo, cursor, attempts: 0, pendingKeys: allKeys };
          const failedKeys = new Set<string>();
          let workflowCause: unknown;
          for (const groupKey of pass.pendingKeys) {
            const group = queryGroups.get(groupKey);
            if (!group) continue;
            if (stopped) throw new Error("Event waits stopped during relay recovery.");
            const query: WorkflowRunQuery = group.query;
            const recoveredSignal = (snapshot: WorkflowRunSnapshot): WaitSignal | null => {
              // A REST snapshot without a parseable timestamp cannot prove it completed before expiry.
              const updatedMs = isCompletedRun(snapshot) && snapshot.updatedAt ? Date.parse(snapshot.updatedAt) : NaN;
              return Number.isFinite(updatedMs) ? snapshotToWorkflowSignal(snapshot, repo, new Date(updatedMs).toISOString()) : null;
            };
            let readResult: ReturnType<typeof unpackWorkflowRunResult>;
            try {
              readResult = unpackWorkflowRunResult(await deps.recoverWorkflowRuns(repo, {
                ...query,
                matchesSnapshot: scanUntilAllFound(group.waits, recoveredSignal),
              }));
            } catch (error) {
              failedKeys.add(groupKey);
              workflowCause = error;
              continue;
            }
            const applyReconcileSnapshots = (waitsToCheck: ChatEventWait[], snapshots: WorkflowRunSnapshot[]): ChatEventWait[] => {
              const unmatched: ChatEventWait[] = [];
              for (const wait of waitsToCheck) {
                const current = read(wait.id);
                if (!current || current.status !== "waiting") continue;
                let matched = false;
                for (const snapshot of snapshots) {
                  const sig = recoveredSignal(snapshot);
                  if (sig && apply(current, sig)) {
                    schedule(true);
                    matched = true;
                    break;
                  }
                }
                if (!matched) unmatched.push(current);
              }
              return unmatched;
            };
            let { truncated } = readResult;
            let unmatched = applyReconcileSnapshots(group.waits, readResult.runs);
            if (unmatched.length > 0 && readResult.nameMatchesAnotherWorkflow) {
              try {
                const fallbackResult = unpackWorkflowRunResult(await deps.recoverWorkflowRuns(repo, {
                  ...query,
                  skipWorkflowFileQuery: true,
                  matchesSnapshot: scanUntilAllFound(unmatched, recoveredSignal),
                }));
                truncated ||= fallbackResult.truncated;
                unmatched = applyReconcileSnapshots(unmatched, fallbackResult.runs);
              } catch (error) {
                // The named file's own runs were read. A second look by display name must not fail the wait.
                deps.logger.warn("chat.event_wait_workflow_fallback_failed", {
                  repo,
                  workflow: query.workflow,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
            for (const wait of truncated ? unmatched : []) {
              const latest = read(wait.id);
              if (latest?.status === "waiting") {
                change(latest, {
                  ...latest,
                  warning: "GitHub returned more than 1,000 workflow runs during relay recovery; an older completion may have been missed.",
                });
              }
            }
          }
          const retryKeys = new Set<string>();
          for (const groupKey of failedKeys) {
            const group = queryGroups.get(groupKey);
            if (!group) continue;
            const stillWaiting = group.waits
              .map(w => read(w.id))
              .filter((w): w is ChatEventWait => Boolean(w && w.status === "waiting"));
            if (!stillWaiting.length) continue;
            if (pass.attempts < 2) {
              retryKeys.add(groupKey);
            } else {
              for (const current of stillWaiting) {
                change(current, {
                  ...current,
                  status: "failed",
                  error: "Could not verify workflow run after a relay gap. Check GitHub access and retry.",
                });
              }
            }
          }
          workflowRepair = undefined;
          if (retryKeys.size > 0) {
            workflowRepair = { repo, cursor, attempts: pass.attempts + 1, pendingKeys: retryKeys };
            throw workflowCause;
          }
        }
      }
    },
    signalLinear(dispatches: readonly LinearAutomationDispatch[], at: string) {
      for (const fact of linearWaitFacts(dispatches)) signal({ ...fact, at });
    },
    start(service: EndpointService | null) {
      endpoints = service;
      beginCatchUp();
      schedule();
    },
    messageSaved(sessionId: string, id: string) {
      if (stopped) return;
      const wait = read(id);
      if (wait?.sessionId === sessionId && wait.status === "delivering") {
        change(wait, { ...wait, status: "delivered", deliveredAt: new Date().toISOString() });
      }
    },
    /**
     * The chat took the wake, but its provider then refused the turn. Final:
     * the message may already be in the chat, so it is never sent again. The
     * chat shows the provider's own error, which can hold private details.
     */
    dispatchFailed(id: string) {
      if (stopped) return;
      const wait = read(id);
      if (wait?.status !== "delivering" && wait?.status !== "delivered") return;
      change(wait, { ...wait, status: "failed", error: "The agent could not start this turn. Open the chat for details." });
    },
    cancelSession(sessionId: string) {
      for (const wait of list({ sessionId })) {
        if (wait.status === "delivering") continue;
        change(wait, { ...wait, status: "cancelled" });
        initialReadInFlight.delete(wait.id);
      }
      schedule();
    },
    dispose() { stopped = true; clearTimeout(timer); initialReadInFlight.clear(); },
  };
}

export type ChatEventWaitRegistry = ReturnType<typeof createChatEventWaitRegistry>;
