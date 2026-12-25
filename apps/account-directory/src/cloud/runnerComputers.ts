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
import { CLOUD_RUNNER_METADATA, type CloudComputerOs } from "./contract";
import { ROW_ID } from "./http";
import { isMacRow, macStoppedForDelete } from "./macProvider";
import { isMeteredStatus, isRestingStatus, type CloudSize } from "./plans";
import { CloudProviderError, TRY_AGAIN_CODE, type CloudProvider } from "./provider";
import {
  ComputerCloseError,
  PENDING_TIMEOUT_MS,
  deleteComputer,
  deleteOwedMeterStatements,
  logCloud,
  reportCloudFailure,
  statusChangeStatements,
  withBotLinks,
  type CloudDb,
  type CloudEnv,
  type ComputerRow,
} from "./store";

export type CloudRunnerFacts = {
  chatId: string;
  projectOrigin: string | null;
};

/** 409 `runner_has_computer`: a second live runner computer for the same chat and OS. */
export const RUNNER_HAS_COMPUTER_MESSAGE = `This chat already has a ${BRAND.CLOUD_NAME} runner for that OS.`;

/**
 * `exists (a live runner computer owned by this chat for this OS)`: not deleted,
 * not failed/deleting, not a launch's Mac waiting only for its delete, and made
 * or an active reservation. Binds: userId, chatId, except (or ""), os, os, cutoff.
 */
export const LIVE_RUNNER_COMPUTER_SQL = `exists (select 1 from cloud_chat_runners rr join cloud_computers cr on cr.instance_id = rr.instance_id
  where rr.user_id = ? and rr.chat_id = ? and cr.instance_id <> ? and cr.user_id = rr.user_id
  and cr.deleted_at is null and cr.mac_delete_after_save_at is null
  and coalesce(cr.status, '') not in ('failed', 'error', 'deleting', 'deleted')
  and ((? = 'mac' and cr.type = 'mac') or (? = 'linux' and cr.type <> 'mac'))
  and (cr.instance_id not like 'pending:%' or cr.created_at > ?))`;
export const liveRunnerComputerBinds = (
  userId: string,
  chatId: string,
  os: CloudComputerOs,
  except: string | null,
  now: number,
): unknown[] => [userId, chatId, except ?? "", os, os, now - PENDING_TIMEOUT_MS];

/** Whether a runner of size `has` does what one of size `wants` would: as full, with as much CPU and memory. The four tiers are in order by it. */
export const runnerHolds = (has: CloudSize, wants: CloudSize): boolean =>
  (has.type === "vm" || wants.type !== "vm") && has.cpu >= wants.cpu && has.memoryGb >= wants.memoryGb;

/** A runner's size inside a sentence: its tier, or its shape's name. */
export const runnerSizeName = (size: CloudSize): string => size.tier ?? size.label;

const clip = (value: string | null | undefined, max = 300): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : null;
};

/** Runner ownership from server-written computer metadata, or null. */
export function runnerFactsOf(metadata: Record<string, string> | null | undefined): CloudRunnerFacts | null {
  if (!metadata) return null;
  const chatId = clip(metadata[CLOUD_RUNNER_METADATA.chatId], 160);
  if (!chatId || !ROW_ID.test(chatId)) return null;
  return {
    chatId,
    projectOrigin: clip(metadata[CLOUD_RUNNER_METADATA.projectOrigin]),
  };
}

/** Server metadata entries written onto a borrowed runner computer. */
export function runnerMetadataOf(runner: CloudRunnerFacts | null | undefined): Record<string, string> {
  if (!runner?.chatId) return {};
  return {
    [CLOUD_RUNNER_METADATA.chatId]: runner.chatId,
    ...(runner.projectOrigin ? { [CLOUD_RUNNER_METADATA.projectOrigin]: runner.projectOrigin } : {}),
  };
}

/**
 * Finds an existing live (non-deleted, non-failed, non-pending) runner computer
 * owned by `chatId` for the requested OS, preferring running/starting over sleeping.
 */
