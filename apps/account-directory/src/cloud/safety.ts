import { OWNER_MAC_TESTERS_PATH, handleOwnerMacTesters } from "./macSwitch";
import { OWNER_UPSTREAM_PATH, handleOwnerUpstream } from "./upstream";
import { OWNER_MAC_TEMPLATE_PATH, handleOwnerMacTemplate } from "./macDrives";
import { stopAccountMacs } from "./macProvider";
import { deletedAccountKey, deletedKeyOf } from "./deletedAccount";
import { captureCloudSafety, type CloudWaitUntil } from "./analytics";
import { cancelAccountSubscription, savedCardFingerprints } from "./billing";
import { ACCOUNT_BLOCKED_MESSAGE, blockEmailOf, blockedUsersAmong, forgetNotBlocked, isCloudBlocked, normalizeEmailDomain, setBlockedEmailDomain } from "./blocks";
import { constantTimeEqual, sha256Hex } from "../../../worker-common/src/crypto";
import { lastFreeNetwork } from "./freeNetworks";
import { fail, json, readJson } from "./http";
import { OWNER_AB_PATH, OWNER_ACCOUNT_PATH, OWNER_AD_PRICE_PATH, OWNER_COMPS_PATH, OWNER_SETTINGS_PATH, handleOwnerAb, handleOwnerAccount, handleOwnerAdPrice, handleOwnerComps, handleOwnerSettings } from "./ownerAccounts";
import { OWNER_LEDGER_PATH, handleOwnerLedger } from "../agentLedger/routes";
import { OWNER_PROMO_PATH, handleOwnerPromo } from "./promoCodes";
import { OWNER_PHONE_BETA_PATH, handleOwnerPhoneBeta } from "./phoneBeta";
import { stopAccountPhones } from "./phones";
import { destroyAccountVerifyRunners } from "./verifyCloudRunner";
import { CHARGE_ENDED_RUN_SQL, finalizeVerifyStepsSql, settleUserVerifyCreditsStatements } from "./verifyCredits";
import { CloudProviderError, TRY_AGAIN_CODE, type CloudProvider } from "./provider";
import {
  applyCloudCompChange,
  isPendingId,
  listComputers,
  logCloud,
  reportCloudAbuse,
  reportCloudFailure,
  statusChangeStatements,
  type AccountRow,
  type CloudEnv,
  type ComputerRow,
} from "./store";

/**
 * The owner's block and unblock (README, "ADE Cloud safety").
 *
 * A block cuts each of the account's computers off the internet (the
 * provider's `deny-all` network policy, DNS included) and then stops it (not
 * sleep: a stopped computer doesn't wake on a request), deletes its timed
 * wakes, and cancels its Stripe subscription at once with no proration
 * credit. Its GitHub account and saved cards go on the block list with it, so
 * they can't come back on a new account. Every `/cloud` route then refuses the
 * account (`routes.ts`), and the cron jobs leave it alone.
 *
 * A computer made while the block lands (a launch mid-create) is caught twice:
 * the create checks the block when its row becomes a real computer, and the
 * minute tick stops any computer of a blocked account that isn't stopped.
 *
 * The owner routes take `Authorization: Bearer <CLOUD_OWNER_TOKEN>`:
 * - `POST /cloud/owner/block`   `{ userId?, githubUserId?, cardFingerprint?, reason }`
 * - `POST /cloud/owner/unblock` `{ userId?, githubUserId?, cardFingerprint? }`
 * - `POST /cloud/owner/promo` `{ code?, credits?, enabled?, maxUses? }`: the promo codes (`promoCodes.ts`)
 * - `POST /cloud/owner/phone-beta` `{ email? | userId?, enabled? }`: the ADE Cloud iPhone's beta list (`phoneBeta.ts`)
 * - `POST /cloud/owner/upstream` `{ email? | userId? | repo?, enabled? }`: DAEX Upstream's testers and projects (`upstream.ts`)
 * - `POST /cloud/owner/account` and `/cloud/owner/settings`: the account test tool and the instant switches (`ownerAccounts.ts`)
 */

