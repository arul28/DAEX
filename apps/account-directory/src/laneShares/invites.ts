import { UNREADABLE_REQUEST_MESSAGE, fail, json } from "../cloud/http";
import { deliverLaneShareInviteEmail } from "../cloud/email";
import { clerkUserIdsFor } from "../cloud/phoneBeta";
import { boundedDisplayText } from "../../../worker-common/src/displayText";
import { logLaneShare } from "../logging";
import { utcDayKey } from "../sinkUtils";
import {
  LANE_SHARE_DAILY_EMAILS_GLOBAL,
  LANE_SHARE_DAILY_EMAILS_PER_RECIPIENT,
  LANE_SHARE_DAILY_INVITES_PER_GIVER,
  LANE_SHARE_INVITE_TTL_MS,
  LANE_SHARE_MAX_EMAILS_PER_INVITE,
  LANE_SHARE_GRANT_ID_PATTERN as GRANT_ID,
  LANE_SHARE_MAX_GUESTS_PER_LANE,
  LANE_SHARE_RESEND_INTERVAL_MS,
  laneShareInviteLink,
  type LaneShareEmailNotSentReason,
  type LaneShareInviteResponse,
  type LaneSharePreset,
  type LaneShareRisk,
} from "./contract";
import { budgetedClerkProfile } from "./clerkProfile";
import { hasGuestPushRelay, notifyLaneShareGuest, scheduleGuestPush } from "./guestPush";
import {
  fulfillKnockWithInvite,
  type InviteReceiverMatch,
  type LaneShareLinkOptions,
} from "./links";
import {
  badRequest,
  budgetedClerkAccount,
  claimClerkReadBudget,
  claimDay,
  clerkBudgetSpent,
  clerkUnavailable,
  COLUMNS,
  effectiveState,
  giverSubject,
  GITHUB_RECEIVER_PREFIX,
  giverView,
  GLOBAL_EMAIL_SUBJECT,
  isSyntheticAccountEmail,
  isUniqueViolation,
  type LaneShareEnv,
  LIVE_STATES,
  loadRow,
  MAX_GIVER_LABEL,
  newGrantId,
  notFound,
  ownsMachine,
  parseEmail,
  parseEndsAt,
  parseLabel,
  parseLaneId,
  parseMachineKey,
  parsePreset,
  parseRepoKey,
  parseRisk,
  readJsonBody,
  recipientSubject,
  refundDay,
  reload,
  settleLane,
  shareClosed,
  syntheticAccountEmail,
  type ShareRow,
} from "./shareRows";

/**
 * The invite routes of lane sharing: a new invite, its email, a check of a
 * share back, and a second invite to the same address.
 */

/**
 * Sends the invite email when every limit allows it. `giverClaimed` is true
 * when the caller already took this invite's slot of the giver's daily budget
 * (a new invite); a re-send takes its own.
 */
