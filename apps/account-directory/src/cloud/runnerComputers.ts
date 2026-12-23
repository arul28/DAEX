/**
 * Borrowed DAEX Cloud runners for local chats (`kind: "runner"` launches).
 *
 * A runner is a normal cloud computer (Linux small/medium/large/xlarge, or
 * Mac) that belongs to an existing chat on the user's own machine rather than
 * to a cloud lane. It counts toward the account's plan computer limit per
 * tier, supports warm per-repo snapshots, and plugs into Pricing v3 ads:
 * sending a message in the owning local chat proves the runner for the ad
 * window, reply ads show in that local chat, and switching away lets the
 * bottom-left sidebar card keep it discounted until it goes idle.
 *
 * `cloud_chat_runners` (migration 0144) stores the ownership link because
 * `cloud_computers` is at D1's 99-column cap. Only the server writes
 * `CLOUD_RUNNER_METADATA` (`routes.ts` strips it from client metadata).
 */

import { BRAND } from "../../../desktop/src/shared/brand";
import { CLOUD_RUNNER_METADATA, type CloudComputerOs, type CloudTierId } from "./contract";
import { ROW_ID } from "./http";
import { isMacRow } from "./macProvider";
import { isRestingStatus } from "./plans";
import { PENDING_TIMEOUT_MS, withBotLinks, type CloudDb, type ComputerRow } from "./store";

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

const RUNNER_TIER_RANK: Readonly<Record<CloudTierId, number>> = {
  small: 0,
  medium: 1,
  large: 2,
  xlarge: 3,
};

export function runnerTierRank(tier: CloudTierId): number {
  return RUNNER_TIER_RANK[tier];
}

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

export function runnerRowTier(row: Pick<ComputerRow, "type" | "cpu" | "memory_gb">): CloudTierId | null {
  if (row.type === "mac") return null;
  if (row.type === "vm") return row.memory_gb >= 16 ? "xlarge" : "large";
  return row.memory_gb >= 8 ? "medium" : "small";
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
 * True when `instanceId` is an active (awake/starting, non-resting, non-deleted)
 * borrowed runner owned by `chatId`. Sleeping runners return false so local-chat
 * text is never shared with Gravity once the runner sleeps.
 */
export async function isChatRunnerComputer(
  env: CloudDb,
  userId: string,
  instanceId: string,
  chatId: string,
): Promise<boolean> {
  const row = await env.DB.prepare(`
    select c.status from cloud_chat_runners r
    join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
    where r.user_id = ? and r.instance_id = ? and r.chat_id = ? and c.deleted_at is null
    limit 1
  `).bind(userId, instanceId, chatId).first<{ status: string | null }>();
  return row != null && isActiveRunnerStatus(row.status);
}
