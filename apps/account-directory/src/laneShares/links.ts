import { UNREADABLE_REQUEST_MESSAGE, fail, json } from "../cloud/http";
import { boundedDisplayText } from "../displayText";
import { logLaneShare } from "../logging";
import { sha256Hex, utcDayKey } from "../sinkUtils";
import { trustedHttpsOrigin } from "../trustedOrigin";
import { budgetedClerkProfile, type ClerkProfile } from "./clerkProfile";
import {
  LANE_SHARE_GRANT_ID_PATTERN as GRANT_ID,
  LANE_SHARE_MAX_GUESTS_PER_LANE,
  type LaneSharePreset,
  type LaneShareRisk,
} from "./contract";
import {
  LANE_SHARE_DAILY_REQUESTS_PER_ACCOUNT,
  LANE_SHARE_GUEST_WAKE_DEFAULT_MINUTES,
  LANE_SHARE_GUEST_WAKE_MAX_MINUTES,
  LANE_SHARE_GUEST_WAKES_PER_DAY,
  LANE_SHARE_LINK_ID_PATTERN as LINK_ID,
  LANE_SHARE_LINK_PATHS,
  LANE_SHARE_MAX_ONCE_LINKS_PER_LANE,
  LANE_SHARE_MAX_OPEN_REQUESTS_PER_LANE,
  LANE_SHARE_ONCE_LINK_TTL_MS,
  LANE_SHARE_ONCE_TOKEN_PATTERN as ONCE_TOKEN,
  LANE_SHARE_REQUEST_COOLDOWN_MS,
  LANE_SHARE_REQUEST_ID_PATTERN as REQUEST_ID,
  LANE_SHARE_REQUEST_NOTE_MAX,
  LANE_SHARE_REQUEST_TTL_MS,
  laneShareLinkUrl,
  type LaneShareGiverRequestView,
  type LaneShareLaneSettings,
  type LaneShareLinkCreateResponse,
  type LaneShareLinkJoinResponse,
  type LaneShareLinkKind,
  type LaneShareLinkState,
  type LaneShareLinkView,
  type LaneShareLinkVisitResponse,
  type LaneShareLinksResponse,
  type LaneShareRequestDecision,
  type LaneShareRequestKind,
  type LaneShareRequestState,
  type LaneShareRequestView,
  type LaneShareWakeOutcome,
  type LaneShareWakeResponse,
} from "./linksContract";
import {
  badRequest,
  budgetedClerkAccount,
  claimDay,
  refundDay,
  clerkBudgetSpent,
  clerkUnavailable,
  COLUMNS,
  effectiveState,
  giverView,
  GITHUB_RECEIVER_PREFIX,
  isSyntheticAccountEmail,
  isUniqueViolation,
  LANE_SHARE_CLERK_VERIFY_TTL_MS,
  type LaneShareEnv,
  LIVE_STATES,
  loadRow,
  MAX_GIVER_LABEL,
  newGrantId,
  notFound,
  ownsMachine,
  parseEndsAt,
  parseLabel,
  parseLaneId,
  parseMachineKey,
  parsePreset,
  parseRepoKey,
  parseRisk,
  readJsonBody,
  receiverView,
  reload,
  settleLane,
  shareClosed,
  syntheticAccountEmail,
  type ShareRow,
} from "./shareRows";

/**
 * Share links, join requests and guest wakes (`linksContract.ts`, migration
 * 0114). Default refuse, like the grant routes: every route compares the
 * caller with the row, and a row the caller may not see answers the same 404
 * as one that does not exist.
 *
 * Nobody gets a grant from a knock link: it makes a request, and only the
 * owner's approve makes the grant. A one-use link is a secret (only its hash
 * is kept), claimed by one conditional write. An approve must come from the
 * lane's machine (`machineKey` of the request), which stores the rights
 * before it calls here, so the host stays the authority over rights.
 */

/** Wakes a resting cloud computer, through the same checks as a person's wake (`cloud/routes.ts`). */
export type LaneShareGuestWake = (giverUserId: string, instanceId: string, now: number) => Promise<string>;

export type LaneShareLinkOptions = {
  wakeComputer?: LaneShareGuestWake;
  waitUntil?: (promise: Promise<unknown>) => void;
};

/**
 * Runs a best-effort guest push in the background via Cloudflare's `waitUntil`
 * so invite and approval responses never block on Clerk lookups or relay I/O
 * (eliminating both latency and an account-existence timing oracle).
 */
export function scheduleGuestPush(
  options: Pick<LaneShareLinkOptions, "waitUntil"> | undefined,
  task: () => Promise<unknown>,
): void {
  const promise = Promise.resolve().then(task).catch(() => {});
  if (options?.waitUntil) {
    options.waitUntil(promise);
  }
}

type LaneShareRelayEnv = LaneShareEnv & {
  PUSH_RELAY_URL?: string;
  ACTIVITY_RELAY?: { fetch: typeof fetch };
  DIRECTORY_AUTH_SECRET?: string;
};

const GUEST_NOTIFY_TIMEOUT_MS = 5_000;

/** True when the Worker has the push-relay service binding and shared auth secret to notify a guest account. */
export function hasGuestPushRelay(env: LaneShareEnv): boolean {
  const relayEnv = env as LaneShareRelayEnv;
  return Boolean(
    trustedHttpsOrigin(relayEnv.PUSH_RELAY_URL)
    && relayEnv.ACTIVITY_RELAY
    && relayEnv.DIRECTORY_AUTH_SECRET?.trim(),
  );
}

/**
 * Best-effort account push to a lane-share guest through `ade-push-relay`
 * (`POST /directory/accounts/<userId>/notify`). Degrades silently when the
 * relay is unconfigured, unreachable, or the recipient has no registered push device.
 */
