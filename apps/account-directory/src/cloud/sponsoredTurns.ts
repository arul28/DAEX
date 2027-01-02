import { DEFERRED_ASK_PREFIX } from "./adPrice";
import { ROUTED_KEY_PREFIX, SIDEBAR_KEY_PREFIX, TIMED_KEY_PREFIX, type CloudSponsoredAd, type CloudSponsoredAdAnswer, type CloudSponsoredFormat, type CloudSponsoredNoAdReason } from "./contract";
import type { GravityEnv } from "./gravity";
import { reportCloudFailure } from "./store";

// Each reply's card answer (`cloud_sponsored_turns`), kept a day so every
// screen that opens the reply shows the same card. Gravity is asked once per
// reply, or twice when the ask sent with the message got no card: the reply's
// end then asks once more with the reply's own text (`claimRetry`). A card
// once kept is never replaced, and shows once: on the surface whose reply's-end
// ask reaches it first (`markTurnShown`), so a reply sent from the desktop and
// read on the phone shows the desktop's card there, never a second one.

/** How long a reply's answer is kept (shown cards, hidden marks, no-fill dedup, feedback). */
export const TURN_TTL_MS = 24 * 60 * 60_000;
/**
 * Gravity rejects impressions on ads older than one hour. Any saved card that
 * has never been shown on screen (`shown_by === ""`) expires after 55 minutes
 * (5-minute margin for delivery and render) so the next open fetches a fresh ad
 * instead of displaying one whose impression would be rejected.
 */
export const UNSHOWN_AD_TTL_MS = 55 * 60_000;

/** A reply's ask is being answered: the row is claimed, Gravity's answer not in yet. */
const PENDING_TURN = "pending";
/** The turn's second request (after the send's answered no card) is being answered. */
const PENDING_RETRY = "pending_retry";
/**
 * The ask sent with the turn's message (`phase: "send"`) got no card: the ask
 * at the reply's end may ask once more, with the reply's own text. Any other
 * reader takes it as no card.
 */
const SEND_NO_FILL = "no_fill_send";
/** Same as `SEND_NO_FILL`, for a brand-new Free Models chat whose Send preceded first inference (`verifiedChat === false`). */
const SEND_NO_FILL_DEFERRED = "no_fill_send_deferred";
/**
 * Partner failure (`askGravity` returned `null`: timeout or 5xx) saved as the turn's terminal or retryable
 * no-card row. Distinct from confirmed Gravity `no_fill` so partner outages never count toward zero-fill
 * restrictions (`adPriceZeroFillReason` / `noFillCooldownRemainingMs`), while preserving identical client
 * dedup and reply-end retry semantics.
 */
const PARTNER_UNAVAILABLE = "partner_unavailable";
const SEND_PARTNER_UNAVAILABLE = "no_fill_send_unavailable";
const SEND_PARTNER_UNAVAILABLE_DEFERRED = "no_fill_send_deferred_unavailable";
/**
 * A filled `phase: "send"` card saved before a brand-new DAEX Free Models chat
 * had its first server-recorded inference (`verifiedChat === false`): target
 * verification was intentionally deferred to reply end, distinct from a failed
 * Send mark write.
 */
const SEND_DEFERRED_TARGETS = "send_deferred_targets";
/**
 * A card saved by a quiet background pre-fetch (`phase: "prefetch"`): `ad_json`
 * is present and `shown_by = ''`, and ZERO ad-price proof or `ask:<turn>` mark
 * was written yet. Encodes the server-verified targets present when Gravity
 * ran (`prefetched:<instanceId>|<phoneId>|<free>`) so a later visible `show`
 * can never cross-back onto a different computer or a newly-started phone.
 */
const PREFETCHED_AD = "prefetched";
const PREFETCHED_PREFIX = "prefetched:";
/** A kept card asked for a DAEX Free Models chat, with nothing else to note about it. */
const FREE_MODELS_AD = "free_models";
const FREE_MODELS_SUFFIX = `|${FREE_MODELS_AD}`;
export type PrefetchTargets = { instanceId: string | null; phoneId: string | null; free: boolean };

