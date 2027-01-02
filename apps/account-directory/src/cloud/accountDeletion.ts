import { deleteAccountPhone } from "./phones";
import { voiceAccountDeletionStatements } from "../daexVoiceLedger";
import { purgeRelayAccountData, type RelayAccountPurgeEnv } from "../activityRelay";
import { deleteAllAccountChats } from "./chats";
import { deleteAccountLaunches } from "./launches";
import { deleteAccountAutomations } from "./automations";
import { createComputerProvider } from "./computerProvider";
import { forgetAccountMacs } from "./macProvider";
import { deleteAccountRepoSnapshots } from "./repoSnapshots";
import { CLOUD_REFERRAL_FRIEND_REASON, CLOUD_REFERRAL_REFERRER_REASON } from "./contract";
import { deletedAccountKey } from "./deletedAccount";
import { deleteScoutTexts } from "./scoutTexts";
import { deleteVerifyStatements } from "./verify";
import { destroyAccountVerifyRunners } from "./verifyCloudRunner";
import {
  isPendingId,
  listComputers,
  type AccountRow,
  type CloudEnv,
} from "./store";
import { deleteThroughGate } from "./deleteGate";

/**
 * Everything ADE Cloud holds for an account being deleted (Clerk `user.deleted`):
 * the plan, its computers, its timed wakes, its lanes without a computer and
 * its saved chats, and then the account's vault and settings on the push
 * relay. A throw means Clerk delivers again, and each step is safe to repeat.
 * A create still running keeps its reservation: the computer it makes is
 * adopted, then the minute cron deletes it because `deleted_at` is set.
 */
