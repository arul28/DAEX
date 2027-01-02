/**
 * Borrowed DAEX Cloud runners for a chat (`kind: "runner"` launches).
 *
 * A runner is a normal cloud computer (Linux of any size, or Mac) owned by one
 * chat rather than a cloud lane. It counts toward the account's plan computer
 * limit per tier, supports warm per-repo snapshots, and for a chat on the
 * person's own machine plugs into Pricing v3 ads: sending a message in that
 * chat proves the runner for the ad window, reply ads show in that chat, and
 * switching away lets the bottom-left sidebar card keep it discounted until it
 * goes idle.
 *
 * `cloud_chat_runners` (migration 0144) stores the ownership link because
 * `cloud_computers` is at D1's 99-column cap. Only the server writes
 * `CLOUD_RUNNER_METADATA` (`routes.ts` strips it from client metadata).
 */

import { BRAND } from "../../../desktop/src/shared/brand";
import type { CloudWaitUntil } from "./analytics";
import { savedChatTitle } from "./chats";
import { CLOUD_CHATS_ENDED_QUERY, CLOUD_RUNNER_METADATA, type CloudComputerOs, type CloudRunnerChatMoveResponse } from "./contract";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, badRequest, fail, json, readJson } from "./http";
import { isMacRow } from "./macProvider";
import { isRestingStatus, type CloudSize } from "./plans";
import type { CloudProvider } from "./provider";
import { runnerNotFencedSql } from "./runnerMoveFence";
import { resolveVerifiedRunnerTarget } from "./runnerMembership";
import {
  PENDING_TIMEOUT_MS,
  logCloud,
  replacedAt,
  reportCloudFailure,
  withBotLinks,
  type CloudDb,
  type CloudEnv,
  type ComputerRow,
} from "./store";

export type CloudRunnerFacts = {
  /** The requesting chat (the original actor for a lane-owned runner; the owner for a legacy chat runner). */
  chatId: string;
  projectOrigin: string | null;
  /** The lane that owns this runner, or null/absent for a legacy chat-owned runner. */
  laneId?: string | null;
  /** Workspace generation on the borrowed computer; bumped when a move or replacement takes over. */
  generation?: number;
};

/** Who owns a borrowed runner: a lane, or the chat itself for legacy rows (`laneId` null/absent). */
export type RunnerOwner = { chatId: string; laneId?: string | null };

/** 409 `runner_has_computer`: a second live runner computer for the same owner and OS. */
export const RUNNER_HAS_COMPUTER_MESSAGE = `This chat already has a ${BRAND.CLOUD_NAME} runner for that OS.`;

/**
 * A runner whose own launch failed or was cancelled before it ever joined: the sweep deletes it (`leftByCancel` in
 * `launches.ts`), so the chat's next start never gets it and isn't refused for it. One a cancel kept has no
 * `request_id`. `c`: the `cloud_computers` name or alias.
 */
const leftByEndedLaunchSql = (c: string): string => `(${c}.machine_key is null and exists (select 1 from cloud_launches fl
  where fl.launch_id = ${c}.request_id and fl.user_id = ${c}.user_id and fl.kind = 'runner' and fl.state in ('failed', 'cancelled') and fl.join_used_at is null))`;

/**
 * `exists (a live runner computer owned by the given owner scope for this OS)`:
 * not deleted, not failed/deleting, not a launch's Mac waiting only for its
 * delete nor what a failed or cancelled launch left, and made or an active
 * reservation. `ownerSql` is `rr.lane_id = ?` for a lane, or
 * `rr.lane_id is null and rr.chat_id = ?` for a legacy chat runner. Binds:
 * userId, owner key(s) in `ownerSql`, except (or ""), os, os, cutoff.
 */
const liveRunnerSql = (ownerSql: string): string => `exists (select 1 from cloud_chat_runners rr join cloud_computers cr on cr.instance_id = rr.instance_id
  where rr.user_id = ? and ${ownerSql} and cr.instance_id <> ? and cr.user_id = rr.user_id
  and cr.deleted_at is null and cr.mac_delete_after_save_at is null
  and coalesce(cr.status, '') not in ('failed', 'error', 'deleting', 'deleted') and not ${leftByEndedLaunchSql("cr")}
  and ((? = 'mac' and cr.type = 'mac') or (? = 'linux' and cr.type <> 'mac'))
  and (cr.instance_id not like 'pending:%' or cr.created_at > ?))`;

/** A live chat-owned runner (migration 0144 rows, `lane_id is null`). */
export const LIVE_RUNNER_COMPUTER_SQL = liveRunnerSql("rr.lane_id is null and rr.chat_id = ?");
export const liveRunnerComputerBinds = (
  userId: string,
  chatId: string,
  os: CloudComputerOs,
  except: string | null,
  now: number,
): unknown[] => [userId, chatId, except ?? "", os, os, now - PENDING_TIMEOUT_MS];