const encodePrefetchReason = (targets: PrefetchTargets | undefined, freeModels: boolean): string => (targets
  ? `${PREFETCHED_PREFIX}${targets.instanceId ?? ""}|${targets.phoneId ?? ""}|${targets.free ? "1" : "0"}${freeModels ? FREE_MODELS_SUFFIX : ""}`
  : PREFETCHED_AD);

const decodePrefetchReason = (reason: string | null): { prefetched: boolean; prefetchTargets?: PrefetchTargets } => {
  if (reason === PREFETCHED_AD) return { prefetched: true };
  if (!reason || !reason.startsWith(PREFETCHED_PREFIX)) return { prefetched: false };
  const [instanceId, phoneId, free] = reason.slice(PREFETCHED_PREFIX.length).split("|");
  return {
    prefetched: true,
    prefetchTargets: { instanceId: instanceId || null, phoneId: phoneId || null, free: free === "1" },
  };
};

/**
 * Whether a kept card was asked for a DAEX Free Models chat, so its thumbs up or down follows that answer. A
 * prefetched card with no targets is the server's own cover request (`askFreeModelCoverage`), always theirs.
 */
export const askedForFreeModels = (reason: string | null): boolean =>
  reason === FREE_MODELS_AD || reason === SEND_DEFERRED_TARGETS || reason === PREFETCHED_AD || reason?.endsWith(FREE_MODELS_SUFFIX) === true
  || decodePrefetchReason(reason).prefetchTargets?.free === true;

export const IS_PREFETCHED_SQL = `(coalesce(reason, '') = '${PREFETCHED_AD}' or substr(coalesce(reason, ''), 1, ${PREFETCHED_PREFIX.length}) = '${PREFETCHED_PREFIX}')`;

/** Reserved turn id used when a client pre-warms a finished chat before opening its transcript (`phase: "prefetch", turnId: "latest"`). */
export const PREFETCH_LATEST_TURN_ID = "prefetch:latest";
/** A claim older than this was never answered (its Worker stopped): the turn may be asked once more. */
export const STALE_CLAIM_MS = 15_000;

/**
 * A reply's kept row: its answer, or that a request for it is still out
 * (`pending`: the first, `retrying`: the second), or that the send's request
 * answered no card (`send_no_fill`). `claimedAt`: when the open request began.
 * `prefetched`: true when the stored ad came from `phase: "prefetch"` (no
 * `ask:<turn>` mark written yet), with `prefetchTargets` recording the targets
 * verified when Gravity ran.
 */
export type StoredTurn = {
  answer: CloudSponsoredAdAnswer;
  state: "answer" | "pending" | "retrying" | "send_no_fill" | "replace_prefetch" | "expired_unshown";
  claimedAt: number;
  prefetched?: boolean;
  prefetchTargets?: PrefetchTargets;
  /** True when the row has not been claimed by any surface yet (`shown_by === ''`). */
  firstShow?: boolean;
  /** Dismissed on any surface. The request still counts at reply end. */
  hidden?: boolean;
  /** True when another surface already claimed this prefetched card (`shown_by` belongs to another placement). */
  shownElsewhere?: boolean;
  /** True when a Free Models Send card intentionally deferred target verification before first inference. */
  deferredSendTargets?: boolean;
  /** True when a retryable Send row came from a partner failure (`askGravity === null`) rather than confirmed `no_fill`. */
  partnerUnavailable?: boolean;
};

/**
 * The reply's saved answer, for a reader asking in `placementId` (and its
 * `format`). A card asked for another placement (the reply opened on another
 * surface) is this reader's only while no surface showed it (`shown_by` '':
 * `markTurnShown`) or this placement already owns it (`shown_by === placementId`),
 * and only in a compatible format (card formats `below_reply` <-> `above_prompt`,
 * or an `inline` card falling back to `below_reply` when no reply host exists),
 * without Gravity's design (drawn for the original placement). An unshown
 * prefetched card in an incompatible format (`below_reply`/`above_prompt` read
 * by `inline`) reports `replace_prefetch` so a visible request can replace it
 * cleanly instead of caching terminal `no_fill`. A card shown on another
 * placement is no card here (preserving prefetch metadata so the non-owning
 * surface never writes a proof or meter reset for it).
 */
