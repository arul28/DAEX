import {
  CLOUD_SPONSORED_RENDERERS,
  ROUTED_KEY_PREFIX,
  SIDEBAR_KEY_PREFIX,
  type CloudSponsoredAdAnswer,
  type CloudSponsoredDevice,
  type CloudSponsoredMessage,
  type CloudSponsoredNoAdReason,
  type CloudSponsoredSurface,
} from "./contract";
import type { CloudWaitUntil } from "./analytics";
import type { GravityAsk, GravityEnv } from "./gravity";
import { gravityUserTags } from "./gravityAd";
import { json, knowsPricingV3, shortString } from "./http";
import { readCloudSettings, type CloudSettings } from "./settings";
import { readConsent, requestNetwork, sponsoredRequester, yesHolds, type ConsentRow, type SponsoredRequester } from "./sponsoredConsent";
import { gravitySwitches, type Switches } from "./sponsoredSwitch";
import { adCopyPlace, adsOnHere, adsOnOf, cloudNetworkOf, countAdProof, nextProofDayAt, noteCloudNetworkProof, noteUnverified, type ProofAnswer } from "./adPrice";
import { adPriceZeroFillReason, noteFreeNetwork } from "./freeNetworks";
import { isFreeGithubHeld, settleIfFreeGithubHeld } from "./freePlanGithub";
import { ROUTED_AFTER_NO_CARD_MS, claimCardSlot, owedRoutedCard, owedSidebarCard, releaseCardSlot, slotRetryInMs, slotWaitMs, type CardRules, type CardSlot } from "./sponsoredCards";
import { saveTurn } from "./sponsoredTurns";
import { accountRules, loadAccount, reportCloudFailure, type AccountRow, type ComputerRow } from "./store";

/** A timed, routed, or sidebar ask the server could not answer in time, or whose proof it could not write: the app asks again this soon. */
export const CARD_RETRY_MS = 60_000;

/** A card's proof counted: written now, or already there (a write that landed before its try failed). */
export const provedBy = (answer: ProofAnswer): boolean => answer.counted || answer.reason === "repeat";

/**
 * A write a timed, routed, or sidebar card's request buys, tried twice: its result, or
 * null when both tries failed (the owner hears of each). Every write it
 * wraps is one per key, so a try that wrote before it failed is read as a
 * repeat the second time.
 */
export async function twice<T>(write: () => Promise<T>, failure: string): Promise<{ value: T } | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return { value: await write() };
    } catch (error) {
      reportCloudFailure(failure, { message: error instanceof Error ? error.message : "unknown", attempt });
    }
  }
  return null;
}

/**
 * A timed, routed, or sidebar card's proof (`write`, `countAdProof` under the slot's key), written once its request is
 * reserved and before the partner is asked, tried twice. Null only when no row of it stands: the slot goes back
 * and no request goes, so a reserved request that never went backs nothing.
 */
export async function writeCardProof(env: GravityEnv, userId: string, chatId: string, key: string, write: () => Promise<ProofAnswer>): Promise<{ proved: boolean } | null> {
  const proof = await twice(write, "cloud.ad_price.proof_failed");
  if (proof) return { proved: provedBy(proof.value) };
  const stands = await env.DB.prepare("select 1 as hit from cloud_ad_proofs where user_id = ? and chat_id = ? and turn_id = ? limit 1")
    .bind(userId, chatId, key).first<{ hit: number }>()
    .then((row) => row != null, (error: unknown) => {
      reportCloudFailure("cloud.ad_price.proof_failed", { message: error instanceof Error ? error.message : "unknown", read: true });
      return true;
    });
  if (!stands) return null;
  return {
    proved: await write().then(provedBy, (error: unknown) => {
      reportCloudFailure("cloud.ad_price.proof_failed", { message: error instanceof Error ? error.message : "unknown", attempt: 2 });
      return false;
    }),
  };
}

