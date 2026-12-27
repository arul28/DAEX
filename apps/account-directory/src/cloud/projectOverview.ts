import {
  CLOUD_LANE_MAX_PRS,
  CLOUD_OVERVIEW_MAX_LANES,
  type CloudComputerState,
  type CloudComputerTruth,
  type CloudGitSummary,
  type CloudLaneOverview,
  type CloudLanePr,
  type CloudProjectOverview,
} from "./contract";
import { listSavedChats } from "./chats";
import { laneWorkOfRow, lastActiveAtOf } from "./diskUsage";
import { countsOf, listGitSummaries } from "./gitSummaries";
import { launchOriginOf, fail, jsonWithEtag } from "./http";
import { deleteClaimCutoff } from "./jobs";
import { projectKeysOf } from "./repositoryAddresses";
import { laneSizeOf } from "./lanesWithoutComputer";
import { macReaches } from "./macSwitch";
import { userKeys } from "./seal";
import { listSessionRows } from "./sessionCopies";
import type { CloudEnv, ComputerRow } from "./store";

/**
 * `GET /cloud/projects/overview?origin=`: one project's whole ADE Cloud view
 * with no computer awake, for the web, the phone and a desktop with no
 * computer. One fixed set of indexed reads (computers, lanes without a
 * computer, the first page of chats, sessions and Git summaries, then the
 * pull requests the account knows of those lanes); no provider call and no
 * call per row, so it never wakes anything and costs the same for one lane
 * or two hundred. A computer's state comes from the
 * server's own row, the truth every client reads.
 */

const OVERVIEW_CHATS = 50;
const OVERVIEW_SESSIONS = 100;

/** A computer's state from its own row. A delete on its way outranks the status; a claim past `deleteClaimCutoff` died with its request, so the computer is what its status says. */
export function computerStateOf(computer: Pick<ComputerRow, "status" | "idle_deleting_at">, now: number): CloudComputerState {
  if ((computer.idle_deleting_at ?? 0) >= deleteClaimCutoff(now)) return "deleting";
  switch (computer.status) {
    case "running":
    case "restarting":
      return "awake";
    case "waking":
    case "starting":
    case "provisioning":
      return "waking";
    case "updating":
      return "updating";
    case "sleeping":
      return "asleep";
    default:
      return "stopped";
  }
}

export function computerTruthOf(computer: ComputerRow, now: number): CloudComputerTruth {
  return {
    instanceId: computer.instance_id,
    machineKey: computer.machine_key,
    laneId: computer.lane_id ?? null,
    state: computerStateOf(computer, now),
    stateAt: computer.status_changed_at,
    idleSaving: computer.idle_claimed_at != null,
    lastActiveAt: lastActiveAtOf(computer),
  };
}

/** The project identity every saved row uses (a normalized remote or a legacy local key). */
function projectKeyOf(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return launchOriginOf(raw) ?? (raw.trim().toLowerCase() || null);
}

type LaneKeptRow = {
  lane_id: string;
  lane_name: string;
  project_origin: string | null;
  branch_ref: string | null;
  reason: string;
  type: string;
  cpu: number;
  memory_gb: number;
  archived_at: number | null;
  former_instance_id: string;
  former_machine_key: string | null;
  created_at: number;
};

/** `github.com/owner/name` as its two parts; null for any other address. */
function githubRepoOf(address: string): { owner: string; name: string } | null {
  const [, owner, name] = /^github\.com\/([^/]+)\/([^/]+)$/i.exec(address) ?? [];
  return owner && name ? { owner, name } : null;
}

/** A pull request the account knows without the computer's own words for it. */
const barePr = (repo: { owner: string; name: string }, number: number, known: Partial<CloudLanePr>): CloudLanePr => ({
  number, title: null, state: null, repoOwner: repo.owner, repoName: repo.name, headBranch: null, baseBranch: null, headRepoFullName: null, updatedAt: null, ...known,
});

const samePr = (a: CloudLanePr, b: CloudLanePr): boolean =>
  a.number === b.number && a.repoOwner.toLowerCase() === b.repoOwner.toLowerCase() && a.repoName.toLowerCase() === b.repoName.toLowerCase();

