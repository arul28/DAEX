import {
  CLOUD_EVENT_WAKE_COOLDOWN_MS,
  CLOUD_EVENT_WAKE_HEADER,
  CLOUD_EVENT_WAKE_MAX_FACTS,
  CLOUD_EVENT_WAKE_MAX_TOPICS,
  type CloudEventWakeInternalResult,
  type CloudEventWakesResult,
} from "./contract";
import { accountRepoScopeKey } from "../../../desktop/src/shared/accountSettingsScope";
import {
  ROUTINE_EVENT_FACTS_MAX_CHARS,
  clipRoutineEventFacts,
  normalizeRoutineEventFilters,
  routineEventFiltersMatch,
  routineEventMatches,
  routineEventType,
  type RoutineEventFacts,
  type RoutineEventFilter,
} from "../../../desktop/src/shared/routineEventFilter";
import { githubAppRepoAccess, type RelayEnv } from "./accountVault";
import type { GithubAppEnv } from "../githubApp/grants";
import type { CloudWaitUntil } from "./analytics";
import { UNREADABLE_REQUEST_MESSAGE, fail, json, readJson } from "./http";
import { linearOrganizationOf } from "./integrations";
import { connectionScopesOf } from "./repositoryAddresses";
import { isMeteredStatus } from "./plans";
import { CloudProviderError } from "./provider";
import { logCloud, ownedComputer, reportCloudFailure, takeRequest, type CloudEnv, type ComputerRow } from "./store";
import { noteUsed, timerWokenIds } from "./timerIdle";
import { constantTimeEqual } from "../../../worker-common/src/crypto";

/**
 * Wakes from events: a resting cloud computer names the event topics it acts
 * on (`PUT /cloud/instances/:id/event-wakes`), and the webhook relay names a
 * topic after it stores a delivery (`POST /cloud/internal/event-wake`, with
 * the shared secret `CLOUD_EVENT_WAKE_SECRET`). Each subscribed computer is
 * woken at most once every `CLOUD_EVENT_WAKE_COOLDOWN_MS`, through the same
 * checks as a person's wake; it then reads the relay's stored events itself.
 *
 * A topic is an id (`linear-org:<id>`, `linear-account:<user>`,
 * `hooks-account:<user>`), never event text. An account topic must name the
 * caller's own account, so no computer is woken by another account's events.
 * A `linear-org` topic must name the workspace of the computer's own lane's
 * Linear connection, as Linear answers for it (kept a week per project in
 * `cloud_linear_orgs`), so no account listens to another team's workspace. A
 * delivery wakes every account's newest listeners first, so one account's
 * many rows can't keep another account's computers out of the 20.
 * A `github-repo:<owner>/<name>` topic (lower case) must name a repository
 * the account's GitHub App sign-in reads (`githubAppRepoAccess`, kept a day
 * in `cloud_github_repo_checks`).
 *
 * Filters (migration 0097): with its topics, a computer may name its
 * routines' event filters per topic; the relay sends the delivery's facts,
 * and a computer is woken only when one of its filters matches one of them
 * (`routineEventFiltersMatch`), before its cooldown slot is taken. The server
 * requires readable facts and filters and room in the account's daily
 * check budget for any filtered wake. Only an event of a type one of the
 * computer's filters names counts as a check.
 *
 * A chat's wait gets one event, so a wake for one that fails is tried again
 * twice within seconds (`retryFailedWakes`), and the next matching event may
 * try again without waiting out the cooldown. A saved rule keeps the cooldown.
 * A subscription is not use. A wake from an event is: its time bills hours
 * and it restarts the idle cleanup's clock, the same as a person's wake.
 */

export type EventWakeEnv = CloudEnv & { CLOUD_EVENT_WAKE_SECRET?: string };

/** What a wake did: `woken`, `awake` (nothing to do), `refused:<code>` (a check or the provider said no), or `failed`. */
export type EventWakeOutcome = "woken" | "awake" | "failed" | `refused:${string}`;
export type EventWakeComputer = (computer: ComputerRow, now: number) => Promise<EventWakeOutcome>;
/** Wake outcomes that can pass (the provider or the network failed, or the account was at the awake cap): tried again later. */
/** A server-made wake of one resting computer, read fresh by its ids (`routes.ts` `wakeRestingComputer`): `gone` when it isn't there. */
export type RestingComputerWake = (row: { user_id: string; instance_id: string }, now: number) => Promise<EventWakeOutcome | "gone">;
export const RETRIED_WAKE_OUTCOMES: ReadonlySet<string> = new Set(["failed", "refused:too_many_awake"]);