export async function deleteCloudAccount(
  env: Pick<CloudEnv, "DB" | "CLOUD_CHATS" | "AGENT37_API_KEY" | "STRIPE_SECRET_KEY" | "NOMAC_API_KEY" | "REVYL_PARTNER_API_KEY" | "CLOUD_PHONE_ACCESS"> & RelayAccountPurgeEnv,
  userId: string,
): Promise<void> {
  const now = Date.now();
  const account = await env.DB.prepare("select user_id from cloud_accounts where user_id = ?").bind(userId).first<Pick<AccountRow, "user_id">>();
  if (account) {
    // First, so anything that lands while the rest runs is cleaned up too. Its subscriptions end in their own step,
    // after this one (`cancelDeletedAccountBilling`), so Stripe never holds back the data and the computers.
    await env.DB.prepare("update cloud_accounts set deleted_at = coalesce(deleted_at, ?), comp_plan = null, comp_until = null, comp_note = null, comp_granted_at = null where user_id = ?").bind(now, userId).run();
  }

  const real = (await listComputers(env, userId)).filter((computer) => !isPendingId(computer.instance_id));
  if (real.length) {
    // The router: a Mac goes with its drive at NoMac, every other computer at Agent 37.
    const provider = createComputerProvider(env as CloudEnv);
    if (!provider) throw new Error("no_provider_key");
    for (const computer of real) {
      const gone = await deleteThroughGate(env as CloudEnv, provider, computer, { who: "system", reason: "account_deleted" }, { ask: { at: now, save: "none" } });
      if (!gone.ok) throw new Error(gone.code);
    }
  }
  // Any Mac drive still kept under the account's label (a Mac closed earlier whose drive delete failed).
  // The Worker's whole env reaches here (`accountErasure.ts`), as the router needs.
  if (env.NOMAC_API_KEY?.trim()) await forgetAccountMacs(env as CloudEnv, userId, now);
  // Per-repo warm snapshots: delete every Agent 37 snapshot template, any lingering fork, and D1 rows.
  // A transient provider outage must not block clearing the rest of the account; thrown at the end so Clerk retries cleanly.
  let snapshotFailure: unknown = null;
  try {
    await deleteAccountRepoSnapshots(env, createComputerProvider(env as CloudEnv), userId, now);
  } catch (error) {
    snapshotFailure = error;
  }
  // Disposable DAEX Cloud Verify sandboxes: destroy any live boxes before deleting their rows.
  let verifyRunnerFailure: unknown = null;
  try {
    await destroyAccountVerifyRunners(env as CloudEnv, createComputerProvider(env as CloudEnv), userId, now);
  } catch (error) {
    verifyRunnerFailure = error;
  }

  // The ADE Cloud iPhone's saved states, replays and workspace at NoMac, and the beta list.
  // NoMac being down must not hold back the rest: its failure is thrown at the end, so Clerk's
  // retry runs it again (it lists the phones at NoMac by the account's label, not from D1).
  let phoneFailure: unknown = null;
  try {
    await deleteAccountPhone(env, userId);
  } catch (error) {
    phoneFailure = error;
  }
  // Texting a scout: the phone's seat at Photon, then its rows. Photon being down is thrown at the end, for Clerk's retry.
  let textsFailure: unknown = null;
  try {
    await deleteScoutTexts(env as CloudEnv, userId);
  } catch (error) {
    textsFailure = error;
  }
  // Consolidate all independent account-scoped table deletes into one D1 batch (replacing 9 separate write RTTs).
  await env.DB.batch([
    env.DB.prepare("delete from cloud_wakes where user_id = ?").bind(userId),
    // The topics that wake a computer at rest, the Linear workspaces checked for them, their state, and the request counts of the Linear and Jira reads.
    env.DB.prepare("delete from cloud_event_wakes where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_idle_email_tries where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_linear_orgs where user_id = ?").bind(userId),
    // The repositories checked for its computers' `github-repo` topics.
    env.DB.prepare("delete from cloud_github_repo_checks where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_event_wake_state where user_id = ?").bind(userId),
    // The pull requests the server watched for its computers at rest (repository names and numbers).
    env.DB.prepare("delete from cloud_pr_wakes where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_pr_wake_state where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_pr_wake_limits where user_id = ?").bind(userId),
    // Status-menu facts of any computer whose close above left them (they carry no user id).
    env.DB.prepare("delete from cloud_instance_events where instance_id in (select instance_id from cloud_computers where user_id = ?)").bind(userId),
    env.DB.prepare("delete from cloud_computer_activity where instance_id in (select instance_id from cloud_computers where user_id = ?)").bind(userId),
    env.DB.prepare("delete from cloud_computer_update_meta where instance_id in (select instance_id from cloud_computers where user_id = ?)").bind(userId),
    env.DB.prepare("delete from cloud_wake_guards where instance_id in (select instance_id from cloud_computers where user_id = ?)").bind(userId),
    env.DB.prepare("delete from cloud_request_windows where user_id = ?").bind(userId),
    // Sealed Linear grants that wait for their publish.
    env.DB.prepare("delete from cloud_linear_renewals where user_id = ?").bind(userId),
    // Lane names, repository origins and branches of lanes whose computer is gone.
    env.DB.prepare("delete from cloud_lanes_without_computer where user_id = ?").bind(userId),
    ...["cloud_lane_archives", "cloud_computer_saves", "cloud_delete_asks"].map((table) => env.DB.prepare(`delete from ${table} where user_id = ?`).bind(userId)),
    // The account lane index: every machine's lane names, branches and PR numbers.
    env.DB.prepare("delete from account_lane_index where user_id = ?").bind(userId),
    env.DB.prepare("delete from account_lane_index_state where user_id = ?").bind(userId),
    // The model picker's favorites (model ids only).
    env.DB.prepare("delete from account_model_favorites where user_id = ?").bind(userId),
    // DAEX Upstream: the issues it started, its monthly credits and its place on the testers list. The pull requests are the person's own, on GitHub.
    env.DB.prepare("delete from cloud_upstream_tasks where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_upstream_credits where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_upstream_testers where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_mac_testers where user_id = ?").bind(userId),
    // DAEX Verify: its settings, reviews, findings and learned rules (keep runner rows on transient delete failure so retry/reaper cleans up).
    ...deleteVerifyStatements(env, userId, { keepRunners: verifyRunnerFailure !== null }),
    // The spend cap's counted turns (repository addresses, providers, costs) and day counts.
    env.DB.prepare("delete from account_spend_turns where user_id = ?").bind(userId),
    env.DB.prepare("delete from account_spend_days where user_id = ?").bind(userId),
    // Project delete jobs and repository setup size/disk overrides.
    env.DB.prepare("delete from cloud_project_deletes where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_repo_sizes where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_repo_disks where user_id = ?").bind(userId),
  ]);
  // Saved chats, their queued messages, CLI and shell copies, Git summaries and fork capsules, then the key.
  await deleteAllAccountChats(env, userId);
  // Launch facts (first messages, lane names) and their files.
  await deleteAccountLaunches(env, userId);
  // Automations on ADE Cloud (their prompts and names) and their run history.
  await deleteAccountAutomations(env, userId);
  // The invite link stops working and the computers it was seen on go. The free-plan
  // claim stays (re-making the account must not give the computer's free hours again),
  // and so do referral rows and earned-hour grants (the referral cap and the friends'
  // rewards are counted from them), each re-keyed to a hash so none names the person.
  const gone = await deletedAccountKey(userId);
  const movedMeters = `user_id = ? and source not in (select phone_id from cloud_phones where user_id = ?)
    and not (source like 'workspace:%' and exists (select 1 from cloud_phone_revyl where user_id = ?))`;
  await env.DB.batch([
    env.DB.prepare("delete from cloud_invite_codes where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_account_computers where user_id = ?").bind(userId),
    // The GitHub account's claim stays too, for the same reason. The hash holds one of each: one that a sign-in token still
    // valid made after an earlier run (a second computer) goes, so it can't fail the whole batch.
    ...[["cloud_free_plan_claims", "user_id"], ["cloud_free_github_claims", "user_id"], ["cloud_referrals", "friend_user_id"]].flatMap(([table, column]) => [
      env.DB.prepare(`update or ignore ${table} set ${column} = ? where ${column} = ?`).bind(gone, userId),
      env.DB.prepare(`delete from ${table} where ${column} = ?`).bind(userId),
    ]),
    // So do the keyed hashes of its networks, or deleting accounts would empty a crowded network and hide a sign-up burst.
    // Each keeps its own time, so it still goes after its week (`pruneUnverifiedSpend`, `pruneSignupIps`). A network the
    // hash already has (a request that landed after an earlier run) takes the later time. `eraseHosted` moved the unverified ones.
    env.DB.prepare(`
      insert into cloud_free_ip_accounts (ip_prefix_hash, user_id, seen_at, counts)
      select ip_prefix_hash, ?, seen_at, counts from cloud_free_ip_accounts where user_id = ?
      on conflict (ip_prefix_hash, user_id) do update set seen_at = max(seen_at, excluded.seen_at),
        counts = case when excluded.seen_at >= seen_at then excluded.counts else counts end
    `).bind(gone, userId),
    env.DB.prepare("delete from cloud_free_ip_accounts where user_id = ?").bind(userId),
    env.DB.prepare("update or replace cloud_signup_ips set user_id = ? where user_id = ?").bind(gone, userId),
    env.DB.prepare("update or ignore cloud_signup_email_hashes set user_id = ? where user_id = ?").bind(gone, userId),
    env.DB.prepare("delete from cloud_signup_email_hashes where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_signup_burst_holds where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_timer_idle where user_id = ?").bind(userId),
    // The addresses its computers joined from (`newDeviceEmail.ts`).
    env.DB.prepare("delete from cloud_quiet_sign_ins where user_id = ?").bind(userId),
    // Safety (`safety.ts`): a card's free unlock and a block stay, so a re-made account can't use the card or come back
    // unblocked, by its email or from the blocked network; abuse events and owner alerts stay for the owner. All re-keyed to the hash.
    env.DB.prepare("update cloud_free_card_claims set user_id = ? where user_id = ?").bind(gone, userId),
    env.DB.prepare("update cloud_blocks set user_id = ? where user_id = ?").bind(gone, userId),
    // The ADE Cloud iPhone's phones stay for the cost report, under the hash, and none counts as running
    // (`deleteAccountPhone` stopped them at NoMac above, or does on the retry).
    // Until NoMac's cleanup succeeded they stay under the account, so Clerk's retry still finds them.
    env.DB.prepare("update cloud_phones set user_id = ?, state = 'ended', stop_at = null, ended_at = coalesce(ended_at, ?) where user_id = ? and ? = 0").bind(gone, Date.now(), userId, phoneFailure ? 1 : 0),
    // How much of each charge the spending backstop has counted (`spendStatements`) goes with them, so a late bill adds only
    // the rest. A phone, or a Revyl workspace, still under the account ID (its cleanup failed) keeps its own there.
    env.DB.prepare(`
      insert into cloud_unverified_meters (user_id, kind, source, micros, updated_at)
      select ?, kind, source, micros, updated_at from cloud_unverified_meters where ${movedMeters}
      on conflict (user_id, kind, source) do update set micros = max(micros, excluded.micros), updated_at = max(updated_at, excluded.updated_at)
    `).bind(gone, userId, userId, userId),
    env.DB.prepare(`delete from cloud_unverified_meters where ${movedMeters}`).bind(userId, userId, userId),
    // Revyl's build charges (`recordRevylDayCosts`, read once more before the workspace was disconnected) stay for the
    // cost report under the hash; a day the hash already has (a retried deletion) keeps the higher read.
    env.DB.prepare(`
      insert into cloud_revyl_days (user_id, day, cost_micros, free, read_at)
      select ?, day, cost_micros, free, read_at from cloud_revyl_days where user_id = ?
      on conflict (user_id, day) do update set cost_micros = max(cloud_revyl_days.cost_micros, excluded.cost_micros), read_at = excluded.read_at
    `).bind(gone, userId),
    env.DB.prepare("delete from cloud_revyl_days where user_id = ?").bind(userId),
    // Its builds (settled in `deleteAccountPhone`): what they cost is in `cloud_revyl_days` above, so they go.
    env.DB.prepare("delete from cloud_phone_builds where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_phone_build_cache where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_phone_app_uploads where user_id = ?").bind(userId),
    // Which chat drove which phone (`cloud_phone_chats`): the person's own, so it goes.
    env.DB.prepare("delete from cloud_phone_chats where user_id = ?").bind(userId),
    // The Stripe backstop's row (`cloud_stripe_backstop`): its Checkout time and next look.
    env.DB.prepare("delete from cloud_stripe_backstop where user_id = ?").bind(userId),
    // These two name accounts in their text too: an event's details (another account's, when a card was used on both), an
    // alert's key.
    env.DB.prepare(`update cloud_abuse_events set user_id = case when user_id = ?2 then ?1 else user_id end, detail_json = replace(detail_json, ?2, ?1)
      where user_id = ?2 or instr(detail_json, ?2)`).bind(gone, userId),
    env.DB.prepare(`update or replace cloud_owner_alerts set user_id = case when user_id = ?2 then ?1 else user_id end, alert_key = replace(alert_key, ?2, ?1)
      where user_id = ?2 or instr(alert_key, ?2)`).bind(gone, userId),
    env.DB.prepare("delete from cloud_cpu_reports where user_id = ?").bind(userId),
    // Sponsored cards (`gravity.ts`): the answer, the watch rows, the cards, the format. The account's day counts go; the totals stay.
    env.DB.prepare("delete from cloud_sponsored_consent where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_sponsored_testers where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_sponsored_viewers where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_sponsored_turns where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_sponsored_formats where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_sponsored_days where user_id = ?").bind(userId),
    // ADE Free Models (`freeModels.ts`): the answer, where the person watched from, the chats served, the no-cards meter.
    env.DB.prepare("delete from cloud_free_model_consent where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_free_model_viewers where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_free_model_chats where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_free_model_meters where user_id = ?").bind(userId),
    // What DAEX's own key spent on it stays for the cost report, under the hash. So do its running calls' holds, whole:
    // they keep their room in the day of every account, and each settles there to its real cost (`freeModelsBar.ts` `settleHold`).
    env.DB.prepare(`insert into cloud_free_model_spend (day, user_id, micros, calls)
      select day, ?1, micros, calls from cloud_free_model_spend where user_id = ?2
      on conflict (day, user_id) do update set micros = micros + excluded.micros, calls = calls + excluded.calls`).bind(gone, userId),
    env.DB.prepare("delete from cloud_free_model_spend where user_id = ?").bind(userId),
    env.DB.prepare("update cloud_free_model_holds set user_id = ? where user_id = ?").bind(gone, userId),
    // Pricing v3 (`adPrice.ts`): the proofs and what decides each computer's and phone's price.
    env.DB.prepare("delete from cloud_ad_proofs where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_cli_activity where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_ad_targets where user_id = ?").bind(userId),
    // Shared-runner membership proofs (`runnerMembership.ts`).
    env.DB.prepare("delete from cloud_runner_memberships where user_id = ?").bind(userId),
    // The owner's change log of the account test tool (`ownerAccounts.ts`).
    env.DB.prepare("delete from cloud_owner_log where user_id = ?").bind(userId),
    env.DB.prepare("update cloud_referrals set referrer_user_id = ? where referrer_user_id = ?").bind(gone, userId),
    env.DB.prepare("update or replace cloud_earned_hours set user_id = ? where user_id = ?").bind(gone, userId),
    // A referral grant's reference is the friend's account.
    env.DB.prepare(`update or replace cloud_earned_hours set reference = ? where reference = ? and reason in ('${CLOUD_REFERRAL_REFERRER_REASON}', '${CLOUD_REFERRAL_FRIEND_REASON}')`).bind(gone, userId),
    // Promo codes (`promoCodes.ts`): a code not paid yet goes with the account, which frees its use under the cap. A paid
    // one and the computers it paid on stay under the hash, so a re-made account on the same computer isn't paid again.
    env.DB.prepare("delete from cloud_promo_redemptions where user_id = ? and state <> 'paid'").bind(userId),
    env.DB.prepare("update cloud_promo_redemptions set user_id = ? where user_id = ?").bind(gone, userId),
    env.DB.prepare("update cloud_promo_computers set user_id = ? where user_id = ?").bind(gone, userId),
    // Keep computer_hash on survey reward claims so deleting and recreating an account cannot re-claim on the same computer.
    env.DB.prepare("update cloud_survey_rewards set user_id = ? where user_id = ?").bind(gone, userId),
  ]);

  await forgetDeletedAccountComputers(env, userId);

  // Last, after the computers: a cloud computer still running holds the
  // account's session and could write its sign-ins back into the vault.
  const relay = await purgeRelayAccountData(env, userId);
  if (!relay.ok) throw new Error(`relay_purge_failed: ${relay.reason}`);
  if (snapshotFailure) throw snapshotFailure;
  if (verifyRunnerFailure) throw verifyRunnerFailure;
  if (phoneFailure) throw phoneFailure;
  if (textsFailure) throw textsFailure;
}