export async function readTurn(env: GravityEnv, userId: string, chatId: string, turnId: string, placementId: string, format: CloudSponsoredFormat, now: number): Promise<StoredTurn | null> {
  const row = await env.DB.prepare("select ad_json, reason, created_at, placement_id, format, shown_by, hidden_at from cloud_sponsored_turns where user_id = ? and chat_id = ? and turn_id = ?")
    .bind(userId, chatId, turnId).first<{ ad_json: string | null; reason: string | null; created_at: number; placement_id: string | null; format: string | null; shown_by: string | null; hidden_at: number | null }>();
  if (!row || now - row.created_at > TURN_TTL_MS) return null;
  const claimedAt = row.created_at;
  const noFill: CloudSponsoredAdAnswer = { ad: null, reason: "no_fill" };
  const { prefetched, prefetchTargets } = decodePrefetchReason(row.reason);
  const prefetchMeta = prefetched ? { prefetched: true as const, ...(prefetchTargets ? { prefetchTargets } : {}) } : {};
  const isDeferredSend = row.reason === SEND_DEFERRED_TARGETS || row.reason === SEND_NO_FILL_DEFERRED || row.reason === SEND_PARTNER_UNAVAILABLE_DEFERRED;
  const deferredMeta = isDeferredSend ? { deferredSendTargets: true as const } : {};
  const isPartnerUnavailable = row.reason === PARTNER_UNAVAILABLE || row.reason === SEND_PARTNER_UNAVAILABLE || row.reason === SEND_PARTNER_UNAVAILABLE_DEFERRED;
  const partnerUnavailableMeta = isPartnerUnavailable ? { partnerUnavailable: true as const } : {};
  if (row.hidden_at != null) {
    // Hidden prefetched rows authorize proof only for the placement that actually claimed display ownership (`shown_by === placementId`),
    // never for an unshown prefetch (`shown_by === ''`) or another placement. Deferred-target Free Models Send rows stay owner-scoped too.
    const nonOwnerPrefetch = prefetched && row.shown_by !== placementId;
    const nonOwnerDeferred = isDeferredSend && (row.shown_by ? row.shown_by !== placementId : row.placement_id !== placementId);
    const shownElsewhere = nonOwnerPrefetch || nonOwnerDeferred;
    return { answer: noFill, state: "answer", claimedAt, hidden: true, ...prefetchMeta, ...deferredMeta, ...(shownElsewhere ? { shownElsewhere: true as const } : {}) };
  }
  if (!row.ad_json && row.reason === PENDING_TURN) return { answer: noFill, state: "pending", claimedAt };
  if (!row.ad_json && row.reason === PENDING_RETRY) return { answer: noFill, state: "retrying", claimedAt };
  if (!row.ad_json && (row.reason === SEND_NO_FILL || row.reason === SEND_NO_FILL_DEFERRED || row.reason === SEND_PARTNER_UNAVAILABLE || row.reason === SEND_PARTNER_UNAVAILABLE_DEFERRED)) {
    return { answer: noFill, state: "send_no_fill", claimedAt, ...deferredMeta, ...partnerUnavailableMeta };
  }
  const here = row.placement_id === placementId;
  if (!row.ad_json) {
    if (row.reason === PARTNER_UNAVAILABLE) return { answer: noFill, state: "answer", claimedAt };
    return { answer: here ? { ad: null, reason: (row.reason || "no_fill") as CloudSponsoredNoAdReason } : noFill, state: "answer", claimedAt };
  }
  // Shown on another surface: seen once already (preserve prefetch & deferred-Send ownership so non-owners skip proof/meter effects).
  if (row.shown_by && row.shown_by !== placementId) {
    const shownElsewhere = prefetched || isDeferredSend;
    return { answer: noFill, state: "answer", claimedAt, ...prefetchMeta, ...deferredMeta, ...(shownElsewhere ? { shownElsewhere: true as const } : {}) };
  }
  // An unshown prefetched ad older than Gravity's 1-hour impression window would have its impression rejected.
  // Signal `expired_unshown` regardless of format so the caller atomically discards the row and fetches a fresh ad.
  if (prefetched && row.shown_by === "" && now - row.created_at > UNSHOWN_AD_TTL_MS) {
    return { answer: noFill, state: "expired_unshown", claimedAt };
  }
  const rowFormat = (row.format ?? "below_reply") as CloudSponsoredFormat;
  const sameFormat = rowFormat === format;
  const cardCompatible = rowFormat !== "inline" && format !== "inline";
  // An inline card already satisfies the stricter inline copy length limit, so falling back to plain below_reply when no reply host exists keeps the saved card.
  const inlineToBelowReply = rowFormat === "inline" && format === "below_reply";
  const elsewhere = !here;
  const unshown = row.shown_by === "";
  const claimedHere = row.shown_by === placementId;
  const nonOwnerDeferredElsewhere = isDeferredSend && elsewhere ? { ...deferredMeta, shownElsewhere: true as const } : {};
  if (elsewhere && row.shown_by == null) return { answer: noFill, state: "answer", claimedAt, ...nonOwnerDeferredElsewhere };
  if (!sameFormat) {
    if (cardCompatible || inlineToBelowReply) {
      if (!unshown && !claimedHere && elsewhere) return { answer: noFill, state: "answer", claimedAt, ...nonOwnerDeferredElsewhere };
    } else if (prefetched && unshown) {
      return { answer: noFill, state: "replace_prefetch", claimedAt };
    } else if (elsewhere) {
      return { answer: noFill, state: "answer", claimedAt, ...nonOwnerDeferredElsewhere };
    }
  }
  // Unshown `send` cards (`!prefetched`: turn's single already-counted request and target binding) stay in D1
  // for dedup/timed-turn/stopped-turn checks, and suppress the stale ad (`no_fill`) without re-asking Gravity.
  // Checked after the incompatible-placement ownership checks above so non-owning placements keep `shownElsewhere`.
  if (unshown && now - row.created_at > UNSHOWN_AD_TTL_MS) {
    return { answer: noFill, state: "answer", claimedAt, ...deferredMeta };
  }
  let ad: CloudSponsoredAd;
  try {
    ad = JSON.parse(row.ad_json) as CloudSponsoredAd;
  } catch {
    reportCloudFailure("cloud.sponsored.turn_unreadable", {});
    return { answer: noFill, state: "answer", claimedAt };
  }
  const firstShow = unshown;
  if (!elsewhere && sameFormat) return { answer: { ad }, state: "answer", claimedAt, firstShow, ...prefetchMeta, ...deferredMeta };
  const { gravity: _design, ...plain } = ad;
  return { answer: { ad: plain }, state: "answer", claimedAt, firstShow, ...prefetchMeta, ...deferredMeta };
}