const TOPIC_PATTERN = /^(linear-org|linear-account|hooks-account):[A-Za-z0-9_.:-]{1,200}$/;
/** `github-repo:<owner>/<name>`, lower case, GitHub's own name rules (as `prWakes.ts`). */
const GITHUB_REPO_TOPIC_PATTERN = /^github-repo:[a-z0-9](?:[a-z0-9_-]{0,38})\/[a-z0-9._-]{1,100}$/;
const GITHUB_REPO_PREFIX = "github-repo:";
const isTopic = (topic: string): boolean => TOPIC_PATTERN.test(topic) || GITHUB_REPO_TOPIC_PATTERN.test(topic);
/** Computers one delivery may wake. A topic is one person's or one team's, so this is far above real use. */
const MAX_WAKES_PER_TOPIC = 20;
/** Listeners one delivery reads: room for filters to pass some by, still bounded per delivery. */
const MAX_LISTENERS_PER_DELIVERY = 100;
/** Pauses before each new try of a chat wait's failed wake. Together with the tries they fit the ~30 s `waitUntil` keeps a Worker. */
const FAILED_WAKE_RETRY_DELAYS_MS = [2_000, 6_000] as const;
/** After a failed wake, the next event a chat waits for may try again this long after the failed one began. */
const FAILED_WAKE_RECLAIM_MS = 60_000;
/**
 * A `waking` this old was cut off before it wrote its outcome. Past the
 * longest a request can run: the relay hangs up at 10 s, and `waitUntil`
 * holds it about 30 s more.
 */
const LOST_WAKE_RECLAIM_MS = 60_000;
/** How long a repository the account's GitHub App reads counts without asking GitHub again; a no counts an hour. */
const GITHUB_REPO_CHECK_TTL_MS = 24 * 60 * 60_000;
const GITHUB_REPO_REFUSED_TTL_MS = 60 * 60_000;
/** How long a workspace Linear named for an account counts without asking Linear again. */
const LINEAR_ORG_CHECK_TTL_MS = 7 * 24 * 60 * 60_000;
const LINEAR_ORG_PREFIX = "linear-org:";
/** An idle cleanup's claim this fresh holds the computer (`CLAIM_STALE_MS` in idleCleanup.ts). */
const IDLE_CLAIM_HOLD_MS = 20 * 60_000;

/** The topics as stored, or a sentence saying why not. */
export function eventWakeTopicsOf(raw: unknown, userId: string): string[] | string {
  if (!Array.isArray(raw)) return "topics must be a list.";
  if (raw.length > CLOUD_EVENT_WAKE_MAX_TOPICS) return `A computer can listen to at most ${CLOUD_EVENT_WAKE_MAX_TOPICS} topics.`;
  const topics = new Set<string>();
  for (const rawEntry of raw) {
    // A repository topic is matched in lower case, as the relay names it.
    const entry = typeof rawEntry === "string" && rawEntry.startsWith(GITHUB_REPO_PREFIX) ? rawEntry.toLowerCase() : rawEntry;
    if (typeof entry !== "string" || !isTopic(entry)) return "That topic can't wake a computer.";
    const [kind, id] = [entry.slice(0, entry.indexOf(":")), entry.slice(entry.indexOf(":") + 1)];
    if ((kind === "linear-account" || kind === "hooks-account") && id !== userId) return "That topic belongs to another account.";
    topics.add(entry);
  }
  return [...topics].sort();
}

/**
 * The topics a computer may listen to: its `linear-org` topics only for the
 * workspace of its own lane's project's Linear connection (kept a week per
 * project), others as they are. `settled` is false when a workspace was left
 * out: the computer sends the list again at its next rest, so one that is
 * connected later, or couldn't be checked now (the vault or Linear didn't
 * answer, or the OAuth token waits for its owner to renew it), is added then.
 * Until a check runs, a workspace this computer already listens to stays.
 */
async function topicsInOwnWorkspace(env: RelayEnv, request: Request, computer: ComputerRow, topics: string[], now: number): Promise<{ topics: string[]; settled: boolean }> {
  const orgIds = topics.filter((topic) => topic.startsWith(LINEAR_ORG_PREFIX)).map((topic) => topic.slice(LINEAR_ORG_PREFIX.length));
  if (!orgIds.length) return { topics, settled: true };
  // A bot's computer has no lane: its project note is its project (`botComputers.ts`).
  const projectOrigin = computer.lane_project_origin ?? computer.bot_project_origin ?? null;
  const scope = accountRepoScopeKey(projectOrigin);
  const known = scope
    ? (await env.DB.prepare("select org_id from cloud_linear_orgs where user_id = ? and scope = ? and checked_at > ?")
      .bind(computer.user_id, scope, now - LINEAR_ORG_CHECK_TTL_MS).all<{ org_id: string }>()).results ?? []
    : [];
  const own = new Set(known.map((row) => row.org_id));
  if (orgIds.some((id) => !own.has(id))) {
    // The connection may be saved under an older address of the repository (`connectionScopesOf`); the workspace
    // is remembered under the computer's own address.
    const org = await linearOrganizationOf(env, request.headers.get("authorization") ?? "", await connectionScopesOf(env.DB, computer.user_id, projectOrigin), now);
    if (org === "unavailable") {
      const listening = (await env.DB.prepare("select topic from cloud_event_wakes where instance_id = ? and topic like 'linear-org:%'")
        .bind(computer.instance_id).all<{ topic: string }>()).results ?? [];
      for (const row of listening) own.add(row.topic.slice(LINEAR_ORG_PREFIX.length));
    } else if (org && scope) {
      own.add(org);
      await env.DB.prepare(`
        insert into cloud_linear_orgs (user_id, scope, org_id, checked_at) values (?, ?, ?, ?)
        on conflict (user_id, scope, org_id) do update set checked_at = excluded.checked_at
      `).bind(computer.user_id, scope, org, now).run();
    }
  }
  const kept = topics.filter((topic) => !topic.startsWith(LINEAR_ORG_PREFIX) || own.has(topic.slice(LINEAR_ORG_PREFIX.length)));
  return { topics: kept, settled: kept.length === topics.length };
}

