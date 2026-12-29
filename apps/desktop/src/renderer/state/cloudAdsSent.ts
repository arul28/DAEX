import type { OpenProjectBinding } from "../../shared/types";
import { activeCloudRunnerForSession, adeCloudInstanceIdForBinding, recentRunnerMachineKeys } from "./adeCloudLaneIndex";
import { cloudAccountGeneration, cloudAccountNow, cloudAccountPhonePricedNow } from "./cloudAccountStore";
import { cloudPhoneHeldBy } from "./cloudPhoneLive";
import { noteChatCardAnchor, notePersonActive } from "./sponsoredPresence";

/** Where a person's message counts as Pricing v3's proof: the chat, its cloud computer, the iPhone it holds. */
export type CloudAdsProofTarget = { sessionId: string | null; instanceId: string | null; phoneId: string | null; cli?: boolean };

/**
 * Pricing v3's proof that a person sent a message in a chat that uses DAEX
 * Cloud (`POST /cloud/sponsored/sent`): only from the person's own send in
 * the app (including a confirmed interactive CLI turn), only for a chat
 * on a cloud computer or holding the cloud iPhone, and only while the account
 * has `pricing` (read at the send, never remembered). Account level, no pin:
 * `instanceId` is the chat's own computer. One id per send. Never blocks or
 * fails the send.
 */
export function noteCloudAdsSent(target: CloudAdsProofTarget, sessionId: string, messageId: string | null): void {
  // A send is a person at this window, and it starts the chat's timed card's minutes again (`sponsoredPresence.ts`).
  // Only while the account read names a timed or routed rule: otherwise no input listener is ever installed.
  const cardRules = cloudAccountNow()?.sponsoredCards;
  if (target.sessionId === sessionId && (cardRules?.timed || cardRules?.routed)) {
    notePersonActive();
    noteChatCardAnchor(sessionId);
  }
  // No id of the send: nothing a wake's proof or a repeat could match, so no proof.
  if (!messageId || target.sessionId !== sessionId || (!target.instanceId && !target.phoneId)) return;
  if (!cloudAccountNow()?.pricing) return;
  const send = () => window.ade?.cloud?.sponsoredSent?.({
    ...(target.cli ? { cli: true } : {}),
    instanceId: target.instanceId,
    ...(target.phoneId ? { phoneId: target.phoneId } : {}),
    chatId: sessionId,
    messageId,
  });
  // The controller and host report independently. Only a CLI whose
  // confirmation has not landed yet needs a bounded retry.
  void (async () => {
    const generation = cloudAccountGeneration();
    let answer = await send();
    for (const delay of [500, 2_000]) {
      if (!target.cli || answer?.reason !== "not_cloud") return;
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (generation !== cloudAccountGeneration()) return;
      answer = await send();
    }
  })().catch(() => undefined);
}

/** The sending session context a proof outside the composer uses to find its real lane and recent runner. */
export type CloudAdsProofSessionContext = {
  /** The session's real lane id. Never a personal chat's internal workspace lane. */
  laneId?: string | null;
  /** A personal chat passes its surface so a lane runner is never used. */
  surface?: "work" | "automation" | "personal" | null;
  /** The session's own DAEX Cloud computer, which covers it instead of a runner. */
  ownCloudInstanceId?: string | null;
  recentMachineKeys?: readonly string[] | null;
  remoteWork?: readonly { machineKey?: string | null; lastStartedAt?: string | null }[] | null;
};

/**
 * The proof for a person's send made outside the chat pane's own composer (a
 * tool's start screen, a code block's output, an answer row, a new chat's
 * first message): the chat's computer from its pin, one active runner bound to
 * the session's real lane (or its legacy chat runner), the iPhone it holds.
 * Without a real lane id only a legacy chat-owned runner is eligible.
 */
export function noteCloudAdsSentInChat(
  pin: OpenProjectBinding | null | undefined,
  sessionId: string,
  messageId: string | null,
  context?: CloudAdsProofSessionContext,
): void {
  // A Cloud chat covers its own computer: never also claim a borrowed runner for the same send.
  const ownCloudInstanceId = adeCloudInstanceIdForBinding(pin) ?? context?.ownCloudInstanceId ?? null;
  const runner = activeCloudRunnerForSession({
    chatId: sessionId,
    laneId: context?.surface === "personal" ? null : context?.laneId,
    ownCloudInstanceId,
    recentMachineKeys: context?.recentMachineKeys ?? recentRunnerMachineKeys(context?.remoteWork),
  });
  noteCloudAdsSent(
    {
      sessionId,
      instanceId: ownCloudInstanceId ?? runner?.instanceId ?? null,
      phoneId: cloudAccountPhonePricedNow() ? cloudPhoneHeldBy(sessionId) : null,
    },
    sessionId,
    messageId,
  );
}

/** How long a person's Start waits on its proof before the start goes on without it. */
const PERSON_START_PROOF_WAIT_MS = 1_500;

/**
 * Pricing v3's proof that a person pressed Start, Wake or Try again on one of
 * the account's cloud computers (`POST /cloud/sponsored/started`), sent just
 * before the start so the computer is on the price with ads from its first
 * minute. Only from a person's own button in the app: never from a CLI, an
 * agent, an automation, a list open or any automatic wake. Only while the
 * account has `pricing` (read at the press). Account level, no pin. Waits at
 * most 1.5 s and never throws: a lost proof only means full price until the
 * first message.
 */
export async function noteCloudPersonStart(instanceId: string | null | undefined, chatId?: string | null): Promise<void> {
  if (!instanceId || !cloudAccountNow()?.pricing) return;
  const send = window.ade?.cloud?.sponsoredStarted;
  if (!send) return;
  const sendingChatId = typeof chatId === "string" ? chatId.trim() : "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      send({
        instanceId,
        startId: crypto.randomUUID(),
        ...(sendingChatId ? { chatId: sendingChatId } : {}),
      }).catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, PERSON_START_PROOF_WAIT_MS); }),
    ]);
  } catch {
    // Never blocks or fails the start.
  } finally {
    if (timer) clearTimeout(timer);
  }
}