export type BackgroundCardDeps = {
  abovePromptSlug: string;
  cliTopSlug: string;
  cliWorkspaceMessages: () => CloudSponsoredMessage[];
  askCostMs: number;
  answerByMs: number;
  v3For: (env: GravityEnv, userId: string, settings?: CloudSettings) => Promise<boolean>;
  blockedReason: (env: GravityEnv, account: AccountRow, country: string | null, switches: Switches, v3: boolean) => Promise<CloudSponsoredNoAdReason | null>;
  honorGpc: (env: GravityEnv, account: AccountRow, consent: ConsentRow | null, who: SponsoredRequester, now: number) => Promise<ConsentRow | null>;
  ownCloudComputer: (env: GravityEnv, userId: string, instanceId: unknown) => Promise<ComputerRow | null>;
  chatRunsOn: (env: GravityEnv, userId: string, chatId: string, instanceId: string, now: number) => ReturnType<typeof adCopyPlace>;
  surfaceOf: (value: unknown, device: CloudSponsoredDevice) => CloudSponsoredSurface;
  readMessages: (value: unknown, keep: number) => CloudSponsoredMessage[];
  routedRequests: (settings: CloudSettings) => { kind: string; limit: number };
  dayCountUsed: (env: GravityEnv, now: number, userId: string, request: { kind: string; limit: number }, liveAds: boolean) => Promise<boolean>;
  reserveRequest: (env: GravityEnv, now: number, userId: string, request: { kind: string; limit: number }, liveAds: boolean) => Promise<boolean>;
  askGravity: (env: GravityEnv, request: Request, ask: GravityAsk, now: number, waitUntil?: CloudWaitUntil) => Promise<CloudSponsoredAdAnswer | null>;
};

type ResolvedBackgroundTarget = {
  cliParent?: boolean;
  cliSidebar?: boolean;
  slotChatId: string;
  keyPrefix: string;
  meta: Pick<CloudSponsoredAdAnswer, "routed" | "sidebar">;
  writeProof?: (key: string) => Promise<ProofAnswer>;
};

/**
 * Shared execution pipeline for background card placements (`phase: "routed"`
 * and `phase: "sidebar"`): enforces Pricing v3, switches, country/consent/GPC,
 * strict notice-first gating (never stamps `ad_notice_shown_at` without a
 * visible notice card), two-step empty-messages `needs_text` probe, own-network
 * tripwire, atomic slot claim, daily routed cap, optional window proof, and
 * Gravity request.
 */