async function deliverInvite(
  env: LaneShareEnv,
  row: ShareRow,
  now: number,
  giverClaimed: boolean,
): Promise<{ sent: boolean; reason: LaneShareEmailNotSentReason | null }> {
  // Synthetic account-bound share-back invites carry no email address and are accepted by grant id.
  if (isSyntheticAccountEmail(row.receiver_email)) return { sent: false, reason: null };
  // A GitHub-bound invite has no address: the owner sends its link.
  if (row.receiver_email.startsWith(GITHUB_RECEIVER_PREFIX)) return { sent: false, reason: "no_address" };
  // No sender: nothing is claimed, and the invite works by its link.
  if (!env.RESEND_API_KEY?.trim()) return { sent: false, reason: "not_configured" };
  const day = utcDayKey(now);
  const toSubject = await recipientSubject(row.receiver_email);
  if (!giverClaimed && !(await claimDay(env, day, giverSubject(row.giver_user_id), LANE_SHARE_DAILY_INVITES_PER_GIVER))) {
    return { sent: false, reason: "rate_limited" };
  }
  const giveBackGiver = async () => {
    if (!giverClaimed) await refundDay(env, day, giverSubject(row.giver_user_id));
  };
  if (!(await claimDay(env, day, toSubject, LANE_SHARE_DAILY_EMAILS_PER_RECIPIENT))) {
    await giveBackGiver();
    return { sent: false, reason: "rate_limited" };
  }
  // The day's emails from every account together: past it the invite still works by its link.
  if (!(await claimDay(env, day, GLOBAL_EMAIL_SUBJECT, LANE_SHARE_DAILY_EMAILS_GLOBAL))) {
    await giveBackGiver();
    await refundDay(env, day, toSubject);
    logLaneShare({ event: "lane_share.refused", userId: row.giver_user_id, grantId: row.id, code: "global_email_cap" });
    return { sent: false, reason: "rate_limited" };
  }
  const giveBackShared = async () => {
    await refundDay(env, day, toSubject);
    await refundDay(env, day, GLOBAL_EMAIL_SUBJECT);
  };
  // One write claims this invite's send: two re-sends at once cannot both pass the interval.
  const claimed = await env.DB.prepare(`
    update lane_shares set invite_email_count = invite_email_count + 1, last_invite_email_at = ?
    where id = ? and state = 'pending' and invite_email_count < ? and (last_invite_email_at is null or last_invite_email_at <= ?)
    returning invite_email_count
  `).bind(now, row.id, LANE_SHARE_MAX_EMAILS_PER_INVITE, now - LANE_SHARE_RESEND_INTERVAL_MS).first<{ invite_email_count: number }>();
  if (!claimed) {
    await giveBackGiver();
    await giveBackShared();
    return { sent: false, reason: "rate_limited" };
  }
  // No project or lane label: they are the giver's free text, and an email
  // to an address the giver typed must not carry the giver's words.
  const outcome = await deliverLaneShareInviteEmail(env, {
    to: row.receiver_email,
    giverLabel: row.giver_label,
    link: laneShareInviteLink(row.id),
    idempotencyKey: `lane-share-invite:${row.id}:${claimed.invite_email_count}`,
  });
  if (outcome === "sent") return { sent: true, reason: null };
  // Keep the cooldown and budget spent on quota exhaustion or 4xx recipient
  // rejections so callers cannot loop failed Resend requests without throttling.
  if (outcome === "refused") return { sent: false, reason: "failed" };
  // Roll back the email counter/cooldown and budgets on transient 5xx/network
  // failure so a brief Resend blip does not lock out resends for 10 minutes.
  await env.DB.prepare(`
    update lane_shares
    set invite_email_count = case when invite_email_count > 0 then invite_email_count - 1 else 0 end,
        last_invite_email_at = ?
    where id = ? and last_invite_email_at = ?
  `).bind(row.last_invite_email_at, row.id, now).run().catch(() => {
    logLaneShare({ event: "lane_share.email_rollback_failed", userId: row.giver_user_id, grantId: row.id });
  });
  await giveBackGiver();
  await giveBackShared();
  return { sent: false, reason: outcome === "not_configured" ? "not_configured" : "failed" };
}

/** No email for an invite that turned active at once (the invitee had already knocked). */
const NO_EMAIL = { sent: false, reason: null } as const;
const MAX_EMAIL_PUSH_RECIPIENTS = 3;

/**
 * Best-effort push notification to the invited DAEX account. Never exposes
 * whether the email matched an account in the HTTP response, never includes
 * user-controlled lane labels in APNs lock-screen payloads, respects the
 * giver's hourly Clerk read budget, and never fails the invite on relay or
 * Clerk errors.
 */
async function notifyInvitedGuest(env: LaneShareEnv, row: ShareRow, knocked: boolean, now: number): Promise<void> {
  if (!hasGuestPushRelay(env)) return;
  const note = knocked
    ? { title: "Lane access approved", body: "Open DAEX to view this shared lane.", grantId: row.id }
    : { title: "Shared lane invite", body: "Someone shared a lane with you. Open DAEX to view.", grantId: row.id };
  if (row.receiver_user_id && row.receiver_user_id !== row.giver_user_id) {
    await notifyLaneShareGuest(env, row.receiver_user_id, note);
    return;
  }
  if (isSyntheticAccountEmail(row.receiver_email) || row.receiver_email.startsWith(GITHUB_RECEIVER_PREFIX)) return;
  if (!(await claimClerkReadBudget(env, row.giver_user_id, now))) return;
  let userIds: string[] | null;
  try {
    userIds = await clerkUserIdsFor(env, row.receiver_email);
  } catch {
    logLaneShare({
      event: "lane_share.guest_push_lookup_failed",
      userId: row.giver_user_id,
      grantId: row.id,
      code: "clerk_error",
    });
    return;
  }
  if (!userIds?.length) return;
  const targets = [...new Set(userIds.filter((candidate) => candidate && candidate !== row.giver_user_id))]
    .slice(0, MAX_EMAIL_PUSH_RECIPIENTS);
  for (const targetUserId of targets) {
    await notifyLaneShareGuest(env, targetUserId, note);
  }
}

