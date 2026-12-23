import { randomUUID } from "node:crypto";
import { createEventWaitSchema } from "./eventWaitInput";
import type { ChatEventWait, CreateEventWaitArgs } from "../../../shared/chatEventWait";
import { routineEventType, type RoutineEventFilter } from "../../../shared/routineEventFilter";
import type { AutomationWebhookEndpoint } from "../../../shared/types/automations";
import { linearWaitFacts, type LinearAutomationDispatch } from "../automations/linearAutomationDispatch";
import type { AdeDb } from "../state/kvDb";
import type { Logger } from "../logging/logger";

const day = 86_400_000;
const active = "('waiting','ready','delivering')";
export type WaitSignal = {
  event: string;
  at: string;
  repo?: string;
  number?: number;
  targetBranch?: string;
  issue?: string;
  identifier?: string;
  state?: string;
  hookId?: string;
};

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
};

type Row = { payload: string };
const decode = (row: Row) => JSON.parse(row.payload) as ChatEventWait;
const same = (a?: string, b?: string) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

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
  // A Linear delivery can cross the async organization/issue lookup. Keep
  // only normalized facts for setups in flight and fail visibly on overflow.
  const armingLinear = new Map<string, { event: string; facts: WaitSignal[] }>();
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
    return [{
      type, repo: wait.repo, targetBranch: wait.targetBranch,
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
  const change = (old: ChatEventWait, next: ChatEventWait) => {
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
    let wake: Wake | undefined | null;
    try {
      wake = db.get<Wake>(
        `select min(case when status='waiting' and expires_at<=? then ? else expires_at end) expiry,
          max(status='ready') ready,
          min(case when status='delivering' then updated_at end) recovery
          from chat_event_waits where project_id=? and status in ${active}`,
        [new Date(catchUpSince).toISOString(), new Date(catchUpUntil).toISOString(), projectId],
      );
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
          change(claimed, { ...wait, status: result === "deferred" ? "ready" : result });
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

  function apply(wait: ChatEventWait, signal: WaitSignal, retryCoverage = true): boolean {
    // A private URL cannot predate its wait. A numbered merge is
    // permanent and would also satisfy the initial repository read.
    const stateful = wait.event === "github.pr_merged" && wait.numbers?.length;
    const occurred = Date.parse(signal.at);
    if (wait.status !== "waiting" || wait.event !== signal.event
      || (!wait.hookId && !stateful && occurred < Date.parse(wait.createdAt))
      || occurred >= Date.parse(wait.expiresAt)
      || (wait.repo && !same(wait.repo, signal.repo))
      || (wait.targetBranch && wait.targetBranch !== signal.targetBranch)
      || (wait.linearIssueId
        ? !same(wait.linearIssueId, signal.issue)
        : wait.issue && !same(wait.issue, signal.issue) && !same(wait.issue, signal.identifier))
      || (wait.state && !same(wait.state, signal.state))
      || (wait.hookId && wait.hookId !== signal.hookId)) return false;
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
    const webhook = args.event === "webhook";
    if (stopped) throw new Error("This project is closing.");
    if (github && !owner.repo) throw new Error("This chat needs a connected GitHub repository.");
    if (args.numbers && !github) throw new Error("Only GitHub events take numbers.");
    if (args.targetBranch && (!pr || args.event === "github.pr_commented")) throw new Error("This event has no target branch.");
    if (args.issue && !/^linear\.(issue_|comment_created)/.test(args.event)) throw new Error("Use issue with Linear issue or comment events.");
    if (args.state && args.event !== "linear.issue_status_changed") throw new Error("Use state with linear.issue_status_changed.");
    if (webhook && !endpoints) throw new Error("Webhook endpoints are unavailable here.");
    const numbers = args.numbers && [...new Set(args.numbers)].sort((a, b) => a - b);
    const repo = github ? owner.repo : undefined;
    const summary = args.event.replace(/^github\./, "").replace(/^linear\./, "Linear ").replace(/^pr_/, "PR ").replaceAll("_", " ");
    const title = args.title ?? [summary, numbers?.map(n => "#" + n).join(", "), args.issue, args.state, args.targetBranch].filter(Boolean).join(" · ");
    const key = JSON.stringify([args.sessionId, args.event, repo, numbers, args.match, args.issue, args.state, args.targetBranch, args.prompt, title]);
    const creating = pending.get(key);
    if (creating) return creating;
    const create = async (): Promise<ChatEventWait & { webhookUrl?: string }> => {
      const existing = list({ sessionId: args.sessionId });
      const duplicate = existing.find(w => JSON.stringify([w.sessionId, w.event, w.repo, w.numbers, w.match, w.issue, w.state, w.targetBranch, w.prompt, w.title]) === key);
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
      if (webhook || isLinear) reservations.set(key, args.sessionId);
      const facts: WaitSignal[] = [];
      if (isLinear) {
        armingLinear.set(key, { event: args.event, facts });
        await linear?.prepare();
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
        ...args, numbers, id: randomUUID(), title, sessionTitle: owner.title, repo,
        linearIssueId, hookId: endpoint?.hookId, status: "waiting", matched: [],
        createdAt: new Date(now).toISOString(), expiresAt: new Date(now + args.timeoutSeconds * 1000).toISOString(),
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
      // Linear waits have one condition. The first match consumes the wait.
      const matchedDuringSetup = facts.some(fact => apply(wait, fact));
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
      return { ...(read(wait.id) ?? wait), ...(endpoint?.url ? { webhookUrl: endpoint.url } : {}) };
    };
    const task = create();
    pending.set(key, task);
    try { return await task; } finally { pending.delete(key); reservations.delete(key); armingLinear.delete(key); }
  };

  const cancel = ({ sessionId, id }: { sessionId: string; id: string }) => {
    const wait = read(id);
    if (!wait || wait.sessionId !== sessionId) throw new Error("Event wait not found in this chat.");
    if (wait.status !== "waiting" && wait.status !== "ready") throw new Error("This wait has already started or ended.");
    const cancelled = { ...wait, status: "cancelled" as const };
    if (!change(wait, cancelled)) throw new Error("This wait changed. Refresh and try again.");
    schedule();
    return cancelled;
  };

  return {
    arm, cancel, signal, list, filters,
    has: (family: "github" | "linear") => (family === "linear" && armingLinear.size > 0) || has(family),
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
    // Only on a relay retention gap. Share one snapshot per distinct PR.
    async reconcile(repo: string, cursor: string | null = null, createdBefore = Infinity) {
      if (!deps.recoverPr || stopped) return;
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
        change(wait, { ...wait, status: "delivered" });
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
        if (wait.status !== "delivering") change(wait, { ...wait, status: "cancelled" });
      }
      schedule();
    },
    dispose() { stopped = true; clearTimeout(timer); },
  };
}

export type ChatEventWaitRegistry = ReturnType<typeof createChatEventWaitRegistry>;