/**
 * The topics a computer may listen to: a `github-repo` topic only for a
 * repository the account's GitHub App sign-in reads (kept a day; a no an
 * hour), others as they are. `settled` is false when one couldn't be checked
 * now (GitHub didn't answer, or no App here): the computer sends the list
 * again at its next rest, and until a check runs, a repository this computer
 * already listens to stays.
 */
async function topicsInReadableRepos(env: RelayEnv & GithubAppEnv, computer: ComputerRow, topics: string[], now: number): Promise<{ topics: string[]; settled: boolean; refused: number }> {
  const repos = topics.filter((topic) => topic.startsWith(GITHUB_REPO_PREFIX)).map((topic) => topic.slice(GITHUB_REPO_PREFIX.length));
  if (!repos.length) return { topics, settled: true, refused: 0 };
  const checks = (await env.DB.prepare(`select repo, reachable, checked_at from cloud_github_repo_checks where user_id = ? and repo in (${repos.map(() => "?").join(", ")})`)
    .bind(computer.user_id, ...repos).all<{ repo: string; reachable: number; checked_at: number }>()).results ?? [];
  const known = new Map(checks
    .filter((row) => row.checked_at > now - (row.reachable ? GITHUB_REPO_CHECK_TTL_MS : GITHUB_REPO_REFUSED_TTL_MS))
    .map((row) => [row.repo, row.reachable === 1]));
  let listening: Set<string> | null = null;
  let settled = true;
  let refused = 0;
  const readable = new Set<string>();
  for (const repo of repos) {
    const cached = known.get(repo);
    if (cached !== undefined) {
      if (cached) readable.add(repo);
      else refused += 1;
      continue;
    }
    const access = await githubAppRepoAccess(env, computer.user_id, `github.com/${repo}`);
    if (access === "ok" || access === "not_installed" || access === "not_connected") {
      const reachable = access === "ok";
      if (reachable) readable.add(repo);
      else refused += 1;
      await env.DB.prepare(`
        insert into cloud_github_repo_checks (user_id, repo, reachable, checked_at) values (?, ?, ?, ?)
        on conflict (user_id, repo) do update set reachable = excluded.reachable, checked_at = excluded.checked_at
      `).bind(computer.user_id, repo, reachable ? 1 : 0, now).run();
      continue;
    }
    // Not checked now: what this computer already listens to stays until a check runs.
    settled = false;
    listening ??= new Set(((await env.DB.prepare("select topic from cloud_event_wakes where instance_id = ? and topic like 'github-repo:%'")
      .bind(computer.instance_id).all<{ topic: string }>()).results ?? []).map((row) => row.topic.slice(GITHUB_REPO_PREFIX.length)));
    if (listening.has(repo)) readable.add(repo);
  }
  return { topics: topics.filter((topic) => !topic.startsWith(GITHUB_REPO_PREFIX) || readable.has(topic.slice(GITHUB_REPO_PREFIX.length))), settled, refused };
}

/**
 * A topic's filters as stored (`filter_json`): the computer's filters for it,
 * normalized, or null (wake on every event). A list with an entry the server
 * can't read is none (`normalizeRoutineEventFilters`).
 */
function filtersOfTopic(filters: unknown, topic: string): RoutineEventFilter[] | null {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return null;
  const byTopic = filters as Record<string, unknown>;
  // A repository topic is stored in lower case (`eventWakeTopicsOf`); its filters may be keyed as the computer spelled it.
  const key = Object.hasOwn(byTopic, topic)
    ? topic
    : topic.startsWith(GITHUB_REPO_PREFIX) ? Object.keys(byTopic).find((candidate) => candidate.toLowerCase() === topic) : undefined;
  if (key === undefined) return null;
  // Only `waitFilters` makes a chat wait: a rule that names an expiry gets no wait's shorter cooldown or retries.
  return normalizeRoutineEventFilters(byTopic[key])?.map(({ waitUntil: _waitUntil, ...rule }) => rule) ?? null;
}

