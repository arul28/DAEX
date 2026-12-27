/**
 * DAEX Upstream: open source projects that joined, their open issues, and
 * what this account did for them. A person starts an issue with their own AI
 * plan in a normal DAEX Cloud chat; this file only answers the page around
 * it and keeps which launch works on which issue.
 *
 * Who sees it: the `upstream` setting (`settings.ts`) and the owner's testers
 * by email. For an account it does not reach, every route is a 404 and
 * nothing in the account's state names it. The owner approves each project
 * by hand (`scripts/cloud-owner.mjs upstream-project`).
 *
 * Which issues: open ones opened by a person who already has work in the
 * project. An issue's text goes to an agent, so a stranger's issue is not
 * offered. The project's own rules (`upstreamRules.ts`) take away from these.
 */

import { checkDeviceRateLimit } from "../deviceAuthorization";
import { captureUpstreamTask, type CloudWaitUntil } from "./analytics";
import {
  CLOUD_PATHS,
  CLOUD_UPSTREAM_CLAIM_MS,
  type AccountLaneIndexEntry,
  type CloudAccountState,
  type CloudUpstreamHome,
  type CloudUpstreamIssue,
  type CloudUpstreamIssueDetail,
  type CloudUpstreamJoinAnswer,
  type CloudUpstreamProject,
  type CloudUpstreamPullState,
  type CloudUpstreamStart,
  type CloudUpstreamTaken,
  type CloudUpstreamTask,
} from "./contract";
import { badRequest, fail, json, jsonWithEtag, readJson, tooManyRequests, UUID_PATTERN } from "./http";
import { handleOwnerTesterList } from "./phoneBeta";
import { ownerLogStatement, readCloudSettings, type CloudSettings } from "./settings";
import { LAUNCH_LANE_DELETED, UPSTREAM_TESTERS, logCloud, reportCloudFailure, takeRequest, type CloudEnv } from "./store";
import {
  commentsRead, issueRead, issuesRead, latestPullsRead, openPullsRead, pullRead, readAllPages, readGithub, readGithubFresh, readsInTurn, repoRead, rulesRead,
  type UpstreamAnswer, type UpstreamIssueFacts, type UpstreamPage, type UpstreamPullFacts, type UpstreamRepoFacts,
} from "./upstreamGithub";
import { routeUpstreamGithub } from "./upstreamGithubAccount";
import { UPSTREAM_STRANGERS, isUpstreamRepo, upstreamRepoOf, type UpstreamRules, type UpstreamRulesAnswer } from "./upstreamRules";

export const OWNER_UPSTREAM_PATH = "/cloud/owner/upstream";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** An issue another person works on stays theirs this long without a pull request. */
const HELD_MS = DAY;
/** An issue that is still open after its fix was merged is not offered again before this. */
const MERGED_HOLD_MS = 7 * DAY;
/** A closed pull request that no list has any more is asked about this long: its person can open it again. */
const CLOSED_WATCH_MS = 7 * DAY;
/** A launch that ran is work until its computer has published the lane, which takes less than this. */
const LANE_GRACE_MS = HOUR;
const MAX_TASKS = 1_000;
/** The labels an issue shows. */
const SHOWN_LABELS = 12;
/** A project that asked before its rules file was there: DAEX looks for the file this long, and at so many projects in one go. */
const FILE_WATCH_MS = 14 * DAY;
const FILE_LOOKS = 20;
/** From one address. An hour of them stays well below what all callers share (`upstream_joins`). */
const JOINS_PER_MINUTE = 6;
/** A start of this moment, whose launch is on its way to the server: another start of the same person does not take its issue away. */
const STARTING_MS = 10_000;
/** The tasks the account's state names, those whose lane exists first: their lanes stay out of every other list. */
const MAX_ACCOUNT_CHATS = 500;
/** Pull requests read one by one in one answer. */
const MAX_SINGLE_PULLS = 5;
/** How long the page waits for GitHub's word about them. A slower one is there at the next read. */
const SINGLE_PULLS_WAIT_MS = 2_500;

export async function upstreamReaches(env: Pick<CloudEnv, "DB">, userId: string, settings?: CloudSettings): Promise<boolean> {
  const mode = (settings ?? await readCloudSettings(env)).upstream;
  if (mode === "off") return false;
  return mode === "all" || Boolean(await env.DB.prepare("select 1 as listed from cloud_upstream_testers where user_id = ? limit 1").bind(userId).first<{ listed: number }>());
}

/** What the account's own state says about Upstream (`CloudAccountState.upstream`). */
export async function upstreamAccountState(env: Pick<CloudEnv, "DB">, userId: string, now: number, settings?: CloudSettings): Promise<CloudAccountState["upstream"]> {
  if (!await upstreamReaches(env, userId, settings)) return undefined;
  const going = goingSql(now);
  const { results } = await env.DB.prepare(`select launch_id, repo, issue_number from cloud_upstream_tasks t where user_id = ? order by ${going.sql} desc, created_at desc limit ?`)
    .bind(userId, ...going.binds, MAX_ACCOUNT_CHATS).all<Pick<TaskRow, "launch_id" | "repo" | "issue_number">>();
  return { chats: (results ?? []).map((row) => ({ laneId: row.launch_id, repo: row.repo, number: row.issue_number })) };
}

/**
 * The repositories, in lower case, of the Upstream tasks this computer was
 * made for. They are not the person's own projects, so its copy alone does
 * not put them in the account's list of projects.
 */
export async function upstreamReposOfComputer(env: Pick<CloudEnv, "DB">, userId: string, machineKey: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare(`select distinct lower(t.repo) as repo from cloud_computers c
      join cloud_upstream_tasks t on t.user_id = c.user_id and t.launch_id = c.request_id where c.user_id = ? and lower(c.machine_key) = lower(?)`)
    .bind(userId, machineKey).all<{ repo: string }>();
  return new Set((results ?? []).map((row) => row.repo));
}

/** A task of the account that asks. `going`: its launch or its lane still exists. */
type OwnTaskRow = TaskRow & { going: number; launch: LaunchStand };

type TaskRow = {
  user_id: string;
  launch_id: string;
  repo: string;
  issue_number: number;
  issue_title: string;
  created_at: number;
  branch: string | null;
  pr_number: number | null;
  pr_state: CloudUpstreamPullState | null;
  pr_closed_at: number | null;
};