/** A GitHub account the owner picked: GitHub's numeric id and a login (display only). */
function parseGithubReceiver(value: unknown): { id: string; login: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { id, login } = value as { id?: unknown; login?: unknown };
  const cleanId = typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id) : typeof id === "string" ? id.trim() : "";
  if (!/^[1-9][0-9]{0,19}$/.test(cleanId)) return null;
  if (typeof login !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) return null;
  return { id: cleanId, login };
}

// ---------------------------------------------------------------------------
// Handlers

export async function handleInvite(
  request: Request,
  env: LaneShareEnv,
  userId: string,
  now: number,
  options: Pick<LaneShareLinkOptions, "waitUntil"> = {},
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const github = body.receiverGithub === undefined ? null : parseGithubReceiver(body.receiverGithub);
  if (body.receiverGithub !== undefined && (!github || body.receiverEmail !== undefined || body.shareBackOf != null)) {
    return badRequest("That GitHub account isn't valid.");
  }
  const repoKey = parseRepoKey(body.repoKey);
  if (!repoKey) return badRequest("That project can't be shared: it needs a Git remote.");
  const machineKey = parseMachineKey(body.machineKey);
  const laneId = parseLaneId(body.laneId);
  if (!machineKey || !laneId) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const preset = parsePreset(body.preset);
  const risk = parseRisk(body.risk);
  if (!preset || !risk) return badRequest("That access level isn't one DAEX offers.");
  const endsAt = parseEndsAt(body.endsAt, now);
  if (endsAt === false) return badRequest("The end date must be in the future and within a year.");
  const projectLabel = parseLabel(body.projectLabel);
  const laneLabel = parseLabel(body.laneLabel);
  if (projectLabel === false || laneLabel === false) return badRequest(UNREADABLE_REQUEST_MESSAGE);

  let shareBackOf: string | null = null;
  let boundReceiverUserId: string | null = null;
  let receiverEmail: string | null = null;
  if (body.shareBackOf != null) {
    // Share-back resolves the target party directly from the active grant by
    // user id (never probing a caller-supplied email against the other user's
    // Clerk addresses, which would create an email-enumeration oracle).
    const checked = await checkShareBack(env, userId, body.shareBackOf, repoKey, now);
    if (checked instanceof Response) return checked;
    shareBackOf = checked.grantId;
    boundReceiverUserId = checked.otherUserId;
    receiverEmail = checked.receiverEmail;
  } else if (github) {
    receiverEmail = `${GITHUB_RECEIVER_PREFIX}${github.id}`;
  } else {
    receiverEmail = parseEmail(body.receiverEmail);
    if (!receiverEmail) return badRequest("That email address isn't valid.");
  }

  const giver = github ? await budgetedClerkProfile(env, userId, now) : await budgetedClerkAccount(env, userId, now);
  if (giver === "over_budget") return clerkBudgetSpent();
  if (!giver) return clerkUnavailable();
  if (github && "githubIds" in giver && (giver.githubIds as string[]).includes(github.id)) {
    logLaneShare({ event: "lane_share.refused", userId, code: "self_invite" });
    return fail("self_invite", "That's your own GitHub account. Invite someone else.", 400);
  }
  if (!boundReceiverUserId && giver.verifiedEmails.includes(receiverEmail)) {
    logLaneShare({ event: "lane_share.refused", userId, code: "self_invite" });
    return fail("self_invite", "That's your own email address. Invite someone else.", 400);
  }
  if (!(await ownsMachine(env, userId, machineKey))) {
    logLaneShare({ event: "lane_share.refused", userId, code: "unknown_machine" });
    return fail("unknown_machine", "That computer isn't on your DAEX account.", 400);
  }
  const giverLabel = boundedDisplayText(giver.displayName, MAX_GIVER_LABEL);
  const fields = { receiverEmail, repoKey, machineKey, laneId, preset, risk, endsAt: endsAt ?? null, projectLabel, laneLabel, giverLabel, githubLogin: github?.login ?? null };
  // Who the invite names, to find a knock of theirs already waiting on this lane.
  const match: InviteReceiverMatch = boundReceiverUserId
    ? { userId: boundReceiverUserId, email: null, github: null }
    : { userId: null, email: github ? null : receiverEmail, github };

  await settleLane(env, userId, laneId, now);
  const existing = (await existingForAddress(env, userId, laneId, receiverEmail))
    ?? (boundReceiverUserId ? await existingForUser(env, userId, laneId, boundReceiverUserId) : null);
  if (existing?.state === "active") return alreadyShared(userId, existing.id);
  if (existing) return refreshInvite(env, userId, existing, fields, now, shareBackOf, boundReceiverUserId, match, options);

  const day = utcDayKey(now);
  if (!(await claimDay(env, day, giverSubject(userId), LANE_SHARE_DAILY_INVITES_PER_GIVER))) {
    logLaneShare({ event: "lane_share.refused", userId, code: "invite_limit" });
    return fail("invite_limit", `You can send ${LANE_SHARE_DAILY_INVITES_PER_GIVER} lane invites a day. Try again tomorrow.`, 429);
  }
  const id = newGrantId();
  let inserted: number;
  try {
    // The guest count and the insert are one statement, so two invites at once cannot make a sixth guest.
    const result = await env.DB.prepare(`
      insert into lane_shares (id, giver_user_id, receiver_user_id, receiver_email, repo_key, machine_key, lane_id, giver_label,
        project_label, lane_label, preset, risk, state, invite_expires_at, ends_at, version, created_at, updated_at,
        origin, receiver_github_login)
      select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 1, ?, ?, ?, ?
      where (select count(*) from lane_shares where giver_user_id = ? and lane_id = ? and state in ${LIVE_STATES}) < ?
    `).bind(
      id, userId, boundReceiverUserId, receiverEmail, repoKey, machineKey, laneId, giverLabel, projectLabel, laneLabel, preset, risk,
      now + LANE_SHARE_INVITE_TTL_MS, endsAt ?? null, now, now, github ? "github" : null, github?.login ?? null,
      userId, laneId, LANE_SHARE_MAX_GUESTS_PER_LANE,
    ).run();
    inserted = result.meta?.changes ?? 0;
  } catch (error) {
    await refundDay(env, day, giverSubject(userId));
    if (!isUniqueViolation(error)) throw error;
    // A concurrent invite to the same address or account won the insert: this call refreshes it.
    const raced = (await existingForAddress(env, userId, laneId, receiverEmail))
      ?? (boundReceiverUserId ? await existingForUser(env, userId, laneId, boundReceiverUserId) : null);
    if (raced?.state === "pending") return refreshInvite(env, userId, raced, fields, now, shareBackOf, boundReceiverUserId, match, options);
    return alreadyShared(userId, raced?.id ?? null);
  }
  if (inserted !== 1) {
    await refundDay(env, day, giverSubject(userId));
    logLaneShare({ event: "lane_share.refused", userId, code: "guest_limit" });
    return fail("guest_limit", `A lane can have at most ${LANE_SHARE_MAX_GUESTS_PER_LANE} guests. Remove one to invite someone else.`, 409);
  }
  const row = await reload(env, id);
  // They already knocked on this lane: the invite turns active and needs no email.
  const knocked = await fulfillKnockWithInvite(env, row, match, now);
  const email = knocked ? NO_EMAIL : await deliverInvite(env, row, now, true);
  const saved = await reload(env, id);
  if (hasGuestPushRelay(env)) {
    scheduleGuestPush(options, () => notifyInvitedGuest(env, saved, knocked, now), { userId, grantId: id });
  }
  logLaneShare({ event: "lane_share.invited", userId, grantId: id, emailSent: email.sent });
  return json(inviteResponse(saved, now, false, email, shareBackOf), 201);
}