async function serveBackgroundCard(
  request: Request,
  env: GravityEnv,
  userId: string,
  body: Record<string, unknown>,
  { chatId, device }: { chatId: string; device: CloudSponsoredDevice },
  rules: CardRules,
  now: number,
  deps: BackgroundCardDeps,
  resolveTarget: (account: AccountRow) => Promise<ResolvedBackgroundTarget | Response>,
  waitUntil?: CloudWaitUntil,
): Promise<Response> {
  const none = (reason: CloudSponsoredNoAdReason, more: Omit<CloudSponsoredAdAnswer, "ad" | "reason"> = {}) =>
    json({ ad: null, reason, ...more } satisfies CloudSponsoredAdAnswer);
  const who = sponsoredRequester(request);
  const [account, settings] = await Promise.all([loadAccount(env, userId, now), readCloudSettings(env)]);
  if (!knowsPricingV3(request) || !(await deps.v3For(env, userId, settings))) return none("off");
  const switches = await gravitySwitches(env, settings);
  const blocked = await deps.blockedReason(env, account, who.country, switches, true);
  if (blocked) return none(blocked);
  const consent = await deps.honorGpc(env, account, await readConsent(env, userId), who, now);
  if (!adsOnHere(env, consent, account, who, true, now)) return none("consent");
  // The starts-on notice is a cloud reply's to deliver visually: never silently stamped on a background card.
  if (!(yesHolds(env, consent, who) && adsOnOf(consent, account)) && account.ad_notice_shown_at == null) return none("notice");

  const resolved = await resolveTarget(account);
  if (resolved instanceof Response) return resolved;

  const placementId = `ade-${deps.surfaceOf(body.surface, device)}-${resolved.cliParent ? deps.cliTopSlug : deps.abovePromptSlug}`;
  const key = `${resolved.keyPrefix}${now}`;
  const slot: CardSlot = {
    userId,
    chatId: resolved.slotChatId,
    key,
    placementId,
    chatEveryMs: null,
    targets: null,
    gapMs: rules.gapMs,
    afterNoCardMs: ROUTED_AFTER_NO_CARD_MS,
    turn: null,
  };

  // Owed: only now does the chat's text come (an ask with none asks nothing, and writes nothing).
  // Preserve the empty routed probe until the client has secured the dock.
  const messages = resolved.cliParent
    ? (body.format === "cli_top" ? deps.cliWorkspaceMessages() : [])
    : deps.readMessages(body.messages, 2);
  if (!messages.length) {
    const wait = await slotWaitMs(env, slot, now);
    if (wait > 0) return none("too_soon", { retryInMs: Math.max(1_000, Math.ceil(wait)) });
    if (await deps.dayCountUsed(env, now, userId, deps.routedRequests(settings), switches.live)) {
      return none("limit", { ...resolved.meta, retryInMs: nextProofDayAt(now) - now });
    }
    return none("needs_text", resolved.meta);
  }

  const asn = requestNetwork(request);
  const network = await cloudNetworkOf(env, userId, asn, now);
  if (network === "own") {
    await noteUnverified(env, account, { instanceId: null, phoneId: null }, asn, now, waitUntil);
    return none("unverified");
  }
  if (Date.now() + deps.askCostMs > now + deps.answerByMs) return none("unavailable", { retryInMs: CARD_RETRY_MS });
  if (!(await claimCardSlot(env, slot, now))) return none("too_soon", { retryInMs: await slotRetryInMs(env, slot, now) });
  if (!(await deps.reserveRequest(env, now, userId, deps.routedRequests(settings), switches.live))) {
    await releaseCardSlot(env, userId, resolved.slotChatId, key);
    return none("limit", { ...resolved.meta, retryInMs: nextProofDayAt(now) - now });
  }
  if (network === "cloud") await noteCloudNetworkProof(env, account, asn, now, waitUntil);
  await noteFreeNetwork(env, request, account, now);
  await settleIfFreeGithubHeld(env, account, { now, waitUntil });
  const freeGithubHeld = isFreeGithubHeld(account);
  const zeroFillAdPrice = !freeGithubHeld && accountRules(account) === "free"
    ? await adPriceZeroFillReason(env, request, account, now)
    : null;

  let proved = false;
  const writeProof = resolved.writeProof;
  if (writeProof && !freeGithubHeld && !zeroFillAdPrice) {
    const proof = await writeCardProof(env, userId, resolved.slotChatId, key, () => writeProof(key));
    if (!proof) {
      await releaseCardSlot(env, userId, resolved.slotChatId, key);
      return none("unavailable", { retryInMs: CARD_RETRY_MS, ...resolved.meta, proved: false });
    }
    proved = proof.proved;
  }

  const renderer = CLOUD_SPONSORED_RENDERERS.find((entry) => entry === body.renderer) ?? null;
  const cardAsk: GravityAsk = {
    userId,
    sessionChatId: chatId,
    device,
    emailHash: consent?.email_hash ?? null,
    messages: resolved.cliSidebar ? deps.cliWorkspaceMessages() : messages,
    format: "above_prompt",
    placementId,
    renderer,
    live: switches.live,
    freeModel: false,
    usage: null,
    tags: gravityUserTags(account, deps.surfaceOf(body.surface, device), false),
    country: who.country,
    kind: "card",
  };
  const answer = await deps.askGravity(env, request, cardAsk, now, waitUntil) ?? { ad: null, reason: "unavailable" as const };
  if (writeProof && !freeGithubHeld && zeroFillAdPrice != null && answer.ad != null && !answer.ad.test) {
    const proof = await writeCardProof(env, userId, resolved.slotChatId, key, () => writeProof(key));
    if (proof) proved = proof.proved;
  }
  await saveTurn(env, userId, resolved.slotChatId, key, now, answer, { sessionChatId: chatId });
  return json({ ...answer, key, ...resolved.meta, proved } satisfies CloudSponsoredAdAnswer);
}

/**
 * A routed card (`phase: "routed"`, `sponsoredCards.ts`): in `chatId`, a chat
 * whose agent made a lane on one of the account's cloud computers, a card for
 * that lane's computer docked above the prompt box.
 */