function waitFiltersOf(raw: unknown): RoutineEventFilter[] | null {
  if (!Array.isArray(raw)) return null;
  const waits = normalizeRoutineEventFilters(raw);
  // The routine normalizer drops an empty number list. For a one-shot wait
  // that means nothing is pending, never a wildcard.
  return waits?.every((filter, index) => filter.waitUntil && Number.isFinite(Date.parse(filter.waitUntil))
    && (raw[index]?.numbers === undefined || filter.numbers?.length)) ? waits : null;
}

/** On rollback a legacy reader sees just the rules on mixed topics and
 * rejects the non-array on wait-only topics. It can never broaden a wait. */
function storedFilterJson(rules: RoutineEventFilter[] | null, waits?: RoutineEventFilter[]): string | null {
  if (!waits) return rules ? JSON.stringify(rules) : null;
  if (!rules) return JSON.stringify({ waits });
  return JSON.stringify([{ ...rules[0], waits }, ...rules.slice(1)]);
}

/**
 * `PUT /cloud/instances/:id/event-wakes {topics, filters?, waitFilters?}`: the computer's
 * whole list, replaced, each topic with its filters. An empty list removes it.
 */
export async function routeEventWakeSubscription(request: Request, env: RelayEnv & GithubAppEnv, userId: string, instanceId: string, now: number): Promise<Response> {
  if (request.method !== "PUT") return fail("not_found", "DAEX Cloud has no such route.", 404);
  const computer = await ownedComputer(env, userId, instanceId);
  if (!computer) return fail("not_found", "DAEX Cloud has no such computer.", 404);
  const body = await readJson(request);
  if (!body) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const rules = eventWakeTopicsOf(body.topics, userId);
  if (typeof rules === "string") return fail("bad_request", rules, 400);
  const waits = new Map<string, RoutineEventFilter[]>();
  if (body.waitFilters !== undefined) {
    if (!body.waitFilters || typeof body.waitFilters !== "object" || Array.isArray(body.waitFilters)) {
      return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
    }
    const waitTopics = eventWakeTopicsOf(Object.keys(body.waitFilters), userId);
    if (typeof waitTopics === "string") return fail("bad_request", waitTopics, 400);
    for (const [topic, raw] of Object.entries(body.waitFilters)) {
      const filters = waitFiltersOf(raw);
      // Wait records live on the computer. Even an authorized writer cannot
      // grant a topic the quicker retry policy past the maximum chat wait.
      if (!filters || !waitTopics.includes(topic) || filters.some(filter =>
        Date.parse(filter.waitUntil!) > now + 7 * 86_400_000 + 60_000)) {
        return fail("bad_request", "Invalid event wait filters.", 400);
      }
      waits.set(topic, filters);
    }
  }
  const asked = eventWakeTopicsOf([...new Set([...rules, ...waits.keys()])], userId);
  if (typeof asked === "string") return fail("bad_request", asked, 400);
  const subscriptions = new Map<string, string | null>();
  for (const topic of asked) {
    const saved = rules.includes(topic) ? filtersOfTopic(body.filters, topic) : null;
    if (waits.has(topic) && rules.includes(topic) && !saved) {
      return fail("bad_request", "A shared wait topic requires readable rule filters.", 400);
    }
    subscriptions.set(topic, storedFilterJson(saved, waits.get(topic)));
  }
  const workspace = await topicsInOwnWorkspace(env, request, computer, asked, now);
  const repos = await topicsInReadableRepos(env, computer, workspace.topics, now);
  const topics = repos.topics;
  await env.DB.batch([
    env.DB.prepare("delete from cloud_event_wakes where instance_id = ?").bind(instanceId),
    ...topics.map((topic) => env.DB.prepare("insert into cloud_event_wakes (instance_id, topic, user_id, updated_at, filter_json) values (?, ?, ?, ?, ?)")
      .bind(instanceId, topic, userId, now, subscriptions.get(topic)!)),
  ]);
  const settled = workspace.settled && repos.settled;
  logCloud("cloud.event_wakes_set", { instanceId, topics: topics.length, ...(settled && !repos.refused ? {} : { leftOut: asked.length - topics.length }) });
  // Not a success, so the computer doesn't record the list as sent and sends it again at its next rest.
  if (!workspace.settled) return fail("linear_workspace_unchecked", "DAEX couldn't match a Linear workspace to this lane's Linear connection yet. It checks again next time.", 409);
  if (!repos.settled) return fail("github_repo_unchecked", "DAEX couldn't check this repository with your GitHub sign-in yet. It checks again next time.", 409);
  const hasWorkflowRunWaits = [...waits.values()].some((entries) => entries.some((filter) => filter.type === "github.workflow_run_completed"));
  return json({
    topics,
    ...(waits.size ? { waitFilterVersion: 1 as const } : {}),
    ...(hasWorkflowRunWaits ? { workflowRunWaits: true as const } : {}),
  } satisfies CloudEventWakesResult);
}

