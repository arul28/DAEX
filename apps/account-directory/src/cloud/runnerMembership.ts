/**
 * Verified Pricing v3 membership for shared (lane-owned) runners.
 *
 * The account lane index knows which lanes live on which machine, but not
 * which local chat, agent or tracked CLI session belongs to a lane. The
 * authenticated owning brain registers that membership for one requester
 * (`chatId`) through `POST /cloud/runner-membership`; rows are account- and
 * machine-scoped and expire (`RUNNER_MEMBERSHIP_TTL_MS`). A proof request
 * never supplies a trusted lane id: the server resolves the requester's lane
 * from this table, checks the machine still owns the lane and is still a
 * registered local (not Cloud) machine, checks the session has no Cloud
 * parent (saved copies and in-flight/unsaved launches), and picks one current
 * generation, active lane runner. Prefer the runner most recently used by
 * that requester (from its proof rows), then a stable instance-id tie-break.
 *
 * A Cloud chat covers its own computer. The runner's owning `chat_id` stays
 * the original actor internally and is never used as the lane's owner here.
 */

import { requestMachineKey, refuseSignedOutMachine } from "../machineGrants";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, badRequest, fail, json, readJson, shortString } from "./http";
import { isRestingStatus } from "./plans";
import { logCloud, type CloudDb, type ComputerRow } from "./store";

/** How long one brain-registered membership lasts; refresh it by posting again. */
export const RUNNER_MEMBERSHIP_TTL_MS = 12 * 60 * 60_000;

export type CloudRunnerMembershipKind = "chat" | "cli";

/** `POST /cloud/runner-membership` body. `chatId` is the actual sending chat or tracked CLI session. */
export type CloudRunnerMembershipRequest = {
  chatId: string;
  laneId: string;
  /** `cli` for a tracked CLI session; `chat` (default) for a chat/agent session. Never a shell. */
  kind?: CloudRunnerMembershipKind;
};

export type CloudRunnerMembershipAnswer = {
  ok: true;
  chatId: string;
  laneId: string;
  kind: CloudRunnerMembershipKind;
  expiresAt: number;
};

export type VerifiedRunnerTarget = {
  chatId: string;
  laneId: string;
  instanceId: string;
  generation: number;
  os: "linux" | "mac";
  kind: CloudRunnerMembershipKind;
  membershipExpiresAt: number;
};

type MembershipRow = {
  chat_id: string;
  lane_id: string;
  machine_key: string;
  kind: string;
  expires_at: number;
};

type LinkRow = {
  instance_id: string;
  chat_id: string;
  lane_id: string | null;
  generation: number;
  type: string;
  status: string | null;
  deleted_at: number | null;
  mac_delete_after_save_at: number | null;
};

const notFound = () => fail("not_found", "That DAEX Cloud route doesn't exist.", 404);

const TERMINAL_RUNNER_STATUSES: ReadonlySet<string> = new Set(["failed", "error", "deleting", "deleted"]);

/** Whether a runner computer can serve a message or sponsored-card proof right now. */
function isActiveRunnerStatus(status: string | null | undefined): boolean {
  const value = status ?? "";
  return !isRestingStatus(value) && !TERMINAL_RUNNER_STATUSES.has(value);
}

/** A Start proof may name a resting computer (that is what Start wakes), never a gone/failed one. */
function isStartableRunnerStatus(status: string | null | undefined): boolean {
  const value = status ?? "";
  return value !== "failed" && !TERMINAL_RUNNER_STATUSES.has(value);
}

const kindOf = (value: unknown): CloudRunnerMembershipKind | null => (
  value == null ? "chat" : value === "chat" || value === "cli" ? value : null
);

const runnerOsOf = (type: string): "linux" | "mac" => (type === "mac" ? "mac" : "linux");

/** The current verified membership of one requester, with live local-machine and lane-index evidence. */
async function verifiedMembership(env: CloudDb, userId: string, chatId: string, now: number): Promise<MembershipRow | null> {
  const row = await env.DB.prepare(`
    select m.chat_id, m.lane_id, m.machine_key, m.kind, m.expires_at
    from cloud_runner_memberships m
    join machines mac on mac.user_id = m.user_id and mac.machine_key = m.machine_key
    join account_lane_index i on i.user_id = m.user_id and i.machine_key = m.machine_key and i.lane_id = m.lane_id
    where m.user_id = ? and m.chat_id = ? and m.expires_at > ?
      and not exists (
        select 1 from revoked_machines r
        where r.user_id = m.user_id and r.machine_key = m.machine_key and r.sign_out = 1
      )
      and not exists (
        select 1 from cloud_computers c
        where c.user_id = m.user_id and c.machine_key is not null
          and lower(c.machine_key) = lower(m.machine_key)
          and c.deleted_at is null and c.mac_delete_after_save_at is null
      )
    limit 1
  `).bind(userId, chatId, now).first<MembershipRow>();
  return row ?? null;
}