export async function liveRunnerComputerForChat(
  env: CloudDb,
  userId: string,
  chatId: string,
  match: { os: CloudComputerOs },
): Promise<ComputerRow | null> {
  const rows = await withBotLinks(
    env,
    (await env.DB.prepare(`
      select * from cloud_computers
      where instance_id in (select instance_id from cloud_chat_runners where user_id = ? and chat_id = ?)
        and user_id = ? and deleted_at is null and mac_delete_after_save_at is null
        and coalesce(status, '') not in ('failed', 'error', 'deleting', 'deleted')
        and instance_id not like 'pending:%'
      order by
        case
          when status = 'running' then 0
          when status in ('starting', 'waking', 'provisioning', 'restarting', 'updating') then 1
          else 2
        end,
        created_at desc
    `).bind(userId, chatId, userId).all<ComputerRow>()).results ?? [],
  );
  for (const row of rows) {
    const rowOs: CloudComputerOs = isMacRow(row) ? "mac" : "linux";
    if (rowOs !== match.os) continue;
    return row;
  }
  return null;
}

const TERMINAL_RUNNER_STATUSES: ReadonlySet<string> = new Set([
  "failed", "error", "deleting", "deleted",
]);

/** True when a runner computer's status is active (awake/starting, neither resting nor terminal). */
export function isActiveRunnerStatus(status: string | null | undefined): boolean {
  const s = status ?? "";
  return !isRestingStatus(s) && !TERMINAL_RUNNER_STATUSES.has(s);
}

/**
 * What can own a borrowed computer, as the server saved it: chats, and agent
 * CLI sessions (a shell never borrows one).
 */
export const SAVED_RUNNER_OWNERS_SQL = `(
  select user_id, chat_id, instance_id, machine_key, lane_id from cloud_chat_copies
  union all
  select user_id, session_id as chat_id, instance_id, machine_key, lane_id from cloud_session_copies where kind = 'cli'
)`;

/**
 * Subset of `chatIds` that live on one of the account's live cloud computers
 * other than `exceptInstanceId`: a copy it saved, or a launch still standing
 * for a chat not saved yet. A borrowed computer never saves its chat.
 */
async function chatsOnLiveComputers(
  env: CloudDb,
  userId: string,
  chatIds: readonly string[],
  exceptInstanceId: string,
): Promise<Set<string>> {
  const rows = (await env.DB.prepare(`
    select k.chat_id from ${SAVED_RUNNER_OWNERS_SQL} k
    join cloud_computers o
      on o.user_id = k.user_id
     and o.deleted_at is null
     and o.mac_delete_after_save_at is null
     and o.instance_id <> ?1
     and (o.instance_id = k.instance_id or (o.machine_key is not null and lower(o.machine_key) = lower(k.machine_key)))
    where k.user_id = ?2 and k.chat_id in (select value from json_each(?3))
    union
    select l.session_id as chat_id from cloud_launches l
    join cloud_computers o
      on o.instance_id = l.instance_id
     and o.user_id = l.user_id
     and o.deleted_at is null
     and o.mac_delete_after_save_at is null
     and o.instance_id <> ?1
    where l.user_id = ?2 and coalesce(l.kind, '') <> 'runner'
      and l.state not in ('cancelled', 'failed', 'retrying')
      and l.session_id in (select value from json_each(?3))
    union
    select l.continue_chat_id as chat_id from cloud_launches l
    join cloud_computers o
      on o.instance_id = l.instance_id
     and o.user_id = l.user_id
     and o.deleted_at is null
     and o.mac_delete_after_save_at is null
     and o.instance_id <> ?1
    where l.user_id = ?2 and coalesce(l.kind, '') <> 'runner'
      and l.state not in ('cancelled', 'failed', 'retrying')
      and l.continue_chat_id in (select value from json_each(?3))
  `).bind(exceptInstanceId, userId, JSON.stringify(chatIds)).all<{ chat_id: string }>()).results ?? [];
  return new Set(rows.map((row) => row.chat_id));
}

/**
 * Whether `chatId` runs on a cloud computer of its own. One ad lowers the
 * price of one computer, the chat's own, so what such a chat borrows is at
 * full price. The server decides it here: no app's word names the computer.
 */