/**
 * Whether a request carries the webhook relay's shared secret. `null`: no
 * secret is set on this server, so every such route answers 503, never open.
 */
export function presentsEventWakeSecret(request: Request, env: { CLOUD_EVENT_WAKE_SECRET?: string }): boolean | null {
  const expected = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  if (!expected) return null;
  const presented = request.headers.get(CLOUD_EVENT_WAKE_HEADER)?.trim() ?? "";
  return presented !== "" && constantTimeEqual(presented, expected);
}

export function isInternalEventWakeRequest(path: string): boolean {
  return path === "/cloud/internal/event-wake";
}

/** A string fact as sent, `undefined` (left out: passes) for anything else. */
const factText = (value: unknown): string | null | undefined => (value === null ? null : typeof value === "string" ? value : undefined);
const factPositiveInt = (value: unknown): number | null | undefined =>
  value === null ? null : typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const factList = (value: unknown): string[] | null | undefined =>
  value === null ? null : Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value as string[] : undefined;
const stringRecord = (value: unknown): Record<string, string> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.every(([, entry]) => typeof entry === "string") ? Object.fromEntries(entries) as Record<string, string> : undefined;
};

/**
 * One delivery's facts from the relay, read defensively: a field of the wrong
 * shape is left out (it then passes every condition), never guessed. Null
 * when there is no event type to match.
 */
function factsOf(raw: unknown): RoutineEventFacts | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  if (typeof source.type !== "string" || !source.type) return null;
  const facts: RoutineEventFacts = { type: source.type };
  for (const key of ["linearIssueId", "linearIdentifier", "linearState", "eventName", "repo", "runId", "workflowName", "workflowPath", "workflowEvent", "sha", "conclusion", "headRepo", "branch", "targetBranch", "author", "title", "body", "summary", "project", "team", "assignee", "stateTransition"] as const) {
    const value = factText(source[key]);
    if (value !== undefined && (value !== null || !key.startsWith("linear"))) {
      Object.assign(facts, { [key]: value });
    }
  }
  for (const key of ["labels", "keywords", "changedFields"] as const) {
    const value = factList(source[key]);
    if (value !== undefined) facts[key] = value;
  }
  const number = factPositiveInt(source.number);
  if (number !== undefined) facts.number = number;
  const runAttempt = factPositiveInt(source.runAttempt);
  if (runAttempt !== undefined) facts.runAttempt = runAttempt;
  if (source.linearAudience === "rule" || source.linearAudience === "wait") facts.linearAudience = source.linearAudience;
  if (source.bodyClipped === true) facts.bodyClipped = true;
  if (typeof source.clippedHookId === "string") facts.clippedHookId = source.clippedHookId;
  if (source.draftState === "draft" || source.draftState === "ready" || source.draftState === null) facts.draftState = source.draftState;
  if (source.webhook === null) facts.webhook = null;
  else if (source.webhook && typeof source.webhook === "object" && !Array.isArray(source.webhook)) {
    const hook = source.webhook as Record<string, unknown>;
    if (typeof hook.hookId === "string") {
      const headers = stringRecord(hook.headers);
      const query = stringRecord(hook.query);
      facts.webhook = {
        hookId: hook.hookId,
        ...(hook.body !== undefined ? { body: hook.body } : {}),
        ...(headers ? { headers } : {}),
        ...(query ? { query } : {}),
        // A header or query the relay sent that this read can't use counts as cut: its conditions pass.
        ...(hook.bodyClipped === true || (hook.headers !== undefined && !headers) || (hook.query !== undefined && !query) ? { bodyClipped: true } : {}),
      };
    }
  }
  return clipRoutineEventFacts(facts);
}

/** The delivery's facts (one, or a few for one delivery that is several events), or null: wake every listener. */
function deliveryFactsOf(raw: unknown): RoutineEventFacts[] | null {
  if (raw === undefined || raw === null) return null;
  // Larger than the relay ever sends: read as no facts, never as a no.
  try {
    if (JSON.stringify(raw).length > ROUTINE_EVENT_FACTS_MAX_CHARS * CLOUD_EVENT_WAKE_MAX_FACTS + 1_000) return null;
  } catch {
    return null;
  }
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length || list.length > CLOUD_EVENT_WAKE_MAX_FACTS) return null;
  const facts: RoutineEventFacts[] = [];
  for (const entry of list) {
    const read = factsOf(entry);
    if (!read) return null;
    facts.push(read);
  }
  return facts;
}

/** A declared filter that no longer parses fails closed at delivery. */
function storedFiltersOf(raw: string | null | undefined): RoutineEventFilter[] | null {
  if (!raw) return null;
  try {
    const stored = JSON.parse(raw);
    if (!Array.isArray(stored)) return waitFiltersOf(stored?.waits);
    const rules = normalizeRoutineEventFilters(stored);
    const waits = waitFiltersOf(stored[0]?.waits);
    return waits ? [...(rules ?? []), ...waits] : rules;
  } catch {
    return null;
  }
}