/** A live lane-owned runner (migration 0167 rows). */
export const LIVE_LANE_RUNNER_COMPUTER_SQL = liveRunnerSql("rr.lane_id is not null and rr.lane_id = ?");
export const liveLaneRunnerComputerBinds = (
  userId: string,
  laneId: string,
  os: CloudComputerOs,
  except: string | null,
  now: number,
): unknown[] => [userId, laneId, except ?? "", os, os, now - PENDING_TIMEOUT_MS];

/**
 * The chat actor a runner launch names, as its row says now: the chat can have
 * moved to a new id since the launch was claimed (`handleRunnerChatMove`). For
 * a lane runner the column stays the original actor; lane ownership is never
 * read from it. Binds: launchId, userId, the chat fallback.
 */
export const LAUNCH_RUNNER_CHAT_ACTOR_SQL = "coalesce((select runner_chat_id from cloud_launches where launch_id = ? and user_id = ? and kind = 'runner'), ?)";
/** The chat owner of a legacy launch (`runner_lane_id is null`), after chat moves. Binds: launchId, userId, fallback. */
export const LAUNCH_RUNNER_CHAT_SQL = "coalesce((select runner_chat_id from cloud_launches where launch_id = ? and user_id = ? and kind = 'runner' and runner_lane_id is null), ?)";
/** The lane owner of a lane launch. Binds: launchId, userId, fallback. */
export const LAUNCH_RUNNER_LANE_SQL = "coalesce((select runner_lane_id from cloud_launches where launch_id = ? and user_id = ? and kind = 'runner' and runner_lane_id is not null), ?)";
/** `LIVE_RUNNER_COMPUTER_SQL` for that chat launch: what a chat runner reservation is refused by. */
export const LIVE_RUNNER_OF_LAUNCH_SQL = liveRunnerSql(`rr.lane_id is null and rr.chat_id = ${LAUNCH_RUNNER_CHAT_SQL}`);
export const liveRunnerOfLaunchBinds = (
  launchId: string,
  userId: string,
  chatId: string,
  os: CloudComputerOs,
  except: string | null,
  now: number,
): unknown[] => [userId, launchId, userId, chatId, except ?? "", os, os, now - PENDING_TIMEOUT_MS];
/** `LIVE_LANE_RUNNER_COMPUTER_SQL` for that lane launch. */
export const LIVE_LANE_RUNNER_OF_LAUNCH_SQL = liveRunnerSql(`rr.lane_id is not null and rr.lane_id = ${LAUNCH_RUNNER_LANE_SQL}`);
export const liveLaneRunnerOfLaunchBinds = (
  launchId: string,
  userId: string,
  laneId: string,
  os: CloudComputerOs,
  except: string | null,
  now: number,
): unknown[] => [userId, launchId, userId, laneId, except ?? "", os, os, now - PENDING_TIMEOUT_MS];

/** A runner's size inside a sentence: its tier, or its shape's name. */
export const runnerSizeName = (size: CloudSize): string => size.tier ?? size.label;

/**
 * The title of the chat that borrowed a computer, for an email. Null for a chat on the person's own machine: only
 * cloud chats are saved here, so the server never had it. A read that fails never holds the email back.
 */
