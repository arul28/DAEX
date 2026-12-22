import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CHAT_WAIT_EVENTS, type ChatEventWait, type CreateEventWaitArgs } from "../../../shared/chatEventWait";
import { routineEventType, type RoutineEventFilter } from "../../../shared/routineEventFilter";
import type { AutomationWebhookEndpoint } from "../../../shared/types/automations";
import type { AdeDb } from "../state/kvDb";
import type { Logger } from "../logging/logger";

const day = 86_400_000;
const active = "('waiting','ready','delivering')";
const schema = z.object({
  sessionId: z.string().trim().min(1),
  event: z.string().refine((value) => CHAT_WAIT_EVENTS.some((type) => type === value), "Unknown event. Run daex chat events-list."),
  numbers: z.array(z.number().int().positive().max(2147483647)).min(1).max(10).optional(),
  match: z.enum(["any", "all"]).default("all"),
  targetBranch: z.string().trim().min(1).max(255).optional(),
  issue: z.string().trim().min(1).max(128).optional(),
  state: z.string().trim().min(1).max(128).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  timeoutSeconds: z.number().int().min(1).max(604800).default(604800),
}).strict();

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
  retireEndpoint: (hookId: string) => Promise<boolean>;
};

type WaitOwner = {
  title?: string;
  repo?: string;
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
  changed: (sessionId: string) => void;
  deliver: (wait: ChatEventWait, recovering: boolean) => Promise<"delivered" | "deferred" | "cancelled">;
}) {
  const { db, projectId } = deps;
  let endpoints: EndpointService | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let draining = false;
  let retryMs = 0;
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
    if (!type) return [];
    return [{
      type, repo: wait.repo, targetBranch: wait.targetBranch,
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
  const change = (old: ChatEventWait, next: ChatEventWait) => {
    if (!db.runChanged(
      "update chat_event_waits set status=?, payload=?, updated_at=? where project_id=? and id=? and payload=?",
      [next.status, JSON.stringify(next), Date.now(), projectId, old.id, JSON.stringify(old)],
    )) return false;
    if (old.status === "waiting" && old.hookId && next.status !== "waiting") retire(old.hookId);
    if (next.status !== "delivering" && !(old.status === "delivering" && next.status === "ready")) deps.changed(next.sessionId);
    return true;
  };

  let urgent = false;
  const schedule = (immediate = false) => {
    if (stopped) return;
    if (draining) { urgent ||= immediate; return; }
    immediate ||= urgent;
    urgent = false;
    clearTimeout(timer);
    const wake = db.get<{ expiry: string | null; ready: number; recovery: number | null }>(
      `select min(expires_at) expiry, max(status='ready') ready,
        min(case when status='delivering' then updated_at end) recovery
        from chat_event_waits where project_id=? and status in ${active}`, [projectId],
    );
    if (!wake?.expiry) return;
    const delay = Math.min(Date.parse(wake.expiry) - Date.now(),
      wake.ready ? (immediate ? 0 : retryMs) : Infinity,
      wake.recovery == null ? Infinity : wake.recovery + 120_000 - Date.now());
    timer = setTimeout(() => void drain().catch((error) =>
      deps.logger.warn("chat.event_wait_drain_failed", { error: String(error) })), Math.max(0, delay));
    timer.unref?.();
  };

  const drain = async () => {
    if (draining || stopped) return;
    draining = true;
    try {
      const now = Date.now();
      const batch = db.all<Row>(`select payload from chat_event_waits where project_id=? and status in ${active}
        and (status='ready' or expires_at<=? or (status='delivering' and updated_at<=?)) order by updated_at`,
        [projectId, new Date(now).toISOString(), now - 120_000]).map(decode);
      const busy = new Set<string>();
      let retry = false;
      for (const wait of batch) {
        if (stopped) return;
        if (Date.parse(wait.expiresAt) <= Date.now()) {
          change(wait, { ...wait, status: "expired" });
          continue;
        }
        if (busy.has(wait.sessionId)) { retry = true; continue; }
        busy.add(wait.sessionId);
        const claimed = { ...wait, status: "delivering" as const, claim: randomUUID() };
        if (!change(wait, claimed)) continue;
        try {
          const result = await deps.deliver(claimed, wait.status === "delivering");
          if (stopped) return;
          retry ||= result === "deferred";
          change(claimed, { ...wait, status: result === "deferred" ? "ready" : result });
        } catch (error) {
          if (stopped) return;
          change(claimed, { ...wait, status: "failed", error: error instanceof Error ? error.message : "Wake delivery failed." });
        }
      }
      retryMs = retry ? Math.min(300_000, Math.max(5000, retryMs * 2)) : 0;
    } finally {
      draining = false;
      schedule();
    }
  };

  function apply(wait: ChatEventWait, signal: WaitSignal): boolean {
    if (wait.status !== "waiting" || wait.event !== signal.event
      || Date.parse(signal.at) < Date.parse(wait.createdAt)
      || Date.parse(wait.expiresAt) <= Date.now()
      || (wait.repo && !same(wait.repo, signal.repo))
      || (wait.targetBranch && wait.targetBranch !== signal.targetBranch)
      || (wait.issue && !same(wait.issue, signal.issue) && !same(wait.issue, signal.identifier))
      || (wait.state && !same(wait.state, signal.state))
      || (wait.hookId && wait.hookId !== signal.hookId)) return false;
    const matched = [...wait.matched];
    if (wait.numbers && (!signal.number || !wait.numbers.includes(signal.number))) return false;
    if (signal.number) {
      if (matched.includes(signal.number)) return false;
      matched.push(signal.number);
    }
    const ready = !wait.numbers || wait.match === "any" || matched.length === wait.numbers.length;
    if (change(wait, { ...wait, matched, status: ready ? "ready" : "waiting" })) return true;
    const current = read(wait.id);
    return Boolean(current && current.matched.length > wait.matched.length && apply(current, signal));
  }

  const signal = (event: WaitSignal) => {
    if (stopped || !Number.isFinite(Date.parse(event.at))) return false;
    let changed = false;
    for (const wait of rows("status='waiting' and event=?", [event.event])) {
      if (apply(wait, event)) changed = true;
    }
    if (changed) schedule(true);
    return changed;
  };

  const arm = async (input: CreateEventWaitArgs, owner: WaitOwner) => {
    const args = schema.parse(input);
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
      if (duplicate) return duplicate;
      if (existing.length + pending.size >= 20 || list().length + pending.size >= 200) throw new Error("Event wait limit reached. Cancel unused waits first.");
      const now = Date.now();
      // A completed PR is still merged on every subsequent read. Refuse
      // re-arming the same condition from its own continuation, even if the
      // model changed the prompt. Also bound churn from failed/cancelled waits.
      const recent = rows("session_id=? and updated_at>=?", [args.sessionId, String(now - 60_000)]);
      if (numbers && args.event === "github.pr_merged" && recent.some(w =>
        w.status === "delivered" && w.event === args.event && same(w.repo, repo)
        && w.targetBranch === args.targetBranch && w.numbers?.join() === numbers.join() && w.match === args.match)) {
        throw new Error("This PR merge already woke this chat. Do not re-arm it.");
      }
      if (recent.length >= 20) throw new Error("Too many waits in one minute. Do not retry automatically.");
      const endpoint = webhook ? await endpoints!.createEndpoint({ label: title }) : undefined;
      if (endpoint && (stopped || !endpoint.url)) {
        retire(endpoint.hookId);
        throw new Error(endpoint.setupError ?? "Connect a webhook relay first.");
      }
      const wait: ChatEventWait = {
        ...args, numbers, id: randomUUID(), title, sessionTitle: owner.title, repo,
        hookId: endpoint?.hookId, status: "waiting", matched: [],
        createdAt: new Date(now).toISOString(), expiresAt: new Date(now + args.timeoutSeconds * 1000).toISOString(),
      };
      db.run(`delete from chat_event_waits where project_id=? and status not in ${active} and updated_at<?`, [projectId, now - 7 * day]);
      db.run("insert into chat_event_waits(id, project_id, session_id, event, status, expires_at, updated_at, payload) values(?,?,?,?,?,?,?,?)",
        [wait.id, projectId, wait.sessionId, wait.event, wait.status, wait.expiresAt, now, JSON.stringify(wait)]);
      deps.changed(wait.sessionId);
      schedule();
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
    try { return await task; } finally { pending.delete(key); }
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
    arm, cancel, signal, list, filters, has,
    start(service: EndpointService | null) {
      endpoints = service;
      schedule();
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