/** Whether a listener with these filters wants the delivery. Fails closed on error so broken filters never wake a resting computer. */
function wantsDelivery(filters: RoutineEventFilter[], facts: RoutineEventFacts[]): boolean {
  try {
    return facts.some((entry) => routineEventFiltersMatch(filters, entry));
  } catch {
    return false;
  }
}

/** Whether a `hooks-account:<user>` listener row wants a webhook delivery for `hookId`. */
export function webhookListenerWantsHook(filterJson: string | null | undefined, hookId: string): boolean {
  if (filterJson == null || filterJson === "") return true;
  const filters = storedFiltersOf(filterJson);
  if (!filters) return false;
  return wantsDelivery(filters, [{ type: "webhook", webhook: { hookId: hookId.toLowerCase() } }]);
}

/** Whether the computer's listener wants the delivery: it declared no filter, or its filters parse, facts came with it, and one matches. */
const listenerWants = (computer: ListenerRow, filters: RoutineEventFilter[] | null | undefined, facts: RoutineEventFacts[] | null): boolean =>
  !computer.wake_filter_json || Boolean(facts && filters && wantsDelivery(filters, facts));

/** Whether a chat's one-time wait (not a saved rule) wants the delivery. */
const waitWantsDelivery = (filters: RoutineEventFilter[] | null | undefined, facts: RoutineEventFacts[] | null): boolean => {
  const waits = filters?.filter((filter) => filter.waitUntil);
  return Boolean(waits?.length && facts && wantsDelivery(waits, facts));
};

type ListenerRow = ComputerRow & { wake_filter_json: string | null };

/** At rest: `sleeping`, or `stopped` (a Cloud Mac, or a computer stopped by hand). */
const isAsleep = (computer: ComputerRow): boolean => computer.status === "sleeping" || computer.status === "stopped";

/** An idle cleanup is saving this computer to delete it. */
const isIdleClaimed = (computer: ComputerRow, now: number): boolean =>
  computer.idle_claimed_at != null && computer.idle_claimed_at >= now - IDLE_CLAIM_HOLD_MS;

/**
 * One try at a claimed wake. A provider refusal (4xx but 429) is
 * `refused:<code>`, as `wakeRestingComputer` answers it: trying again can't
 * help. Any other throw is `failed`.
 */
async function tryWake(wake: EventWakeComputer, computer: ComputerRow, now: number): Promise<EventWakeOutcome> {
  try {
    return await wake(computer, now);
  } catch (error) {
    reportCloudFailure("cloud.event_wake_failed", { instanceId: computer.instance_id, error: error instanceof Error ? error.name : "unknown" });
    if (error instanceof CloudProviderError && error.status >= 400 && error.status < 500 && error.status !== 429) return `refused:${error.code}`;
    return "failed";
  }
}

export type ClaimedWake = { computer: ComputerRow; claimAt: number };

/**
 * Claims one wake slot per computer per cooldown in `cloud_event_wake_state`,
 * returning null when a concurrent wake or cooldown holds it. `newSleep` lets
 * a new sleep after a prior `woken`/`awake` count as a fresh chance;
 * `reclaimEarly` lets a chat wait retry a failed or cut-off wake early.
 */
export async function claimEventWakeSlot(
  env: EventWakeEnv,
  computer: ComputerRow,
  now: number,
  options: { newSleep?: boolean; reclaimEarly?: boolean } = {},
): Promise<ClaimedWake | null> {
  const newSleep = options.newSleep && isAsleep(computer) ? computer.status_changed_at : 0;
  // The listener may have entered this sleep during our asynchronous reads.
  // Never record a successful claim earlier than the sleep it consumed.
  const claimAt = Math.max(now, computer.status_changed_at);
  const claimed = await env.DB.prepare(`
    insert into cloud_event_wake_state (instance_id, user_id, last_woken_at, last_status) values (?, ?, ?, 'waking')
    on conflict (instance_id) do update set last_woken_at = excluded.last_woken_at, last_status = 'waking'
    where cloud_event_wake_state.last_woken_at <= ?
       or (cloud_event_wake_state.last_status in ('woken', 'awake') and cloud_event_wake_state.last_woken_at < ?)
       or (cloud_event_wake_state.last_status in ('failed', 'refused:too_many_awake') and cloud_event_wake_state.last_woken_at <= ?)
       or (cloud_event_wake_state.last_status = 'waking' and cloud_event_wake_state.last_woken_at <= ?)
  `).bind(
    computer.instance_id, computer.user_id, claimAt, claimAt - CLOUD_EVENT_WAKE_COOLDOWN_MS, newSleep,
    options.reclaimEarly ? claimAt - FAILED_WAKE_RECLAIM_MS : 0,
    options.reclaimEarly ? claimAt - LOST_WAKE_RECLAIM_MS : 0,
  ).run();
  return (claimed.meta?.changes ?? 0) > 0 ? { computer, claimAt } : null;
}