/** The row of the lane's own machine, else the first (both callers list newest first). */
const ofLane = <T>(lane: CloudLaneOverview, rows: readonly T[], idsOf: (row: T) => { laneId: string; machineKey: string }): T | undefined => {
  const mine = rows.filter((row) => idsOf(row).laneId === lane.laneId);
  return mine.find((row) => idsOf(row).machineKey.toLowerCase() === lane.machineKey?.toLowerCase()) ?? mine[0];
};

type TaskPrRow = { launch_id: string; repo: string; branch: string | null; pr_number: number; pr_state: CloudLanePr["state"]; pr_closed_at: number | null };
type IndexPrRow = { lane_id: string; machine_key: string; project_key: string | null; pr_number: number };

/**
 * Each lane's pull requests, best source first:
 * 1. The Git summary its computer saved: title, branches and chat links.
 * 2. The lane's Upstream task. The server finds a pull request from a fork
 *    itself, and hears of a merge while the computer sleeps.
 * 3. The number in the account's lane index, only for a lane whose summary
 *    has no list: its computer sleeps since before it could save one.
 * Two indexed reads, in one round trip.
 */
async function withPrs(env: Pick<CloudEnv, "DB">, userId: string, origin: string, lanes: readonly CloudLaneOverview[], git: readonly CloudGitSummary[], ofProject: (raw: string) => boolean): Promise<CloudLaneOverview[]> {
  if (!lanes.length) return [];
  const savedOf = new Map(lanes.map((lane) => [lane.laneId, ofLane(lane, git, (row) => row)?.prs]));
  const [taskResult, indexResult] = await env.DB.batch([
    env.DB.prepare("select launch_id, repo, branch, pr_number, pr_state, pr_closed_at from cloud_upstream_tasks where user_id = ? and launch_id in (select value from json_each(?)) and pr_number is not null")
      .bind(userId, JSON.stringify(lanes.map((lane) => lane.laneId))),
    env.DB.prepare("select lane_id, machine_key, project_key, pr_number from account_lane_index where user_id = ? and lane_id in (select value from json_each(?)) and pr_number is not null order by updated_at desc")
      .bind(userId, JSON.stringify(lanes.filter((lane) => !savedOf.get(lane.laneId)).map((lane) => lane.laneId))),
  ]);
  const tasks = new Map(((taskResult?.results ?? []) as TaskPrRow[]).map((row) => [row.launch_id, row]));
  const indexed = ((indexResult?.results ?? []) as IndexPrRow[]).filter((row) => row.project_key == null || ofProject(row.project_key));

  return lanes.map((lane) => {
    const prs = [...savedOf.get(lane.laneId) ?? []];
    const task = tasks.get(lane.laneId);
    const taskRepo = task ? githubRepoOf(`github.com/${task.repo}`) : null;
    if (task && taskRepo) {
      const pull = barePr(taskRepo, task.pr_number, { state: task.pr_state ?? "open", headBranch: task.branch, updatedAt: task.pr_closed_at });
      const known = prs.findIndex((pr) => samePr(pr, pull));
      // First, so the cap only ever costs the oldest of a full saved list, never the task's own.
      if (known < 0) prs.unshift(pull);
      // A merge is final, so it is the newer word whenever the computer saved another state.
      else if (pull.state === "merged") prs[known] = { ...prs[known]!, state: "merged" };
    }
    const entry = ofLane(lane, indexed, (row) => ({ laneId: row.lane_id, machineKey: row.machine_key }));
    const entryRepo = entry ? githubRepoOf(entry.project_key ?? origin) : null;
    if (entry && entryRepo) {
      // The computer reported `prState` for this same pull request.
      const pull = barePr(entryRepo, entry.pr_number, { state: lane.prState });
      if (!prs.some((pr) => samePr(pr, pull))) prs.push(pull);
    }
    return { ...lane, prs: prs.slice(0, CLOUD_LANE_MAX_PRS) };
  });
}