const OWNER_BLOCK_PATH = "/cloud/owner/block";
const OWNER_UNBLOCK_PATH = "/cloud/owner/unblock";
/** Computers of blocked accounts the minute tick stops at most, so one tick stays short. */
const TICK_ENFORCE_LIMIT = 10;
/** A stopped computer whose network policy didn't land is tried again this often, not every minute. */
const STOPPED_DENY_RETRY_MS = 60 * 60_000;
const MAX_REASON = 200;

type BlockSummary = { computers: number; stopped: number; failed: number; subscriptionCancelled: boolean; alreadyBlocked: boolean; /** `blockIp` found a network of the account from the last week to refuse. */ networkBlocked: boolean };

/**
 * Cuts one computer off the internet, then stops it. A pending reservation
 * (no provider computer yet) is left to the create's own check. Throws when
 * the stop fails; the tick tries again a minute later. A policy that didn't
 * land leaves `network_denied_at` empty, so the tick tries that again too.
 */
export async function enforceBlockOnComputer(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, now: number): Promise<void> {
  if (isPendingId(computer.instance_id)) return;
  // Read now, not from the caller's list: an unblock since then must not be undone.
  if (!(await isCloudBlocked(env, computer.user_id))) return;
  if (computer.network_denied_at == null) {
    let denied = false;
    try {
      await provider.setNetworkPolicy(computer.instance_id, "deny-all");
      denied = true;
      // An unblock that landed while the deny was on its way: the internet goes back on.
      if (!(await isCloudBlocked(env, computer.user_id))) {
        await reopenComputer(env, provider, computer, now);
        return;
      }
    } catch (error) {
      // `try_again`: the policy is saved and lands within two minutes. Anything else: the stop below still runs.
      if (error instanceof CloudProviderError && error.code === TRY_AGAIN_CODE) denied = true;
      else reportCloudFailure("cloud.block_network_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }
    // A failed note of the try must not skip the stop below.
    try {
      await env.DB.prepare("update cloud_computers set network_deny_tried_at = ?, network_denied_at = ? where instance_id = ?")
        .bind(now, denied ? now : null, computer.instance_id).run();
    } catch (error) {
      reportCloudFailure("cloud.block_network_note_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : String(error) });
    }
    computer.network_deny_tried_at = now;
    if (denied) computer.network_denied_at = now;
  }
  if (computer.status === "stopped") return;
  let status: string;
  try {
    status = await provider.stopInstance(computer.instance_id, "blocked");
  } catch (error) {
    // Gone already: nothing left to stop.
    if (error instanceof CloudProviderError && error.status === 404) return;
    throw error;
  }
  const statements = statusChangeStatements(env, computer, status, now, "blocked");
  if (statements.length) await env.DB.batch(statements);
  logCloud("cloud.block_computer_stopped", { userId: computer.user_id, instanceId: computer.instance_id, status });
}

/**
 * The check a create runs once its row is a real computer: a block that
 * landed while the provider made it stops it now. Never throws (the tick
 * catches what this misses).
 */
export async function enforceBlockAfterCreate(env: CloudEnv, provider: CloudProvider, userId: string, instanceId: string, now: number): Promise<void> {
  try {
    if (!(await isCloudBlocked(env, userId))) return;
    const computer = await env.DB.prepare("select * from cloud_computers where instance_id = ? and deleted_at is null").bind(instanceId).first<ComputerRow>();
    if (computer) await enforceBlockOnComputer(env, provider, computer, now);
    await reportCloudAbuse(env, "blocked_computer_made", await deletedKeyOf(env, userId) ?? userId, { instanceId }, now);
  } catch (error) {
    reportCloudFailure("cloud.block_after_create_failed", { userId, instanceId, message: error instanceof Error ? error.message : "unknown" });
  }
}

/**
 * The minute tick's sweep, a few a tick: computers of blocked accounts that
 * aren't stopped first, then stopped ones whose network policy didn't land
 * (each tried again at most every `STOPPED_DENY_RETRY_MS`).
 */
export async function enforceBlocksInTick(env: CloudEnv, provider: CloudProvider, computers: ComputerRow[], now: number): Promise<void> {
  const real = computers.filter((computer) => !isPendingId(computer.instance_id));
  const blocked = await blockedUsersAmong(env, real.map((computer) => computer.user_id));
  const retryDue = (computer: ComputerRow) => computer.network_deny_tried_at == null || now - computer.network_deny_tried_at >= STOPPED_DENY_RETRY_MS;
  const mine = real.filter((computer) => blocked.has(computer.user_id));
  const running = mine.filter((computer) => computer.status !== "stopped");
  const stoppedOpen = mine.filter((computer) => computer.status === "stopped" && computer.network_denied_at == null && retryDue(computer));
  // Longest since its last try first, so computers that keep failing don't hold the others' turn.
  const lastTry = (computer: ComputerRow) => computer.network_deny_tried_at ?? 0;
  const due = [...running.sort((a, b) => lastTry(a) - lastTry(b)), ...stoppedOpen.sort((a, b) => lastTry(a) - lastTry(b))];
  for (const computer of due.slice(0, TICK_ENFORCE_LIMIT)) {
    try {
      await enforceBlockOnComputer(env, provider, computer, now);
    } catch (error) {
      reportCloudFailure("cloud.block_tick_stop_failed", { userId: computer.user_id, instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
      await env.DB.prepare("update cloud_computers set network_deny_tried_at = ? where instance_id = ?").bind(now, computer.instance_id).run()
        .catch((noteError: unknown) => reportCloudFailure("cloud.block_network_note_failed", { instanceId: computer.instance_id, message: noteError instanceof Error ? noteError.message : String(noteError) }));
    }
  }
  // An unblock whose `allow-all` didn't land: its computers still carry the deny mark, so they get the internet back here (hourly).
  const reopen = real.filter((computer) => !blocked.has(computer.user_id) && (computer.network_denied_at != null || computer.network_deny_tried_at != null) && retryDue(computer));
  for (const computer of reopen.slice(0, TICK_ENFORCE_LIMIT)) {
    await reopenComputer(env, provider, computer, now);
  }
}

/**
 * Gives an unblocked account's computer the internet back and clears its deny
 * marks. A failure keeps the marks (with the try's time), so the tick tries
 * again an hour later. Never throws. True when the policy is back.
 */
async function reopenComputer(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, now: number): Promise<boolean> {
  try {
    // Read now: a block that came back since the caller looked keeps the internet off.
    if (await isCloudBlocked(env, computer.user_id)) return false;
    try {
      await provider.setNetworkPolicy(computer.instance_id, "allow-all");
    } catch (error) {
      // `try_again`: the policy is saved and lands within two minutes, as with the block's deny.
      if (!(error instanceof CloudProviderError && error.code === TRY_AGAIN_CODE)) {
        reportCloudFailure("cloud.unblock_network_failed", { userId: computer.user_id, instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
        await env.DB.prepare("update cloud_computers set network_deny_tried_at = ? where instance_id = ?").bind(now, computer.instance_id).run();
        return false;
      }
    }
    await env.DB.prepare("update cloud_computers set network_denied_at = null, network_deny_tried_at = null where instance_id = ?").bind(computer.instance_id).run();
    computer.network_denied_at = null;
    computer.network_deny_tried_at = null;
    return true;
  } catch (error) {
    reportCloudFailure("cloud.unblock_network_note_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * The account's GitHub id (its grant, else its free-plan claim) and its cards:
 * the ones that unlocked its free hours and the ones saved on its Stripe
 * customer (best effort: Stripe failing never stops a block). What a deletion
 * keeps is under `gone`, so deleting the account first doesn't escape a block.
 */
async function identityOf(env: CloudEnv, userId: string, gone: string, blockIp = false) {
  const [github, claimed, account] = await Promise.all([
    env.DB.prepare(`
      select coalesce((select github_user_id from github_app_grants where user_id = ?), (select github_user_id from cloud_free_github_claims where user_id in (?, ?))) as github_user_id
    `).bind(userId, userId, gone).first<{ github_user_id: number | null }>(),
    env.DB.prepare("select card_fingerprint from cloud_free_card_claims where user_id in (?, ?)").bind(userId, gone).all<{ card_fingerprint: string }>(),
    env.DB.prepare("select stripe_customer_id from cloud_accounts where user_id = ?").bind(userId).first<{ stripe_customer_id: string | null }>(),
  ]);
  const saved = account?.stripe_customer_id
    ? await savedCardFingerprints(env, account.stripe_customer_id).catch((error: unknown) => {
      reportCloudFailure("cloud.block_cards_read_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
      return [] as string[];
    })
    : [];
  const cards = [...new Set([...(claimed.results ?? []).map((row) => row.card_fingerprint), ...saved])];
  const email = await blockEmailOf(env, userId).catch(() => {
    reportCloudFailure("cloud.block_email_hash_failed", { surface: "worker", component: "cloud-safety" });
    return null;
  });
  const ipPrefixHash = blockIp ? await lastFreeNetwork(env, userId, gone) : null;
  // DAEX Cloud never had a row for it, and Clerk has no such account or can't say now: only its ID may be left of it.
  return { githubUserId: github?.github_user_id ?? null, cards, emailHash: email?.hash ?? null, ipPrefixHash, unknown: !account && (!email || email.missing) };
}

/** One block list row: an account, a GitHub account, a card, or several of them. */
function blockRowStatement(env: CloudEnv, row: { userId: string | null; githubUserId: number | null; card: string | null; reason: string; now: number }): D1PreparedStatement {
  return env.DB.prepare("insert into cloud_blocks (user_id, github_user_id, card_fingerprint, reason, created_at) values (?, ?, ?, ?, ?)")
    .bind(row.userId, row.githubUserId, row.card, row.reason, row.now);
}

/**
 * Blocks an account (see the top of this file). Safe to repeat: a second
 * block adds no rows and stops whatever still runs. A provider failure on one
 * computer is counted and left to the tick. The block rows, the abuse row and
 * the safety event are written before Stripe is called, so a Stripe failure
 * loses none of them; it throws, and the owner can send the block again.
 * A deleted account is listed under its hash, never its ID, and so is one
 * with no row here that Clerk doesn't answer for: it is refused all the same.
 * One that Clerk no longer has but whose row isn't marked deleted keeps its
 * ID: its projects and computers are still read by it, and its deletion moves
 * the block (`accountDeletion.ts`).
 */
export async function blockAccount(env: CloudEnv, provider: CloudProvider | null, userId: string, reason: string, now: number, waitUntil?: CloudWaitUntil, options: { hardLock?: boolean; blockIp?: boolean } = {}): Promise<BlockSummary> {
  const gone = await deletedAccountKey(userId);
  const alreadyBlocked = await isCloudBlocked(env, userId);
  // The owner needs the current identity even if this user just changed email.
  forgetNotBlocked(userId);
  const { githubUserId, cards, emailHash, ipPrefixHash, unknown } = await identityOf(env, userId, gone, options.blockIp);
  const listedAs = unknown ? gone : await deletedKeyOf(env, userId) ?? userId;
  // An explicit owner `blockIp: true` must enforce a hard 7-day network block even when the
  // account already had a soft-only `blocked_email_domain%` row from signup/update.
  const ownerReason = reason.startsWith("blocked_email_domain") ? `owner_block:${reason}` : reason;
  await env.DB.batch([
    ...(!alreadyBlocked ? [
      blockRowStatement(env, { userId: listedAs, githubUserId, card: cards[0] ?? null, reason: ownerReason, now }),
      ...cards.slice(1).map((card) => blockRowStatement(env, { userId: listedAs, githubUserId: null, card, reason: ownerReason, now })),
    ] : []),
    env.DB.prepare(`
      update cloud_blocks
      set user_id = ?,
          email_hash = coalesce(?, email_hash),
          ip_prefix_hash = case when ? = 1 and ? is not null then ? else coalesce(?, ip_prefix_hash) end,
          reason = case when ? = 1 and ? is not null and reason like 'blocked_email_domain%' then ? else reason end,
          created_at = case when ? = 1 and ? is not null and reason like 'blocked_email_domain%' then ? else created_at end
      where user_id in (?, ?)
    `).bind(
      listedAs,
      emailHash,
      options.blockIp ? 1 : 0, ipPrefixHash, ipPrefixHash, ipPrefixHash,
      options.blockIp ? 1 : 0, ipPrefixHash, ownerReason,
      options.blockIp ? 1 : 0, ipPrefixHash, now,
      userId, gone,
    ),
    env.DB.prepare("update daex_git_tokens set revoked_at = ? where user_id = ? and revoked_at is null").bind(now, userId),
    ...(options.hardLock ? [env.DB.prepare("update daex_hosted_repos set hard_locked_at = ?, hard_lock_reason = ? where user_id = ?")
      .bind(now, reason, userId)] : []),
  ]);
  forgetNotBlocked(userId);
  // Timed and pull request wakes would only knock on stopped computers; they go.
  await env.DB.prepare("delete from cloud_wakes where user_id = ?").bind(userId).run();
  await env.DB.prepare("delete from cloud_pr_wakes where user_id = ?").bind(userId).run();
  await env.DB.prepare("delete from cloud_pr_wake_state where user_id = ?").bind(userId).run();
  await env.DB.prepare("delete from cloud_pr_wake_limits where user_id = ?").bind(userId).run();
  // Pull any live background cloud jobs (moves, frees, repo snapshots) forward
  // immediately so the runner sees the block and runs their undo cleanup.
  await env.DB.prepare(`
    update cloud_jobs
    set next_at = min(next_at, ?)
    where user_id = ? and state not in ('done', 'failed', 'cancelled') and step <> 'end'
  `).bind(now, userId).run();

  const computers = (await listComputers(env, userId)).filter((computer) => !isPendingId(computer.instance_id));
  let stopped = 0;
  let failed = 0;
  if (computers.length && !provider) {
    failed = computers.length;
    reportCloudFailure("cloud.block_no_provider", { userId });
  }
  if (provider) {
    for (const computer of computers) {
      try {
        await enforceBlockOnComputer(env, provider, computer, now);
        stopped += 1;
      } catch (error) {
        failed += 1;
        reportCloudFailure("cloud.block_stop_failed", { userId, instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
      }
    }
  }

  // Its ADE Cloud iPhone stops too: a phone token still drives it at NoMac otherwise.
  await stopAccountPhones(env, userId, now, "account_blocked").catch((error: unknown) => {
    reportCloudFailure("cloud.block_phone_stop_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  });
  // Live DAEX Cloud Verify runs and disposable sandboxes stop and destroy immediately on block.
  await env.DB.batch([
    env.DB.prepare(`
      update cloud_verify_runs
      set status = 'cancelled', error = ?1, ${finalizeVerifyStepsSql("?2", "cancelled")}, ${CHARGE_ENDED_RUN_SQL.replace("?", "?2")}, ended_at = ?2, updated_at = ?2
      where user_id = ?3 and status in ('queued', 'running')
    `).bind(ACCOUNT_BLOCKED_MESSAGE, now, userId),
    ...settleUserVerifyCreditsStatements(env, userId, now),
  ]).catch((error: unknown) => {
    reportCloudFailure("cloud.block_verify_cancel_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  });
  await destroyAccountVerifyRunners(env, provider, userId, now).catch((error: unknown) => {
    reportCloudFailure("cloud.block_verify_runner_destroy_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  });

  const account = await env.DB.prepare("select user_id, stripe_subscription_id, stripe_customer_id from cloud_accounts where user_id = ?")
    .bind(userId).first<Pick<AccountRow, "user_id" | "stripe_subscription_id" | "stripe_customer_id">>();
  // Its plan subscriptions end (every one its customer holds for it). A Stripe failure is thrown after the report,
  // and the block sent again only retries the cancel.
  let cancelled = 0;
  let billingFailure: unknown = null;
  let compFailure: unknown = null;
  if (account) {
    // End any owner-gifted plan and cancel any Stripe subscription independently so one failure never blocks the other or the block report.
    try {
      await applyCloudCompChange(env, userId, { compPlan: null }, now);
    } catch (error) {
      compFailure = error;
      reportCloudFailure("cloud.block_comp_clear_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
    }
    try {
      cancelled = await cancelAccountSubscription(env, account, now, "blocked_account");
    } catch (error) {
      billingFailure = error;
    }
  }
  const subscriptionCancelled = cancelled > 0;
  if (!alreadyBlocked) {
    await reportCloudAbuse(env, "account_blocked", listedAs, { reason, computers: computers.length, stopped, failed, subscriptionCancelled, billingFailed: billingFailure != null || compFailure != null }, now);
    captureCloudSafety(env, waitUntil, listedAs, "blocked", "block", now);
  }
  if (billingFailure) throw billingFailure;
  if (compFailure) throw compFailure;
  return { computers: computers.length, stopped, failed, subscriptionCancelled, alreadyBlocked, networkBlocked: ipPrefixHash != null };
}

/**
 * Takes the account off the block list. Its computers get the internet back
 * but stay stopped (the person starts them). A cancelled plan stays cancelled.
 * A deleted account's block is under its hash (`accountDeletion.ts`) and still
 * covers its email and network, so that one goes too.
 */
export async function unblockAccount(env: CloudEnv, provider: CloudProvider | null, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<{ removed: number; reopened: number }> {
  const who = await deletedKeyOf(env, userId) ?? userId;
  const [removed] = await env.DB.batch([
    env.DB.prepare("delete from cloud_blocks where user_id in (?, ?)").bind(userId, await deletedAccountKey(userId)),
    env.DB.prepare("update daex_hosted_repos set hard_locked_at = null, hard_lock_reason = null where user_id = ?").bind(userId),
  ]);
  let reopened = 0;
  if (provider) {
    // One that fails keeps its deny marks: the minute tick tries it again.
    for (const computer of (await listComputers(env, userId)).filter((row) => !isPendingId(row.instance_id))) {
      if (await reopenComputer(env, provider, computer, now)) reopened += 1;
    }
  }
  logCloud("cloud.account_unblocked", { userId, removed: removed.meta.changes ?? 0, reopened });
  captureCloudSafety(env, waitUntil, who, "unblocked", "unblock", now);
  return { removed: removed.meta.changes ?? 0, reopened };
}

/* ---- The owner routes ---- */

export const isCloudOwnerRequest = (path: string): boolean =>
  path === OWNER_BLOCK_PATH || path === OWNER_UNBLOCK_PATH || path === OWNER_PHONE_BETA_PATH || path === OWNER_ACCOUNT_PATH || path === OWNER_COMPS_PATH || path === OWNER_SETTINGS_PATH || path === OWNER_AB_PATH || path === OWNER_AD_PRICE_PATH || path === OWNER_MAC_TESTERS_PATH || path === OWNER_MAC_TEMPLATE_PATH || path === OWNER_LEDGER_PATH || path === OWNER_PROMO_PATH || path === OWNER_UPSTREAM_PATH;

/** Compares the bearer with `CLOUD_OWNER_TOKEN` in constant time (both hashed first, so length leaks nothing). */
async function ownerTokenMatches(env: Pick<CloudEnv, "CLOUD_OWNER_TOKEN">, request: Request): Promise<boolean | null> {
  const expected = env.CLOUD_OWNER_TOKEN?.trim();
  if (!expected) return null;
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!given) return false;
  const [left, right] = await Promise.all([sha256Hex(given), sha256Hex(expected)]);
  return constantTimeEqual(left, right);
}

/**
 * Takes one GitHub account or card off the block list. A blocked account's
 * own row only loses that column (the account stays blocked); a row that
 * blocked identities alone goes once it names none. How many rows changed.
 */
async function unblockIdentity(env: CloudEnv, column: "github_user_id" | "card_fingerprint", value: number | string): Promise<number> {
  const [cleared] = await env.DB.batch([
    env.DB.prepare(`update cloud_blocks set ${column} = null where ${column} = ?`).bind(value),
    env.DB.prepare("delete from cloud_blocks where user_id is null and github_user_id is null and card_fingerprint is null"),
  ]);
  return cleared?.meta.changes ?? 0;
}

const textField = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : null;

/**
 * `POST /cloud/owner/block` and `/cloud/owner/unblock`. Matched before the
 * account sign-in (the owner's token is the proof), so an account bearer
 * can never reach them. 503 while `CLOUD_OWNER_TOKEN` is unset.
 */
export async function handleCloudOwnerRequest(request: Request, env: CloudEnv, path: string, deps: { provider: CloudProvider | null; now: number; waitUntil?: CloudWaitUntil }): Promise<Response> {
  if (request.method !== "POST") return fail("not_found", "DAEX Cloud has no such route.", 404);
  const allowed = await ownerTokenMatches(env, request);
  if (allowed == null) return fail("unavailable", "The owner routes aren't set up.", 503);
  if (!allowed) {
    logCloud("cloud.owner_route_refused", { path });
    return fail("unauthorized", "That owner token isn't valid.", 401);
  }
  const body = await readJson(request);
  if (!body) return fail("bad_request", "That request could not be read.", 400);
  // The ADE Cloud iPhone's beta list (`phoneBeta.ts`).
  if (path === OWNER_PHONE_BETA_PATH) return handleOwnerPhoneBeta(env, body, deps.now);
  // The account test tool, gifted plans, bonus credits, and instant switches (`ownerAccounts.ts`).
  if (path === OWNER_ACCOUNT_PATH) return handleOwnerAccount(env, body, deps.now, deps.waitUntil);
  if (path === OWNER_COMPS_PATH) return handleOwnerComps(env);
  if (path === OWNER_SETTINGS_PATH) return handleOwnerSettings(env, body, deps.now);
  if (path === OWNER_AB_PATH) return handleOwnerAb(env, body, deps.now);
  if (path === OWNER_AD_PRICE_PATH) return handleOwnerAdPrice(env, body, deps.now);
  // The DAEX Cloud Mac's testers (`macSwitch.ts`): one taken off has their Macs stopped, their drives kept.
  if (path === OWNER_MAC_TESTERS_PATH) return handleOwnerMacTesters(env, body, deps.now, (userId) => stopAccountMacs(env, userId, deps.now));
  // The Mac's template drive and DAEX release per channel (`infra/ade-cloud-mac/`).
  if (path === OWNER_MAC_TEMPLATE_PATH) return handleOwnerMacTemplate(env as CloudEnv, body, deps.now);
  // Opt-in Agent Friction & Feedback Ledger (`agentLedger/routes.ts`).
  if (path === OWNER_LEDGER_PATH) return handleOwnerLedger(env, body, deps.now);
  // Promo codes: their credits, on/off switch and cap (`promoCodes.ts`).
  if (path === OWNER_PROMO_PATH) return handleOwnerPromo(env, body, deps.now);
  // DAEX Upstream: its testers and its approved projects (`upstream.ts`).
  if (path === OWNER_UPSTREAM_PATH) return handleOwnerUpstream(env, body, deps.now);
  const userId = textField(body.userId, 200);
  const githubUserId = typeof body.githubUserId === "number" && Number.isSafeInteger(body.githubUserId) && body.githubUserId > 0 ? body.githubUserId : null;
  const cardFingerprint = textField(body.cardFingerprint, 100);
  const emailDomain = body.emailDomain !== undefined ? normalizeEmailDomain(body.emailDomain) : null;
  if (body.emailDomain !== undefined && !emailDomain) return fail("bad_request", "That emailDomain isn't valid.", 400);
  if (!userId && githubUserId == null && !cardFingerprint && !emailDomain) return fail("bad_request", "Name a userId, githubUserId, cardFingerprint or emailDomain.", 400);
  const { provider, now, waitUntil } = deps;

  if (path === OWNER_UNBLOCK_PATH) {
    const account = userId ? await unblockAccount(env, provider, userId, now, waitUntil) : null;
    let identities = 0;
    if (githubUserId != null) identities += await unblockIdentity(env, "github_user_id", githubUserId);
    if (cardFingerprint) identities += await unblockIdentity(env, "card_fingerprint", cardFingerprint);
    const domainResult = emailDomain ? await setBlockedEmailDomain(env, emailDomain, false, now) : null;
    return json({ ok: true, account, identitiesRemoved: identities, ...(domainResult ? { emailDomain: domainResult.domain, blockedDomains: domainResult.domains } : {}) });
  }

  const reason = textField(body.reason, MAX_REASON) ?? "owner";
  const account = userId ? await blockAccount(env, provider, userId, reason, now, waitUntil, { blockIp: body.blockIp === true, hardLock: body.hardLock === true }) : null;
  // A GitHub account or card alone: refused on any account that brings it from now on.
  if (githubUserId != null || cardFingerprint) {
    await blockRowStatement(env, { userId: null, githubUserId, card: cardFingerprint, reason, now }).run();
    await reportCloudAbuse(env, "identity_blocked", null, { github: githubUserId != null, card: cardFingerprint != null, reason }, now);
  }
  const domainResult = emailDomain ? await setBlockedEmailDomain(env, emailDomain, true, now) : null;
  if (domainResult?.changed) {
    await reportCloudAbuse(env, "email_domain_blocked", null, { domain: domainResult.domain, reason }, now);
  }
  return json({ ok: true, account, ...(domainResult ? { emailDomain: domainResult.domain, blockedDomains: domainResult.domains } : {}) });
}