/** Writes a claimed wake's outcome, unless a later delivery has taken the slot since. */
export async function settleWake(env: EventWakeEnv, { computer, claimAt }: ClaimedWake, topicKind: string, outcome: EventWakeOutcome): Promise<void> {
  await env.DB.prepare("update cloud_event_wake_state set last_status = ? where instance_id = ? and last_woken_at = ?")
    .bind(outcome, computer.instance_id, claimAt).run();
  logCloud("cloud.event_wake", { userId: computer.user_id, instanceId: computer.instance_id, topicKind, outcome });
}

/**
 * Tries a chat wait's failed wakes again, a fixed number of times. Each keeps
 * its `waking` slot meanwhile, so no other delivery starts the same computer,
 * and each is read fresh first: one that is up or gone, that slept again since
 * (it read the stored event while up), or whose chat no longer waits for this
 * event is left alone.
 */
async function retryFailedWakes(
  env: EventWakeEnv,
  wake: EventWakeComputer,
  failed: ClaimedWake[],
  delivery: { topic: string; topicKind: string; facts: RoutineEventFacts[] | null },
  clock: () => number,
): Promise<void> {
  const { topic, topicKind, facts } = delivery;
  const stillWaits = async (computer: ComputerRow): Promise<boolean> => {
    const row = await env.DB.prepare("select filter_json from cloud_event_wakes where instance_id = ? and topic = ? and user_id = ?")
      .bind(computer.instance_id, topic, computer.user_id).first<{ filter_json: string | null }>();
    return waitWantsDelivery(storedFiltersOf(row?.filter_json), facts);
  };
  let left = failed;
  for (const [index, delay] of FAILED_WAKE_RETRY_DELAYS_MS.entries()) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    const again: ClaimedWake[] = [];
    for (const claimed of left) {
      const { user_id: userId, instance_id: instanceId, status_changed_at: sleptAt } = claimed.computer;
      try {
        const computer = await ownedComputer(env, userId, instanceId);
        const sameRest = computer && isAsleep(computer) && computer.status_changed_at === sleptAt;
        const outcome = !sameRest || !await stillWaits(computer) ? "awake"
          : isIdleClaimed(computer, clock()) ? "refused:computer_deleting"
            : await tryWake(wake, computer, clock());
        if (outcome === "failed" && index < FAILED_WAKE_RETRY_DELAYS_MS.length - 1) again.push(claimed);
        else await settleWake(env, claimed, topicKind, outcome);
      } catch (error) {
        // The database failed, not the wake: the next try reads the computer again.
        reportCloudFailure("cloud.event_wake_retry_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" });
        again.push(claimed);
      }
    }
    if (!again.length) return;
    left = again;
  }
}

/**
 * An event is use of a computer that listens for it (`timerIdle.ts`). A resting
 * one gets that from its wake; this is for one already awake because a timer
 * woke it.
 */