export async function handleProjectOverview(url: URL, env: CloudEnv, userId: string, now: number, request?: Request): Promise<Response> {
  const origin = projectKeyOf(url.searchParams.get("origin"));
  if (!origin) return fail("bad_request", "Name the project's repository as `origin`.", 400);
  const keys = await userKeys(env, userId, now);
  if (!keys) return fail("unavailable", "DAEX Cloud can't read this project right now. Try again soon.", 503);
  // A lane or computer kept under another address of the repository (before a rename, or from a machine that reads the other name) is this project's.
  const addressList = await projectKeysOf(env.DB, userId, origin);
  const addresses = new Set(addressList);
  const ofProject = (raw: string | null | undefined): boolean => { const key = projectKeyOf(raw); return key != null && addresses.has(key); };

  // Both lists are the account's own, indexed by user (`idx_cloud_computers_user`) and bounded.
  // Share `computers`, `kept`, and `macShown` promises with `listSavedChats` so `savedChatComputers`
  // and `lastLaneSizes` never duplicate those D1 reads.
  const OVERVIEW_KEPT_LANES_LIMIT = 500;
  const computersPromise = env.DB.prepare("select * from cloud_computers where user_id = ? and deleted_at is null and mac_delete_after_save_at is null order by created_at desc limit 500").bind(userId).all<ComputerRow>();
  const keptPromise = env.DB.prepare("select * from cloud_lanes_without_computer where user_id = ? order by created_at desc limit ?").bind(userId, OVERVIEW_KEPT_LANES_LIMIT).all<LaneKeptRow>();
  const macShownPromise = macReaches(env, userId);
  const [computers, kept, chats, sessions, git, macShown, archives] = await Promise.all([
    computersPromise,
    keptPromise,
    listSavedChats(env, keys, userId, {
      project: origin,
      projectKeys: addressList,
      limit: OVERVIEW_CHATS,
      preloaded: {
        liveComputers: computersPromise.then((res) => res.results ?? []),
        keptLanes: keptPromise.then((res) => {
          const rows = res.results ?? [];
          return { rows, complete: rows.length < OVERVIEW_KEPT_LANES_LIMIT };
        }),
        macShown: macShownPromise,
      },
    }),
    listSessionRows(env, keys, userId, { project: origin, projectKeys: addressList, limit: OVERVIEW_SESSIONS }),
    listGitSummaries(env, keys, userId, origin, addressList),
    macShownPromise,
    env.DB.prepare("select instance_id, archived_at from cloud_lane_archives where user_id = ? and asked <> 2").bind(userId).all<{ instance_id: string; archived_at: number }>(),
  ]);
  // What a computer said before its last rest. One that is awake again says it itself, and may have been unarchived since.
  const archivedAtOf = new Map((archives.results ?? []).map((row) => [row.instance_id, row.archived_at]));

  // Exclude orphaned shell/CLI copies and Git summaries left behind by computers that were
  // already deleted without keeping the lane or any saved chats.
  const liveMachineKeys = new Set<string>();
  for (const computer of computers.results ?? []) {
    if (computer.machine_key) liveMachineKeys.add(computer.machine_key.toLowerCase());
  }
  const keptLaneIds = new Set<string>();
  const keptMachineKeys = new Set<string>();
  for (const lane of kept.results ?? []) {
    keptLaneIds.add(lane.lane_id);
    if (lane.former_machine_key) keptMachineKeys.add(lane.former_machine_key.toLowerCase());
  }
  const chatMachineKeys = new Set<string>();
  for (const chat of chats.chats) {
    if (chat.machineKey) chatMachineKeys.add(chat.machineKey.toLowerCase());
  }
  // When the first chat page was truncated, check whether any candidate orphaned machine still has older saved chats.
  const candidateOrphanKeys = new Set<string>();
  const isCandidateOrphan = (row: { machineKey: string; laneId: string | null; instanceId: string | null }): boolean => {
    if (!row.instanceId) return false;
    const key = row.machineKey.toLowerCase();
    return !liveMachineKeys.has(key)
      && !keptMachineKeys.has(key)
      && !(row.laneId != null && keptLaneIds.has(row.laneId))
      && !chatMachineKeys.has(key);
  };
  if (chats.nextCursor != null) {
    for (const row of [...sessions.sessions, ...git]) {
      if (isCandidateOrphan(row)) candidateOrphanKeys.add(row.machineKey.toLowerCase());
    }
    if (candidateOrphanKeys.size > 0) {
      const present = await env.DB.prepare(
        "select distinct lower(machine_key) as mk from cloud_chat_copies where user_id = ? and lower(machine_key) in (select value from json_each(?)) and project_key in (select value from json_each(?))",
      ).bind(userId, JSON.stringify([...candidateOrphanKeys]), JSON.stringify([...addresses])).all<{ mk: string }>();
      for (const row of present.results ?? []) chatMachineKeys.add(row.mk);
    }
  }
  const visibleSessions = sessions.sessions.filter((row) => !isCandidateOrphan(row));
  const visibleGit = git.filter((row) => !isCandidateOrphan(row));

  // A lane's color is what the newest of its saved chats and copies in this answer carries: no extra read.
  const colorAt = new Map<string, { color: string; at: number }>();
  for (const row of [...chats.chats, ...visibleSessions]) {
    if (!row.laneId || !row.laneColor) continue;
    const held = colorAt.get(row.laneId);
    if (!held || row.updatedAt > held.at) colorAt.set(row.laneId, { color: row.laneColor, at: row.updatedAt });
  }
  const laneColors = new Map([...colorAt].map(([laneId, { color }]) => [laneId, color]));
  const lanes: CloudLaneOverview[] = [];
  const seen = new Set<string>();
  for (const computer of computers.results ?? []) {
    if (!computer.lane_id || !ofProject(computer.lane_project_origin) || seen.has(computer.lane_id)) continue;
    seen.add(computer.lane_id);
    const truth = computerTruthOf(computer, now);
    const archivedAt = truth.state === "asleep" || truth.state === "stopped" ? archivedAtOf.get(computer.instance_id) : undefined;
    lanes.push({
      laneId: computer.lane_id,
      laneName: computer.lane_name ?? null,
      laneColor: laneColors.get(computer.lane_id) ?? null,
      branch: computer.lane_branch ?? null,
      machineKey: computer.machine_key,
      computer: truth,
      withoutComputer: null,
      prState: laneWorkOfRow(computer)?.prState ?? null,
      ...(archivedAt != null ? { archivedAt } : {}),
    });
  }
  for (const lane of kept.results ?? []) {
    if (!ofProject(lane.project_origin) || seen.has(lane.lane_id)) continue;
    seen.add(lane.lane_id);
    lanes.push({
      laneId: lane.lane_id,
      laneName: lane.lane_name,
      laneColor: laneColors.get(lane.lane_id) ?? null,
      branch: lane.branch_ref,
      machineKey: lane.former_machine_key,
      computer: null,
      withoutComputer: {
        reason: lane.reason === "inactive" || lane.reason === "idle_cleanup" || lane.reason === "plan_limit" ? lane.reason : "freed",
        since: lane.created_at,
        formerInstanceId: lane.former_instance_id,
        ...laneSizeOf(lane, macShown),
      },
      prState: null,
      ...(lane.archived_at != null ? { archivedAt: lane.archived_at } : {}),
    });
  }

  const deletingSoon = (computers.results ?? [])
    .filter((computer) => computer.idle_warned_at != null && computer.idle_deletes_at != null && ofProject(computer.lane_project_origin))
    .map((computer) => ({ instanceId: computer.instance_id, laneId: computer.lane_id ?? null, deletesAt: computer.idle_deletes_at! }))
    .sort((a, b) => a.deletesAt - b.deletesAt);

  const stableOverview = {
    origin,
    lanes: await withPrs(env, userId, origin, lanes.slice(0, CLOUD_OVERVIEW_MAX_LANES), git, ofProject),
    truncated: lanes.length > CLOUD_OVERVIEW_MAX_LANES,
    chats: chats.chats,
    nextChatCursor: chats.nextCursor,
    sessions: visibleSessions,
    nextSessionCursor: sessions.nextCursor,
    git: visibleGit.map(countsOf),
    deletingSoon,
  };
  return await jsonWithEtag(request, {
    ...stableOverview,
    checkedAt: now,
  } satisfies CloudProjectOverview, 200, stableOverview);
}