/**
 * The reply's kept card is drawn on `placementId` (its reply's-end ask, made
 * only while the card's place is on screen), in one statement: true when this
 * placement may show it, now marked as the one that did. Only a card no
 * surface showed yet (''), one this placement showed, or an older row's own
 * placement (null). Of two surfaces asking at once, one shows it. Preserves
 * any `prefetched:...` targets in `reason` so a transient proof-write failure
 * still has the verified targets on the owning placement's retry. Bounded by
 * construction: it writes only a kept row, which only a counted request made.
 */
export async function markTurnShown(env: GravityEnv, userId: string, chatId: string, turnId: string, placementId: string, now: number): Promise<boolean> {
  const marked = await env.DB.prepare(`
    update cloud_sponsored_turns set shown_by = ?
    where user_id = ? and chat_id = ? and turn_id = ? and ad_json is not null and hidden_at is null
      and ((shown_by = '' and created_at >= ?) or shown_by = ? or (shown_by is null and placement_id = ?))
  `).bind(placementId, userId, chatId, turnId, now - UNSHOWN_AD_TTL_MS, placementId, placementId).run();
  return (marked.meta?.changes ?? 0) === 1;
}

/**
 * Claims a reply before Gravity is asked: of two screens asking at once, only
 * the one that wrote the row asks. False when another ask holds it. Clears any
 * expired unshown card on the same key so a fresh ask (or cover refresh) can
 * claim it atomically.
 */