export async function notifyLaneShareGuest(
  env: LaneShareEnv,
  receiverUserId: string,
  note: { title: string; body: string; grantId: string },
): Promise<void> {
  const relayEnv = env as LaneShareRelayEnv;
  const base = trustedHttpsOrigin(relayEnv.PUSH_RELAY_URL);
  const relay = relayEnv.ACTIVITY_RELAY;
  const secret = relayEnv.DIRECTORY_AUTH_SECRET?.trim();
  const targetUserId = receiverUserId.trim();
  if (!base || !relay || !secret || !targetUserId) return;
  try {
    const response = await relay.fetch(`${base}/directory/accounts/${encodeURIComponent(targetUserId)}/notify`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-ade-directory-auth": secret,
      },
      body: JSON.stringify({
        title: note.title.slice(0, 120),
        body: note.body.slice(0, 400),
        deepLink: `daex://lane-share/${encodeURIComponent(note.grantId)}`,
        kind: "needs_you",
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(GUEST_NOTIFY_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
  } catch {
    // Non-fatal: push delivery never blocks an invite or approval.
  }
}

type LinkRow = {
  id: string;
  kind: LaneShareLinkKind;
  token_hash: string | null;
  giver_user_id: string;
  machine_key: string;
  repo_key: string;
  lane_id: string;
  giver_label: string | null;
  project_label: string | null;
  lane_label: string | null;
  preset: LaneSharePreset;
  risk: LaneShareRisk;
  ends_at: number | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  revoked_at: number | null;
  claimed_at: number | null;
  claimed_by: string | null;
  grant_id: string | null;
};

type RequestRow = {
  id: string;
  kind: LaneShareRequestKind;
  giver_user_id: string;
  machine_key: string;
  repo_key: string;
  lane_id: string;
  giver_label: string | null;
  project_label: string | null;
  lane_label: string | null;
  link_id: string | null;
  grant_id: string | null;
  requester_user_id: string;
  requester_label: string | null;
  requester_email: string | null;
  requester_github_login: string | null;
  wanted_preset: LaneSharePreset | null;
  note: string | null;
  state: LaneShareRequestState;
  created_at: number;
  updated_at: number;
  decided_at: number | null;
  result_grant_id: string | null;
};

const REQUEST_COLUMNS = `id, kind, giver_user_id, machine_key, repo_key, lane_id, giver_label, project_label, lane_label,
  link_id, grant_id, requester_user_id, requester_label, requester_email, requester_github_login, wanted_preset, note,
  state, created_at, updated_at, decided_at, result_grant_id`;

const LIST_LIMIT = 100;
const PRESET_RISK: Record<LaneSharePreset, LaneShareRisk> = { watch: "low", comment: "low", suggest: "low", collaborate: "medium" };
const DAY_MS = 24 * 60 * 60 * 1000;

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomBase64Url(bytes: number): string {
  let text = "";
  for (const byte of crypto.getRandomValues(new Uint8Array(bytes))) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const newLinkId = () => `lk_${randomHex(16)}`;
const newRequestId = () => `lr_${randomHex(16)}`;
/** 32 random bytes: 43 base64url characters. */
const newOnceToken = () => `lo_${randomBase64Url(32)}`;

// ---------------------------------------------------------------------------
// Views

function linkState(row: LinkRow, now: number): LaneShareLinkState {
  if (row.revoked_at != null) return "revoked";
  if (row.kind === "once" && row.claimed_at != null) return "used";
  if (row.kind === "once" && row.expires_at != null && now >= row.expires_at) return "expired";
  // The share it gives already ended: claiming it would make a grant that opens nothing.
  if (row.kind === "once" && row.ends_at != null && now >= row.ends_at) return "expired";
  return "open";
}

function linkView(row: LinkRow, now: number): LaneShareLinkView {
  return {
    id: row.id,
    kind: row.kind,
    state: linkState(row, now),
    laneId: row.lane_id,
    machineKey: row.machine_key,
    preset: row.preset,
    risk: row.risk,
    endsAt: row.ends_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    claimedAt: row.claimed_at,
    grantId: row.grant_id,
    url: row.kind === "knock" ? laneShareLinkUrl(row.id) : null,
  };
}

function requestState(row: RequestRow, now: number): LaneShareRequestState {
  if (row.state === "pending" && now - row.created_at >= LANE_SHARE_REQUEST_TTL_MS) return "expired";
  return row.state;
}

function requestView(row: RequestRow, now: number): LaneShareRequestView {
  return {
    id: row.id,
    kind: row.kind,
    state: requestState(row, now),
    laneId: row.lane_id,
    repoKey: row.repo_key,
    projectLabel: row.project_label,
    laneLabel: row.lane_label,
    giverLabel: row.giver_label,
    grantId: row.grant_id,
    linkId: row.link_id,
    wantedPreset: row.wanted_preset,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    resultGrantId: row.result_grant_id,
  };
}

function giverRequestView(row: RequestRow, now: number): LaneShareGiverRequestView {
  return {
    ...requestView(row, now),
    machineKey: row.machine_key,
    requesterUserId: row.requester_user_id,
    requesterLabel: row.requester_label,
    requesterEmail: row.requester_email,
    requesterGithubLogin: row.requester_github_login,
    note: row.note,
  };
}

// ---------------------------------------------------------------------------
// Rows

async function loadLink(env: LaneShareEnv, token: string): Promise<LinkRow | null> {
  if (LINK_ID.test(token)) {
    return env.DB.prepare("select * from lane_share_links where id = ? and kind = 'knock'").bind(token).first<LinkRow>();
  }
  if (ONCE_TOKEN.test(token)) {
    return env.DB.prepare("select * from lane_share_links where token_hash = ? and kind = 'once'").bind(await sha256Hex(token)).first<LinkRow>();
  }
  return null;
}

const loadLinkById = (env: LaneShareEnv, id: string): Promise<LinkRow | null> =>
  LINK_ID.test(id) ? env.DB.prepare("select * from lane_share_links where id = ?").bind(id).first<LinkRow>() : Promise.resolve(null);

const loadRequest = (env: LaneShareEnv, id: string): Promise<RequestRow | null> =>
  REQUEST_ID.test(id)
    ? env.DB.prepare(`select ${REQUEST_COLUMNS} from lane_share_requests where id = ?`).bind(id).first<RequestRow>()
    : Promise.resolve(null);

async function reloadRequest(env: LaneShareEnv, id: string): Promise<RequestRow> {
  const row = await loadRequest(env, id);
  if (!row) throw new Error("lane_share_request_missing");
  return row;
}

/** The caller's active grant of a lane, if any. */
async function activeGrantOf(env: LaneShareEnv, giverUserId: string, laneId: string, userId: string): Promise<ShareRow | null> {
  return env.DB.prepare(`
    select ${COLUMNS} from lane_shares where giver_user_id = ? and lane_id = ? and receiver_user_id = ? and state = 'active'
  `).bind(giverUserId, laneId, userId).first<ShareRow>();
}

function cleanNote(value: unknown): string | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > 4 * LANE_SHARE_REQUEST_NOTE_MAX) return false;
  return boundedDisplayText(value, LANE_SHARE_REQUEST_NOTE_MAX);
}

async function requesterProfile(env: LaneShareEnv, userId: string, now: number): Promise<ClerkProfile | Response> {
  const profile = await budgetedClerkProfile(env, userId, now);
  if (profile === "over_budget") return clerkBudgetSpent();
  if (!profile) return clerkUnavailable();
  return profile;
}

/** The address a grant made from a request or link stores: the requester's verified one, else its account. */
const grantAddress = (userId: string, profile: ClerkProfile): string => profile.email ?? syntheticAccountEmail(userId);

/**
 * An active grant for `receiverUserId` on a lane, made by an approve or a
 * one-use link. The guest count and the insert are one statement; the
 * active-receiver unique index refuses a second active grant of the person.
 */
async function insertActiveGrant(
  env: LaneShareEnv,
  source: { giver_user_id: string; machine_key: string; repo_key: string; lane_id: string; giver_label: string | null; project_label: string | null; lane_label: string | null },
  receiver: { userId: string; email: string; label: string | null; githubLogin: string | null },
  access: { preset: LaneSharePreset; risk: LaneShareRisk; endsAt: number | null },
  origin: "link" | "request",
  linkId: string | null,
  now: number,
): Promise<{ ok: true; id: string } | { ok: false; reason: "guest_limit" | "already_shared"; existing: string | null }> {
  await settleLane(env, source.giver_user_id, source.lane_id, now);
  const id = newGrantId();
  try {
    const result = await env.DB.prepare(`
      insert into lane_shares (id, giver_user_id, receiver_user_id, receiver_email, repo_key, machine_key, lane_id, giver_label,
        project_label, lane_label, preset, risk, state, invite_expires_at, ends_at, version, created_at, updated_at, accepted_at,
        receiver_label, origin, link_id, receiver_github_login)
      select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?
      where (select count(*) from lane_shares where giver_user_id = ? and lane_id = ? and state in ${LIVE_STATES}) < ?
    `).bind(
      id, source.giver_user_id, receiver.userId, receiver.email, source.repo_key, source.machine_key, source.lane_id,
      source.giver_label, source.project_label, source.lane_label, access.preset, access.risk, now, access.endsAt, now, now, now,
      boundedDisplayText(receiver.label, MAX_GIVER_LABEL), origin, linkId, receiver.githubLogin,
      source.giver_user_id, source.lane_id, LANE_SHARE_MAX_GUESTS_PER_LANE,
    ).run();
    if ((result.meta?.changes ?? 0) !== 1) return { ok: false, reason: "guest_limit", existing: null };
    return { ok: true, id };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const existing = await activeGrantOf(env, source.giver_user_id, source.lane_id, receiver.userId);
    return { ok: false, reason: "already_shared", existing: existing?.id ?? null };
  }
}

const guestLimit = () => fail("guest_limit", `A lane can have at most ${LANE_SHARE_MAX_GUESTS_PER_LANE} guests. Remove one first.`, 409);

// ---------------------------------------------------------------------------
// One person, one state per lane: an invite and a knock from the same person
// meet instead of living side by side.

/** Who an owner's invite names: a bound account (share back), an address, or a GitHub account. */
export type InviteReceiverMatch = {
  userId: string | null;
  email: string | null;
  github: { id: string; login: string } | null;
};

/** The lane's open join asks, newest first. */
async function openJoinRequests(env: LaneShareEnv, giverUserId: string, laneId: string, now: number): Promise<RequestRow[]> {
  const rows = await env.DB.prepare(`
    select ${REQUEST_COLUMNS} from lane_share_requests
    where giver_user_id = ? and lane_id = ? and kind = 'join' and state = 'pending' and created_at > ?
    order by created_at desc limit ?
  `).bind(giverUserId, laneId, now - LANE_SHARE_REQUEST_TTL_MS, LANE_SHARE_MAX_OPEN_REQUESTS_PER_LANE).all<RequestRow>();
  return rows.results ?? [];
}

/** True when a grant's receiver address is a real direct email (neither synthetic nor GitHub-prefixed). */
const isDirectEmailReceiver = (email: string): boolean =>
  !isSyntheticAccountEmail(email) && !email.startsWith(GITHUB_RECEIVER_PREFIX);

/**
 * The open join ask of the person an invite names, if they already knocked on the lane.
 * Matches only identifiers already disclosed on the knock (never probing private secondary
 * addresses) and re-verifies current Clerk ownership under the giver's hourly budget so a
 * removed email or reassigned GitHub login cannot activate the wrong account.
 */
async function knockOfInvitee(env: LaneShareEnv, grant: ShareRow, match: InviteReceiverMatch, now: number): Promise<RequestRow | null> {
  const requests = (await openJoinRequests(env, grant.giver_user_id, grant.lane_id, now))
    .filter((request) => request.requester_user_id !== grant.giver_user_id);
  if (!requests.length) return null;
  if (match.userId) return requests.find((request) => request.requester_user_id === match.userId) ?? null;
  if (match.email) {
    const email = match.email;
    const candidate = requests.find((request) => request.requester_email === email);
    if (!candidate) return null;
    // Confirm the requester still owns this email in Clerk (fail closed to leaving the invite pending).
    const account = await budgetedClerkAccount(env, candidate.requester_user_id, now, {
      cacheTtlMs: LANE_SHARE_CLERK_VERIFY_TTL_MS,
      budgetUserId: grant.giver_user_id,
    });
    return account && account !== "over_budget" && account.verifiedEmails.includes(email) ? candidate : null;
  }
  if (match.github) {
    const login = match.github.login.toLowerCase();
    const candidate = requests.find((request) => request.requester_github_login?.toLowerCase() === login);
    if (!candidate) return null;
    // A login can change hands: only the GitHub id Clerk verified for the requester counts.
    const profile = await budgetedClerkProfile(env, candidate.requester_user_id, now, {
      budgetUserId: grant.giver_user_id,
    });
    return profile && profile !== "over_budget" && profile.githubIds.includes(match.github.id) ? candidate : null;
  }
  return null;
}

/**
 * The owner just invited someone who already knocked on this lane: both
 * sides have said yes, so the invite turns active for the requester and their
 * ask is approved with it, in one transaction. False leaves the invite
 * pending (no knock from them, an ask answered meanwhile, or the person
 * already holds the lane through another grant).
 */
export async function fulfillKnockWithInvite(env: LaneShareEnv, grant: ShareRow, match: InviteReceiverMatch, now: number): Promise<boolean> {
  if (grant.state !== "pending") return false;
  const request = await knockOfInvitee(env, grant, match, now);
  if (!request) return false;
  try {
    const [activated] = await env.DB.batch([
      env.DB.prepare(`
        update lane_shares set state = 'active', receiver_user_id = ?, receiver_label = coalesce(?, receiver_label),
          accepted_at = ?, updated_at = ?, version = version + 1
        where id = ? and giver_user_id = ? and state = 'pending' and (receiver_user_id is null or receiver_user_id = ?)
          and invite_expires_at > ? and (ends_at is null or ends_at > ?)
          and exists (select 1 from lane_share_requests where id = ? and state = 'pending' and created_at > ?)
      `).bind(
        request.requester_user_id, request.requester_label, now, now, grant.id, grant.giver_user_id, request.requester_user_id,
        now, now, request.id, now - LANE_SHARE_REQUEST_TTL_MS,
      ),
      env.DB.prepare(`
        update lane_share_requests set state = 'approved', decided_at = ?, updated_at = ?, result_grant_id = ?
        where giver_user_id = ? and lane_id = ? and requester_user_id = ? and kind = 'join' and state = 'pending'
          and exists (select 1 from lane_shares where id = ? and state = 'active' and receiver_user_id = ?)
      `).bind(now, now, grant.id, grant.giver_user_id, grant.lane_id, request.requester_user_id, grant.id, request.requester_user_id),
    ]);
    if ((activated?.meta?.changes ?? 0) !== 1) return false;
  } catch (error) {
    // They already hold the lane through another grant: the invite stays as it was.
    if (isUniqueViolation(error)) return false;
    throw error;
  }
  logLaneShare({ event: "lane_share.request_approved", userId: grant.giver_user_id, grantId: grant.id, code: "invite" });
  return true;
}

/**
 * The caller knocks on a lane whose owner already invited them: the invite
 * is accepted on the spot (the owner said yes by inviting, the caller by
 * knocking) and any older join ask of theirs is approved with it. Null when
 * no pending invite names them. Clerk is asked only when the lane has a
 * pending invite to an address or a GitHub account, and a Clerk failure only
 * means the knock goes on as an ask.
 */
async function acceptInviteOnKnock(
  env: LaneShareEnv,
  userId: string,
  link: LinkRow,
  now: number,
): Promise<{ joined: ShareRow } | { alreadyShared: string } | null> {
  const rows = await env.DB.prepare(`
    select ${COLUMNS} from lane_shares
    where giver_user_id = ? and lane_id = ? and state = 'pending' and invite_expires_at > ? and (ends_at is null or ends_at > ?)
      and (receiver_user_id is null or receiver_user_id = ?)
    order by created_at desc limit ?
  `).bind(link.giver_user_id, link.lane_id, now, now, userId, 2 * LANE_SHARE_MAX_GUESTS_PER_LANE).all<ShareRow>();
  const pending = rows.results ?? [];
  if (!pending.length) return null;
  let invite = pending.find((row) => row.receiver_user_id === userId) ?? null;
  let label: string | null = null;
  const byAddress = pending.filter((row) => row.receiver_user_id === null && isDirectEmailReceiver(row.receiver_email));
  if (!invite && byAddress.length) {
    const account = await budgetedClerkAccount(env, userId, now, {
      cacheTtlMs: LANE_SHARE_CLERK_VERIFY_TTL_MS,
      retryLiveIf: (cached) => !byAddress.some((row) => cached.verifiedEmails.includes(row.receiver_email)),
    });
    if (account && account !== "over_budget") {
      invite = byAddress.find((row) => account.verifiedEmails.includes(row.receiver_email)) ?? null;
      label = account.displayName;
    }
  }
  const byGithub = pending.filter((row) => row.receiver_user_id === null && row.receiver_email.startsWith(GITHUB_RECEIVER_PREFIX));
  if (!invite && byGithub.length) {
    const profile = await budgetedClerkProfile(env, userId, now);
    if (profile && profile !== "over_budget") {
      invite = byGithub.find((row) => profile.githubIds.includes(row.receiver_email.slice(GITHUB_RECEIVER_PREFIX.length))) ?? null;
      label = profile.displayName;
    }
  }
  if (!invite) return null;
  await settleLane(env, link.giver_user_id, link.lane_id, now);
  try {
    const [accepted] = await env.DB.batch([
      env.DB.prepare(`
        update lane_shares set state = 'active', receiver_user_id = ?, receiver_label = coalesce(?, receiver_label),
          accepted_at = ?, updated_at = ?, version = version + 1
        where id = ? and state = 'pending' and (receiver_user_id is null or receiver_user_id = ?) and giver_user_id <> ?
          and invite_expires_at > ? and (ends_at is null or ends_at > ?)
      `).bind(userId, boundedDisplayText(label, MAX_GIVER_LABEL), now, now, invite.id, userId, userId, now, now),
      env.DB.prepare(`
        update lane_share_requests set state = 'approved', decided_at = ?, updated_at = ?, result_grant_id = ?
        where giver_user_id = ? and lane_id = ? and requester_user_id = ? and kind = 'join' and state = 'pending'
          and exists (select 1 from lane_shares where id = ? and state = 'active' and receiver_user_id = ?)
      `).bind(now, now, invite.id, link.giver_user_id, link.lane_id, userId, invite.id, userId),
    ]);
    if ((accepted?.meta?.changes ?? 0) !== 1) {
      // Accepted from another device meanwhile, or closed: answer with what is there now.
      const current = await reload(env, invite.id);
      return current.receiver_user_id === userId && current.state === "active" ? { joined: current } : null;
    }
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const existing = await activeGrantOf(env, link.giver_user_id, link.lane_id, userId);
    return existing ? { alreadyShared: existing.id } : null;
  }
  logLaneShare({ event: "lane_share.accepted", userId, grantId: invite.id, code: "knock" });
  return { joined: await reload(env, invite.id) };
}

/**
 * The open asks a revoke closes with its grant, as statements for the
 * revoke's own batch: asks about the grant (an upgrade, a wake, a join
 * through it), the guest's other asks on the lane, and, for an invite nobody
 * accepted yet, the invitee's knock (matched by recorded address, or for a
 * GitHub invite only after confirming the requester's verified GitHub numeric
 * id matches the invite). Each closes only when this batch's revoke wrote
 * `closed_at = now`, so a repeated revoke never closes a newer ask.
 */
export async function laneShareRevokeRequestStatements(env: LaneShareEnv, grant: ShareRow, now: number): Promise<D1PreparedStatement[]> {
  const address = grant.receiver_user_id === null && isDirectEmailReceiver(grant.receiver_email)
    ? grant.receiver_email
    : null;
  const verifiedGithubRequestIds: string[] = [];
  if (grant.receiver_user_id === null && grant.receiver_email.startsWith(GITHUB_RECEIVER_PREFIX) && grant.receiver_github_login) {
    const expectedGithubId = grant.receiver_email.slice(GITHUB_RECEIVER_PREFIX.length);
    const login = grant.receiver_github_login.toLowerCase();
    const candidates = (await openJoinRequests(env, grant.giver_user_id, grant.lane_id, now))
      .filter((request) => request.requester_github_login?.toLowerCase() === login);
    for (const candidate of candidates) {
      const profile = await budgetedClerkProfile(env, candidate.requester_user_id, now, {
        budgetUserId: grant.giver_user_id,
      });
      if (profile && profile !== "over_budget" && profile.githubIds.includes(expectedGithubId)) {
        verifiedGithubRequestIds.push(candidate.id);
      }
    }
  }
  const byVerifiedGithub = verifiedGithubRequestIds.length
    ? ` or id in (${verifiedGithubRequestIds.map(() => "?").join(", ")})`
    : "";
  return [
    env.DB.prepare(`
      update lane_share_requests set state = 'denied', decided_at = ?, updated_at = ?
      where giver_user_id = ? and lane_id = ? and state = 'pending'
        and (grant_id = ? or requester_user_id = ?
          or (kind = 'join' and (requester_email = ?${byVerifiedGithub})))
        and exists (select 1 from lane_shares where id = ? and state = 'revoked' and closed_at = ?)
    `).bind(
      now, now, grant.giver_user_id, grant.lane_id, grant.id, grant.receiver_user_id, address, ...verifiedGithubRequestIds, grant.id, now,
    ),
  ];
}

// ---------------------------------------------------------------------------
// Routing

/** Paths this module serves, besides `/:grantId/knock` and `/:grantId/wake` (routed by `routes.ts`). */
export function isLaneShareLinkPath(path: string): boolean {
  return path === LANE_SHARE_LINK_PATHS.links || path.startsWith(`${LANE_SHARE_LINK_PATHS.links}/`)
    || path === LANE_SHARE_LINK_PATHS.requests || path.startsWith(`${LANE_SHARE_LINK_PATHS.requests}/`)
    || path.startsWith(`${LANE_SHARE_LINK_PATHS.lanes}/`);
}

/** The methods a link path answers, for CORS preflight. Null: not a path here. */
export function laneShareLinkMethods(path: string): string[] | null {
  if (path === LANE_SHARE_LINK_PATHS.links) return ["GET", "POST"];
  if (path === LANE_SHARE_LINK_PATHS.requests) return ["GET"];
  const links = path.slice(LANE_SHARE_LINK_PATHS.links.length + 1).split("/");
  if (path.startsWith(`${LANE_SHARE_LINK_PATHS.links}/`)) {
    if (links.length === 1 && links[0]) return ["GET"];
    if (links.length === 2 && (links[1] === "join" || links[1] === "revoke")) return ["POST"];
    return null;
  }
  if (path.startsWith(`${LANE_SHARE_LINK_PATHS.requests}/`)) {
    const parts = path.slice(LANE_SHARE_LINK_PATHS.requests.length + 1).split("/");
    return parts.length === 2 && ["approve", "deny", "withdraw"].includes(parts[1] ?? "") ? ["POST"] : null;
  }
  if (path.startsWith(`${LANE_SHARE_LINK_PATHS.lanes}/`)) {
    const parts = path.slice(LANE_SHARE_LINK_PATHS.lanes.length + 1).split("/");
    return parts.length === 2 && parts[1] === "settings" ? ["GET", "PUT"] : null;
  }
  return null;
}

export async function routeLaneShareLinkRequest(
  request: Request,
  env: LaneShareEnv,
  userId: string,
  path: string,
  now: number,
  options: LaneShareLinkOptions,
): Promise<Response> {
  const url = new URL(request.url);
  if (path === LANE_SHARE_LINK_PATHS.links) {
    return request.method === "GET" ? handleListLinks(env, userId, url, now) : handleCreateLink(request, env, userId, now);
  }
  if (path === LANE_SHARE_LINK_PATHS.requests) {
    return url.searchParams.get("mine") === "1" ? handleMyRequests(env, userId, now) : handleGiverRequests(env, userId, url, now);
  }
  if (path.startsWith(`${LANE_SHARE_LINK_PATHS.links}/`)) {
    const [token = "", action] = path.slice(LANE_SHARE_LINK_PATHS.links.length + 1).split("/");
    const decoded = decodeURIComponent(token);
    if (action === "revoke") return handleRevokeLink(env, userId, decoded, now);
    if (action === "join") return handleJoinLink(request, env, userId, decoded, now);
    return handleVisitLink(env, userId, decoded, now);
  }
  if (path.startsWith(`${LANE_SHARE_LINK_PATHS.requests}/`)) {
    const [id = "", action] = path.slice(LANE_SHARE_LINK_PATHS.requests.length + 1).split("/");
    if (action === "approve") return handleApprove(request, env, userId, id, now, options);
    if (action === "deny") return handleDeny(env, userId, id, now);
    return handleWithdraw(env, userId, id, now);
  }
  const [laneRaw = ""] = path.slice(LANE_SHARE_LINK_PATHS.lanes.length + 1).split("/");
  const laneId = parseLaneId(decodeURIComponent(laneRaw));
  if (!laneId) return notFound();
  return request.method === "GET"
    ? json(await laneSettings(env, userId, laneId, now))
    : handlePutLaneSettings(request, env, userId, laneId, now);
}

// ---------------------------------------------------------------------------
// Links (owner)

async function handleListLinks(env: LaneShareEnv, userId: string, url: URL, now: number): Promise<Response> {
  const laneId = parseLaneId(url.searchParams.get("laneId"));
  if (!laneId) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const rows = await env.DB.prepare(`
    select * from lane_share_links where giver_user_id = ? and lane_id = ? and revoked_at is null
      and (kind = 'knock' or (claimed_at is null and expires_at > ? and (ends_at is null or ends_at > ?)))
    order by created_at desc limit ?
  `).bind(userId, laneId, now, now, LIST_LIMIT).all<LinkRow>();
  const views = (rows.results ?? []).map((row) => linkView(row, now));
  const response: LaneShareLinksResponse = {
    knock: views.find((view) => view.kind === "knock") ?? null,
    once: views.filter((view) => view.kind === "once"),
  };
  return json(response);
}

async function handleCreateLink(request: Request, env: LaneShareEnv, userId: string, now: number): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const kind = body.kind === "knock" || body.kind === "once" ? body.kind : null;
  const repoKey = parseRepoKey(body.repoKey);
  const machineKey = parseMachineKey(body.machineKey);
  const laneId = parseLaneId(body.laneId);
  const preset = parsePreset(body.preset);
  const risk = parseRisk(body.risk);
  const endsAt = parseEndsAt(body.endsAt, now);
  const projectLabel = parseLabel(body.projectLabel);
  const laneLabel = parseLabel(body.laneLabel);
  if (!kind || !machineKey || !laneId || projectLabel === false || laneLabel === false) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  if (!repoKey) return badRequest("That project can't be shared: it needs a Git remote.");
  if (!preset || !risk) return badRequest("That access level isn't one DAEX offers.");
  if (endsAt === false) return badRequest("The end date must be in the future and within a year.");
  if (!(await ownsMachine(env, userId, machineKey))) return fail("unknown_machine", "That computer isn't on your DAEX account.", 400);

  let replaces: string | null = null;
  if (kind === "knock") {
    const existing = await env.DB.prepare("select * from lane_share_links where giver_user_id = ? and lane_id = ? and kind = 'knock' and revoked_at is null")
      .bind(userId, laneId).first<LinkRow>();
    let live = existing;
    if (live && body.reset !== true) {
      const updated = await env.DB.prepare(`
        update lane_share_links set preset = ?, risk = ?, machine_key = ?, repo_key = ?,
          project_label = coalesce(?, project_label), lane_label = coalesce(?, lane_label), updated_at = ?
        where id = ? and revoked_at is null
      `).bind(preset, risk, machineKey, repoKey, projectLabel, laneLabel, now, live.id).run();
      if ((updated.meta?.changes ?? 0) === 1) {
        const row = await loadLinkById(env, live.id);
        const link = linkView(row ?? live, now);
        return json({ link, url: link.url ?? laneShareLinkUrl(live.id) } satisfies LaneShareLinkCreateResponse);
      }
      // Turned off since the read: make a new one below.
      live = null;
    }
    // A reset turns the old link off in the same write that makes the new one (below).
    replaces = live?.id ?? null;
  }
  const onceLimit = () => fail("invite_limit", `A lane can have ${LANE_SHARE_MAX_ONCE_LINKS_PER_LANE} unused one-time links. Turn one off first.`, 429);
  if (kind === "once") {
    const live = await env.DB.prepare(`
      select count(*) as n from lane_share_links where giver_user_id = ? and lane_id = ? and kind = 'once'
        and revoked_at is null and claimed_at is null and expires_at > ? and (ends_at is null or ends_at > ?)
    `).bind(userId, laneId, now, now).first<{ n: number }>();
    if ((live?.n ?? 0) >= LANE_SHARE_MAX_ONCE_LINKS_PER_LANE) return onceLimit();
  }

  const giver = await budgetedClerkAccount(env, userId, now);
  if (giver === "over_budget") return clerkBudgetSpent();
  const giverLabel = giver ? boundedDisplayText(giver.displayName, MAX_GIVER_LABEL) : null;
  const id = newLinkId();
  const token = kind === "once" ? newOnceToken() : null;
  // The one-time link count sits in the insert, so links made at once can't pass the cap together.
  const insert = env.DB.prepare(`
    insert into lane_share_links (id, kind, token_hash, giver_user_id, machine_key, repo_key, lane_id, giver_label, project_label,
      lane_label, preset, risk, ends_at, expires_at, created_at, updated_at)
    select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    where ? = 'knock' or (select count(*) from lane_share_links where giver_user_id = ? and lane_id = ? and kind = 'once'
      and revoked_at is null and claimed_at is null and expires_at > ? and (ends_at is null or ends_at > ?)) < ?
  `).bind(
    id, kind, token ? await sha256Hex(token) : null, userId, machineKey, repoKey, laneId, giverLabel, projectLabel, laneLabel,
    preset, risk, kind === "once" ? endsAt ?? null : null, kind === "once" ? now + LANE_SHARE_ONCE_LINK_TTL_MS : null, now, now,
    kind, userId, laneId, now, now, LANE_SHARE_MAX_ONCE_LINKS_PER_LANE,
  );
  try {
    // A reset is one transaction: the old link stays on if the new one can't be made.
    const results = replaces
      ? await env.DB.batch([
          env.DB.prepare("update lane_share_links set revoked_at = ?, updated_at = ? where id = ? and revoked_at is null").bind(now, now, replaces),
          insert,
        ])
      : [await insert.run()];
    if ((results[results.length - 1]?.meta?.changes ?? 0) !== 1) return onceLimit();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Two knock link makes at once: the other one won; answer with it.
    const winner = await env.DB.prepare("select * from lane_share_links where giver_user_id = ? and lane_id = ? and kind = 'knock' and revoked_at is null")
      .bind(userId, laneId).first<LinkRow>();
    if (!winner) throw error;
    const link = linkView(winner, now);
    return json({ link, url: link.url ?? laneShareLinkUrl(winner.id) } satisfies LaneShareLinkCreateResponse);
  }
  logLaneShare({ event: "lane_share.link_made", userId, code: kind });
  const row = await loadLinkById(env, id);
  if (!row) throw new Error("lane_share_link_missing");
  const link = linkView(row, now);
  const url = token ? laneShareLinkUrl(token) : link.url!;
  return json({ link, url } satisfies LaneShareLinkCreateResponse, 201);
}

async function handleRevokeLink(env: LaneShareEnv, userId: string, id: string, now: number): Promise<Response> {
  const row = await loadLinkById(env, id);
  if (!row || row.giver_user_id !== userId) return notFound();
  await env.DB.prepare("update lane_share_links set revoked_at = ?, updated_at = ? where id = ? and revoked_at is null").bind(now, now, id).run();
  logLaneShare({ event: "lane_share.link_revoked", userId });
  return json({ link: linkView((await loadLinkById(env, id))!, now) });
}

// ---------------------------------------------------------------------------
// Links (visitor)

async function latestJoinRequest(env: LaneShareEnv, row: { giver_user_id: string; lane_id: string }, userId: string): Promise<RequestRow | null> {
  return env.DB.prepare(`
    select ${REQUEST_COLUMNS} from lane_share_requests
    where giver_user_id = ? and lane_id = ? and requester_user_id = ? and kind = 'join'
    order by created_at desc limit 1
  `).bind(row.giver_user_id, row.lane_id, userId).first<RequestRow>();
}

async function handleVisitLink(env: LaneShareEnv, userId: string, token: string, now: number): Promise<Response> {
  const row = await loadLink(env, token);
  if (!row) return notFound();
  const isOwner = row.giver_user_id === userId;
  // The request is read before the grant: an approve that lands between the reads shows its grant.
  const request = isOwner || row.kind !== "knock" ? null : await latestJoinRequest(env, row, userId);
  const grant = isOwner ? null : await activeGrantOf(env, row.giver_user_id, row.lane_id, userId);
  const response: LaneShareLinkVisitResponse = {
    kind: row.kind,
    state: linkState(row, now),
    isOwner,
    giverLabel: row.giver_label,
    projectLabel: row.project_label,
    laneLabel: row.lane_label,
    preset: row.preset,
    request: request ? requestView(request, now) : null,
    grantId: grant && effectiveState(grant, now) === "active" ? grant.id : null,
    // The owner's own click jumps to the lane; nobody else learns where it lives.
    ownerLaneId: isOwner ? row.lane_id : null,
    ownerMachineKey: isOwner ? row.machine_key : null,
  };
  return json(response);
}

async function handleJoinLink(request: Request, env: LaneShareEnv, userId: string, token: string, now: number): Promise<Response> {
  const body = (await readJsonBody(request)) ?? {};
  const note = cleanNote(body.note);
  if (note === false) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const row = await loadLink(env, token);
  if (!row) return notFound();
  if (row.giver_user_id === userId) return fail("self_invite", "This is your own lane's link.", 400);
  const state = linkState(row, now);
  if (state === "revoked") return fail("share_closed", "The owner turned this link off. Ask them for a new one.", 410);
  if (state === "used") return fail("share_closed", "Someone already used this one-time link. Ask the owner for a new one.", 410);
  if (state === "expired") return fail("invite_expired", "This one-time link has expired. Ask the owner for a new one.", 410);
  const existing = await activeGrantOf(env, row.giver_user_id, row.lane_id, userId);
  if (existing && effectiveState(existing, now) === "active") {
    return json({ outcome: "already_shared", grantId: existing.id } satisfies LaneShareLinkJoinResponse);
  }
  if (row.kind === "knock") {
    // Already invited to this lane: the knock accepts the invite instead of asking twice.
    const invited = await acceptInviteOnKnock(env, userId, row, now);
    if (invited && "alreadyShared" in invited) {
      return json({ outcome: "already_shared", grantId: invited.alreadyShared } satisfies LaneShareLinkJoinResponse);
    }
    if (invited) return json({ outcome: "joined", grant: receiverView(invited.joined, now) } satisfies LaneShareLinkJoinResponse, 201);
    const made = await openRequest(env, userId, row, { kind: "join", linkId: row.id, grantId: null, wantedPreset: row.preset, note }, now);
    if (made instanceof Response) return made;
    return json({ outcome: "requested", request: requestView(made, now) } satisfies LaneShareLinkJoinResponse, 201);
  }
  return claimOnceLink(env, userId, row, now);
}

async function claimOnceLink(env: LaneShareEnv, userId: string, row: LinkRow, now: number): Promise<Response> {
  const profile = await requesterProfile(env, userId, now);
  if (profile instanceof Response) return profile;
  // One conditional write: of two claims at once only one wins.
  const claimed = await env.DB.prepare(`
    update lane_share_links set claimed_at = ?, claimed_by = ?, updated_at = ?
    where id = ? and kind = 'once' and claimed_at is null and revoked_at is null and expires_at > ? and (ends_at is null or ends_at > ?)
  `).bind(now, userId, now, row.id, now, now).run();
  if ((claimed.meta?.changes ?? 0) !== 1) {
    return fail("share_closed", "Someone already used this one-time link. Ask the owner for a new one.", 410);
  }
  // A link the lane moved away from meanwhile turns off (its rights are on the old computer); else it opens again.
  const unclaim = () => env.DB.batch([
    env.DB.prepare("update lane_share_links set revoked_at = ?, updated_at = ? where id = ? and claimed_by = ? and grant_id is null and machine_key <> ? and revoked_at is null")
      .bind(now, now, row.id, userId, row.machine_key),
    env.DB.prepare("update lane_share_links set claimed_at = null, claimed_by = null where id = ? and claimed_by = ? and grant_id is null and revoked_at is null")
      .bind(row.id, userId),
  ]);
  let made: Awaited<ReturnType<typeof insertActiveGrant>>;
  try {
    made = await insertActiveGrant(
      env,
      row,
      { userId, email: grantAddress(userId, profile), label: profile.displayName, githubLogin: profile.githubLogin },
      { preset: row.preset, risk: row.risk, endsAt: row.ends_at },
      "link",
      row.id,
      now,
    );
  } catch (error) {
    // A failed write must not use up the link: it opens again for the next try.
    await unclaim().catch(() => logLaneShare({ event: "lane_share.recovery_failed", userId, code: "unclaim" }));
    throw error;
  }
  if (!made.ok) {
    await unclaim();
    if (made.reason === "already_shared" && made.existing) return json({ outcome: "already_shared", grantId: made.existing } satisfies LaneShareLinkJoinResponse);
    return guestLimit();
  }
  await env.DB.batch([
    env.DB.prepare("update lane_share_links set grant_id = ? where id = ?").bind(made.id, row.id),
    // The lane moved while this claim ran: the grant follows the link.
    env.DB.prepare("update lane_shares set machine_key = (select machine_key from lane_share_links where id = ?) where id = ? and machine_key <> (select machine_key from lane_share_links where id = ?)")
      .bind(row.id, made.id, row.id),
  ]);
  logLaneShare({ event: "lane_share.link_claimed", userId, grantId: made.id });
  return json({ outcome: "joined", grant: receiverView(await reload(env, made.id), now) } satisfies LaneShareLinkJoinResponse, 201);
}

// ---------------------------------------------------------------------------
// Requests

type RequestSource = {
  giver_user_id: string;
  machine_key: string;
  repo_key: string;
  lane_id: string;
  giver_label: string | null;
  project_label: string | null;
  lane_label: string | null;
};

/**
 * A new ask, or the caller's open one refreshed. Limits: the account's daily
 * asks, the lane's open requests, and a day's wait after the owner said no
 * to the same ask.
 */
async function openRequest(
  env: LaneShareEnv,
  userId: string,
  source: RequestSource,
  ask: { kind: LaneShareRequestKind; linkId: string | null; grantId: string | null; wantedPreset: LaneSharePreset | null; note: string | null },
  now: number,
): Promise<RequestRow | Response> {
  const open = await env.DB.prepare(`
    select ${REQUEST_COLUMNS} from lane_share_requests
    where giver_user_id = ? and lane_id = ? and requester_user_id = ? and kind = ? and state = 'pending'
  `).bind(source.giver_user_id, source.lane_id, userId, ask.kind).first<RequestRow>();
  // Asking for another role replaces the open ask with a new one (new id, so
  // a new alert): an Approve already on the owner's phone names the old role
  // and answers only the old id.
  const replaces = open && requestState(open, now) === "pending" && ask.wantedPreset !== null && open.wanted_preset !== ask.wantedPreset
    ? open.id
    : null;
  if (open && !replaces && requestState(open, now) === "pending") {
    await env.DB.prepare(`
      update lane_share_requests set note = coalesce(?, note), updated_at = ?
      where id = ? and state = 'pending'
    `).bind(ask.note, now, open.id).run();
    return reloadRequest(env, open.id);
  }
  if (open && !replaces) {
    // Past its life: close it so the new ask can take the open slot.
    await env.DB.prepare("update lane_share_requests set state = 'expired', decided_at = ?, updated_at = ? where id = ? and state = 'pending'")
      .bind(now, now, open.id).run();
  }
  const denied = await env.DB.prepare(`
    select max(decided_at) as at from lane_share_requests
    where giver_user_id = ? and lane_id = ? and requester_user_id = ? and kind = ? and state = 'denied'
  `).bind(source.giver_user_id, source.lane_id, userId, ask.kind).first<{ at: number | null }>();
  const cooldown = () => {
    logLaneShare({ event: "lane_share.refused", userId, code: "request_cooldown" });
    return fail("rate_limited", "The owner said no to this recently. You can ask again tomorrow.", 429);
  };
  if (denied?.at != null && now - denied.at < LANE_SHARE_REQUEST_COOLDOWN_MS) return cooldown();
  const requestsFull = () => {
    logLaneShare({ event: "lane_share.refused", userId, code: "requests_full" });
    return fail("rate_limited", "This lane has too many open requests right now. Try again later.", 429);
  };
  const waiting = await env.DB.prepare(`
    select count(*) as n from lane_share_requests where giver_user_id = ? and lane_id = ? and state = 'pending' and created_at > ?
  `).bind(source.giver_user_id, source.lane_id, now - LANE_SHARE_REQUEST_TTL_MS).first<{ n: number }>();
  if ((waiting?.n ?? 0) - (replaces ? 1 : 0) >= LANE_SHARE_MAX_OPEN_REQUESTS_PER_LANE) return requestsFull();
  const day = utcDayKey(now);
  const daySubject = `ask:${userId}`;
  if (!(await claimDay(env, day, daySubject, LANE_SHARE_DAILY_REQUESTS_PER_ACCOUNT))) {
    logLaneShare({ event: "lane_share.refused", userId, code: "request_limit" });
    return fail("rate_limited", `You can make ${LANE_SHARE_DAILY_REQUESTS_PER_ACCOUNT} sharing requests a day. Try again tomorrow.`, 429);
  }
  // From here a refusal or a failed write gives the day's ask back.
  let saved = false;
  try {
    const profile = await requesterProfile(env, userId, now);
    if (profile instanceof Response) return profile;
    const id = newRequestId();
    // The lane's open-request count sits in the insert, so asks from many accounts at once can't pass the cap together.
    const insert = env.DB.prepare(`
      insert into lane_share_requests (id, kind, giver_user_id, machine_key, repo_key, lane_id, giver_label, project_label, lane_label,
        link_id, grant_id, requester_user_id, requester_label, requester_email, requester_github_login, wanted_preset, note, state,
        created_at, updated_at)
      select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?
      where (select count(*) from lane_share_requests where giver_user_id = ? and lane_id = ? and state = 'pending' and created_at > ?) < ?
        and not exists (select 1 from lane_share_requests where giver_user_id = ? and lane_id = ? and requester_user_id = ? and kind = ?
          and state = 'denied' and decided_at > ?)
        and (? is null or exists (select 1 from lane_share_requests where id = ? and state = 'withdrawn' and decided_at = ?))
    `).bind(
      id, ask.kind, source.giver_user_id, source.machine_key, source.repo_key, source.lane_id, source.giver_label, source.project_label,
      source.lane_label, ask.linkId, ask.grantId, userId, boundedDisplayText(profile.displayName, MAX_GIVER_LABEL), profile.email,
      profile.githubLogin, ask.wantedPreset, ask.note ?? (replaces ? open?.note ?? null : null), now, now,
      source.giver_user_id, source.lane_id, now - LANE_SHARE_REQUEST_TTL_MS, LANE_SHARE_MAX_OPEN_REQUESTS_PER_LANE,
      // A no that landed after the checks above (while the profile was read) still holds, and a
      // replacement needs the open ask it replaces to have been withdrawn by this same write.
      source.giver_user_id, source.lane_id, userId, ask.kind, now - LANE_SHARE_REQUEST_COOLDOWN_MS,
      replaces, replaces, now,
    );
    // Replacing an open ask: the old one closes in the same write, and stays open if the new one isn't made.
    const results = replaces
      ? await env.DB.batch([
          env.DB.prepare("update lane_share_requests set state = 'withdrawn', decided_at = ?, updated_at = ? where id = ? and state = 'pending'")
            .bind(now, now, replaces),
          insert,
        ])
      : [await insert.run()];
    if ((results[results.length - 1]?.meta?.changes ?? 0) !== 1) {
      // The new ask wasn't made: the one it replaced stays open.
      if (replaces && (results[0]?.meta?.changes ?? 0) === 1) {
        await env.DB.prepare("update lane_share_requests set state = 'pending', decided_at = null where id = ? and state = 'withdrawn' and decided_at = ?")
          .bind(replaces, now).run()
          .catch(() => logLaneShare({ event: "lane_share.recovery_failed", userId, code: "reopen" }));
      }
      const last = await env.DB.prepare(`
        select state from lane_share_requests where giver_user_id = ? and lane_id = ? and requester_user_id = ? and kind = ?
        order by coalesce(decided_at, created_at) desc limit 1
      `).bind(source.giver_user_id, source.lane_id, userId, ask.kind).first<{ state: string }>();
      if (last?.state === "denied") return cooldown();
      if (replaces && last?.state === "approved") return fail("share_closed", "The owner already answered your request.", 410);
      return requestsFull();
    }
    saved = true;
    logLaneShare({ event: "lane_share.requested", userId, code: ask.kind });
    return reloadRequest(env, id);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // The same ask at once from two devices: answer with the one that won.
    const raced = await env.DB.prepare(`
      select ${REQUEST_COLUMNS} from lane_share_requests
      where giver_user_id = ? and lane_id = ? and requester_user_id = ? and kind = ? and state = 'pending'
    `).bind(source.giver_user_id, source.lane_id, userId, ask.kind).first<RequestRow>();
    if (!raced) throw error;
    return raced;
  } finally {
    if (!saved) await refundDay(env, day, daySubject);
  }
}

async function handleGiverRequests(env: LaneShareEnv, userId: string, url: URL, now: number): Promise<Response> {
  const machineKey = url.searchParams.get("machineKey");
  const machine = machineKey === null ? null : parseMachineKey(machineKey);
  if (machineKey !== null && !machine) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const list = (where: string, ...binds: unknown[]) => env.DB.prepare(`
    select ${REQUEST_COLUMNS} from lane_share_requests
    where giver_user_id = ? and state = 'pending' and created_at > ? ${where}
    order by created_at desc limit ?
  `).bind(userId, now - LANE_SHARE_REQUEST_TTL_MS, ...binds, LIST_LIMIT).all<RequestRow>();
  // This machine's own requests get their own page: wakes of other computers can't push them off it.
  const pages = machine
    ? await Promise.all([list("and machine_key = ?", machine), list("and kind = 'wake' and machine_key <> ?", machine)])
    : [await list("")];
  const requests = pages.flatMap((page) => page.results ?? []).map((row) => giverRequestView(row, now));
  if (!machine) return json({ requests });
  const linked = await env.DB.prepare(`
    select distinct lane_id from lane_share_links
    where giver_user_id = ? and machine_key = ? and revoked_at is null
      and (kind = 'knock' or (claimed_at is null and expires_at > ? and (ends_at is null or ends_at > ?)))
    limit ?
  `).bind(userId, machine, now, now, LIST_LIMIT).all<{ lane_id: string }>();
  return json({ requests, linkLaneIds: (linked.results ?? []).map((row) => row.lane_id) });
}

async function handleMyRequests(env: LaneShareEnv, userId: string, now: number): Promise<Response> {
  const rows = await env.DB.prepare(`
    select ${REQUEST_COLUMNS} from lane_share_requests where requester_user_id = ? and created_at > ?
    order by created_at desc limit ?
  `).bind(userId, now - 30 * DAY_MS, LIST_LIMIT).all<RequestRow>();
  return json({ requests: (rows.results ?? []).map((row) => requestView(row, now)) });
}

/** Claims an open request for a decision: of two decisions at once only one wins. */
async function decide(env: LaneShareEnv, row: RequestRow, state: "approved" | "denied", now: number): Promise<boolean> {
  // An approve holds only while the lane is on the computer that was checked:
  // a lane moved in between is approved from its new computer.
  const sameMachine = state === "approved" && row.kind !== "wake";
  const result = await env.DB.prepare(`
    update lane_share_requests set state = ?, decided_at = ?, updated_at = ?
    where id = ? and state = 'pending' and created_at > ? ${sameMachine ? "and machine_key = ?" : ""}
  `).bind(...[state, now, now, row.id, now - LANE_SHARE_REQUEST_TTL_MS, ...(sameMachine ? [row.machine_key] : [])]).run();
  return (result.meta?.changes ?? 0) === 1;
}

async function reopen(env: LaneShareEnv, id: string): Promise<void> {
  await env.DB.prepare("update lane_share_requests set state = 'pending', decided_at = null where id = ? and state = 'approved' and result_grant_id is null")
    .bind(id).run();
}

const requestGone = () => fail("share_closed", "This request was already answered, withdrawn or expired.", 410);

async function handleApprove(
  request: Request,
  env: LaneShareEnv,
  userId: string,
  id: string,
  now: number,
  options: LaneShareLinkOptions,
): Promise<Response> {
  const body = await readJsonBody(request);
  const row = await loadRequest(env, id);
  if (!row || row.giver_user_id !== userId) return notFound();
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const machineKey = parseMachineKey(body.machineKey);
  if (!machineKey) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  // Rights live on the lane's machine: only it may approve a join or an
  // upgrade, after it stored them. A wake stores no rights and its lane's
  // computer is the one asleep, so any computer of the owner may answer it.
  if (row.kind === "wake") {
    if (!(await ownsMachine(env, userId, machineKey))) return fail("unknown_machine", "That computer isn't on your DAEX account.", 400);
  } else if (machineKey !== row.machine_key) {
    return fail("bad_request", "Approve this from the computer that holds the lane.", 400);
  }
  if (requestState(row, now) !== "pending") return requestGone();
  const preset = body.preset === undefined ? (row.wanted_preset ?? "watch") : parsePreset(body.preset);
  const risk = body.risk === undefined ? (preset ? PRESET_RISK[preset] : null) : parseRisk(body.risk);
  const endsAt = parseEndsAt(body.endsAt, now);
  if (!preset || !risk) return badRequest("That access level isn't one DAEX offers.");
  if (endsAt === false) return badRequest("The end date must be in the future and within a year.");
  if (!(await decide(env, row, "approved", now))) return requestGone();

  let grantId: string | null = null;
  let wake: LaneShareWakeOutcome | null = null;
  try {
    if (row.kind === "join") {
      const made = await insertActiveGrant(
        env,
        row,
        {
          userId: row.requester_user_id,
          email: row.requester_email ?? syntheticAccountEmail(row.requester_user_id),
          label: row.requester_label,
          githubLogin: row.requester_github_login,
        },
        { preset, risk, endsAt: endsAt ?? null },
        "request",
        row.link_id,
        now,
      );
      if (!made.ok && made.reason === "guest_limit") {
        await reopen(env, row.id);
        return guestLimit();
      }
      grantId = made.ok ? made.id : made.existing;
    } else if (row.kind === "upgrade") {
      const grant = row.grant_id && GRANT_ID.test(row.grant_id) ? await loadRow(env, row.grant_id) : null;
      if (!grant || grant.receiver_user_id !== row.requester_user_id || effectiveState(grant, now) !== "active") {
        await env.DB.prepare("update lane_share_requests set state = 'expired' where id = ?").bind(row.id).run();
        return shareClosed();
      }
      const changed = await env.DB.prepare(`
        update lane_shares set preset = ?, risk = ?, ends_at = case when ? then ? else ends_at end, updated_at = ?, version = version + 1
        where id = ? and state = 'active'
      `).bind(preset, risk, endsAt !== undefined ? 1 : 0, endsAt ?? null, now, grant.id).run();
      if ((changed.meta?.changes ?? 0) !== 1) {
        // The guest left while this ran.
        await env.DB.prepare("update lane_share_requests set state = 'expired' where id = ?").bind(row.id).run();
        return shareClosed();
      }
      grantId = grant.id;
    } else {
      const grant = row.grant_id && GRANT_ID.test(row.grant_id) ? await loadRow(env, row.grant_id) : null;
      if (!grant || grant.receiver_user_id !== row.requester_user_id || effectiveState(grant, now) !== "active") {
        // The guest left the lane since asking: nothing to wake for.
        await env.DB.prepare("update lane_share_requests set state = 'expired' where id = ?").bind(row.id).run();
        return shareClosed();
      }
      const computer = await cloudComputerOf(env, grant);
      wake = !computer ? "not_cloud" : await wakeFor(options, grant.giver_user_id, computer, now);
      // A refusal (credits, too many computers awake) can pass: the ask stays open to try again.
      if (wake === "refused") await reopen(env, row.id);
    }
    if (grantId) {
      await env.DB.batch([
        env.DB.prepare("update lane_share_requests set result_grant_id = ? where id = ?").bind(grantId, row.id),
        // The lane moved while this approve ran (the move updates in-flight approvals): the grant follows.
        env.DB.prepare("update lane_shares set machine_key = (select machine_key from lane_share_requests where id = ?) where id = ? and machine_key <> (select machine_key from lane_share_requests where id = ?)")
          .bind(row.id, grantId, row.id),
      ]);
    }
  } catch (error) {
    // A failed write must not use up the request: it opens again, so the owner can approve it once more.
    if (!grantId) await reopen(env, row.id).catch(() => logLaneShare({ event: "lane_share.recovery_failed", userId, code: "reopen" }));
    throw error;
  }
  logLaneShare({ event: "lane_share.request_approved", userId, grantId: grantId ?? undefined, code: row.kind });
  if (grantId && (row.kind === "join" || row.kind === "upgrade") && hasGuestPushRelay(env)) {
    const owner = row.giver_label?.trim() || "Someone";
    const lane = row.lane_label?.trim() || "a lane";
    const note = row.kind === "join"
      ? { title: `${owner} let you into ${lane}`, body: "Open DAEX to view the shared lane.", grantId }
      : { title: `${owner} updated your access on ${lane}`, body: "Open DAEX to continue collaborating.", grantId };
    scheduleGuestPush(options, () => notifyLaneShareGuest(env, row.requester_user_id, note));
  }
  const decision: LaneShareRequestDecision = {
    request: giverRequestView(await reloadRequest(env, row.id), now),
    grant: grantId ? giverView(await reload(env, grantId), now) : null,
    wake,
  };
  return json(decision);
}

async function handleDeny(env: LaneShareEnv, userId: string, id: string, now: number): Promise<Response> {
  const row = await loadRequest(env, id);
  if (!row || row.giver_user_id !== userId) return notFound();
  if (!(await decide(env, row, "denied", now))) return requestGone();
  logLaneShare({ event: "lane_share.request_denied", userId, code: row.kind });
  const decision: LaneShareRequestDecision = { request: giverRequestView(await reloadRequest(env, row.id), now), grant: null, wake: null };
  return json(decision);
}

async function handleWithdraw(env: LaneShareEnv, userId: string, id: string, now: number): Promise<Response> {
  const row = await loadRequest(env, id);
  if (!row || row.requester_user_id !== userId) return notFound();
  await env.DB.prepare("update lane_share_requests set state = 'withdrawn', decided_at = ?, updated_at = ? where id = ? and state = 'pending'")
    .bind(now, now, id).run();
  return json({ request: requestView(await reloadRequest(env, id), now) });
}

/**
 * `POST /lane-shares/:grantId/knock`. The guest of an active grant asks for
 * more access (`wantedPreset`). Anyone else signed in who holds the invite's
 * address asks to join (an invite opened while signed in to another account).
 */
export async function handleGrantKnock(request: Request, env: LaneShareEnv, userId: string, id: string, now: number): Promise<Response> {
  const body = (await readJsonBody(request)) ?? {};
  const note = cleanNote(body.note);
  const wanted = body.wantedPreset === undefined ? null : parsePreset(body.wantedPreset);
  if (note === false || (body.wantedPreset !== undefined && !wanted)) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const row = await loadRow(env, id);
  if (!row) return notFound();
  if (row.giver_user_id === userId) return fail("self_invite", "You shared this lane.", 400);
  const state = effectiveState(row, now);
  if (row.receiver_user_id === userId) {
    if (state !== "active") return shareClosed();
    if (!wanted) return badRequest("Say which access you'd like.");
    if (wanted === row.preset) return badRequest("You already have that access.");
    const made = await openRequest(env, userId, row, { kind: "upgrade", linkId: null, grantId: row.id, wantedPreset: wanted, note }, now);
    return made instanceof Response ? made : json({ request: requestView(made, now) }, 201);
  }
  if (state !== "pending" && state !== "active") return shareClosed();
  const existing = await activeGrantOf(env, row.giver_user_id, row.lane_id, userId);
  if (existing && effectiveState(existing, now) === "active") {
    return fail("already_shared", "You already have access to this lane.", 409);
  }
  const made = await openRequest(env, userId, row, { kind: "join", linkId: null, grantId: row.id, wantedPreset: row.preset, note }, now);
  return made instanceof Response ? made : json({ request: requestView(made, now) }, 201);
}

// ---------------------------------------------------------------------------
// Cloud wakes

type CloudComputer = { instance_id: string; status: string };

const RESTING = new Set(["sleeping", "stopped"]);
/** A guest wake this recent is still starting the computer: another wake call joins it instead of starting a second. */
const GUEST_WAKE_IN_FLIGHT_MS = 3 * 60_000;

/** The grant's machine as a cloud computer of the owner, or null when it is not one. */
async function cloudComputerOf(env: LaneShareEnv, grant: Pick<ShareRow, "giver_user_id" | "machine_key">): Promise<CloudComputer | null> {
  try {
    return await env.DB.prepare(`
      select instance_id, status from cloud_computers where user_id = ? and lower(machine_key) = lower(?) and deleted_at is null
      order by created_at desc limit 1
    `).bind(grant.giver_user_id, grant.machine_key).first<CloudComputer>();
  } catch {
    // No cloud tables (a directory without DAEX Cloud): no lane is on one.
    return null;
  }
}

async function wakeFor(options: LaneShareLinkOptions, giverUserId: string, computer: CloudComputer, now: number): Promise<LaneShareWakeOutcome> {
  if (!RESTING.has(computer.status)) return "awake";
  if (!options.wakeComputer) return "refused";
  const outcome = await options.wakeComputer(giverUserId, computer.instance_id, now);
  if (outcome === "woken") return "woken";
  if (outcome === "awake") return "awake";
  return "refused";
}

/** Guest-started awake time today on a lane: each wake until the computer's next sleep or stop. */
async function usedGuestMinutes(env: LaneShareEnv, giverUserId: string, laneId: string, now: number): Promise<{ minutes: number; wakes: number }> {
  const rows = await env.DB.prepare(`
    select instance_id, woken_at from lane_share_guest_wakes where giver_user_id = ? and lane_id = ? and day = ?
  `).bind(giverUserId, laneId, utcDayKey(now)).all<{ instance_id: string; woken_at: number }>();
  let ms = 0;
  for (const wake of rows.results ?? []) {
    const slept = await env.DB.prepare(`
      select min(created_at) as at from cloud_power_log where instance_id = ? and created_at > ? and action in ('sleep', 'stop')
    `).bind(wake.instance_id, wake.woken_at).first<{ at: number | null }>().catch(() => null);
    ms += Math.max(0, Math.min(slept?.at ?? now, now) - wake.woken_at);
  }
  return { minutes: Math.ceil(ms / 60_000), wakes: (rows.results ?? []).length };
}

type SettingsRow = { guest_wake: number; guest_wake_minutes: number };

async function laneSettings(env: LaneShareEnv, userId: string, laneId: string, now: number): Promise<LaneShareLaneSettings> {
  const row = await env.DB.prepare("select guest_wake, guest_wake_minutes from lane_share_lane_settings where giver_user_id = ? and lane_id = ?")
    .bind(userId, laneId).first<SettingsRow>();
  const used = await usedGuestMinutes(env, userId, laneId, now);
  return {
    laneId,
    guestWake: row?.guest_wake === 1,
    guestWakeMinutes: row?.guest_wake_minutes ?? LANE_SHARE_GUEST_WAKE_DEFAULT_MINUTES,
    usedMinutesToday: used.minutes,
  };
}

async function handlePutLaneSettings(request: Request, env: LaneShareEnv, userId: string, laneId: string, now: number): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body || typeof body.guestWake !== "boolean") return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const minutesRaw = body.guestWakeMinutes ?? LANE_SHARE_GUEST_WAKE_DEFAULT_MINUTES;
  if (typeof minutesRaw !== "number" || !Number.isSafeInteger(minutesRaw)) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const minutes = Math.min(LANE_SHARE_GUEST_WAKE_MAX_MINUTES, Math.max(15, minutesRaw));
  await env.DB.prepare(`
    insert into lane_share_lane_settings (giver_user_id, lane_id, guest_wake, guest_wake_minutes, updated_at) values (?, ?, ?, ?, ?)
    on conflict(giver_user_id, lane_id) do update set guest_wake = excluded.guest_wake, guest_wake_minutes = excluded.guest_wake_minutes,
      updated_at = excluded.updated_at
  `).bind(userId, laneId, body.guestWake ? 1 : 0, minutes, now).run();
  return json(await laneSettings(env, userId, laneId, now));
}