/**
 * Whether `chatId` has a Cloud parent computer: a saved copy (chat or tracked
 * CLI) on a live Cloud computer, or a live/in-flight non-runner launch not
 * saved yet (including its launch id before a chat id exists). A Cloud chat
 * covers its own computer and never a borrowed lane runner.
 */
export async function sessionHasCloudParent(env: CloudDb, userId: string, chatId: string): Promise<boolean> {
  const row = await env.DB.prepare(`
    with recursive lived(chat_id, instance_id, machine_key, worked_at) as (
      select chat_id, instance_id, machine_key, coalesce(last_activity_at, updated_at)
      from cloud_chat_copies where user_id = ?1 and chat_id = ?2
      union all
      select session_id, instance_id, machine_key, coalesce(last_activity_at, updated_at)
      from cloud_session_copies where user_id = ?1 and session_id = ?2 and kind = 'cli'
      union all
      select session_id, instance_id, null, updated_at
      from cloud_cli_activity where user_id = ?1 and session_id = ?2
      union all
      select ?2, l.instance_id, null, l.created_at
      from cloud_launches l
      where l.user_id = ?1 and coalesce(l.kind, '') <> 'runner'
        and l.state not in ('cancelled', 'failed', 'retrying')
        and (l.session_id = ?2 or l.continue_chat_id = ?2 or l.launch_id = ?2)
      union
      select lived.chat_id, m.target_instance_id, null, lived.worked_at
      from lived join cloud_computer_moves m on m.source_instance_id = lived.instance_id and m.user_id = ?1
      where lived.worked_at <= m.created_at
    )
    select
      exists (
        select 1 from lived
        join cloud_computers o on o.user_id = ?1 and o.deleted_at is null and o.mac_delete_after_save_at is null
          and (
            (lived.instance_id is not null and o.instance_id = lived.instance_id)
            or (lived.machine_key is not null and o.machine_key is not null and lower(o.machine_key) = lower(lived.machine_key))
          )
      ) as live_parent,
      exists (
        select 1 from cloud_launches l
        where l.user_id = ?1 and coalesce(l.kind, '') <> 'runner'
          and l.state not in ('cancelled', 'failed', 'retrying', 'done')
          and (l.session_id = ?2 or l.continue_chat_id = ?2 or l.launch_id = ?2)
      ) as launching
  `).bind(userId, chatId).first<{ live_parent: number; launching: number }>();
  return row?.live_parent === 1 || row?.launching === 1;
}

/** The newest live generation per owner OS for one lane's runner links (old generations never receive new proofs). */
async function currentLaneRunners(
  env: CloudDb,
  userId: string,
  laneId: string,
  purpose: "message" | "card" | "start",
): Promise<LinkRow[]> {
  const rows = (await env.DB.prepare(`
    select r.instance_id, r.chat_id, r.lane_id, coalesce(r.generation, 1) as generation,
      c.type, c.status, c.deleted_at, c.mac_delete_after_save_at
    from cloud_chat_runners r
    join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
    where r.user_id = ? and r.lane_id = ? and r.lane_id is not null
      and c.deleted_at is null and c.mac_delete_after_save_at is null
      and coalesce(c.status, '') not in ('failed', 'error', 'deleting', 'deleted')
      and c.instance_id not like 'pending:%'
    order by r.instance_id
  `).bind(userId, laneId).all<LinkRow>()).results ?? [];
  const newest = new Map<string, number>();
  for (const row of rows) {
    const os = runnerOsOf(row.type);
    newest.set(os, Math.max(newest.get(os) ?? 0, row.generation));
  }
  return rows.filter((row) => {
    if (row.generation !== newest.get(runnerOsOf(row.type))) return false;
    if (row.deleted_at != null || row.mac_delete_after_save_at != null) return false;
    if (row.instance_id.startsWith("pending:")) return false;
    return purpose === "start" ? isStartableRunnerStatus(row.status) : isActiveRunnerStatus(row.status);
  });
}

/** The runner last proved to by this sending session (`cloud_ad_proofs` history), by instance id. */
async function lastUsedByInstance(env: CloudDb, userId: string, chatId: string): Promise<Map<string, number>> {
  const rows = (await env.DB.prepare(`
    select instance_id, max(at) as used_at
    from cloud_ad_proofs
    where user_id = ? and chat_id = ? and instance_id is not null
    group by instance_id
  `).bind(userId, chatId).all<{ instance_id: string; used_at: number }>()).results ?? [];
  return new Map(rows.map((row) => [row.instance_id, row.used_at]));
}

export type RunnerTargetOptions = {
  /** The app/brain's current runner choice. Honored only if it is an eligible current-generation lane runner. */
  requestedInstanceId?: string | null;
  purpose?: "message" | "card" | "start";
  /** Require the target to be exactly `requestedInstanceId` (no fallback), for start and card paths. */
  requireRequested?: boolean;
};