export function handleRoutedAd(
  request: Request,
  env: GravityEnv,
  userId: string,
  body: Record<string, unknown>,
  ctx: { chatId: string; device: CloudSponsoredDevice },
  rules: CardRules,
  now: number,
  deps: BackgroundCardDeps,
  waitUntil?: CloudWaitUntil,
): Promise<Response> {
  const none = (reason: CloudSponsoredNoAdReason, more: Omit<CloudSponsoredAdAnswer, "ad" | "reason"> = {}) =>
    json({ ad: null, reason, ...more } satisfies CloudSponsoredAdAnswer);
  return serveBackgroundCard(request, env, userId, body, ctx, rules, now, deps, async (account) => {
    let own: string | null = null;
    let cliParent = false;
    if (body.instanceId != null) {
      const computer = await deps.ownCloudComputer(env, userId, body.instanceId);
      if (!computer) return none("not_cloud");
      const parent = await deps.chatRunsOn(env, userId, ctx.chatId, computer.instance_id, now);
      if (parent.place !== "here") return none("not_cloud");
      cliParent = parent.cli;
      own = computer.instance_id;
    } else if ((await adCopyPlace(env, userId, ctx.chatId, null)).place !== "unsaved") {
      return none("not_cloud");
    }
    const found = await owedRoutedCard(env, account, ctx.chatId, own, rules.gapMs, now);
    if ("retryInMs" in found) return none("none_owed", { retryInMs: found.retryInMs });
    const routed = found.owed;
    if (!own) cliParent = found.cliParent;
    if (body.format === "cli_top" && !cliParent) return none("not_cloud");
    return {
      cliParent,
      slotChatId: routed.chatId,
      keyPrefix: ROUTED_KEY_PREFIX,
      meta: { routed },
      writeProof: (key) => countAdProof(env, account, { chatId: routed.chatId, turnId: key, kind: "reply", freeModel: false, instanceId: routed.instanceId, phoneId: null, liveComputer: "awake", ownTurn: true }, now),
    };
  }, waitUntil);
}

/**
 * Bottom-left sidebar card (`phase: "sidebar"`, `sponsoredCards.ts` `owedSidebarCard`):
 * one compact card when the main pane has no card on screen and the account has
 * active background cloud compute whose ad price is running out (writing one
 * non-backing window proof that renews it).
 */
export function handleSidebarAd(
  request: Request,
  env: GravityEnv,
  userId: string,
  body: Record<string, unknown>,
  ctx: { chatId: string; device: CloudSponsoredDevice },
  rules: CardRules,
  now: number,
  deps: BackgroundCardDeps,
  waitUntil?: CloudWaitUntil,
): Promise<Response> {
  const none = (reason: CloudSponsoredNoAdReason, more: Omit<CloudSponsoredAdAnswer, "ad" | "reason"> = {}) =>
    json({ ad: null, reason, ...more } satisfies CloudSponsoredAdAnswer);
  return serveBackgroundCard(request, env, userId, body, ctx, rules, now, deps, async (account) => {
    const exclude = {
      instanceId: shortString(body.exceptInstanceId, 64) ?? null,
      phoneId: shortString(body.exceptPhoneId, 160) ?? null,
    };
    const found = await owedSidebarCard(env, account, exclude, rules.gapMs, now);
    if ("retryInMs" in found) return none("none_owed", { retryInMs: found.retryInMs });
    const sidebar = found.owed;
    let writeProof: ((key: string) => ReturnType<typeof countAdProof>) | undefined;
    if (sidebar.kind === "computer" && sidebar.instanceId) {
      const targetInstanceId = sidebar.instanceId;
      writeProof = (key: string) => countAdProof(env, account, { chatId: sidebar.chatId, turnId: key, kind: "reply", freeModel: false, instanceId: targetInstanceId, phoneId: null, liveComputer: "awake", ownTurn: true }, now);
    } else if (sidebar.kind === "phone" && sidebar.phoneId) {
      const targetPhoneId = sidebar.phoneId;
      writeProof = (key: string) => countAdProof(env, account, { chatId: sidebar.chatId, turnId: key, kind: "reply", freeModel: false, instanceId: null, phoneId: targetPhoneId, ownTurn: true }, now);
    }
    return {
      cliSidebar: found.cli,
      slotChatId: sidebar.chatId,
      keyPrefix: SIDEBAR_KEY_PREFIX,
      meta: { sidebar },
      writeProof,
    };
  }, waitUntil);
}