/**
 * A share back (`shareBackOf`): the grant must be active and between the
 * caller and the other person, for the same repository. Resolves the target
 * party by user id directly (never checking caller-supplied emails against the
 * other party's Clerk account). When the caller is the original giver, keeps
 * the grant's known `receiver_email`; when the caller is the original receiver,
 * uses a synthetic `account:<otherUserId>` key so the owner's email is never
 * exposed or probed.
 */
async function checkShareBack(
  env: LaneShareEnv,
  userId: string,
  value: unknown,
  repoKey: string,
  now: number,
): Promise<{ grantId: string; otherUserId: string; receiverEmail: string } | Response> {
  if (typeof value !== "string" || !GRANT_ID.test(value)) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const row = await loadRow(env, value);
  if (!row || (row.giver_user_id !== userId && row.receiver_user_id !== userId)) return notFound();
  if (effectiveState(row, now) !== "active") return shareClosed();
  const callerIsGiver = row.giver_user_id === userId;
  const otherUserId = callerIsGiver ? row.receiver_user_id : row.giver_user_id;
  if (!otherUserId || otherUserId === userId || row.repo_key !== repoKey) {
    logLaneShare({ event: "lane_share.refused", userId, grantId: row.id, code: "share_back_mismatch" });
    return fail("share_back_mismatch", "A share back can go only to the other person of the lane share.", 400);
  }
  return {
    grantId: row.id,
    otherUserId,
    receiverEmail: callerIsGiver && !isSyntheticAccountEmail(row.receiver_email)
      ? row.receiver_email
      : syntheticAccountEmail(otherUserId),
  };
}