export async function claimTurn(env: GravityEnv, userId: string, chatId: string, turnId: string, format: CloudSponsoredFormat, placementId: string, now: number): Promise<boolean> {
  const [, , claim] = await env.DB.batch([
    env.DB.prepare("delete from cloud_sponsored_turns where created_at < ?").bind(now - TURN_TTL_MS),
    env.DB.prepare(`delete from cloud_sponsored_turns where user_id = ? and chat_id = ? and turn_id = ? and ad_json is not null and ${IS_PREFETCHED_SQL} and shown_by = '' and hidden_at is null and created_at < ?`)
      .bind(userId, chatId, turnId, now - UNSHOWN_AD_TTL_MS),
    env.DB.prepare(`
      insert into cloud_sponsored_turns (user_id, chat_id, turn_id, ad_json, reason, created_at, format, placement_id, shown_by) values (?, ?, ?, null, ?, ?, ?, ?, '')
      on conflict (user_id, chat_id, turn_id) do nothing
    `).bind(userId, chatId, turnId, PENDING_TURN, now, format, placementId),
  ]);
  return (claim?.meta?.changes ?? 0) === 1;
}

/** Whether a card request of this chat is with Gravity now (a claim older than `STALE_CLAIM_MS` died). */
export async function cardRequestOut(env: GravityEnv, userId: string, chatId: string, now: number): Promise<boolean> {
  return await env.DB.prepare("select 1 from cloud_sponsored_turns where user_id = ? and chat_id = ? and ad_json is null and reason in (?, ?) and created_at >= ? limit 1")
    .bind(userId, chatId, PENDING_TURN, PENDING_RETRY, now - STALE_CLAIM_MS).first() !== null;
}

/**
 * Saves the answer of the request that claimed the row at `claimedAt` (its
 * `now`), only while that claim still holds it: a request whose claim was
 * taken over (`claimRetry`, after `STALE_CLAIM_MS`) never overwrites the
 * newer one. False when it didn't save. `fromSend`: the ask sent with the
 * message, whose no card the reply's end may ask about once more.
 * `sessionChatId`: the chat whose Gravity session the card was asked under,
 * when not `chatId` (a routed or sidebar card): its feedback goes under it.
 * `freeModels`: the card was asked for a DAEX Free Models chat (`askedForFreeModels`).
 * `withIt`: writes in the answer's own transaction, each only while the guard
 * it is given holds (this claim saved the answer).
 */
export async function saveTurn(env: GravityEnv, userId: string, chatId: string, turnId: string, claimedAt: number, answer: CloudSponsoredAdAnswer, { fromSend = false, fromPrefetch = false, deferredSendTargets = false, partnerUnavailable = false, prefetchTargets, sessionChatId, freeModels = false, withIt }: { fromSend?: boolean; fromPrefetch?: boolean; deferredSendTargets?: boolean; partnerUnavailable?: boolean; prefetchTargets?: PrefetchTargets; sessionChatId?: string; freeModels?: boolean; withIt?: (saved: { sql: string; binds: unknown[] }) => D1PreparedStatement[] } = {}): Promise<boolean> {
  const reason = answer.ad
    ? (fromPrefetch ? encodePrefetchReason(prefetchTargets, freeModels) : fromSend && deferredSendTargets ? SEND_DEFERRED_TARGETS : freeModels ? FREE_MODELS_AD : null)
    : partnerUnavailable
      ? (fromSend ? (deferredSendTargets ? SEND_PARTNER_UNAVAILABLE_DEFERRED : SEND_PARTNER_UNAVAILABLE) : PARTNER_UNAVAILABLE)
      : fromSend && (answer.reason ?? "no_fill") === "no_fill"
        ? (deferredSendTargets ? SEND_NO_FILL_DEFERRED : SEND_NO_FILL)
        : answer.reason ?? "no_fill";
  const save = env.DB.prepare(`
    update cloud_sponsored_turns set ad_json = ?, reason = ?, session_chat_id = ?
    where user_id = ? and chat_id = ? and turn_id = ? and created_at = ? and ad_json is null and reason in (?, ?)
  `).bind(answer.ad ? JSON.stringify(answer.ad) : null, reason, sessionChatId && sessionChatId !== chatId ? sessionChatId : null, userId, chatId, turnId, claimedAt, PENDING_TURN, PENDING_RETRY);
  const [saved] = await env.DB.batch([save, ...(withIt?.({
    sql: "exists (select 1 from cloud_sponsored_turns where user_id = ? and chat_id = ? and turn_id = ? and created_at = ? and reason is ?)",
    binds: [userId, chatId, turnId, claimedAt, reason],
  }) ?? [])]);
  return (saved?.meta?.changes ?? 0) === 1;
}