/**
 * The rest of a deleted account's machines and computers. These go: the
 * machine list (names, addresses, folder paths, hardware hashes, device
 * keys), its revocations and pairing grants, the jobs, the bonus days, and
 * the computers' power, delete and idle-cleanup logs. Each deleted
 * computer's row and the daily usage and cost rows stay for the cost report
 * and the provider's late usage (`cron.ts` reconcile), re-keyed to the hash
 * with the names cleared.
 *
 * A computer not deleted yet (a create that still ran) keeps the account ID
 * and its day rows until the minute cron deletes it; the cron runs this
 * again then, and so does each repeat of the deletion (`accountErasure.ts`),
 * which also finds rows a tick wrote after an earlier run. The logs go by
 * account, so a log a racing tick wrote for a computer already re-keyed goes
 * too. The `cloud_accounts` row stays under the account ID, marked deleted: a
 * sign-in token still valid must find it, so the computer it makes is deleted
 * too. Safe to repeat.
 */
export async function forgetDeletedAccountComputers(env: Pick<CloudEnv, "DB">, userId: string): Promise<void> {
  const gone = await deletedAccountKey(userId);
  const liveComputers = "select instance_id from cloud_computers where user_id = ? and deleted_at is null";
  await env.DB.batch([
    env.DB.prepare("delete from machines where user_id = ?").bind(userId),
    env.DB.prepare("delete from revoked_machines where user_id = ?").bind(userId),
    env.DB.prepare("delete from machine_wipes where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_runner_memberships where user_id = ?").bind(userId),
    env.DB.prepare("delete from machine_pairing_grants where user_id = ?").bind(userId),
    // Hidden machines, and the sign-in grants kept for Remove: Clerk ends every
    // grant of a user it deletes, so they go without a revoke call.
    env.DB.prepare("delete from forgotten_machines where user_id = ?").bind(userId),
    env.DB.prepare("delete from machine_grants where user_id = ?").bind(userId),
    env.DB.prepare("delete from clerk_session_checks where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_jobs where user_id = ?").bind(userId),
    env.DB.prepare(`
      insert into jev_bonus_days (day, user_id, count)
      select day, ?, count from jev_bonus_days where user_id = ?
      on conflict (day, user_id) do update set count = count + excluded.count
    `).bind(gone, userId),
    env.DB.prepare("delete from jev_bonus_days where user_id = ?").bind(userId),
    ...voiceAccountDeletionStatements(env.DB, userId),
    env.DB.prepare("delete from cloud_power_log where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_delete_log where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_computer_moves where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_idle_cleanup_log where user_id = ?").bind(userId),
    env.DB.prepare(`update cloud_computer_days set user_id = ? where user_id = ? and instance_id not in (${liveComputers})`).bind(gone, userId, userId),
    env.DB.prepare(`update cloud_mac_sessions set user_id = ? where user_id = ? and instance_id not in (${liveComputers})`).bind(gone, userId, userId),
    // Keyed by account and day: a day the hash already has (written by a late computer after an
    // earlier run) takes the higher peak, then the account's own rows go.
    env.DB.prepare(`
      insert into cloud_disk_days (user_id, day, peak_gb, largest_gb, plan_gb, billable, free)
      select ?, day, peak_gb, largest_gb, plan_gb, billable, free from cloud_disk_days where user_id = ?
      on conflict (user_id, day) do update set peak_gb = max(peak_gb, excluded.peak_gb),
        largest_gb = max(coalesce(largest_gb, 0), coalesce(excluded.largest_gb, 0)), free = min(free, excluded.free)
    `).bind(gone, userId),
    env.DB.prepare("delete from cloud_disk_days where user_id = ?").bind(userId),
    // The daily report writes no row for a deleted account, so a day here never meets one under the hash;
    // `or ignore` only keeps a clash from failing the whole deletion.
    env.DB.prepare("update or ignore cloud_account_days set user_id = ? where user_id = ?").bind(gone, userId),
    env.DB.prepare("delete from cloud_account_days where user_id = ?").bind(userId),
    // A deleted computer's bot/runner links go: they hold the account ID, and only live computers' count.
    env.DB.prepare("delete from cloud_bot_computers where user_id = ? and instance_id not in (" + liveComputers + ")").bind(userId, userId),
    env.DB.prepare("delete from cloud_chat_runners where user_id = ? and instance_id not in (" + liveComputers + ")").bind(userId, userId),
    env.DB.prepare("delete from cloud_computer_sign_ins where user_id = ? and instance_id not in (" + liveComputers + ")").bind(userId, userId),
    // A deleted Mac's row goes at its delete already; any left (a write that came with the delete) goes here.
    env.DB.prepare("delete from cloud_macs where computer_id in (select instance_id from cloud_computers where user_id = ? and deleted_at is not null)").bind(userId),
    // Last: the day rows above tell the live computers by the account ID.
    env.DB.prepare(`
      update cloud_computers set user_id = ?, name = null, machine_key = null, request_id = null, moving_from = null,
        update_error = null, ade_features = null, net_asn = null
      where user_id = ? and deleted_at is not null
    `).bind(gone, userId),
    env.DB.prepare("update cloud_accounts set test_note = null, plan_cleanup_choice_json = null, plan_cleanup_result_json = null, plan_cleanup_warned_json = null where user_id = ?").bind(userId),
  ]);
}