/**
 * `POST /lane-shares/:grantId/wake`, the guest of an active grant. An awake
 * computer needs nothing. A sleeping one wakes only when the owner allowed
 * guests to wake it and today's guest-started time is under the owner's cap;
 * otherwise the owner gets a wake request. A guest never wakes it otherwise.
 */
export async function handleGrantWake(env: LaneShareEnv, userId: string, id: string, now: number, options: LaneShareLinkOptions): Promise<Response> {
  const row = await loadRow(env, id);
  if (!row || row.receiver_user_id !== userId) return notFound();
  if (effectiveState(row, now) !== "active") return shareClosed();
  const owner = row.giver_label?.trim() || "The owner";
  const computer = await cloudComputerOf(env, row);
  const answer = (outcome: LaneShareWakeOutcome, message: string, extra: Partial<LaneShareWakeResponse> = {}) =>
    json({ outcome, message, request: null, minutesLeftToday: null, ...extra } satisfies LaneShareWakeResponse);
  if (!computer) return answer("not_cloud", `${owner}'s computer is offline. The lane opens when it's back.`);
  if (!RESTING.has(computer.status)) return answer("awake", "It's awake. Connecting…");
  const settings = await laneSettings(env, row.giver_user_id, row.lane_id, now);
  const used = await usedGuestMinutes(env, row.giver_user_id, row.lane_id, now);
  const left = Math.max(0, settings.guestWakeMinutes - used.minutes);
  if (settings.guestWake && left > 0 && used.wakes < LANE_SHARE_GUEST_WAKES_PER_DAY) {
    // The wake row is written before the wake, in one conditional insert: of
    // overlapping wakes only one passes the day's count, and a wake of the
    // same computer in the last minutes is already on its way.
    const wakeId = `gw_${randomHex(12)}`;
    const reserved = await env.DB.prepare(`
      insert into lane_share_guest_wakes (id, giver_user_id, lane_id, grant_id, instance_id, day, woken_at)
      select ?, ?, ?, ?, ?, ?, ?
      where (select count(*) from lane_share_guest_wakes where giver_user_id = ? and lane_id = ? and day = ?) < ?
        and not exists (select 1 from lane_share_guest_wakes where instance_id = ? and woken_at > ?)
    `).bind(
      wakeId, row.giver_user_id, row.lane_id, row.id, computer.instance_id, utcDayKey(now), now,
      row.giver_user_id, row.lane_id, utcDayKey(now), LANE_SHARE_GUEST_WAKES_PER_DAY,
      computer.instance_id, now - GUEST_WAKE_IN_FLIGHT_MS,
    ).run();
    if ((reserved.meta?.changes ?? 0) === 1) {
      let outcome: LaneShareWakeOutcome = "refused";
      try {
        outcome = await wakeFor(options, row.giver_user_id, computer, now);
      } finally {
        // Only a real wake counts toward the owner's guest time.
        if (outcome !== "woken") {
          await env.DB.prepare("delete from lane_share_guest_wakes where id = ?").bind(wakeId).run()
            .catch(() => logLaneShare({ event: "lane_share.recovery_failed", userId, grantId: row.id, code: "wake_release" }));
        }
      }
      if (outcome === "woken") {
        logLaneShare({ event: "lane_share.guest_wake", userId, grantId: row.id, code: "woken" });
        return answer("woken", "Waking it up. This takes a few seconds.", { minutesLeftToday: left });
      }
      if (outcome === "awake") return answer("awake", "It's awake. Connecting…", { minutesLeftToday: left });
    } else {
      const inFlight = await env.DB.prepare("select 1 as found from lane_share_guest_wakes where instance_id = ? and woken_at > ? limit 1")
        .bind(computer.instance_id, now - GUEST_WAKE_IN_FLIGHT_MS).first<{ found: number }>();
      if (inFlight) return answer("woken", "Waking it up. This takes a few seconds.", { minutesLeftToday: left });
    }
    // A wake the cloud refused (credits, the awake cap): ask the owner instead.
  }
  const made = await openRequest(env, userId, row, { kind: "wake", linkId: null, grantId: row.id, wantedPreset: null, note: null }, now);
  if (made instanceof Response) return made;
  const why = settings.guestWake && left <= 0 ? ` Today's guest time on it is used up.` : "";
  return answer("asked", `It's asleep.${why} We asked ${owner} to wake it.`, {
    request: requestView(made, now),
    minutesLeftToday: settings.guestWake ? left : null,
  });
}