/**
 * Takes the turn for its second and last request, in one statement: of
 * several asks at the reply's end, only the one that changed the row asks,
 * and the row becomes this asker's placement, with nothing of an older answer
 * left (`hidden_at`, `shown_by`). Only a row with no card, in the state the asker read
 * (`from`): after the send's request answered none (`send_no_fill`), or a
 * first claim that was never answered (`pending`, `STALE_CLAIM_MS`). A first
 * claim that saved the send's no card meanwhile is never taken as a dead one.
 * Never a second retry.
 */
export async function claimRetry(env: GravityEnv, userId: string, chatId: string, turnId: string, format: CloudSponsoredFormat, placementId: string, now: number, from: "send_no_fill" | "pending"): Promise<boolean> {
  const claim = await env.DB.prepare(`
    update cloud_sponsored_turns set reason = ?, created_at = ?, format = ?, placement_id = ?, hidden_at = null, shown_by = ''
    where user_id = ? and chat_id = ? and turn_id = ? and ad_json is null
      and ${from === "send_no_fill" ? "reason in (?, ?, ?, ?)" : "reason = ? and created_at < ?"}
  `).bind(
    PENDING_RETRY, now, format, placementId,
    userId, chatId, turnId,
    ...(from === "send_no_fill"
      ? [SEND_NO_FILL, SEND_NO_FILL_DEFERRED, SEND_PARTNER_UNAVAILABLE, SEND_PARTNER_UNAVAILABLE_DEFERRED]
      : [PENDING_TURN, now - STALE_CLAIM_MS]),
  ).run();
  return (claim.meta?.changes ?? 0) === 1;
}

/**
 * Gravity didn't answer, or no request went: the claim made at `claimedAt`
 * goes, so a later ask for this reply may try again. `retry`: the claim was a
 * takeover of a dead first claim (`claimRetry` from `pending`) that the day's
 * limits refused, so the turn keeps no answer that a later read could take
 * for a request that went.
 */
export async function releaseTurn(env: GravityEnv, userId: string, chatId: string, turnId: string, claimedAt: number, { retry = false }: { retry?: boolean } = {}): Promise<void> {
  await env.DB.prepare("delete from cloud_sponsored_turns where user_id = ? and chat_id = ? and turn_id = ? and reason = ? and created_at = ?")
    .bind(userId, chatId, turnId, retry ? PENDING_RETRY : PENDING_TURN, claimedAt).run();
}

/**
 * Restores a turn's `no_fill_send` state when a quiet background prefetch
 * retry (`claimRetry` from `send_no_fill`) could not fill, so the later
 * visible reply open still retains its one Gravity retry.
 */
export async function restoreSendNoFill(env: GravityEnv, userId: string, chatId: string, turnId: string, claimedAt: number, sendAt: number, deferredSendTargets = false, partnerUnavailable = false): Promise<void> {
  const restoredReason = partnerUnavailable
    ? (deferredSendTargets ? SEND_PARTNER_UNAVAILABLE_DEFERRED : SEND_PARTNER_UNAVAILABLE)
    : (deferredSendTargets ? SEND_NO_FILL_DEFERRED : SEND_NO_FILL);
  await env.DB.prepare(`
    update cloud_sponsored_turns set reason = ?, created_at = ?, ad_json = null
    where user_id = ? and chat_id = ? and turn_id = ? and reason = ? and created_at = ? and ad_json is null
  `).bind(restoredReason, sendAt, userId, chatId, turnId, PENDING_RETRY, claimedAt).run();
}