const issueUrl = (repo: string, number: number): string => `https://github.com/${repo}/issues/${number}`;
const pullUrl = (repo: string, number: number): string => `https://github.com/${repo}/pull/${number}`;
const issueKey = (repo: string, number: number): string => `${repo.toLowerCase()}#${number}`;

const taskOf = (row: TaskRow & Partial<Pick<OwnTaskRow, "launch" | "going">>): CloudUpstreamTask => ({
  laneId: row.launch_id,
  repo: row.repo,
  number: row.issue_number,
  title: row.issue_title,
  url: issueUrl(row.repo, row.issue_number),
  startedAt: row.created_at,
  pull: row.pr_number == null ? null : { number: row.pr_number, url: pullUrl(row.repo, row.pr_number), state: row.pr_state ?? "open", closedAt: row.pr_closed_at },
  launch: row.pr_number == null ? row.launch ?? null : null,
  gone: row.pr_number != null && row.going === 0,
});

type LaunchStand = CloudUpstreamTask["launch"];

/**
 * Work goes on for the task `t`: its launch is on its way, or its lane exists.
 * A launch that was refused, failed or cancelled is none, and a Retry of it is
 * again: only the launch's own row knows, so nothing is written here.
 */
const goingSql = (now: number) => ({
  sql: `(exists (select 1 from cloud_launches l where l.launch_id = t.launch_id and l.user_id = t.user_id and l.expires_at > ? and (
      l.state in ('making', 'joined', 'waiting_for_sign_in', 'retrying')
      or (l.state in ('joining', 'needs_approval') and (l.join_expires_at is null or l.join_expires_at > ?))
      or (l.state in ('running', 'done') and l.updated_at > ? and l.error is not '${LAUNCH_LANE_DELETED}')))
    or exists (select 1 from cloud_lanes_without_computer r where r.user_id = t.user_id and r.lane_id = t.launch_id)
    or exists (select 1 from account_lane_index i where i.user_id = t.user_id and i.lane_id = t.launch_id))`,
  binds: [now, now, now - LANE_GRACE_MS],
});

/** How the launch of the task `t` stands: on its way, failed, or neither (it ran, or it is gone). */
const LAUNCH_SQL = `(select case when l.state = 'failed' or (l.state in ('joining', 'needs_approval') and l.join_expires_at <= ?) then 'failed' when l.state not in ('draft', 'running', 'done', 'cancelled') then 'starting' end
  from cloud_launches l where l.launch_id = t.launch_id and l.user_id = t.user_id and l.expires_at > ?)`;

/** The tasks of other people that hold their issue: of every issue, or of one. */
function heldSql(userId: string, now: number, only?: { repo: string; number: number }) {
  const going = goingSql(now);
  const where = `t.user_id != ?${only ? " and t.repo = ? and t.issue_number = ?" : ""}`;
  const who = [userId, ...(only ? [only.repo, only.number] : [])];
  return {
    sql: `select t.* from cloud_upstream_tasks t where ${where} and (t.pr_state is null or t.pr_state in ('open', 'draft'))
        and (t.pr_number is not null or (t.created_at > ? and (t.created_at > ? or ${going.sql})))
      union all select t.* from cloud_upstream_tasks t where ${where} and t.pr_state = 'merged' and t.pr_closed_at > ?`,
    binds: [...who, now - HELD_MS, now - CLOUD_UPSTREAM_CLAIM_MS, ...going.binds, ...who, now - MERGED_HOLD_MS],
  };
}

/**
 * How many people work on the project: started tasks and open pull requests.
 * A start of `userId` that came to nothing is none, so they can start again.
 * With `launchId`, for the write that takes a place: their other starts of
 * this moment count too, so two tabs do not take two places.
 */
function atWorkSql(repo: string, userId: string, now: number, launchId?: string) {
  const going = goingSql(now);
  return {
    sql: `select count(*) as count from cloud_upstream_tasks t where t.repo = ? and (t.pr_state is null or t.pr_state in ('open', 'draft'))
      and (t.pr_number is not null or (t.user_id != ? and t.created_at > ?)${launchId ? " or (t.launch_id != ? and t.created_at > ?)" : ""} or ${going.sql})`,
    binds: [repo, userId, now - CLOUD_UPSTREAM_CLAIM_MS, ...(launchId ? [launchId, now - STARTING_MS] : []), ...going.binds],
  };
}

const saveTask = (env: Pick<CloudEnv, "DB">, row: TaskRow): D1PreparedStatement =>
  env.DB.prepare("update cloud_upstream_tasks set branch = ?, pr_number = ?, pr_state = ?, pr_closed_at = ? where user_id = ? and launch_id = ?")
    .bind(row.branch, row.pr_number, row.pr_state, row.pr_closed_at, row.user_id, row.launch_id);

/** Saves what GitHub says about the task's pull request, and counts a new state of it. */
function savePull(env: CloudEnv, was: TaskRow, next: TaskRow, now: number, waitUntil?: CloudWaitUntil): D1PreparedStatement {
  if (next.pr_state && next.pr_state !== was.pr_state) captureUpstreamTask(env, waitUntil, next.user_id, next.pr_state === "merged" || next.pr_state === "closed" ? next.pr_state : "pull_open", next.launch_id, now);
  return saveTask(env, next);
}