/**
 * Resolves one verified active runner target for a local lane member at `now`.
 * Null fails closed: no membership, expired/stale machine evidence, a Cloud
 * parent chat, no eligible runner, or a stale requested generation.
 */
export async function resolveVerifiedRunnerTarget(
  env: CloudDb,
  userId: string,
  chatId: string,
  now: number,
  options: RunnerTargetOptions = {},
): Promise<VerifiedRunnerTarget | null> {
  const membership = await verifiedMembership(env, userId, chatId, now);
  if (!membership) return null;
  if (await sessionHasCloudParent(env, userId, chatId)) return null;
  const purpose = options.purpose ?? "message";
  const candidates = await currentLaneRunners(env, userId, membership.lane_id, purpose);
  if (candidates.length === 0) return null;
  const requested = shortString(options.requestedInstanceId, 64);
  let chosen = requested ? candidates.find((row) => row.instance_id === requested) : undefined;
  if (!chosen) {
    if (options.requireRequested) return null;
    const used = await lastUsedByInstance(env, userId, chatId);
    chosen = candidates.slice().sort((a, b) => {
      const usedA = used.get(a.instance_id) ?? -Infinity;
      const usedB = used.get(b.instance_id) ?? -Infinity;
      if (usedA !== usedB) return usedB - usedA;
      const rankA = a.status === "running" ? 0 : 1;
      const rankB = b.status === "running" ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      return a.instance_id.localeCompare(b.instance_id);
    })[0];
  }
  if (!chosen) return null;
  return {
    chatId,
    laneId: membership.lane_id,
    instanceId: chosen.instance_id,
    generation: chosen.generation,
    os: runnerOsOf(chosen.type),
    kind: membership.kind === "cli" ? "cli" : "chat",
    membershipExpiresAt: membership.expires_at,
  };
}

/** Whether a shared-runner membership exists for `chatId` in exactly `laneId`, with live evidence and no Cloud parent. */
export async function runnerMembershipMatchesLane(
  env: CloudDb,
  userId: string,
  chatId: string,
  laneId: string,
  now: number,
): Promise<boolean> {
  const membership = await verifiedMembership(env, userId, chatId, now);
  if (!membership || membership.lane_id !== laneId) return false;
  return !(await sessionHasCloudParent(env, userId, chatId));
}

/** Whether a runner link's generation is still the newest for its owner (lane, or legacy chat) and OS. */
export async function runnerGenerationIsCurrent(
  env: CloudDb,
  userId: string,
  runner: { laneId: string | null; chatId: string | null; generation: number; os: "linux" | "mac" },
): Promise<boolean> {
  const laneId = runner.laneId?.trim() || null;
  const chatId = runner.chatId?.trim() || null;
  if (!laneId && !chatId) return false;
  const rows = (await env.DB.prepare(`
    select coalesce(r.generation, 1) as generation, c.type
    from cloud_chat_runners r
    join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
    where r.user_id = ? and ${laneId ? "r.lane_id = ?" : "r.lane_id is null and r.chat_id = ?"}
      and c.deleted_at is null and c.mac_delete_after_save_at is null
      and coalesce(c.status, '') not in ('failed', 'error', 'deleting', 'deleted')
      and c.instance_id not like 'pending:%'
  `).bind(userId, laneId ?? chatId).all<{ generation: number; type: string }>()).results ?? [];
  let newest = 0;
  for (const row of rows) {
    if (runnerOsOf(row.type) === runner.os) newest = Math.max(newest, row.generation);
  }
  return newest > 0 && runner.generation === newest;
}

/** Whether any non-expired membership with live local-machine/lane evidence exists for `laneId`. */
async function laneHasVerifiedRunnerMembership(env: CloudDb, userId: string, laneId: string, now: number): Promise<boolean> {
  const row = await env.DB.prepare(`
    select 1 as hit
    from cloud_runner_memberships m
    join machines mac on mac.user_id = m.user_id and mac.machine_key = m.machine_key
    join account_lane_index i on i.user_id = m.user_id and i.machine_key = m.machine_key and i.lane_id = m.lane_id
    where m.user_id = ? and m.lane_id = ? and m.expires_at > ?
      and not exists (
        select 1 from revoked_machines r
        where r.user_id = m.user_id and r.machine_key = m.machine_key and r.sign_out = 1
      )
      and not exists (
        select 1 from cloud_computers c
        where c.user_id = m.user_id and c.machine_key is not null
          and lower(c.machine_key) = lower(m.machine_key)
          and c.deleted_at is null and c.mac_delete_after_save_at is null
      )
    limit 1
  `).bind(userId, laneId, now).first<{ hit: number }>();
  return row != null;
}