type InviteFields = {
  receiverEmail: string;
  githubLogin: string | null;
  repoKey: string;
  machineKey: string;
  laneId: string;
  preset: LaneSharePreset;
  risk: LaneShareRisk;
  endsAt: number | null;
  projectLabel: string | null;
  laneLabel: string | null;
  giverLabel: string | null;
};

/** The live grant of one address on one lane, read after `settleLane`. */
async function existingForAddress(env: LaneShareEnv, giverUserId: string, laneId: string, email: string): Promise<ShareRow | null> {
  return env.DB.prepare(`
    select ${COLUMNS} from lane_shares
    where giver_user_id = ? and lane_id = ? and receiver_email = ? and state in ${LIVE_STATES}
    order by state = 'active' desc limit 1
  `).bind(giverUserId, laneId, email).first<ShareRow>();
}

/** The live grant of one account on one lane, read after `settleLane` (catches share-back when an email grant already exists). */
async function existingForUser(env: LaneShareEnv, giverUserId: string, laneId: string, receiverUserId: string): Promise<ShareRow | null> {
  return env.DB.prepare(`
    select ${COLUMNS} from lane_shares
    where giver_user_id = ? and lane_id = ? and receiver_user_id = ? and state in ${LIVE_STATES}
    order by state = 'active' desc limit 1
  `).bind(giverUserId, laneId, receiverUserId).first<ShareRow>();
}

export function alreadyShared(userId: string, grantId: string | null): Response {
  logLaneShare({ event: "lane_share.refused", userId, grantId: grantId ?? undefined, code: "already_shared" });
  return fail("already_shared", "This lane is already shared with that person.", 409);
}

/**
 * A second invite to an address with a pending invite on the same lane: the
 * 24 h window starts again, the invite takes the new access level and end
 * date, and the email goes again when the re-send limits allow.
 */
async function refreshInvite(
  env: LaneShareEnv,
  userId: string,
  row: ShareRow,
  fields: InviteFields,
  now: number,
  shareBackOf: string | null = null,
  boundReceiverUserId: string | null = null,
  match: InviteReceiverMatch | null = null,
  options: Pick<LaneShareLinkOptions, "waitUntil"> = {},
): Promise<Response> {
  const result = await env.DB.prepare(`
    update lane_shares set invite_expires_at = ?, preset = ?, risk = ?, ends_at = ?,
      receiver_user_id = coalesce(?, receiver_user_id),
      project_label = coalesce(?, project_label), lane_label = coalesce(?, lane_label), giver_label = coalesce(?, giver_label),
      receiver_github_login = coalesce(?, receiver_github_login), updated_at = ?, version = version + 1
    where id = ? and giver_user_id = ? and state = 'pending'
  `).bind(
    now + LANE_SHARE_INVITE_TTL_MS, fields.preset, fields.risk, fields.endsAt,
    boundReceiverUserId,
    fields.projectLabel, fields.laneLabel, fields.giverLabel, fields.githubLogin, now, row.id, userId,
  ).run();
  if ((result.meta?.changes ?? 0) !== 1) {
    // Accepted, revoked or declined between the read and this write.
    const current = await reload(env, row.id);
    return current.state === "active" ? alreadyShared(userId, row.id) : shareClosed();
  }
  const refreshed = await reload(env, row.id);
  const knocked = match ? await fulfillKnockWithInvite(env, refreshed, match, now) : false;
  const email = knocked ? NO_EMAIL : await deliverInvite(env, refreshed, now, false);
  const saved = await reload(env, row.id);
  if (knocked && hasGuestPushRelay(env)) {
    scheduleGuestPush(options, () => notifyInvitedGuest(env, saved, true, now), { userId, grantId: row.id });
  }
  logLaneShare({ event: "lane_share.refreshed", userId, grantId: row.id, emailSent: email.sent });
  return json(inviteResponse(saved, now, true, email, shareBackOf), 200);
}

function inviteResponse(
  row: ShareRow,
  now: number,
  refreshed: boolean,
  email: { sent: boolean; reason: LaneShareEmailNotSentReason | null },
  shareBackOf: string | null,
): LaneShareInviteResponse {
  const grant = giverView(row, now);
  return { grant, refreshed, emailSent: email.sent, emailNotSentReason: email.reason, link: grant.link, shareBackOf };
}