async function noteAwakeListenersUsed(env: EventWakeEnv, rows: ListenerRow[], facts: RoutineEventFacts[] | null): Promise<void> {
  try {
    const awake = rows.filter((computer) => isMeteredStatus(computer.status));
    // Read first: few computers have a row, and only their filters are then checked, outside the day's `event_filter_checks`.
    const timerWoken = await timerWokenIds(env, awake.map((computer) => computer.instance_id));
    for (const computer of awake) {
      if (timerWoken.has(computer.instance_id) && listenerWants(computer, storedFiltersOf(computer.wake_filter_json), facts)) await noteUsed(env, computer.instance_id);
    }
  } catch (error) {
    reportCloudFailure("cloud.event_wake_use_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
}

/**
 * `POST /cloud/internal/event-wake {topic, facts?}` from the webhook relay.
 * No account token: the shared secret is the proof, and the topic names whose
 * computers. Unset secret: refused, never open. `subscribed` is true while any
 * computer listens, even when its filters let this delivery pass by, so the
 * relay never stops naming a topic someone listens to. A chat wait's failed
 * wakes are tried again under `waitUntil`, after the answer; without one
 * nothing holds a retry, so there is none.
 */
export async function handleInternalEventWake(request: Request, env: EventWakeEnv, wake: EventWakeComputer, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const startedAt = Date.now();
  const clock = () => now + Math.max(0, Date.now() - startedAt);
  const proven = presentsEventWakeSecret(request, env);
  if (proven === null) return fail("unavailable", "Event wakes are not set up on this server.", 503);
  if (request.method !== "POST" || !proven) return fail("not_found", "DAEX Cloud has no such route.", 404);
  const body = await readJson(request);
  const topic = typeof body?.topic === "string" ? body.topic : "";
  if (!isTopic(topic)) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const facts = deliveryFactsOf(body?.facts);
  const topicKind = topic.slice(0, topic.indexOf(":"));

  // Each account's newest listener first, then each one's next: an account's many rows can't crowd out another's.
  // Ranked on the keys, then joined to the rows: D1 refuses a result past 100 columns, and `cloud_computers`
  // holds 99, so only the filter rides along.
  const rows = (await env.DB.prepare(`
    select c.*, l.wake_filter_json from (
      select w.instance_id, w.filter_json as wake_filter_json,
        row_number() over (partition by w.user_id order by w.updated_at desc, w.instance_id) as listener_rank, w.updated_at as listened_at
      from cloud_event_wakes w
      join cloud_computers c on c.instance_id = w.instance_id and c.user_id = w.user_id and c.deleted_at is null
      where w.topic = ?
    ) l
    join cloud_computers c on c.instance_id = l.instance_id
    order by l.listener_rank, l.listened_at desc
    limit ?
  `).bind(topic, facts ? MAX_LISTENERS_PER_DELIVERY : MAX_WAKES_PER_TOPIC).all<ListenerRow>()).results ?? [];
  await noteAwakeListenersUsed(env, rows, facts);
  const resting = rows.filter((computer) => !isMeteredStatus(computer.status) && !isIdleClaimed(computer, now));
  // Count checks per account in one upsert each. Past the daily bound,
  // filtered listeners stay asleep. A listener with no filter of any of these
  // event types can't match, so it costs no check: a busy repository's pushes
  // and check runs must not use up the day of a chat waiting for a merge.
  const factTypes = new Set((facts ?? []).map((entry) => routineEventType(entry.type)));
  const workflowFacts = (facts ?? []).filter((entry) => routineEventType(entry.type) === "github.workflow_run_completed");
  const filterRelevantToFacts = (filter: RoutineEventFilter): boolean => {
    const type = routineEventType(filter.type);
    if (!type || !factTypes.has(type)) return false;
    // Busy repos complete hundreds of workflow runs a day; check cheap exact
    // run/SHA/workflow selectors before charging the account's daily check budget.
    if (type === "github.workflow_run_completed" && workflowFacts.length > 0) {
      return workflowFacts.some((entry) => routineEventMatches(filter, entry));
    }
    return true;
  };
  const filtersOf = new Map<string, RoutineEventFilter[] | null>();
  const checksPerAccount = new Map<string, number>();
  for (const computer of resting) {
    const filters = facts ? storedFiltersOf(computer.wake_filter_json) : null;
    filtersOf.set(computer.instance_id, filters);
    if (filters?.some(filterRelevantToFacts)) checksPerAccount.set(computer.user_id, (checksPerAccount.get(computer.user_id) ?? 0) + 1);
  }
  const unfilteredAccounts = new Set<string>();
  for (const [userId, checks] of checksPerAccount) {
    if (!await takeRequest(env, userId, "event_filter_checks", now, checks)) unfilteredAccounts.add(userId);
  }
  const failedWaits: ClaimedWake[] = [];
  let woken = 0;
  let tried = 0;
  let passedBy = 0;
  for (const computer of resting) {
    if (tried >= MAX_WAKES_PER_TOPIC) break;
    const filters = filtersOf.get(computer.instance_id);
    // A listener that declared filters also needs its account to be within its filter-check budget.
    if ((computer.wake_filter_json && unfilteredAccounts.has(computer.user_id)) || !listenerWants(computer, filters, facts)) {
      passedBy += 1;
      continue;
    }
    tried += 1;
    // One wake per computer per cooldown, even when two deliveries race: the
    // row's own `where` takes the slot.
    // A *new* sleep after a wake (or after a retry found it up) is a fresh delivery opportunity
    // for a pending one-shot wait, and so is a wake that failed or was cut
    // off. Keep the cooldown for replays during the same sleep, including
    // concurrent delivery claims, and for every saved rule (bound 0: never).
    const waitMatched = waitWantsDelivery(filters, facts);
    const claimed = await claimEventWakeSlot(env, computer, clock(), { newSleep: waitMatched, reclaimEarly: waitMatched });
    if (!claimed) continue;
    const outcome = await tryWake(wake, computer, claimed.claimAt);
    if (outcome === "failed" && waitMatched && waitUntil) {
      failedWaits.push(claimed);
      continue;
    }
    await settleWake(env, claimed, topicKind, outcome);
    if (outcome === "woken") woken += 1;
  }
  if (failedWaits.length) waitUntil?.(retryFailedWakes(env, wake, failedWaits, { topic, topicKind, facts }, clock));
  if (passedBy) logCloud("cloud.event_wake_filtered", { topicKind, passedBy, listeners: rows.length });
  return json({ subscribed: rows.length > 0, woken } satisfies CloudEventWakeInternalResult);
}