export async function chatHasOwnCloudComputer(env: CloudDb, userId: string, chatId: string): Promise<boolean> {
  return (await chatsOnLiveComputers(env, userId, [chatId], "")).size > 0;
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
    select r.chat_id, c.status from cloud_chat_runners r
    join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
    where r.user_id = ? and r.instance_id = ? and c.deleted_at is null
    limit 1
  `).bind(userId, instanceId).first<{ chat_id: string; status: string | null }>();
  if (!row) return null;
  if (row.chat_id !== chatId || !isActiveRunnerStatus(row.status)) return "elsewhere";
  return await chatHasOwnCloudComputer(env, userId, chatId) ? "elsewhere" : "here";
}

/** Delete log reason when a borrowed runner goes because its owning chat or cloud computer was deleted. */
export const RUNNER_OWNER_DELETED_REASON = "runner_owner_deleted";

/** Free window for an owed runner delete until `deleteOwedComputers` closes it (matches `launches.ts`). */
const RUNNER_DELETE_OWED_FREE_MS = 365 * 86_400_000;
const RUNNER_DELETE_OWED_STOP_REASON = "delete_owed";

type RunnerDeleteOwed = {
  who: string;
  reason: string;
  owed: true;
  launchId: string | null;
  runnerChatId?: string;
  tries: number;
  code: string;
  triedAt: number;
};

export type RunnerReleaseOptions = {
  exclude?: { instanceId?: string | null; machineKey?: string | null };
  provider?: CloudProvider | null;
  now: number;
  waitUntil?: CloudWaitUntil;
  who?: string;
  reason?: string;
};

/**
 * Chats that lived on a computer being deleted (read BEFORE its saved chats are
 * deleted): saved copies on this computer or its machine key (unless another
 * live computer shares the key), its lane's saved copies when the person
 * deleted the lane (unless another live computer or kept lane holds it), and
 * non-runner launches on this computer (`session_id`, `continue_chat_id`) for
 * a chat not saved yet.
 */
export async function chatIdsForDeletedComputer(
  env: CloudEnv,
  computer: Pick<ComputerRow, "user_id" | "instance_id" | "machine_key" | "lane_id">,
  personDeletedLane: boolean,
): Promise<string[]> {
  const parts: string[] = [
    `select chat_id from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ? and instance_id = ?`,
    "select session_id as chat_id from cloud_launches where user_id = ? and instance_id = ? and coalesce(kind, '') <> 'runner' and session_id is not null",
    "select continue_chat_id as chat_id from cloud_launches where user_id = ? and instance_id = ? and coalesce(kind, '') <> 'runner' and continue_chat_id is not null",
  ];
  const binds: unknown[] = [
    computer.user_id, computer.instance_id,
    computer.user_id, computer.instance_id,
    computer.user_id, computer.instance_id,
  ];
  if (computer.machine_key) {
    const liveOtherMachine = await env.DB.prepare(
      "select 1 from cloud_computers where user_id = ? and lower(machine_key) = lower(?) and instance_id <> ? and deleted_at is null and mac_delete_after_save_at is null limit 1",
    ).bind(computer.user_id, computer.machine_key, computer.instance_id).first();
    if (!liveOtherMachine) {
      parts.push(`select chat_id from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ? and lower(machine_key) = lower(?)`);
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
      parts.push(`select chat_id from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ? and lane_id = ?`);
      binds.push(computer.user_id, computer.lane_id);
    }
  }
  const rows = (await env.DB.prepare(parts.join(" union ")).bind(...binds).all<{ chat_id: string }>()).results ?? [];
  return rows.map((row) => row.chat_id).filter(Boolean);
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
  exclude: { instanceId?: string | null; machineKey?: string | null } = {},
): Promise<Set<string>> {
  const [onComputers, moved] = await Promise.all([
    chatsOnLiveComputers(env, userId, chatIds, exclude.instanceId ?? ""),
    env.DB.prepare(`
      select k.chat_id from ${SAVED_RUNNER_OWNERS_SQL} k
      where k.user_id = ?1 and k.chat_id in (select value from json_each(?2))
        and k.instance_id is null
        and (?3 is null or lower(k.machine_key) <> lower(?3))
        and not exists (
          select 1 from cloud_computers cc
          where cc.user_id = k.user_id and cc.machine_key is not null and lower(cc.machine_key) = lower(k.machine_key)
        )
    `).bind(userId, JSON.stringify(chatIds), exclude.machineKey ?? null).all<{ chat_id: string }>(),
  ]);
  for (const row of moved.results ?? []) onComputers.add(row.chat_id);
  return onComputers;
}

async function attemptRunnerOwedDelete(
  env: CloudEnv,
  provider: CloudProvider,
  computer: ComputerRow,
  owed: RunnerDeleteOwed,
  now: number,
): Promise<void> {
  const args = { who: owed.who, reason: owed.reason };
  try {
    await deleteComputer(env, provider, computer, args, now);
    logCloud("cloud.runner_computer_deleted", {
      userId: computer.user_id,
      instanceId: computer.instance_id,
      chatId: owed.runnerChatId ?? null,
      launchId: owed.launchId,
      reason: owed.reason,
    });
  } catch (error) {
    if (error instanceof ComputerCloseError) {
      reportCloudFailure("cloud.runner_delete_close_failed", {
        instanceId: computer.instance_id,
        message: error.message,
      });
      return;
    }
    if (isMacRow(computer) && error instanceof CloudProviderError && error.code === TRY_AGAIN_CODE
      && await macStoppedForDelete(env, computer.instance_id)) {
      await env.DB.prepare(
        "update cloud_computers set mac_delete_after_save_json = ? where instance_id = ? and user_id = ? and deleted_at is null and mac_delete_after_save_at = ?",
      ).bind(JSON.stringify(args), computer.instance_id, computer.user_id, computer.mac_delete_after_save_at).run()
        .catch((dbError: unknown) => reportCloudFailure("cloud.runner_mac_mark_failed", { instanceId: computer.instance_id, message: dbError instanceof Error ? dbError.message : "unknown" }));
      logCloud("cloud.mac_delete_after_save", { userId: computer.user_id, instanceId: computer.instance_id, reason: owed.reason });
      return;
    }
    const code = error instanceof CloudProviderError ? error.code : error instanceof Error ? error.name : "unknown";
    const nextOwed: RunnerDeleteOwed = { ...owed, tries: owed.tries + 1, code, triedAt: now };
    await env.DB.prepare(
      "update cloud_computers set mac_delete_after_save_json = ? where instance_id = ? and user_id = ? and deleted_at is null and mac_delete_after_save_at = ?",
    ).bind(JSON.stringify(nextOwed), computer.instance_id, computer.user_id, computer.mac_delete_after_save_at).run()
      .catch((dbError: unknown) => reportCloudFailure("cloud.runner_owed_update_failed", { instanceId: computer.instance_id, message: dbError instanceof Error ? dbError.message : "unknown" }));
    logCloud("cloud.delete_owed_try_failed", {
      launchId: owed.launchId,
      runnerChatId: owed.runnerChatId ?? null,
      instanceId: computer.instance_id,
      tries: nextOwed.tries,
      code,
    });
    if (isMeteredStatus(computer.status)) {
      try {
        const status = await provider.stopInstance(computer.instance_id, RUNNER_DELETE_OWED_STOP_REASON);
        if (!isMacRow(computer)) {
          const statements = statusChangeStatements(env, computer, status, now, RUNNER_DELETE_OWED_STOP_REASON);
          if (statements.length) await env.DB.batch(statements);
        }
      } catch (stopError) {
        logCloud("cloud.delete_owed_stop_failed", {
          instanceId: computer.instance_id,
          code: stopError instanceof CloudProviderError ? stopError.code : stopError instanceof Error ? stopError.name : "unknown",
        });
      }
    }
  }
}

/**
 * Cancels in-flight runner launches and deletes live borrowed computers owned
 * by `chatIds` for `userId`, skipping any chat that still lives on another live
 * cloud computer or on the person's own machine.
 *
 * Marks every live borrowed computer owed in D1 first so billing stops now, it
 * disappears immediately, and `deleteOwedComputers` retries any provider
 * refusal or interrupted background task. Runs provider deletes in `waitUntil`
 * when given so the caller's own delete response never waits on or fails for a
 * borrowed computer. Returns false only on a D1 error before marking.
 */
export async function releaseBorrowedComputersForChats(
  env: CloudEnv,
  userId: string,
  chatIds: readonly string[],
  options: RunnerReleaseOptions,
): Promise<boolean> {
  const unique = [...new Set(chatIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (unique.length === 0) return true;
  const excludeInstance = options.exclude?.instanceId ?? "";
  const who = options.who ?? `${BRAND.NAME} (its chat was deleted)`;
  const reason = options.reason ?? RUNNER_OWNER_DELETED_REASON;
  const { now, provider, waitUntil } = options;
  try {
    const idsJson = JSON.stringify(unique);
    // Indexed check first: exit in one query when none of these chats has a live runner or in-flight runner launch.
    const activeRows = (await env.DB.prepare(`
      select r.chat_id from cloud_chat_runners r
      join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
      where r.user_id = ?1 and r.chat_id in (select value from json_each(?2))
        and c.deleted_at is null and c.mac_delete_after_save_at is null
        and c.instance_id <> ?3
      union
      select l.runner_chat_id as chat_id from cloud_launches l
      where l.user_id = ?1 and l.kind = 'runner'
        and l.runner_chat_id in (select value from json_each(?2))
        and l.state not in ('done', 'cancelled', 'failed')
    `).bind(userId, idsJson, excludeInstance).all<{ chat_id: string }>()).results ?? [];
    const activeChatIds = activeRows.map((row) => row.chat_id).filter(Boolean);
    if (activeChatIds.length === 0) return true;

    const elsewhere = await chatsLivingElsewhere(env, userId, activeChatIds, options.exclude);
    const releasable = activeChatIds.filter((id) => !elsewhere.has(id));
    if (releasable.length === 0) return true;
    const releasableJson = JSON.stringify(releasable);

    // Closed first, like a person's cancel: an in-flight create deletes what it made
    // (`handleRunnerStart`), and an adopted orphan goes on the next sweep (`leftByCancel`).
    const cancelled = (await env.DB.prepare(`
      update cloud_launches set state = 'cancelled', approval_url = null, sign_in_json = null, updated_at = ?1
      where user_id = ?2 and kind = 'runner'
        and runner_chat_id in (select value from json_each(?3))
        and state not in ('done', 'cancelled', 'failed')
      returning launch_id, instance_id, runner_chat_id
    `).bind(now, userId, releasableJson).all<{ launch_id: string; instance_id: string | null; runner_chat_id: string | null }>()).results ?? [];
    for (const launch of cancelled) {
      logCloud("cloud.launch_cancelled", { userId, launchId: launch.launch_id, instanceId: launch.instance_id, kept: false, reason });
    }

    // `cloud_computers` is at D1's 99-column cap, so hydrate `runner_chat_id` via `withBotLinks` instead of joining columns onto `c.*`.
    const runnerRows = await withBotLinks(
      env,
      (await env.DB.prepare(`
        select * from cloud_computers
        where instance_id in (select instance_id from cloud_chat_runners where user_id = ?1 and chat_id in (select value from json_each(?2)))
          and user_id = ?1 and deleted_at is null and mac_delete_after_save_at is null
          and instance_id not like 'pending:%'
          and instance_id <> ?3
      `).bind(userId, releasableJson, excludeInstance).all<ComputerRow>()).results ?? [],
    );

    const targets: Array<{ runner: ComputerRow; launchId: string | null; runnerChatId?: string }> = runnerRows.map((runner) => ({
      runner,
      launchId: null,
      ...(runner.runner_chat_id ? { runnerChatId: runner.runner_chat_id } : {}),
    }));
    const seenIds = new Set(targets.map((entry) => entry.runner.instance_id));
    for (const launch of cancelled) {
      if (!launch.instance_id || launch.instance_id === excludeInstance || launch.instance_id.startsWith("pending:") || seenIds.has(launch.instance_id)) continue;
      const extra = await env.DB.prepare(
        "select * from cloud_computers where instance_id = ? and user_id = ? and deleted_at is null and mac_delete_after_save_at is null",
      ).bind(launch.instance_id, userId).first<ComputerRow>();
      if (extra) {
        seenIds.add(extra.instance_id);
        targets.push({ runner: extra, launchId: launch.launch_id });
      }
    }

    const claimed: Array<{ runner: ComputerRow; owed: RunnerDeleteOwed }> = [];
    for (const target of targets) {
      const owed: RunnerDeleteOwed = {
        who,
        reason,
        owed: true,
        launchId: target.launchId,
        ...(target.runnerChatId ? { runnerChatId: target.runnerChatId } : {}),
        tries: 0,
        code: "pending",
        triedAt: now,
      };
      const owedJson = JSON.stringify(owed);
      const results = await env.DB.batch([
        ...deleteOwedMeterStatements(env, target.runner, now, now + RUNNER_DELETE_OWED_FREE_MS),
        env.DB.prepare(`
          update cloud_computers set mac_delete_after_save_at = ?, mac_delete_after_save_json = ?
          where instance_id = ? and user_id = ? and deleted_at is null and mac_delete_after_save_at is null
        `).bind(now, owedJson, target.runner.instance_id, userId),
      ]);
      if ((results[results.length - 1]?.meta?.changes ?? 0) === 1) {
        target.runner.mac_delete_after_save_at = now;
        target.runner.mac_delete_after_save_json = owedJson;
        claimed.push({ runner: target.runner, owed });
      }
    }

    if (claimed.length > 0 && provider) {
      const finish = Promise.all(claimed.map(({ runner, owed }) => attemptRunnerOwedDelete(env, provider, runner, owed, now)));
      if (waitUntil) waitUntil(finish);
      else await finish;
    }
    return true;
  } catch (error) {
    reportCloudFailure("cloud.runner_release_failed", {
      userId,
      instanceId: options.exclude?.instanceId ?? null,
      message: error instanceof Error ? error.message : "unknown",
    });
    return false;
  }
}

/** Releases borrowed computers of chats that lived on a deleted computer (call BEFORE deleting its saved chats). */
export async function releaseBorrowedComputersForDeletedComputer(
  env: CloudEnv,
  computer: Pick<ComputerRow, "user_id" | "instance_id" | "machine_key" | "lane_id">,
  personDeletedLane: boolean,
  runtime: { provider?: CloudProvider | null; now?: number; waitUntil?: CloudWaitUntil } = {},
): Promise<boolean> {
  try {
    const chatIds = await chatIdsForDeletedComputer(env, computer, personDeletedLane);
    if (chatIds.length === 0) return true;
    return await releaseBorrowedComputersForChats(env, computer.user_id, chatIds, {
      exclude: { instanceId: computer.instance_id, machineKey: computer.machine_key },
      provider: runtime.provider,
      now: runtime.now ?? Date.now(),
      waitUntil: runtime.waitUntil,
    });
  } catch (error) {
    reportCloudFailure("cloud.runner_release_failed", {
      userId: computer.user_id,
      instanceId: computer.instance_id,
      message: error instanceof Error ? error.message : "unknown",
    });
    return false;
  }
}

/**
 * Releases borrowed computers of chats belonging to a forgotten kept lane (call
 * BEFORE deleting its saved chats): the saved ones, and one a launch started
 * that was never saved. On false, keep the saved chats: they are how the next
 * try finds the borrowed computers.
 */
export async function releaseBorrowedComputersForLane(
  env: CloudEnv,
  userId: string,
  laneId: string,
  runtime: { provider?: CloudProvider | null; now?: number; waitUntil?: CloudWaitUntil } = {},
): Promise<boolean> {
  try {
    const rows = (await env.DB.prepare(`
      select chat_id from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ?1 and lane_id = ?2
      union select session_id as chat_id from cloud_launches where user_id = ?1 and lane_id = ?2 and coalesce(kind, '') <> 'runner'
      union select continue_chat_id as chat_id from cloud_launches where user_id = ?1 and lane_id = ?2 and coalesce(kind, '') <> 'runner'
    `).bind(userId, laneId).all<{ chat_id: string | null }>()).results ?? [];
    const chatIds = rows.map((row) => row.chat_id).filter((id): id is string => Boolean(id));
    if (chatIds.length === 0) return true;
    return await releaseBorrowedComputersForChats(env, userId, chatIds, {
      provider: runtime.provider,
      now: runtime.now ?? Date.now(),
      waitUntil: runtime.waitUntil,
    });
  } catch (error) {
    reportCloudFailure("cloud.runner_release_failed", {
      userId,
      laneId,
      message: error instanceof Error ? error.message : "unknown",
    });
    return false;
  }
}