/** Every `/cloud/upstream` route, or null for another path. */
export async function routeUpstream(request: Request, url: URL, path: string, env: CloudEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response | null> {
  if (path !== CLOUD_PATHS.upstream && !path.startsWith(`${CLOUD_PATHS.upstream}/`)) return null;
  const missing = fail("not_found", "DAEX Cloud has no such route.", 404);
  if (!await upstreamReaches(env, userId)) return missing;
  if (request.method === "GET" && (path === CLOUD_PATHS.upstream || path === CLOUD_PATHS.upstreamIssue)) {
    if (!await takeRequest(env, userId, "upstream_reads", now)) return tooManyRequests();
    if (path === CLOUD_PATHS.upstream) return jsonWithEtag(request, await upstreamHome(env, userId, now, waitUntil));
    const named = await namedIssue(env, url.searchParams.get("repo"), Number(url.searchParams.get("number")));
    if (named instanceof Response) return named;
    const found = await readIssue(env, userId, named, now, waitUntil);
    if (found instanceof Response) return found;
    if (found.writes.length) await env.DB.batch(found.writes);
    return issueDetail(request, env, found, now, waitUntil);
  }
  if (request.method === "POST" && path === CLOUD_PATHS.upstreamTasks) {
    if (!await takeRequest(env, userId, "upstream_starts", now)) return tooManyRequests();
    return startTask(env, userId, await readJson(request), now, waitUntil);
  }
  if (request.method === "POST" && path === CLOUD_PATHS.upstreamProjects) return joinProject(request, env, now, userId);
  if (path === CLOUD_PATHS.upstreamGithub || path.startsWith(`${CLOUD_PATHS.upstreamGithub}/`)) {
    return await routeUpstreamGithub(request, url, path, env, userId, now, (repo) => worksOn(env, userId, repo, now)) ?? missing;
  }
  return missing;
}

/** The account has a task in this project whose work goes on, or whose pull request is not merged yet. */
async function worksOn(env: Pick<CloudEnv, "DB">, userId: string, repo: string, now: number): Promise<boolean> {
  const going = goingSql(now);
  return Boolean(await env.DB.prepare(`select 1 as found from cloud_upstream_tasks t where t.user_id = ? and lower(t.repo) = lower(?)
      and (t.created_at > ? or ${going.sql} or (t.pr_number is not null and coalesce(t.pr_state, 'open') in ('open', 'draft'))) limit 1`)
    .bind(userId, repo, now - CLOUD_UPSTREAM_CLAIM_MS, ...going.binds).first<{ found: number }>());
}

type NamedIssue = { repo: string; githubId: number; withRules: boolean; number: number };

/** The issue a request names, in a project that joined. */
async function namedIssue(env: Pick<CloudEnv, "DB">, repo: unknown, number: unknown): Promise<NamedIssue | Response> {
  if (typeof repo !== "string" || !isUpstreamRepo(repo) || typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return badRequest("Name a project and an issue number.");
  const project = await env.DB.prepare("select repo, github_id, with_rules from cloud_upstream_projects where repo = ?").bind(repo).first<ProjectRow>();
  return project ? { repo: project.repo, githubId: project.github_id, withRules: Boolean(project.with_rules), number } : fail("not_found", "That project is not part of Upstream.", 404);
}

/** A project's pull requests that GitHub listed, by number. */
type Pulls = ReadonlyMap<number, UpstreamPullFacts>;
const pullsOf = (...lists: UpstreamAnswer<UpstreamPage<UpstreamPullFacts>>[]): Pulls =>
  new Map(lists.flatMap((answer) => (answer.state === "ok" ? answer.value.items : [])).map((pull) => [pull.number, pull]));
const isOpen = (state: CloudUpstreamPullState | null): boolean => state !== "merged" && state !== "closed";

/** What GitHub says about the row's pull request. A list from before it was closed says nothing new: it is open again only with a later change. */
const withPull = (row: TaskRow, pull: UpstreamPullFacts): TaskRow =>
  row.pr_closed_at != null && pull.closedAt == null && pull.updatedAt < row.pr_closed_at ? row : { ...row, pr_state: pull.state, pr_closed_at: pull.closedAt };

/** GitHub's word about the pull request of each row by itself, for the few whose turn it is (`MAX_SINGLE_PULLS`). */
async function readSinglePulls<Row extends TaskRow>(env: CloudEnv, rows: readonly Row[], now: number, waitUntil?: CloudWaitUntil, waitMs?: number): Promise<Map<Row, UpstreamAnswer<UpstreamPullFacts>>> {
  const reads = rows.map((row) => pullRead(row.repo, row.pr_number!));
  const turn = await readsInTurn(env, reads, MAX_SINGLE_PULLS);
  const answers = await readGithub(env, turn.map((place) => reads[place]!), now, waitUntil, waitMs);
  return new Map(turn.map((place, index) => [rows[place]!, answers[index]!]));
}

/**
 * Which issues other people hold, by `issueKey`. A pull request that ended
 * since its person last looked is saved (`writes`) and holds no more. One that
 * no list of its project has is asked about by itself, and holds until GitHub
 * answers.
 */
async function heldIssues(env: CloudEnv, rows: readonly TaskRow[], pullsByRepo: ReadonlyMap<string, Pulls>, now: number, waitUntil?: CloudWaitUntil, waitMs = 0): Promise<{ held: Set<string>; writes: D1PreparedStatement[] }> {
  const pulls = (row: TaskRow): Pulls | undefined => pullsByRepo.get(row.repo.toLowerCase());
  const singles = await readSinglePulls(env, rows.filter((row) => row.pr_number != null && isOpen(row.pr_state) && pulls(row)?.has(row.pr_number) === false), now, waitUntil, waitMs);
  const held = new Set<string>();
  const writes: D1PreparedStatement[] = [];
  for (const row of rows) {
    const answer = singles.get(row);
    const pull = answer?.state === "ok" ? answer.value : row.pr_number == null ? undefined : pulls(row)?.get(row.pr_number);
    const next = pull ? withPull(row, pull) : answer?.state === "gone" ? { ...row, pr_state: "closed" as const, pr_closed_at: now } : row;
    if (next.pr_state !== row.pr_state) writes.push(savePull(env, row, next, now, waitUntil));
    if (isOpen(next.pr_state) || (next.pr_state === "merged" && (next.pr_closed_at ?? 0) > now - MERGED_HOLD_MS)) held.add(issueKey(row.repo, row.issue_number));
  }
  return { held, writes };
}

function takenOf(repo: string, issue: UpstreamIssueFacts, pulls: Pulls, held: ReadonlySet<string>): CloudUpstreamTaken | null {
  const pull = [...pulls.values()].find((entry) => isOpen(entry.state) && entry.closes.includes(issue.number));
  if (pull) return { by: "pull", number: pull.number, url: pull.url };
  if (issue.assignees[0]) return { by: "person", login: issue.assignees[0].login };
  return held.has(issueKey(repo, issue.number)) ? { by: "upstream" } : null;
}

const issueOf = (repo: string, issue: UpstreamIssueFacts, taken: CloudUpstreamTaken | null): CloudUpstreamIssue => {
  const { association: _association, ...shown } = issue;
  return { repo, ...shown, labels: shown.labels.slice(0, SHOWN_LABELS), taken };
};

type ProjectRow = { repo: string; github_id: number; with_rules: number };

/** The project has a rules file: from now on a missing one means that it left. */
const keepsRules = (env: Pick<CloudEnv, "DB">, repo: string): D1PreparedStatement => env.DB.prepare("update cloud_upstream_projects set with_rules = 1 where repo = ?").bind(repo);

/** A project the owner approved before it had a rules file. */
const NO_RULES: UpstreamRules = { labels: [], openPulls: null };

/** The rules in force, or null for a project that takes no part now: its file is gone, or DAEX can't read it. */
const rulesOf = (answer: UpstreamAnswer<UpstreamRulesAnswer>, withRules: boolean): UpstreamRules | null =>
  answer.state === "waiting" ? null : answer.state === "gone" ? (withRules ? null : NO_RULES) : "rules" in answer.value ? answer.value.rules : null;

function offered(issue: UpstreamIssueFacts, { labels }: UpstreamRules): boolean {
  if (UPSTREAM_STRANGERS.has(issue.association)) return false;
  const asked = new Set(labels.map((label) => label.toLowerCase()));
  return !asked.size || issue.labels.some((label) => asked.has(label.name.toLowerCase()));
}

const projectOf = ({ repo, name, owner, description }: UpstreamRepoFacts): CloudUpstreamProject => ({ repo, name, owner, description });

/** Public, alive, and takes issues and pull requests from anyone. */
const refusalOf = (facts: UpstreamRepoFacts): string | null =>
  facts.private ? "That repository is not public."
    : facts.archived ? "That repository is archived."
      : !facts.issues ? "Issues are off in that repository."
        : !facts.pullsOpen ? "That repository does not take pull requests from everyone (Settings, General, Pull Requests)."
          : null;

type OfferedIssues = { projects: CloudUpstreamProject[]; issues: CloudUpstreamIssue[]; waiting: string[]; pullsByRepo: ReadonlyMap<string, Pulls>; writes: D1PreparedStatement[] };

/** Every project that takes part and its issues, as `userId` sees them. An empty id sees what everyone does. */
export async function offeredIssues(env: CloudEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<OfferedIssues> {
  const others = heldSql(userId, now);
  const [projectRows, heldRows] = await Promise.all([
    env.DB.prepare("select repo, github_id, with_rules from cloud_upstream_projects order by added_at, repo").all<ProjectRow>(),
    env.DB.prepare(others.sql).bind(...others.binds).all<TaskRow>(),
  ]);
  const joined = projectRows.results ?? [];
  const answers = await readGithub(env, joined.flatMap(({ repo }) => [repoRead(repo), rulesRead(repo), issuesRead(repo), openPullsRead(repo), latestPullsRead(repo)]), now, waitUntil);
  const read = joined.map((project, index) => {
    const [facts, rules, issues, open, latest] = answers.slice(index * 5, index * 5 + 5) as [
      UpstreamAnswer<UpstreamRepoFacts>, UpstreamAnswer<UpstreamRulesAnswer>, UpstreamAnswer<UpstreamPage<UpstreamIssueFacts>>, UpstreamAnswer<UpstreamPage<UpstreamPullFacts>>, UpstreamAnswer<UpstreamPage<UpstreamPullFacts>>,
    ];
    return { ...project, facts, rules, inForce: rulesOf(rules, Boolean(project.with_rules)), issues, open, latest };
  });
  const [issueLists, openLists, full] = await Promise.all([
    readAllPages(env, read.map(({ repo, issues }) => ({ first: issues, read: (at) => issuesRead(repo, at) })), now, waitUntil),
    readAllPages(env, read.map(({ repo, open }) => ({ first: open, read: (at) => openPullsRead(repo, at) })), now, waitUntil),
    fullProjects(env, userId, read.flatMap(({ repo, inForce }) => (inForce ? [{ repo, openPulls: inForce.openPulls }] : [])), now),
  ]);
  const pullsByRepo = new Map(read.flatMap(({ repo, latest }, index) => {
    const lists = [latest, openLists[index]!];
    return lists.some((list) => list.state === "ok") ? [[repo.toLowerCase(), pullsOf(...lists)] as const] : [];
  }));
  const { held, writes } = await heldIssues(env, heldRows.results ?? [], pullsByRepo, now, waitUntil);
  const projects: CloudUpstreamProject[] = [];
  const issues: CloudUpstreamIssue[] = [];
  const waiting: string[] = [];
  read.forEach(({ repo, github_id, with_rules, facts, rules, inForce, latest }, index) => {
    const open = issueLists[index]!;
    const openPulls = openLists[index]!;
    // Without its pull requests an issue somebody already solved would be offered again: the project waits for all of them.
    if (facts.state === "waiting" || rules.state === "waiting" || open.state === "waiting" || openPulls.state === "waiting" || latest.state === "waiting") {
      waiting.push(repo);
      return;
    }
    if (facts.state !== "ok" || open.state !== "ok" || openPulls.state !== "ok" || facts.value.id !== github_id || refusalOf(facts.value)) return;
    if (rules.state === "ok" && !with_rules) writes.push(keepsRules(env, repo));
    if (!inForce) return;
    const pulls = pullsByRepo.get(repo.toLowerCase())!;
    const limit: CloudUpstreamTaken | null = full.has(repo) ? { by: "limit" } : null;
    issues.push(...open.value.items.filter((issue) => offered(issue, inForce)).map((issue) => issueOf(facts.value.repo, issue, takenOf(repo, issue, pulls, held) ?? limit)));
    projects.push(projectOf(facts.value));
    // The project has a new name: what is kept under the old one follows it before anybody asks by the new one.
    if (facts.value.repo.toLowerCase() !== repo.toLowerCase()) {
      writes.push(
        // The owner can remove the project, or approve another one by the old name, while GitHub answers.
        env.DB.prepare("update or ignore cloud_upstream_projects set repo = ? where repo = ? and github_id = ?").bind(facts.value.repo, repo, github_id),
        env.DB.prepare("delete from cloud_upstream_projects where repo = ? and github_id = ?").bind(repo, github_id),
        env.DB.prepare("update cloud_upstream_tasks set repo = ? where repo = ? and exists (select 1 from cloud_upstream_projects where repo = ? and github_id = ?)").bind(facts.value.repo, repo, facts.value.repo, github_id),
      );
    }
  });
  return { projects, issues, waiting, pullsByRepo, writes };
}

/** The projects that have as many people at work as their rules allow. `launchId` as in `atWorkSql`. */
async function fullProjects(env: Pick<CloudEnv, "DB">, userId: string, projects: ReadonlyArray<{ repo: string; openPulls: number | null }>, now: number, launchId?: string): Promise<Set<string>> {
  const limited = projects.filter((project): project is { repo: string; openPulls: number } => project.openPulls != null);
  if (!limited.length) return new Set();
  const counts = await env.DB.batch<{ count: number }>(limited.map(({ repo }) => {
    const work = atWorkSql(repo, userId, now, launchId);
    return env.DB.prepare(work.sql).bind(...work.binds);
  }));
  return new Set(limited.filter(({ openPulls }, index) => (counts[index]!.results?.[0]?.count ?? 0) >= openPulls).map(({ repo }) => repo));
}

async function upstreamHome(env: CloudEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<CloudUpstreamHome> {
  const going = goingSql(now);
  const [{ projects, issues, waiting, pullsByRepo, writes }, taskRows] = await Promise.all([
    offeredIssues(env, userId, now, waitUntil),
    env.DB.prepare(`select t.*, ${going.sql} as going, ${LAUNCH_SQL} as launch from cloud_upstream_tasks t where t.user_id = ? order by t.created_at desc limit ?`)
      .bind(...going.binds, now, now, userId, MAX_TASKS).all<OwnTaskRow>(),
  ]);
  const tasks = await settleTasks(env, taskRows.results ?? [], pullsByRepo, now, waitUntil);
  const saves = [...tasks.writes, ...writes];
  if (saves.length) await env.DB.batch(saves);
  return { projects, issues, tasks: tasks.rows.map(taskOf), waiting };
}

/** What a task's lane says about it: its branch, and a pull request when it has none or its last one was closed. */
function withLane(row: TaskRow, lane: { projectKey: string | null; branch: string | null; prNumber: number | null }): TaskRow {
  const reported = lane.projectKey?.toLowerCase() === `github.com/${row.repo.toLowerCase()}` ? lane.prNumber : null;
  return nextPull({ ...row, branch: lane.branch ?? row.branch }, reported);
}

const nextPull = (row: TaskRow, number: number | null): TaskRow =>
  number != null && number !== row.pr_number && (row.pr_number == null || (row.pr_state === "closed" && number > row.pr_number))
    ? { ...row, pr_number: number, pr_state: null, pr_closed_at: null }
    : row;

/** Two answers about one pull request, kept at different times: the one that knows its later change. */
const newerPull = (alone: UpstreamPullFacts | undefined, listed: UpstreamPullFacts | undefined): UpstreamPullFacts | undefined =>
  !alone || !listed ? alone ?? listed : alone.updatedAt >= listed.updatedAt ? alone : listed;

const changed = (a: TaskRow, b: TaskRow): boolean => a.branch !== b.branch || a.pr_number !== b.pr_number || a.pr_state !== b.pr_state || a.pr_closed_at !== b.pr_closed_at;

/**
 * A computer published its lanes (`PUT /account/lanes`): the tasks among them
 * keep their branch and pull request, so a merged one counts also when the
 * lane is deleted before the person looks at the page again.
 */
export async function upstreamLaneStatements(env: Pick<CloudEnv, "DB">, userId: string, lanes: readonly AccountLaneIndexEntry[]): Promise<D1PreparedStatement[]> {
  if (!lanes.length) return [];
  const rows = await env.DB.prepare("select * from cloud_upstream_tasks where user_id = ? and (pr_state is null or pr_state != 'merged') order by created_at desc limit ?")
    .bind(userId, MAX_TASKS).all<TaskRow>();
  if (!rows.results?.length) return [];
  const byId = new Map(lanes.map((lane) => [lane.laneId, lane]));
  return rows.results.flatMap((row) => {
    const lane = byId.get(row.launch_id);
    const next = lane ? withLane(row, lane) : row;
    return changed(row, next) ? [saveTask(env, next)] : [];
  });
}

/**
 * This account's tasks as they are now: the pull request of each lane, and how
 * that one stands on GitHub. A lane's computer may not name a pull request
 * from a fork (a person who cannot push to the project has only that way), so
 * it is found by the lane's branch. A task with no work and no pull request
 * goes, but one that could not start stays: its person can try it again.
 */
async function settleTasks(env: CloudEnv, rows: readonly OwnTaskRow[], pullsByRepo: ReadonlyMap<string, Pulls>, now: number, waitUntil?: CloudWaitUntil): Promise<{ rows: OwnTaskRow[]; writes: D1PreparedStatement[] }> {
  const unfinished = rows.filter((row) => row.pr_state !== "merged");
  if (!unfinished.length) return { rows: [...rows], writes: [] };
  const indexed = await env.DB.prepare("select lane_id, project_key, branch, pr_number from account_lane_index where user_id = ? and lane_id in (select value from json_each(?))")
    .bind(rows[0]!.user_id, JSON.stringify(unfinished.map((row) => row.launch_id))).all<{ lane_id: string; project_key: string | null; branch: string | null; pr_number: number | null }>();
  const lanes = new Map((indexed.results ?? []).map((lane) => [lane.lane_id, { projectKey: lane.project_key, branch: lane.branch, prNumber: lane.pr_number }]));
  const pulls = (row: TaskRow): Pulls | undefined => pullsByRepo.get(row.repo.toLowerCase());
  const named = rows.map((row) => {
    if (row.pr_state === "merged") return row;
    const lane = lanes.get(row.launch_id);
    const reported: OwnTaskRow = lane ? { ...row, ...withLane(row, lane) } : row;
    if (!reported.branch || reported.pr_number !== row.pr_number) return reported;
    const mine = [...pulls(row)?.values() ?? []].filter((pull) => pull.branch === reported.branch && pull.createdAt > row.created_at);
    return { ...reported, ...nextPull(reported, mine.length ? Math.max(...mine.map((pull) => pull.number)) : null) };
  });
  // Each open one is asked about by itself: the lists of a project are minutes old, and its person waits for the merge.
  // A closed one only changes when somebody opens it again: the lists have it, and an old one is left alone.
  const singles = await readSinglePulls(env, named.filter((row) => row.pr_number != null && row.pr_state !== "merged"
    && (row.pr_state !== "closed" || (!pulls(row)?.has(row.pr_number) && (row.pr_closed_at ?? 0) > now - CLOSED_WATCH_MS))), now, waitUntil, SINGLE_PULLS_WAIT_MS);
  const writes: D1PreparedStatement[] = [];
  const settled = named.flatMap((row, index) => {
    const answer = singles.get(row);
    const pull = row.pr_number == null || row.pr_state === "merged" ? undefined : newerPull(answer?.state === "ok" ? answer.value : undefined, pulls(row)?.get(row.pr_number));
    const next = pull ? { ...row, ...withPull(row, pull) } : row;
    if (changed(rows[index]!, next)) writes.push(savePull(env, rows[index]!, next, now, waitUntil));
    return next.pr_number != null || row.going || row.launch === "failed" ? [next] : [];
  });
  return { rows: settled, writes };
}

type FoundIssue = { repo: string; facts: UpstreamRepoFacts; rules: UpstreamRules; issue: UpstreamIssueFacts; body: string; shortened: boolean; taken: CloudUpstreamTaken | null; writes: D1PreparedStatement[] };

/** An issue that Upstream offers, as it stands, or why there is none. `waitMs` as in `readGithub`. */
async function readIssue(env: CloudEnv, userId: string, named: NamedIssue, now: number, waitUntil?: CloudWaitUntil, waitMs = 0): Promise<FoundIssue | Response> {
  const others = heldSql(userId, now, named);
  const [[facts, rules, found, firstPulls, latest], heldRows] = await Promise.all([
    readGithub(env, [repoRead(named.repo), rulesRead(named.repo), issueRead(named.repo, named.number), openPullsRead(named.repo), latestPullsRead(named.repo)], now, waitUntil, waitMs),
    env.DB.prepare(others.sql).bind(...others.binds).all<TaskRow>(),
  ]);
  const [open] = await readAllPages(env, [{ first: firstPulls, read: (at) => openPullsRead(named.repo, at) }], now, waitUntil);
  if (facts.state === "waiting" || rules.state === "waiting" || found.state === "waiting" || open!.state === "waiting" || latest.state === "waiting") return fail("github_unavailable", "GitHub did not answer. Try again in a minute.", 503);
  if (facts.state === "gone" || facts.value.id !== named.githubId || refusalOf(facts.value)) return fail("not_found", "That project is not on GitHub any more.", 404);
  if (rules.state === "ok" && !named.withRules) await keepsRules(env, named.repo).run();
  const inForce = rulesOf(rules, named.withRules);
  if (!inForce) return fail("not_found", "That project takes no part in Upstream now.", 404);
  if (found.state === "gone" || found.value.pull || !offered(found.value.issue, inForce)) return fail("not_found", "That issue is not part of Upstream.", 404);
  if (!found.value.open) return fail("issue_closed", "That issue is closed now. Pick another one.", 409);
  const pulls = pullsOf(latest, open!);
  const [{ held, writes }, full] = await Promise.all([
    heldIssues(env, heldRows.results ?? [], new Map([[named.repo.toLowerCase(), pulls]]), now, waitUntil, waitMs),
    fullProjects(env, userId, [{ repo: named.repo, openPulls: inForce.openPulls }], now),
  ]);
  const { issue, body, shortened } = found.value;
  return { repo: named.repo, facts: facts.value, rules: inForce, issue, body, shortened, taken: takenOf(named.repo, issue, pulls, held) ?? (full.size ? { by: "limit" } : null), writes };
}

async function issueDetail(request: Request, env: CloudEnv, { repo, facts, issue, body, shortened, taken }: FoundIssue, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const comments = issue.comments ? (await readGithub(env, [commentsRead(repo, issue.number)], now, waitUntil))[0] : null;
  const shown = comments?.state === "ok" ? comments.value : [];
  return jsonWithEtag(request, {
    issue: issueOf(facts.repo, issue, taken),
    project: projectOf(facts),
    body,
    comments: shown.map(({ shortened: _shortened, ...comment }) => comment),
    shortened: shortened || shown.length < issue.comments || shown.some((comment) => comment.shortened),
  } satisfies CloudUpstreamIssueDetail);
}

const takenMessage = (taken: CloudUpstreamTaken): string =>
  taken.by === "pull" ? `Pull request #${taken.number} already solves this issue. Pick another one.`
    : taken.by === "person" ? `${taken.login} has this issue. Pick another one.`
      : taken.by === "limit" ? "This project has as many people at work as it can review. Try again later, or pick another project."
      : "Somebody else has this issue now. Pick another one.";

/** Why a write found no room: the project is full, or somebody else has the issue. */
const limitOrPerson = async (env: Pick<CloudEnv, "DB">, userId: string, repo: string, openPulls: number | null, now: number, launchId: string): Promise<CloudUpstreamTaken> =>
  ({ by: (await fullProjects(env, userId, [{ repo, openPulls }], now, launchId)).size ? "limit" : "upstream" });

async function startTask(env: CloudEnv, userId: string, body: Record<string, unknown> | null, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const start = (body ?? {}) as Partial<CloudUpstreamStart>;
  const named = await namedIssue(env, start.repo, start.number);
  if (named instanceof Response) return named;
  const launchId = typeof start.launchId === "string" ? start.launchId.toLowerCase() : "";
  if (!UUID_PATTERN.test(launchId)) return badRequest("Name the launch.");
  const known = await env.DB.prepare("select * from cloud_upstream_tasks where user_id = ? and launch_id = ?").bind(userId, launchId).first<TaskRow>();
  if (known) return issueKey(known.repo, known.issue_number) === issueKey(named.repo, named.number) ? json(taskOf(known)) : badRequest("That launch works on another issue.");
  const found = await readIssue(env, userId, named, now, waitUntil, Infinity);
  if (found instanceof Response) return found;
  const going = goingSql(now);
  const others = heldSql(userId, now, named);
  const work = atWorkSql(named.repo, userId, now, launchId);
  const { openPulls } = found.rules;
  const mine = {
    sql: `select t.pr_number is not null or ${going.sql} as going from cloud_upstream_tasks t where t.user_id = ? and t.repo = ? and t.issue_number = ?
      and ((t.pr_number is not null and coalesce(t.pr_state, 'open') != 'closed') or (t.pr_number is null and (t.created_at > ? or ${going.sql})))`,
    binds: [...going.binds, userId, named.repo, named.number, now - STARTING_MS, ...going.binds],
  };
  const refused = async (taken: () => Promise<CloudUpstreamTaken>): Promise<Response> => {
    const own = await env.DB.prepare(`${mine.sql} order by 1 desc limit 1`).bind(...mine.binds).first<{ going: number }>();
    if (!own) return fail("issue_taken", takenMessage(await taken()), 409);
    return fail("already_started", own.going ? "You already work on this issue." : "You started this issue a moment ago. Try again in a few seconds.", 409);
  };
  // Their own work can be what fills the project: then that is what the answer says.
  const { taken } = found;
  if (taken) return taken.by === "limit" ? refused(async () => taken) : fail("issue_taken", takenMessage(taken), 409);
  const row: TaskRow = { user_id: userId, launch_id: launchId, repo: named.repo, issue_number: named.number, issue_title: found.issue.title, created_at: now, branch: null, pr_number: null, pr_state: null, pr_closed_at: null };
  const results = await env.DB.batch([
    ...found.writes,
    // Issues this account took for launches that never came: this one, and the old ones.
    env.DB.prepare(`
      delete from cloud_upstream_tasks as t where t.user_id = ? and t.pr_number is null and t.branch is null
        and ((t.repo = ? and t.issue_number = ? and t.created_at <= ?) or t.created_at < ?) and not ${going.sql}
    `).bind(userId, named.repo, named.number, now - STARTING_MS, now - HELD_MS, ...going.binds),
    // Two people at the same moment, or one person twice: the second start finds the first one's row.
    env.DB.prepare(`
      insert into cloud_upstream_tasks (user_id, launch_id, repo, issue_number, issue_title, created_at)
      select ?, ?, ?, ?, ?, ? where not exists (${others.sql}) and not exists (${mine.sql})${openPulls == null ? "" : ` and (${work.sql}) < ?`}
      on conflict (user_id, launch_id) do nothing
    `).bind(row.user_id, row.launch_id, row.repo, row.issue_number, row.issue_title, row.created_at, ...others.binds, ...mine.binds, ...(openPulls == null ? [] : [...work.binds, openPulls])),
  ]);
  if (!results.at(-1)?.meta?.changes) return refused(() => limitOrPerson(env, userId, named.repo, openPulls, now, launchId));
  logCloud("cloud.upstream.started", { userId, repo: named.repo, issue: named.number });
  captureUpstreamTask(env, waitUntil, userId, "started", launchId, now);
  return json(taskOf(row));
}

/**
 * A Retry of a launch that failed: its issue can be somebody else's by now,
 * its project can be full, or take no part any more. If not, the issue is this
 * person's again from now on. Null for a launch that may go on, and for one of
 * no task.
 */
export async function refuseUpstreamRetry(env: CloudEnv, userId: string, launchId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response | null> {
  const going = goingSql(now);
  const task = await env.DB.prepare(`select * from cloud_upstream_tasks t where t.user_id = ? and t.launch_id = ? and t.pr_number is null and not ${going.sql}`)
    .bind(userId, launchId, ...going.binds).first<TaskRow>();
  if (!task) return null;
  const project = await env.DB.prepare("select repo, github_id, with_rules from cloud_upstream_projects where repo = ?").bind(task.repo).first<ProjectRow>();
  const [rules] = await readGithub(env, [rulesRead(task.repo)], now, waitUntil);
  if (project && rules.state === "waiting") return fail("github_unavailable", "GitHub did not answer. Try again in a minute.", 503);
  if (project && rules.state === "ok" && !project.with_rules) await keepsRules(env, project.repo).run();
  const inForce = project && rulesOf(rules, Boolean(project.with_rules));
  if (!inForce) return fail("issue_taken", "That project takes no part in Upstream now.", 409);
  const { openPulls } = inForce;
  const others = heldSql(userId, now, { repo: task.repo, number: task.issue_number });
  const work = atWorkSql(task.repo, userId, now, launchId);
  const held = await env.DB.prepare(`update cloud_upstream_tasks set created_at = ? where user_id = ? and launch_id = ? and not exists (${others.sql})${openPulls == null ? "" : ` and (${work.sql}) < ?`}`)
    .bind(now, userId, launchId, ...others.binds, ...(openPulls == null ? [] : [...work.binds, openPulls])).run();
  return held.meta?.changes ? null : fail("issue_taken", takenMessage(await limitOrPerson(env, userId, task.repo, openPulls, now, launchId)), 409);
}

/**
 * `POST /cloud/owner/upstream` (owner token, checked in `safety.ts`):
 * `{ email? | userId?, enabled? }` adds or removes a tester, `{ repo, enabled? }`
 * approves or removes a project, `{}` lists both. A project is read from
 * GitHub first, and one that cannot take work from anyone is refused.
 */
export async function handleOwnerUpstream(env: CloudEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  if (typeof body.repo === "string") return ownerProject(env, body.repo.trim(), body.enabled !== false, now);
  if (typeof body.email === "string" || typeof body.userId === "string") {
    return handleOwnerTesterList(env, UPSTREAM_TESTERS, body, now, {
      alongside: [ownerLogStatement(env, now, body.enabled === false ? "upstream_tester_off" : "upstream_tester_on", typeof body.userId === "string" ? body.userId : null, { email: typeof body.email === "string" ? body.email.trim().toLowerCase() : null })],
    });
  }
  const [settings, users, pending, projects, asking] = await Promise.all([
    readCloudSettings(env),
    env.DB.prepare("select user_id, email, added_at from cloud_upstream_testers order by added_at").all<{ user_id: string; email: string | null; added_at: number }>(),
    env.DB.prepare("select email, added_at from cloud_upstream_testers_pending order by added_at").all<{ email: string; added_at: number }>(),
    env.DB.prepare(`
      select p.repo, p.added_at, count(t.launch_id) as started, coalesce(sum(t.pr_state = 'merged'), 0) as merged
      from cloud_upstream_projects p left join cloud_upstream_tasks t on t.repo = p.repo group by p.repo order by p.added_at
    `).all<{ repo: string; added_at: number; started: number; merged: number }>(),
    env.DB.prepare("select repo, asked_at, found_at from cloud_upstream_joins order by asked_at").all<{ repo: string; asked_at: number; found_at: number | null }>(),
  ]);
  return json({ ok: true, mode: settings.upstream, users: users.results ?? [], pending: pending.results ?? [], projects: projects.results ?? [], asking: asking.results ?? [] });
}

async function ownerProject(env: CloudEnv, repo: string, enabled: boolean, now: number): Promise<Response> {
  if (!isUpstreamRepo(repo)) return badRequest("Name the project as owner/name.");
  const answered = env.DB.prepare("delete from cloud_upstream_joins where repo = ?").bind(repo);
  if (!enabled) {
    const [removed, refused] = await env.DB.batch([env.DB.prepare("delete from cloud_upstream_projects where repo = ?").bind(repo), answered]);
    if (!removed!.meta?.changes && !refused!.meta?.changes) return fail("not_found", "That project is not part of Upstream, and does not ask to be.", 404);
    await ownerLogStatement(env, now, "upstream_project_off", null, { repo }).run();
    return json({ ok: true, removed: repo });
  }
  const found = await readJoining(env, repo, now);
  if (found instanceof Response) return found;
  const { facts, rules } = found;
  await env.DB.batch([
    env.DB.prepare("insert into cloud_upstream_projects (repo, github_id, added_at, with_rules) values (?, ?, ?, ?) on conflict (repo) do update set github_id = excluded.github_id, with_rules = excluded.with_rules").bind(facts.repo, facts.id, now, rules ? 1 : 0),
    answered,
    ownerLogStatement(env, now, "upstream_project_on", null, { repo: facts.repo }),
  ]);
  return json({ ok: true, added: facts.repo, rules });
}

/** The project and its rules as they are on GitHub now, or why it can't join. No rules file: `rules` is null. */
export async function readJoining(env: CloudEnv, repo: string, now: number): Promise<{ facts: UpstreamRepoFacts; rules: UpstreamRules | null } | Response> {
  const [facts, rules] = await readGithubFresh(env, [repoRead(repo), rulesRead(repo)], now);
  if (facts.state === "waiting" || rules.state === "waiting") return fail("unavailable", "GitHub did not answer. Try again in a minute.", 503);
  if (facts.state === "gone") return fail("refused", "GitHub has no public repository with that name.", 409);
  const refusal = refusalOf(facts.value) ?? (rules.state === "ok" && "problem" in rules.value ? rules.value.problem : null);
  if (refusal) return fail("refused", refusal, 409);
  return { facts: facts.value, rules: rules.state === "ok" && "rules" in rules.value ? rules.value.rules : null };
}

/**
 * A project asks to join, on the website or in the app. It needs its rules file
 * on its default branch: only its maintainers can put it there, so the file is
 * their yes. Until it is there DAEX looks for it (`lookForRules`), and nobody
 * hears of the project. The owner of DAEX then approves it by hand. `userId`:
 * null on the website.
 */
export async function joinProject(request: Request, env: CloudEnv, now: number, userId: string | null): Promise<Response> {
  if (!userId && !await checkDeviceRateLimit(request, env, now, "upstream_join", JOINS_PER_MINUTE)) return tooManyRequests();
  const typed = (await readJson(request))?.repo;
  const repo = typeof typed === "string" ? upstreamRepoOf(typed.slice(0, 300)) : null;
  if (!repo) return badRequest("Name the project as owner/name, or paste its GitHub link.");
  const joined = await env.DB.prepare("select repo from cloud_upstream_projects where repo = ?").bind(repo).first<{ repo: string }>();
  if (joined) return json({ state: "joined", repo: joined.repo } satisfies CloudUpstreamJoinAnswer);
  if (!await (userId ? takeRequest(env, userId, "upstream_joins_own", now) : takeRequest(env, "*", "upstream_joins", now))) return tooManyRequests();
  const found = await readJoining(env, repo, now);
  if (found instanceof Response) return found;
  const { facts, rules } = found;
  // It joined under another name.
  if (await env.DB.prepare("select 1 as found from cloud_upstream_projects where github_id = ?").bind(facts.id).first()) return json({ state: "joined", repo: facts.repo } satisfies CloudUpstreamJoinAnswer);
  if (!rules) {
    await env.DB.prepare("insert into cloud_upstream_joins (repo, github_id, asked_at, looked_at) values (?, ?, ?, ?) on conflict (repo) do update set asked_at = excluded.asked_at where found_at is null")
      .bind(facts.repo, facts.id, now, now).run();
    return json({ state: "no_rules", repo: facts.repo, branch: facts.branch ?? "main" } satisfies CloudUpstreamJoinAnswer);
  }
  const added = await env.DB.prepare("insert into cloud_upstream_joins (repo, github_id, asked_at, found_at) values (?, ?, ?, ?) on conflict (repo) do update set github_id = excluded.github_id, found_at = excluded.found_at where found_at is null")
    .bind(facts.repo, facts.id, now, now).run();
  if (added.meta?.changes) logCloud("cloud.upstream.project_asked", { repo: facts.repo });
  return json({ state: "sent", repo: facts.repo } satisfies CloudUpstreamJoinAnswer);
}

/** Looks for the rules file of each project that asked before it was there, so nobody has to come back and ask again. Runs each hour. */
export async function lookForRules(env: CloudEnv, now: number): Promise<void> {
  await env.DB.prepare("delete from cloud_upstream_joins where found_at is null and asked_at < ?").bind(now - FILE_WATCH_MS).run();
  // A new one is looked at every time, an older one less often.
  const { results } = await env.DB.prepare("select repo from cloud_upstream_joins where found_at is null and coalesce(looked_at, 0) <= ? - (? - asked_at) / 10 order by looked_at limit ?")
    .bind(now, now, FILE_LOOKS).all<{ repo: string }>();
  const settled = await Promise.allSettled((results ?? []).map(async ({ repo }) => {
    const found = await readJoining(env, repo, now);
    const there = !(found instanceof Response) && found.rules !== null;
    await env.DB.prepare("update cloud_upstream_joins set looked_at = ?, found_at = ? where repo = ? and found_at is null").bind(now, there ? now : null, repo).run();
    if (there) logCloud("cloud.upstream.project_asked", { repo });
  }));
  for (const outcome of settled) {
    if (outcome.status === "rejected") {
      reportCloudFailure("cloud.upstream.look_for_rules_failed", { message: outcome.reason instanceof Error ? outcome.reason.message : "unknown" });
    }
  }
}