/**
 * Deletes an unshown prefetched row whose format is incompatible with the
 * visible request (`inline` vs card), so the visible request can claim and
 * fetch its own card instead of caching a terminal `no_fill`.
 */
export async function releaseIncompatiblePrefetch(env: GravityEnv, userId: string, chatId: string, turnId: string, claimedAt: number): Promise<boolean> {
  const deleted = await env.DB.prepare(`
    delete from cloud_sponsored_turns
    where user_id = ? and chat_id = ? and turn_id = ? and created_at = ? and shown_by = '' and hidden_at is null and ${IS_PREFETCHED_SQL}
  `).bind(userId, chatId, turnId, claimedAt).run();
  return (deleted.meta?.changes ?? 0) === 1;
}

/**
 * Deletes an unshown prefetched/saved ad older than {@link UNSHOWN_AD_TTL_MS}
 * so the next request can claim the turn and fetch a fresh ad from Gravity.
 * Scoped to `${IS_PREFETCHED_SQL}` and guarded on `created_at = claimedAt` and
 * `shown_by = ''` so a concurrent display, newer claim, or `send` row is never
 * removed.
 */
export async function releaseExpiredUnshown(env: GravityEnv, userId: string, chatId: string, turnId: string, claimedAt: number, now: number): Promise<boolean> {
  const deleted = await env.DB.prepare(`
    delete from cloud_sponsored_turns
    where user_id = ? and chat_id = ? and turn_id = ? and created_at = ?
      and ad_json is not null and ${IS_PREFETCHED_SQL} and shown_by = '' and hidden_at is null and created_at < ?
  `).bind(userId, chatId, turnId, claimedAt, now - UNSHOWN_AD_TTL_MS).run();
  return (deleted.meta?.changes ?? 0) === 1;
}

/**
 * Finds the newest unshown stored card for `chatId` (from a prior `send` or
 * `prefetch:latest`) that is still within Gravity's impression window
 * ({@link UNSHOWN_AD_TTL_MS}) so an unread-chat background warm-up never asks
 * Gravity twice for a chat that already has a fresh ready card waiting in D1.
 */
export async function readLatestUnshownTurn(
  env: GravityEnv,
  userId: string,
  chatId: string,
  placementId: string,
  format: CloudSponsoredFormat,
  now: number,
): Promise<{ turnId: string; ad: CloudSponsoredAd } | null> {
  const row = await env.DB.prepare(`
    select turn_id, ad_json, placement_id, format from cloud_sponsored_turns
    where user_id = ? and chat_id = ? and ad_json is not null and shown_by = '' and hidden_at is null and created_at >= ?
      and (coalesce(format, 'below_reply') = ? or (? <> 'inline' and coalesce(format, 'below_reply') <> 'inline'))
      and substr(turn_id, 1, ${TIMED_KEY_PREFIX.length}) <> '${TIMED_KEY_PREFIX}'
      and substr(turn_id, 1, ${ROUTED_KEY_PREFIX.length}) <> '${ROUTED_KEY_PREFIX}'
      and substr(turn_id, 1, ${SIDEBAR_KEY_PREFIX.length}) <> '${SIDEBAR_KEY_PREFIX}'
    order by created_at desc limit 1
  `).bind(userId, chatId, now - UNSHOWN_AD_TTL_MS, format, format).first<{ turn_id: string; ad_json: string; placement_id: string | null; format: string | null }>();
  if (!row) return null;
  let ad: CloudSponsoredAd;
  try {
    ad = JSON.parse(row.ad_json) as CloudSponsoredAd;
  } catch {
    reportCloudFailure("cloud.sponsored.turn_unreadable", { latest: true });
    return null;
  }
  if (row.placement_id === placementId && (row.format ?? "below_reply") === format) return { turnId: row.turn_id, ad };
  const { gravity: _design, ...plain } = ad;
  return { turnId: row.turn_id, ad: plain };
}