// ---------------------------------------------------------------------------
// The lane moved, and the cron

/**
 * A lane moved to another machine of the owner: the writes that make its
 * links and open requests follow, for the move's own batch. An unused
 * one-time link turns off instead: the access it gives is stored on the old
 * computer, so the new one could not honor it.
 */
export function laneShareLinkMoveStatements(env: LaneShareEnv, userId: string, laneId: string, machineKey: string, now: number): D1PreparedStatement[] {
  return [
    env.DB.prepare(`
      update lane_share_links set revoked_at = ?, updated_at = ?
      where giver_user_id = ? and lane_id = ? and kind = 'once' and revoked_at is null and claimed_at is null and machine_key <> ?
    `).bind(now, now, userId, laneId, machineKey),
    env.DB.prepare("update lane_share_links set machine_key = ?, updated_at = ? where giver_user_id = ? and lane_id = ? and revoked_at is null")
      .bind(machineKey, now, userId, laneId),
    // Pending asks, and approvals still making their grant (it follows them).
    env.DB.prepare(`
      update lane_share_requests set machine_key = ?, updated_at = ?
      where giver_user_id = ? and lane_id = ? and (state = 'pending' or (state = 'approved' and result_grant_id is null))
    `).bind(machineKey, now, userId, laneId),
  ];
}