/** Whether a borrowed runner may be the background sidebar card's target (current generation, verified evidence). */
export async function sidebarBorrowedRunnerAllowed(
  env: CloudDb,
  userId: string,
  computer: Pick<ComputerRow, "instance_id" | "type" | "status" | "runner_chat_id" | "runner_lane_id" | "runner_generation">,
  now: number,
): Promise<boolean> {
  if (!isActiveRunnerStatus(computer.status)) return false;
  const laneId = computer.runner_lane_id?.trim() || null;
  const chatId = computer.runner_chat_id?.trim() || null;
  const generation = computer.runner_generation ?? 1;
  const os = runnerOsOf(computer.type);
  if (laneId) {
    if (!await runnerGenerationIsCurrent(env, userId, { laneId, chatId: null, generation, os })) return false;
    return await laneHasVerifiedRunnerMembership(env, userId, laneId, now);
  }
  if (!chatId) return false;
  if (!await runnerGenerationIsCurrent(env, userId, { laneId: null, chatId, generation, os })) return false;
  // A Cloud chat covers its own computer: its legacy borrowed runner is not a background ad target.
  return !(await sessionHasCloudParent(env, userId, chatId));
}

/**
 * `POST /cloud/runner-membership` (`CloudRunnerMembershipRequest`): the
 * authenticated owning local brain registers that one actual sending session
 * (`chatId`) belongs to its real lane (`laneId`). Requires the account bearer
 * (checked by the route wrapper), `X-ADE-Machine-Key` for a registered
 * non-Cloud machine of that account, and `laneId` present in that machine's
 * account lane index. Never accepts a lane id from a renderer/UI flow: the
 * main brain resolves both ids from its own trusted session/workspace store.
 * Rejects a session with a Cloud parent (saved or unsaved), and upserts per
 * (account, chatId) with a fresh expiry.
 */
export async function routeRunnerMembership(request: Request, env: CloudDb, userId: string, now: number): Promise<Response> {
  if (request.method !== "POST") return notFound();
  const signedOut = await refuseSignedOutMachine(request, userId, env);
  if (signedOut) return signedOut;
  const machineKey = requestMachineKey(request);
  if (!machineKey) {
    return fail("machine_required", "Register runner membership from the signed-in DAEX computer's brain.", 403);
  }
  const body = await readJson(request);
  const chatId = shortString(body?.chatId, 160);
  const laneId = shortString(body?.laneId, 160);
  const kind = kindOf(body?.kind);
  if (!body || !chatId || !ROW_ID.test(chatId) || !laneId || !ROW_ID.test(laneId) || !kind) {
    return badRequest(UNREADABLE_REQUEST_MESSAGE);
  }
  const machine = await env.DB.prepare(`
    select 1 as present,
      exists (
        select 1 from cloud_computers c
        where c.user_id = m.user_id and c.machine_key is not null
          and lower(c.machine_key) = lower(m.machine_key)
          and c.deleted_at is null and c.mac_delete_after_save_at is null
      ) as cloud
    from machines m
    where m.user_id = ? and m.machine_key = ?
    limit 1
  `).bind(userId, machineKey).first<{ present: number; cloud: number }>();
  if (!machine || machine.cloud) {
    return fail("not_local_machine", "Only a signed-in local DAEX computer can register a runner membership.", 403);
  }
  const laneOnMachine = await env.DB.prepare(
    "select 1 as present from account_lane_index where user_id = ? and machine_key = ? and lane_id = ? limit 1",
  ).bind(userId, machineKey, laneId).first<{ present: number }>();
  if (!laneOnMachine) {
    return fail("lane_not_on_machine", "That lane isn't one this computer owns on your account.", 403);
  }
  if (await sessionHasCloudParent(env, userId, chatId)) {
    return fail("not_local_chat", "That chat runs on a DAEX Cloud computer and uses its own computer.", 409);
  }
  const expiresAt = now + RUNNER_MEMBERSHIP_TTL_MS;
  await env.DB.batch([
    env.DB.prepare("delete from cloud_runner_memberships where user_id = ? and expires_at <= ?").bind(userId, now),
    env.DB.prepare(`
      insert into cloud_runner_memberships (user_id, chat_id, lane_id, machine_key, kind, created_at, updated_at, expires_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (user_id, chat_id) do update set
        lane_id = excluded.lane_id,
        machine_key = excluded.machine_key,
        kind = excluded.kind,
        updated_at = excluded.updated_at,
        expires_at = excluded.expires_at
    `).bind(userId, chatId, laneId, machineKey, kind, now, now, expiresAt),
  ]);
  logCloud("cloud.runner_membership_registered", { userId, laneId, kind, chatIdLength: chatId.length });
  return json({ ok: true, chatId, laneId, kind, expiresAt } satisfies CloudRunnerMembershipAnswer);
}