/**
 * Atomically promotes a chat-level pre-warmed card (`prefetch:latest`) onto a
 * real `turnId` on first visible open so the reply-end ask reuses the warmed
 * card with zero second Gravity call, writes its single billing proof, and
 * never leaves `prefetch:latest` around for a second turn.
 * `replaceSendNoFill`: when the turn's earlier `phase: "send"` returned
 * `no_fill_send`, atomically replaces that empty send row with the warmed
 * `prefetch:latest` card in one batch instead of calling Gravity again.
 */
export async function claimPrefetchedLatest(
  env: GravityEnv,
  userId: string,
  chatId: string,
  turnId: string,
  placementId: string,
  format: CloudSponsoredFormat,
  now: number,
  { replaceSendNoFill = false, sendAt = null }: { replaceSendNoFill?: boolean; sendAt?: number | null } = {},
): Promise<StoredTurn | null> {
  if (turnId === PREFETCH_LATEST_TURN_ID) return null;
  const formatMatchSql = "(coalesce(format, 'below_reply') = ? or (? <> 'inline' and coalesce(format, 'below_reply') <> 'inline'))";
  // Never promote an expired unshown card (Gravity rejects impressions past 1h) or an older reply's `prefetch:latest` onto a newer reply whose send happened after `prefetch:latest` was created.
  const minCreatedAt = Math.max(now - UNSHOWN_AD_TTL_MS, sendAt ?? 0);
  const notOlderThanAskSql = "not exists (select 1 from cloud_ad_proofs where user_id = ? and chat_id = ? and turn_id in (?, ?) and kind = 'reply' and at > cloud_sponsored_turns.created_at)";
  const askTurnId = `ask:${turnId}`;
  const deferredAskTurnId = `${DEFERRED_ASK_PREFIX}${turnId}`;
  const promoteStmt = env.DB.prepare(`
    update cloud_sponsored_turns set turn_id = ?
    where user_id = ? and chat_id = ? and turn_id = ?
      and ad_json is not null and ${IS_PREFETCHED_SQL} and shown_by = '' and hidden_at is null
      and created_at >= ? and ${formatMatchSql}
      and ${notOlderThanAskSql}
      and not exists (select 1 from cloud_sponsored_turns where user_id = ? and chat_id = ? and turn_id = ?)
  `).bind(
    turnId,
    userId, chatId, PREFETCH_LATEST_TURN_ID,
    minCreatedAt, format, format,
    userId, chatId, askTurnId, deferredAskTurnId,
    userId, chatId, turnId,
  );
  let changes = 0;
  if (replaceSendNoFill) {
    const clearSendNoFillStmt = env.DB.prepare(`
      delete from cloud_sponsored_turns
      where user_id = ? and chat_id = ? and turn_id = ? and ad_json is null and reason in (?, ?, ?, ?)
        and exists (
          select 1 from cloud_sponsored_turns as p
          where p.user_id = ? and p.chat_id = ? and p.turn_id = ?
            and p.ad_json is not null and ${IS_PREFETCHED_SQL.replace(/reason/g, "p.reason")} and p.shown_by = '' and p.hidden_at is null
            and p.created_at >= ? and p.created_at >= cloud_sponsored_turns.created_at
            and (coalesce(p.format, 'below_reply') = ? or (? <> 'inline' and coalesce(p.format, 'below_reply') <> 'inline'))
        )
    `).bind(
      userId, chatId, turnId, SEND_NO_FILL, SEND_NO_FILL_DEFERRED, SEND_PARTNER_UNAVAILABLE, SEND_PARTNER_UNAVAILABLE_DEFERRED,
      userId, chatId, PREFETCH_LATEST_TURN_ID, minCreatedAt, format, format,
    );
    const [, promoted] = await env.DB.batch([clearSendNoFillStmt, promoteStmt]);
    changes = promoted?.meta?.changes ?? 0;
  } else {
    const promoted = await promoteStmt.run();
    changes = promoted.meta?.changes ?? 0;
  }
  if (changes !== 1) return null;
  return readTurn(env, userId, chatId, turnId, placementId, format, now);
}