const SWEEP_BATCH = 500;
const KEEP_MS = 90 * DAY_MS;

/** Cron: closes requests past their life, and deletes old links, requests and wake rows. Bounded per tick. */
export async function cleanupLaneShareLinks(env: { DB: D1Database }, now: number = Date.now()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`
      update lane_share_requests set state = 'expired', decided_at = ?, updated_at = ?
      where id in (select id from lane_share_requests where state = 'pending' and created_at <= ? limit ?)
    `).bind(now, now, now - LANE_SHARE_REQUEST_TTL_MS, SWEEP_BATCH),
    env.DB.prepare(`
      delete from lane_share_requests where id in (select id from lane_share_requests where state <> 'pending' and updated_at < ? limit ?)
    `).bind(now - KEEP_MS, SWEEP_BATCH),
    env.DB.prepare(`
      delete from lane_share_links where id in (select id from lane_share_links
        where (revoked_at is not null and revoked_at < ?) or (kind = 'once' and expires_at < ?) limit ?)
    `).bind(now - KEEP_MS, now - KEEP_MS, SWEEP_BATCH),
    env.DB.prepare("delete from lane_share_guest_wakes where woken_at < ?").bind(now - 7 * DAY_MS),
  ]);
}

/** Account deletion: the account's open asks close, and its links stop. */
export async function closeLaneShareLinksForAccount(env: { DB: D1Database }, userId: string, now: number = Date.now()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("update lane_share_links set revoked_at = ?, updated_at = ? where giver_user_id = ? and revoked_at is null").bind(now, now, userId),
    env.DB.prepare(`
      update lane_share_requests set state = 'withdrawn', decided_at = ?, updated_at = ?
      where (giver_user_id = ? or requester_user_id = ?) and state = 'pending'
    `).bind(now, now, userId, userId),
    env.DB.prepare("delete from lane_share_requests where requester_user_id = ? and state <> 'pending'").bind(userId),
    env.DB.prepare("delete from lane_share_lane_settings where giver_user_id = ?").bind(userId),
  ]);
}