export async function borrowingChatTitle(env: CloudEnv, userId: string, chatId: string): Promise<string | null> {
  return await savedChatTitle(env, userId, chatId, Date.now()).catch((error: unknown) => {
    reportCloudFailure("cloud.runner_chat_title_read_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
    return null;
  });
}

const BORROWER_TITLE_MAX = 80;
/** Who borrowed a computer, inside a sentence: "\"Fix the login\"", else "a chat in acme/web", else "a chat". */
export function borrowerPhrase(title: string | null | undefined, projectOrigin?: string | null): string {
  if (title) return `"${title.length > BORROWER_TITLE_MAX ? `${title.slice(0, BORROWER_TITLE_MAX - 1).trimEnd()}…` : title}"`;
  const project = projectOrigin?.split("/").slice(1).join("/");
  return project ? `a chat in ${project}` : "a chat";
}

/** Server metadata entries written onto a borrowed runner computer. A lane runner never carries a chat-owner tag. */
export function runnerMetadataOf(runner: CloudRunnerFacts | null | undefined): Record<string, string> {
  if (!runner?.chatId || runner.laneId) {
    return runner?.projectOrigin ? { [CLOUD_RUNNER_METADATA.projectOrigin]: runner.projectOrigin } : {};
  }
  return {
    [CLOUD_RUNNER_METADATA.chatId]: runner.chatId,
    ...(runner.projectOrigin ? { [CLOUD_RUNNER_METADATA.projectOrigin]: runner.projectOrigin } : {}),
  };
}

/** The runner ownership a hydrated computer row carries, or null for any other computer. */
export function runnerFactsOfComputer(
  computer: Pick<ComputerRow, "runner_chat_id" | "runner_lane_id" | "runner_project_origin" | "runner_generation">,
): CloudRunnerFacts | null {
  if (!computer.runner_chat_id && !computer.runner_lane_id) return null;
  return {
    chatId: computer.runner_chat_id ?? "",
    laneId: computer.runner_lane_id ?? null,
    projectOrigin: computer.runner_project_origin ?? null,
    generation: computer.runner_generation ?? 1,
  };
}

/** A runner computer's link ownership (`cloud_chat_runners`), internal use (moves, release hooks). */
export async function runnerLinkOf(
  env: CloudDb,
  userId: string,
  instanceId: string,
): Promise<{ chatId: string; laneId: string | null; generation: number; projectOrigin: string | null } | null> {
  const row = await env.DB.prepare(
    "select chat_id, lane_id, generation, project_origin from cloud_chat_runners where user_id = ? and instance_id = ?",
  ).bind(userId, instanceId).first<{ chat_id: string; lane_id: string | null; generation: number | null; project_origin: string | null }>();
  if (!row) return null;
  return {
    chatId: row.chat_id,
    laneId: row.lane_id,
    generation: typeof row.generation === "number" ? row.generation : 1,
    projectOrigin: row.project_origin,
  };
}

/**
 * Finds an existing live (non-deleted, non-failed, non-pending) runner computer
 * owned by `owner` for the requested OS, preferring running/starting over
 * sleeping. A lane owner matches its lane link only; a chat owner matches
 * legacy `lane_id is null` chat links only.
 */
export async function liveRunnerComputerForOwner(
  env: CloudDb,
  userId: string,
  owner: RunnerOwner,
  match: { os: CloudComputerOs },
): Promise<ComputerRow | null> {
  const laneId = owner.laneId ?? null;
  const ownerSql = (alias: string) => (laneId ? `${alias}.lane_id = ?` : `${alias}.lane_id is null and ${alias}.chat_id = ?`);
  const ownerKey = laneId ?? owner.chatId;
  const rows = await withBotLinks(
    env,
    (await env.DB.prepare(`
      select c.* from cloud_computers c
      join cloud_chat_runners rr on rr.instance_id = c.instance_id and rr.user_id = c.user_id
      where rr.user_id = ? and ${ownerSql("rr")}
        and c.user_id = ? and c.deleted_at is null and c.mac_delete_after_save_at is null
        and coalesce(c.status, '') not in ('failed', 'error', 'deleting', 'deleted')
        and c.instance_id not like 'pending:%' and not ${leftByEndedLaunchSql("c")}
        and ${runnerNotFencedSql("c")}
        and coalesce(rr.generation, 1) = (
          select max(coalesce(r2.generation, 1)) from cloud_chat_runners r2
          join cloud_computers c2 on c2.instance_id = r2.instance_id and c2.user_id = r2.user_id
          where r2.user_id = ? and ${ownerSql("r2")}
            and c2.user_id = ? and c2.deleted_at is null and c2.mac_delete_after_save_at is null
            and coalesce(c2.status, '') not in ('failed', 'error', 'deleting', 'deleted')
            and c2.instance_id not like 'pending:%' and not ${leftByEndedLaunchSql("c2")}
            and ((? = 'mac' and c2.type = 'mac') or (? = 'linux' and c2.type <> 'mac'))
        )
      order by
        case
          when c.status = 'running' then 0
          when c.status in ('starting', 'waking', 'provisioning', 'restarting', 'updating') then 1
          else 2
        end,
        c.created_at desc
    `).bind(userId, ownerKey, userId, userId, ownerKey, userId, match.os, match.os).all<ComputerRow>()).results ?? [],
  );
  for (const row of rows) {
    const rowOs: CloudComputerOs = isMacRow(row) ? "mac" : "linux";
    if (rowOs !== match.os) continue;
    return row;
  }
  return null;
}

/** Legacy chat-owned lookup (lane links excluded). */
export async function liveRunnerComputerForChat(
  env: CloudDb,
  userId: string,
  chatId: string,
  match: { os: CloudComputerOs },
): Promise<ComputerRow | null> {
  return await liveRunnerComputerForOwner(env, userId, { chatId }, match);
}

/**
 * `POST /cloud/runner-chat`: a chat that moved to another machine, or became a
 * scout, has a new id, and what it borrowed follows it. Rows only: the link
 * (`cloud_chat_runners`) is what says whose a computer is, and nothing reads
 * the chat id in the provider's metadata back. One waiting for its delete
 * stays with the old chat, so that delete still goes through.
 */
export async function handleRunnerChatMove(request: Request, env: CloudDb, userId: string, now: number): Promise<Response> {
  if (request.method !== "POST") return fail("not_found", `${BRAND.CLOUD_NAME} has no such route.`, 404);
  const body = await readJson(request);
  const { fromChatId, toChatId } = body ?? {};
  if (typeof fromChatId !== "string" || typeof toChatId !== "string" || !ROW_ID.test(fromChatId) || !ROW_ID.test(toChatId) || fromChatId === toChatId) {
    return badRequest(UNREADABLE_REQUEST_MESSAGE);
  }
  // Per system, the launch before the link: once the link moved, the new chat holds a computer of that system.
  // Lane-owned runners are never a chat's property: their links and launches stay with the lane.
  const results = await env.DB.batch((["linux", "mac"] as const).flatMap((os) => {
    const held = liveRunnerComputerBinds(userId, toChatId, os, null, now);
    const isMac = os === "mac" ? 1 : 0;
    return [
      env.DB.prepare(`
        update cloud_launches set runner_chat_id = ?
        where user_id = ? and runner_chat_id = ? and runner_lane_id is null and kind = 'runner' and state not in ('done', 'cancelled', 'failed')
          and (size_id is null) = ? and not ${LIVE_RUNNER_COMPUTER_SQL}
      `).bind(toChatId, userId, fromChatId, isMac, ...held),
      env.DB.prepare(`
        update cloud_chat_runners set chat_id = ?
        where user_id = ? and chat_id = ? and lane_id is null
          and instance_id in (
            select instance_id from cloud_computers
            where user_id = ? and deleted_at is null and mac_delete_after_save_at is null and (type = 'mac') = ?
          )
          and not ${LIVE_RUNNER_COMPUTER_SQL}
      `).bind(toChatId, userId, fromChatId, userId, isMac, ...held),
    ];
  }));
  const changes = results.map((result) => result.meta?.changes ?? 0);
  // A computer still being started has a launch and a link: one computer.
  const moved = Math.max(changes[0]!, changes[1]!) + Math.max(changes[2]!, changes[3]!);
  logCloud("cloud.runner_chat_moved", { userId, fromChatId, toChatId, moved });
  return json({ ok: true, moved } satisfies CloudRunnerChatMoveResponse);
}

const TERMINAL_RUNNER_STATUSES: ReadonlySet<string> = new Set([
  "failed", "error", "deleting", "deleted",
]);

/** True when a runner computer's status is active (awake/starting, neither resting nor terminal). */
function isActiveRunnerStatus(status: string | null | undefined): boolean {
  const s = status ?? "";
  return !isRestingStatus(s) && !TERMINAL_RUNNER_STATUSES.has(s);
}

/**
 * What can own a borrowed computer, as the server saved it: chats, and agent
 * CLI sessions (a shell never borrows one). `worked_at` is its last work on the
 * computer that saved it: the server changes `updated_at` too, as for a settle.
 */
export const SAVED_RUNNER_OWNERS_SQL = `(
  select user_id, chat_id, instance_id, machine_key, lane_id, coalesce(last_activity_at, 0) as worked_at from cloud_chat_copies
  union all
  select user_id, session_id as chat_id, instance_id, machine_key, lane_id, coalesce(last_activity_at, 0) as worked_at from cloud_session_copies where kind = 'cli'
)`;

/**
 * The chats of the account's launches that are not a borrowed computer's own: the chat a launch started, and the one
 * it continued. They say where a chat lives before its computer saved it.
 */
export const LAUNCHED_CHATS_SQL = `(
  select l.user_id, l.instance_id, l.lane_id, l.state, c.value as chat_id, l.created_at as worked_at
  from cloud_launches l, json_each(json_array(l.session_id, l.continue_chat_id)) c
  where coalesce(l.kind, '') <> 'runner' and c.value is not null
)`;

/** Of those, the ones their launch's computer has not saved: a saved copy says more. */
const LAUNCHED_NOT_SAVED_SQL = `(
  select l.* from ${LAUNCHED_CHATS_SQL} l
  where not exists (select 1 from ${SAVED_RUNNER_OWNERS_SQL} k where k.user_id = l.user_id and k.chat_id = l.chat_id and k.instance_id = l.instance_id)
)`;

/**
 * The live cloud computers other than `exceptInstanceId` that each of
 * `chatIds` lives on, with no entry for a chat on none: a copy it saved, or a
 * launch still standing for a chat not saved yet. Either can name a computer that
 * a size change replaced, for a chat is saved again only after new work, so each
 * is followed to the computer that took its place (`cloud_computer_moves`),
 * except one with later work on an old computer that stayed: it lives there only. A
 * lane that came back after its computer was freed is no such move: it brings
 * only its chats, and an old copy there ends with that computer. A borrowed
 * computer never saves its chat.
 */
export async function chatsOnLiveComputers(
  env: CloudDb,
  userId: string,
  chatIds: readonly string[],
  exceptInstanceId = "",
): Promise<Map<string, string[]>> {
  const rows = (await env.DB.prepare(`
    with recursive lived(chat_id, instance_id, machine_key, worked_at) as (
      select k.chat_id, k.instance_id, k.machine_key, k.worked_at from ${SAVED_RUNNER_OWNERS_SQL} k
      where k.user_id = ?2 and k.chat_id in (select value from json_each(?3))
      union
      select l.chat_id, l.instance_id, null, l.worked_at from ${LAUNCHED_NOT_SAVED_SQL} l
      where l.user_id = ?2 and l.state not in ('cancelled', 'failed', 'retrying')
        and l.chat_id in (select value from json_each(?3))
      union
      select lived.chat_id, m.target_instance_id, null, lived.worked_at from lived
      join cloud_computer_moves m on m.source_instance_id = lived.instance_id and m.user_id = ?2
      where lived.worked_at <= m.created_at
    )
    select distinct lived.chat_id, o.instance_id from lived
    join cloud_computers o
      on o.user_id = ?2
     and o.deleted_at is null
     and o.mac_delete_after_save_at is null
     and o.instance_id <> ?1
     and (
       o.instance_id = lived.instance_id
       or (o.machine_key is not null and lower(o.machine_key) = lower(lived.machine_key))
     )
  `).bind(exceptInstanceId, userId, JSON.stringify(chatIds)).all<{ chat_id: string; instance_id: string }>()).results ?? [];
  const computers = new Map<string, string[]>();
  for (const row of rows) computers.set(row.chat_id, [...(computers.get(row.chat_id) ?? []), row.instance_id]);
  return computers;
}

/**
 * Whether `chatId` runs on a cloud computer of its own. One ad lowers the
 * price of one computer, the chat's own, so what such a chat borrows is at
 * full price. The server decides it here: no app's word names the computer.
 */
export async function chatHasOwnCloudComputer(env: CloudDb, userId: string, chatId: string): Promise<boolean> {
  return (await chatsOnLiveComputers(env, userId, [chatId])).size > 0;
}

/**
 * Whether the ads of `chatId` cover `instanceId` when that is a borrowed
 * computer; null when it isn't one. Only the chat that borrowed it, only while
 * it is awake or starting (so a local chat's text is never shared once it
 * sleeps), and only for a chat with no cloud computer of its own.
 */
export async function borrowedComputerAdPlace(
  env: CloudDb,
  userId: string,
  instanceId: string,
  chatId: string,
): Promise<"here" | "elsewhere" | null> {
  const row = await env.DB.prepare(`
    select r.chat_id, r.lane_id, c.status from cloud_chat_runners r
    join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
    where r.user_id = ? and r.instance_id = ? and c.deleted_at is null
    limit 1
  `).bind(userId, instanceId).first<{ chat_id: string; lane_id: string | null; status: string | null }>();
  if (!row) return null;
  if (row.lane_id) {
    // A lane-owned runner needs a verified requester membership to this lane, a current-generation active
    // computer, no Cloud parent for the sending chat, and the exact requested instance. Never trust UI lane ids.
    const target = await resolveVerifiedRunnerTarget(env, userId, chatId, Date.now(), {
      requestedInstanceId: instanceId,
      purpose: "card",
      requireRequested: true,
    });
    return target?.instanceId === instanceId ? "here" : "elsewhere";
  }
  if (row.chat_id !== chatId || !isActiveRunnerStatus(row.status)) return "elsewhere";
  return await chatHasOwnCloudComputer(env, userId, chatId) ? "elsewhere" : "here";
}

/** Who and why, in the delete log, for a borrowed computer whose chat was deleted. */
const OWNER_DELETED = { who: `${BRAND.NAME} (its chat was deleted)`, reason: "runner_owner_deleted" };

/** What a release runs with. No `provider`: the computers are marked, and the sweep deletes them. No `waitUntil`: their deletes are waited for. */
export type RunnerReleaseRuntime = { provider?: CloudProvider | null; now?: number; waitUntil?: CloudWaitUntil };

type RunnerReleaseOptions = RunnerReleaseRuntime & {
  /** The computer the chats are deleted on: it doesn't count as a place where they still live. */
  exclude?: { instanceId: string | null; machineKey: string | null };
  /** For the failure report only. */
  laneId?: string;
};

/**
 * Chats that lived on a computer being deleted (read BEFORE its saved chats are
 * deleted): saved copies on this computer or its machine key (unless another
 * live computer shares the key), its lane's saved copies when the person
 * deleted the lane (unless another live computer or kept lane holds it), and
 * launches on this computer for a chat not saved yet. After a size change a
 * chat's copy can still name the computer before this one, so those count too,
 * except one with later work there: this computer never had it. What went along
 * to a computer that took this one's place (`replacedAt`) doesn't count: with
 * that computer freed, it is its kept lane's.
 */
async function chatIdsForDeletedComputer(
  env: CloudEnv,
  computer: Pick<ComputerRow, "user_id" | "instance_id" | "machine_key" | "lane_id">,
  personDeletedLane: boolean,
): Promise<string[]> {
  const parts: string[] = [
    ...[SAVED_RUNNER_OWNERS_SQL, LAUNCHED_NOT_SAVED_SQL].map((lived) =>
      `select k.chat_id, k.worked_at from ${lived} k join was on was.instance_id = k.instance_id where k.user_id = ? and (was.replaced_at is null or k.worked_at <= was.replaced_at)`),
  ];
  const binds: unknown[] = [
    computer.instance_id, computer.user_id,
    computer.user_id,
    computer.user_id,
  ];
  if (computer.machine_key) {
    const liveOtherMachine = await env.DB.prepare(
      "select 1 from cloud_computers where user_id = ? and lower(machine_key) = lower(?) and instance_id <> ? and deleted_at is null and mac_delete_after_save_at is null limit 1",
    ).bind(computer.user_id, computer.machine_key, computer.instance_id).first();
    if (!liveOtherMachine) {
      parts.push(`select chat_id, worked_at from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ? and lower(machine_key) = lower(?)`);
      binds.push(computer.user_id, computer.machine_key);
    }
  }
  if (personDeletedLane && computer.lane_id) {
    const [liveLane, keptLane] = await Promise.all([
      env.DB.prepare(
        "select 1 from cloud_computers where user_id = ? and lane_id = ? and instance_id <> ? and deleted_at is null and mac_delete_after_save_at is null limit 1",
      ).bind(computer.user_id, computer.lane_id, computer.instance_id).first(),
      env.DB.prepare(
        "select 1 from cloud_lanes_without_computer where user_id = ? and lane_id = ? limit 1",
      ).bind(computer.user_id, computer.lane_id).first(),
    ]);
    if (!liveLane && !keptLane) {
      parts.push(`select chat_id, worked_at from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ? and lane_id = ?`);
      binds.push(computer.user_id, computer.lane_id);
    }
  }
  const rows = (await env.DB.prepare(`
    with recursive was(instance_id, replaced_at) as (
      select ?, null
      union
      select m.source_instance_id, min(m.created_at, coalesce(was.replaced_at, m.created_at)) from was
      join cloud_computer_moves m on m.target_instance_id = was.instance_id and m.user_id = ?
    )
    select chat_id from (${parts.join(" union ")}) group by chat_id having max(worked_at) > ?
  `).bind(...binds, await replacedAt(env, computer) ?? -1).all<{ chat_id: string }>()).results ?? [];
  return rows.map((row) => row.chat_id);
}

/**
 * Subset of `chatIds` that still live on another live cloud computer (copy or
 * non-ended launch) or on the person's own machine (a moved chat copy with no
 * cloud computer). Borrowed computers for these chats must stay untouched.
 */
async function chatsLivingElsewhere(
  env: CloudEnv,
  userId: string,
  chatIds: readonly string[],
  exclude: RunnerReleaseOptions["exclude"],
): Promise<Set<string>> {
  const [onComputers, onOwnMachines] = await Promise.all([
    chatsOnLiveComputers(env, userId, chatIds, exclude?.instanceId ?? ""),
    chatsOnOwnMachines(env, userId, chatIds, exclude?.machineKey ? [exclude.machineKey] : []),
  ]);
  return new Set([...onComputers.keys(), ...onOwnMachines]);
}

/** Of `chatIds`, those with a copy on one of the person's own machines (a kept lane moved there), other than `exceptMachineKeys`. */
export async function chatsOnOwnMachines(env: CloudDb, userId: string, chatIds: readonly string[], exceptMachineKeys: readonly string[]): Promise<string[]> {
  const rows = (await env.DB.prepare(`
    select k.chat_id from ${SAVED_RUNNER_OWNERS_SQL} k
    where k.user_id = ?1 and k.chat_id in (select value from json_each(?2))
      and k.instance_id is null
      and lower(k.machine_key) not in (select lower(value) from json_each(?3))
      and not exists (
        select 1 from cloud_computers cc
        where cc.user_id = k.user_id and cc.machine_key is not null and lower(cc.machine_key) = lower(k.machine_key)
      )
  `).bind(userId, JSON.stringify(chatIds), JSON.stringify(exceptMachineKeys)).all<{ chat_id: string }>()).results ?? [];
  return rows.map((row) => row.chat_id);
}

/** Whether a chat whose borrowed computer goes is deleted now: its delete waits for its own computer, or it lives nowhere any more, a lane without a computer included. */
export async function chatDeletedNow(env: CloudEnv, userId: string, chatId: string): Promise<boolean> {
  const row = await env.DB.prepare(`
    select exists (select 1 from cloud_session_edits where user_id = ?1 and session_id = ?2 and deleted_at is not null) as waits,
      exists (select 1 from ${SAVED_RUNNER_OWNERS_SQL} k join cloud_lanes_without_computer w on w.user_id = k.user_id and w.lane_id = k.lane_id where k.user_id = ?1 and k.chat_id = ?2) as kept
  `).bind(userId, chatId).first<{ waits: number; kept: number }>();
  return row?.waits === 1 || (row?.kept !== 1 && (await chatsLivingElsewhere(env, userId, [chatId], undefined)).size === 0);
}

/** Whether this computer is still the one legacy chat `chatId` borrowed: a chat that moved on took it along (`handleRunnerChatMove`). Lane rows never match. */
export async function isBorrowedBy(env: CloudDb, computer: Pick<ComputerRow, "instance_id" | "user_id">, chatId: string): Promise<boolean> {
  return await env.DB.prepare("select 1 from cloud_chat_runners where instance_id = ? and user_id = ? and chat_id = ? and lane_id is null")
    .bind(computer.instance_id, computer.user_id, chatId).first() != null;
}

/** Whether this computer is still the owner's (`laneId` set: lane-owned; null/absent: legacy chat-owned) at `generation` when given. */
export async function isBorrowedByOwner(
  env: CloudDb,
  computer: Pick<ComputerRow, "instance_id" | "user_id">,
  owner: RunnerOwner,
  generation?: number | null,
): Promise<boolean> {
  const laneId = owner.laneId ?? null;
  const row = laneId
    ? await env.DB.prepare("select 1 from cloud_chat_runners where instance_id = ? and user_id = ? and lane_id = ? and (? is null or generation = ?)")
      .bind(computer.instance_id, computer.user_id, laneId, generation ?? null, generation ?? null).first()
    : await env.DB.prepare("select 1 from cloud_chat_runners where instance_id = ? and user_id = ? and lane_id is null and chat_id = ? and (? is null or generation = ?)")
      .bind(computer.instance_id, computer.user_id, owner.chatId, generation ?? null, generation ?? null).first();
  return row != null;
}

/**
 * Ends what `chatIds`, which are going, borrowed: cancels their runner
 * launches, and asks for the delete of their computers
 * (`cloud_delete_asks`), skipping any chat that still lives on another live
 * cloud computer or on the person's own machine. The chat's delete is no word
 * on the work on the computer it borrowed, so the minute cron saves that first
 * and then deletes it (`runDeleteAsks`); one that can't be saved stays, and
 * the person can delete it itself. Never throws. False when the chats could not
 * be read or the ask not written: then keep the saved chats, which are how the
 * next try finds the borrowed computers.
 */
export async function releaseBorrowedComputersForChats(
  env: CloudEnv,
  userId: string,
  readChatIds: () => Promise<readonly string[]>,
  { exclude, laneId, provider, waitUntil, now = Date.now() }: RunnerReleaseOptions,
): Promise<boolean> {
  try {
    const unique = [...new Set(await readChatIds())];
    if (unique.length === 0) return true;
    const excludeInstance = exclude?.instanceId ?? "";
    const idsJson = JSON.stringify(unique);
    // Indexed check first: exit in one query when none of these chats has a live runner or in-flight runner launch.
    const activeRows = (await env.DB.prepare(`
      select r.chat_id from cloud_chat_runners r
      join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
      where r.user_id = ?1 and r.chat_id in (select value from json_each(?2)) and r.lane_id is null
        and c.deleted_at is null and c.mac_delete_after_save_at is null
        and c.instance_id <> ?3
      union
      select l.runner_chat_id as chat_id from cloud_launches l
      where l.user_id = ?1 and l.kind = 'runner' and l.runner_lane_id is null
        and l.runner_chat_id in (select value from json_each(?2))
        and l.state not in ('done', 'cancelled', 'failed')
    `).bind(userId, idsJson, excludeInstance).all<{ chat_id: string }>()).results ?? [];
    const activeChatIds = activeRows.map((row) => row.chat_id).filter(Boolean);
    if (activeChatIds.length === 0) return true;

    const elsewhere = await chatsLivingElsewhere(env, userId, activeChatIds, exclude);
    const releasable = activeChatIds.filter((id) => !elsewhere.has(id));
    if (releasable.length === 0) return true;
    const releasableJson = JSON.stringify(releasable);

    // Closed first, like a person's cancel: an in-flight create deletes what it made
    // (`handleRunnerStart`), and an adopted orphan goes on the next sweep (`leftByCancel`).
    const cancelled = (await env.DB.prepare(`
      update cloud_launches set state = 'cancelled', approval_url = null, sign_in_json = null, updated_at = ?1
      where user_id = ?2 and kind = 'runner' and runner_lane_id is null
        and runner_chat_id in (select value from json_each(?3))
        and state not in ('done', 'cancelled', 'failed')
      returning launch_id, instance_id
    `).bind(now, userId, releasableJson).all<{ launch_id: string; instance_id: string | null }>()).results ?? [];
    for (const launch of cancelled) {
      logCloud("cloud.launch_cancelled", { userId, launchId: launch.launch_id, instanceId: launch.instance_id, kept: false, reason: OWNER_DELETED.reason });
    }

    // The link is all it takes to find them, those of the launches above as well: a reservation and its link are one
    // batch (`reserveComputer`), and the adoption that gives both the real id is one too (`adoptionStatements`).
    // With the chat's own computer still there, the delete can be undone (`takeBackDelete`): then it must wait still.
    await env.DB.prepare(`
      insert into cloud_delete_asks (instance_id, user_id, chat_id, next_at)
      select r.instance_id, r.user_id, r.chat_id, ?1 from cloud_chat_runners r
        join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
      where r.user_id = ?2 and r.chat_id in (select value from json_each(?3)) and r.lane_id is null
        and c.deleted_at is null and c.mac_delete_after_save_at is null and c.instance_id not like 'pending:%' and c.instance_id <> ?4
        and (exists (select 1 from cloud_session_edits e where e.user_id = r.user_id and e.session_id = r.chat_id and e.deleted_at is not null)
          or not exists (select 1 from cloud_computers own where own.instance_id = ?4 and own.deleted_at is null and own.mac_delete_after_save_at is null))
      on conflict (instance_id) do update set chat_id = excluded.chat_id, next_at = case when cloud_delete_asks.asked_at is null then excluded.next_at else cloud_delete_asks.next_at end
    `).bind(now, userId, releasableJson, excludeInstance).run();
    return true;
  } catch (error) {
    reportCloudFailure("cloud.runner_release_failed", {
      userId,
      instanceId: exclude?.instanceId ?? null,
      ...(laneId ? { laneId } : {}),
      message: error instanceof Error ? error.message : "unknown",
    });
    return false;
  }
}

/** Releases borrowed computers of chats that lived on a deleted computer (call BEFORE deleting its saved chats). */
export function releaseBorrowedComputersForDeletedComputer(
  env: CloudEnv,
  computer: Pick<ComputerRow, "user_id" | "instance_id" | "machine_key" | "lane_id">,
  personDeletedLane: boolean,
  runtime: RunnerReleaseRuntime = {},
): Promise<boolean> {
  return releaseBorrowedComputersForChats(env, computer.user_id, () => chatIdsForDeletedComputer(env, computer, personDeletedLane), {
    ...runtime,
    exclude: { instanceId: computer.instance_id, machineKey: computer.machine_key },
  });
}

/** The answer to a delete that stops because what its chats borrowed could not be given back: nothing was deleted. */
export const borrowedNotReleased = (): Response =>
  fail("unavailable", "The computers these chats borrowed couldn't be deleted just now. Try again soon.", 503);

/**
 * Before saved copies are deleted for good (`CLOUD_CHATS_ENDED_QUERY`, not a move's leftovers): gives back what their
 * chats borrowed, for the copies are how a next try finds it. One chat or CLI, under whichever computer's key its copy
 * is now, or a lane's on one computer. A chat that still lives somewhere keeps its own: on a live cloud computer, or on
 * the person's own machine it moved to, whichever copy is named here. The answer that stops the delete; null to go on.
 */
export async function releaseComputersOfEndedCopies(
  url: URL,
  env: CloudEnv,
  userId: string,
  copies: { chatId: string } | { machineKey: string; laneId: string },
  runtime: RunnerReleaseRuntime = {},
): Promise<Response | null> {
  if (url.searchParams.get(CLOUD_CHATS_ENDED_QUERY) !== "1") return null;
  const read = "chatId" in copies
    ? env.DB.prepare(`select chat_id from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ? and chat_id = ?`).bind(userId, copies.chatId)
    : env.DB.prepare(`select chat_id from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ? and lower(machine_key) = lower(?) and lane_id = ?`)
      .bind(userId, copies.machineKey, copies.laneId);
  const readChatIds = async () => ((await read.all<{ chat_id: string }>()).results ?? []).map((row) => row.chat_id);
  const released = await releaseBorrowedComputersForChats(env, userId, readChatIds, { ...runtime, ...("laneId" in copies ? { laneId: copies.laneId } : {}) });
  return released ? null : borrowedNotReleased();
}

/**
 * Releases borrowed computers of chats belonging to a forgotten kept lane (call
 * BEFORE deleting its saved chats): the saved ones, and one a launch started
 * that was never saved.
 */
export function releaseBorrowedComputersForLane(
  env: CloudEnv,
  userId: string,
  laneId: string,
  runtime: RunnerReleaseRuntime = {},
): Promise<boolean> {
  const readChatIds = async () => ((await env.DB.prepare(`
    select chat_id from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ?1 and lane_id = ?2
    union select chat_id from ${LAUNCHED_CHATS_SQL} where user_id = ?1 and lane_id = ?2
  `).bind(userId, laneId).all<{ chat_id: string }>()).results ?? []).map((row) => row.chat_id);
  return releaseBorrowedComputersForChats(env, userId, readChatIds, { ...runtime, laneId });
}
