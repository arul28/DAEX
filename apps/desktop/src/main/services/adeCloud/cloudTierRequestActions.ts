/**
 * The `cloud` actions for an agent's size request (`ade cloud resize
 * --request`): `tier_request` posts the card in the agent's chat, and
 * `tier_request_answer` takes the person's answer and how the change ended,
 * on the chat's own machine, and tells the agent. The card and the words are
 * `shared/cloudTierRequest.ts`; the change itself runs where the person
 * confirmed it (this app's main process, ADE Web's tab). Part of
 * `buildCloudAgentActions` (`cloudAgentActions.ts`).
 */

import { randomUUID } from "node:crypto";
import type { AdeCardRead } from "../../../shared/adeCard";
import { cloudCatalogOf, type CloudMachine, type CloudMachinesResult } from "../../../shared/adeCloud";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import {
  CLOUD_TIER_REQUEST_CARD_VARIANT,
  buildCloudTierRequestAnsweredCard,
  buildCloudTierRequestCard,
  buildCloudTierRequestClosedCard,
  cloudTierRequestAgentMessage,
  cloudTierRequestAnswerOfCard,
  cloudTierRequestCardId,
  cloudTierRequestOfCard,
  cloudTierRequestToldKey,
  cloudTierRequestToldOfCard,
  isCloudTierRequestAnswer,
  isCloudTierRequestClosed,
  isCloudTierRequestCurrent,
  isCloudTierRequestOutcome,
  type CloudTierRequest,
  type CloudTierRequestAnswer,
  type CloudTierRequestOutcome,
} from "../../../shared/cloudTierRequest";
import { cloudResizeRefusal } from "../../../shared/cloudMac";
import { cloudAllSizes, cloudMemoryDownText, cloudOlderShapeId, cloudSizeOfWord, cloudTierKindOf, cloudTierOfMachine, cloudTierRequestRateText } from "../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { getErrorMessage } from "../shared/utils";
import { clipReason, readApproval, record, text } from "./cloudActionArgs";
import type { CloudChatApprovals } from "./cloudAgentActions";
import type { CloudLogger } from "./cloudProvider";
import { BRAND } from "../../../shared/brand";

export type CloudTierRequestActionDeps = {
  approvals: CloudChatApprovals | null;
  /** A computer of the account by its ADE Cloud id, machine key or name, with the list it was found in. */
  resolveMachine: (selector: string | null) => Promise<{ box: CloudMachine; all: CloudMachinesResult }>;
  logger: CloudLogger;
};

/**
 * Work on the cards, one at a time per key (the actions are rebuilt per
 * call). The answers to one request: each reads the card the one before it
 * posted, so two reports of the same end that arrive together tell the agent
 * once. What was told is on the card itself (`cloudTierRequestToldOfCard`),
 * so that holds across restarts too. And, per chat, each read of its cards
 * with the posts that follow from it, so two requests that arrive together
 * leave one open card. That part never waits for the agent.
 */
const tierRequestTurns = new Map<string, Promise<unknown>>();

function oneAtATime<T>(key: string, run: () => Promise<T>): Promise<T> {
  const next = (tierRequestTurns.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
  tierRequestTurns.set(key, next);
  const settled = () => {
    if (tierRequestTurns.get(key) === next) tierRequestTurns.delete(key);
  };
  next.then(settled, settled);
  return next;
}

/**
 * The "keep the size" answers that are on their way to the agent, by chat and
 * request. `heard`: the agent asked again meanwhile and got the no as its
 * answer, so it knows it, also when the send then fails.
 */
const dismissalsOnTheWay = new Map<string, { heard: boolean }>();

/**
 * What the agent was told that its card doesn't say, by chat and request: a
 * new emit of the card would hide that the person wrote since
 * (`standingAnswer`). The card's next emit writes it.
 */
const toldOffCard = new Map<string, string>();

type AskedTierRequest = AdeCardRead & { request: CloudTierRequest };

/** The chat's requests for one computer, oldest first, without the ones another request or answer closed. */
function requestsForComputer(cards: readonly AdeCardRead[], chatSessionId: string, instanceId: string): AskedTierRequest[] {
  return cards.flatMap((read) => {
    const request = cloudTierRequestOfCard(read.card, chatSessionId);
    return request?.instanceId === instanceId && !isCloudTierRequestClosed(read.card) ? [{ ...read, request }] : [];
  });
}

const isOpen = ({ card }: AskedTierRequest): boolean => !cloudTierRequestAnswerOfCard(card);

/**
 * What the person already answered to a request for this size, while it still
 * stands: within the day, its change not ended, and nothing from them in the
 * chat since (they may want it now). The agent often hasn't heard it yet, as
 * it is told between turns.
 */
function standingAnswer(asked: readonly AskedTierRequest[], sizeId: string): { request: CloudTierRequest; answer: CloudTierRequestAnswer } | null {
  const last = asked.filter((entry) => entry.request.toSizeId === sizeId && !isOpen(entry)).at(-1);
  const answered = last ? cloudTierRequestAnswerOfCard(last.card) : null;
  if (!last || !answered || answered.outcome || last.personWroteSince || !isCloudTierRequestCurrent(last.card.updatedAt)) return null;
  return { request: last.request, answer: answered.answer };
}

export function buildCloudTierRequestActions(deps: CloudTierRequestActionDeps) {
  const { resolveMachine, logger } = deps;

  /** Closes open cards that need no answer any more; one that can't be closed stays open and is logged. */
  const closeRequests = async (chatSessionId: string, asked: readonly AskedTierRequest[]) => {
    for (const { card, request } of asked) {
      try {
        await deps.approvals?.postCard?.(chatSessionId, buildCloudTierRequestClosedCard(card, request));
      } catch (error) {
        logger.warn?.("cloud.tier_request_close_failed", { instanceId: request.instanceId, error: getErrorMessage(error) });
      }
    }
  };

  const actions = {
    /**
     * An agent asks the person for a size change (Android on a Small computer
     * needs Large; `size` is a `cloudSizeWordOf` word, so a kind and memory
     * too, or `shape` the older way, as `resize` takes both): a card in its chat with the size, the rate and its
     * reason. It changes nothing: the person confirms on the card, and the
     * app's main process runs the change. An agent never changes a tier
     * itself, attended or not.
     *
     * A chat keeps one open card per computer. Asked again for the same size,
     * the open card takes the new reason, or the agent hears the answer the
     * person already gave; asked for another size, a new card replaces it.
     */
    async tier_request(rawArgs?: unknown) {
      const args = record(rawArgs);
      const approval = readApproval(args);
      if (approval.by === "person") throw new Error("Change the size directly: Settings › DAEX Cloud, or daex cloud resize.");
      const chatSessionId = approval.chatSessionId;
      const postCard = deps.approvals?.postCard;
      if (!chatSessionId || !postCard) {
        throw new Error("DAEX has no chat to show this request in. Ask the person to change the size in Settings › DAEX Cloud.");
      }
      const reason = text(args, "reason");
      if (!reason) throw new Error("Say why the lane needs it (--reason).");
      // On a cloud computer the agent asks for its own computer by default.
      const selector = text(args, "machine") ?? process.env.ADE_CLOUD_INSTANCE_ID?.trim() ?? null;
      const { box, all } = await resolveMachine(selector);
      // A Mac, or a kind DAEX has no sizes for: no card asks the person for a change that can't be made.
      const refusal = cloudResizeRefusal(box);
      if (refusal) throw new Error(refusal);
      // A pending move or restart fences both ends of a borrowed runner: ask again when it settles.
      if (box.runnerBusy) throw new Error("This runner is changing size. Try again when it finishes.");
      const kind = cloudTierKindOf(box.type) ?? "default";
      const catalog = cloudCatalogOf(all.account);
      // The size it has may be one no longer offered (or not yet).
      const from = cloudTierOfMachine(box, cloudAllSizes(catalog));
      // `shape`: the older way to name one, as `resize` takes it (`large` was 4 CPU, 16 GB of the computer's own kind).
      const shape = text(args, "shape");
      const word = text(args, "size") ?? cloudOlderShapeId(shape, kind) ?? shape;
      const wanted = cloudSizeOfWord(catalog, word, from ?? { type: box.type, cpu: box.resources?.cpu, memoryGb: box.resources?.memoryGb });
      if (!wanted.size) throw new Error(wanted.error);
      const to = wanted.size;
      if (from?.id === to.id) throw new Error(`It's already ${to.label}.`);
      const computerName = (box as CloudLaneMachine).lane?.laneName ?? box.name ?? box.instanceId;
      // A move to the other kind: the agent weighs it for the person, who sees the rate and steps on the card.
      const full = to.type === "vm" && kind === "default"
        ? " This size is a full computer: it uses several times the credits of this standard one, and the lane moves to a new computer. Say so in your reply, so the person can weigh it."
        : to.type === "default" && kind === "vm"
          ? " This size is a standard computer: Docker, Android and Windows VMs don't run on it, and the lane moves to a new computer. Say so in your reply, so the person can weigh it."
          : "";
      const lessMemory = cloudMemoryDownText(box.resources?.memoryGb, to);
      const waits = `${lessMemory ? `${lessMemory} ` : ""}Nothing changes until they confirm; keep working or end your turn. ${BRAND.NAME} tells you in this chat when they keep the size, or once the change is done.${full}`;
      return await oneAtATime(chatSessionId, async () => {
        const cards = await deps.approvals?.readCards?.(chatSessionId, CLOUD_TIER_REQUEST_CARD_VARIANT) ?? [];
        const asked = requestsForComputer(cards, chatSessionId, box.instanceId);
        const open = asked.filter(isOpen);
        // An older DAEX could leave a card open behind a later one the person answered: that answer covers it.
        const waiting = asked.slice(asked.map(isOpen).lastIndexOf(false) + 1);
        const same = waiting.filter(({ card, request }) => request.toSizeId === to.id && isCloudTierRequestCurrent(card.createdAt)).at(-1) ?? null;
        const standing = same ? null : standingAnswer(asked, to.id);
        if (standing) {
          const onTheWay = dismissalsOnTheWay.get(`${chatSessionId}\0${standing.request.requestId}`);
          if (onTheWay) onTheWay.heard = true;
          await closeRequests(chatSessionId, open.filter((entry) => !waiting.includes(entry)));
          logger.info?.("cloud.tier_request_already_answered", { instanceId: box.instanceId, toSizeId: to.id, answer: standing.answer });
          return {
            requested: false,
            requestId: standing.request.requestId,
            message: cloudTierRequestAgentMessage(standing.request, { answer: standing.answer }).text,
          };
        }
        const requestId = same?.request.requestId ?? randomUUID();
        await postCard(chatSessionId, buildCloudTierRequestCard(
          {
            requestId, instanceId: box.instanceId, computerName, fromSizeId: from?.id ?? null, toSizeId: to.id, toLabel: to.label, reason: clipReason(reason), chatSessionId,
            ownComputer: box.instanceId === process.env.ADE_CLOUD_INSTANCE_ID?.trim(),
          },
          { from: from?.label ?? null, rate: cloudTierRequestRateText(from, to, cloudUnitWords(all.account)), lessMemory, askedAt: new Date().toISOString() },
        ));
        await closeRequests(chatSessionId, open.filter((entry) => entry !== same));
        logger.info?.("cloud.tier_requested", { instanceId: box.instanceId, toSizeId: to.id, fromSizeId: from?.id ?? null, repeated: same !== null });
        const asking = same
          ? `You already asked the person to change ${computerName} to ${to.label}, and that card is still open in this chat: ${BRAND.NAME} put your reason on it.`
          : `Asked the person in this chat to change ${computerName} to ${to.label}.`;
        return { requested: true, requestId, message: `${asking} ${waits}` };
      });
    },

    /**
     * The person's answer to a `tier_request` card from their own client, and
     * how the change they said yes to ended from the layer that ran it (this
     * app's main process, ADE Web's tab), on the chat's own machine
     * (user-only: an agent never answers its own card). The card is read from
     * the chat here, never taken from the caller. It is marked answered for
     * every surface (`cardId` merges), and the agent is told in ADE's words
     * (`cloudTierRequestAgentMessage`): a wake when the person keeps the size
     * and when the change ends, a note for its next turn at the yes. The card
     * keeps what the agent was told, once it was, so a second report of it
     * tells nothing and one that never reached the agent is told again.
     * The answer to an open card closes the chat's other open cards about the
     * computer; one that comes late, for a closed card, leaves the current one.
     */
    async tier_request_answer(rawArgs?: unknown) {
      const args = record(rawArgs);
      const chatSessionId = text(args, "chatSessionId");
      if (!chatSessionId) throw new Error("Name the chat the card is in (chatSessionId).");
      const requestId = text(args, "requestId");
      if (!requestId) throw new Error("Name the size request (requestId).");
      const answer = args.answer;
      if (!isCloudTierRequestAnswer(answer)) throw new Error("Answer idle, now or dismiss.");
      const rawOutcome = args.outcome ?? null;
      let outcome: CloudTierRequestOutcome | null = null;
      if (rawOutcome !== null) {
        if (!isCloudTierRequestOutcome(rawOutcome) || answer === "dismiss") throw new Error("A change ends online, failed or cancelled.");
        outcome = rawOutcome;
      }
      const error = text(args, "error")?.slice(0, 300) ?? null;
      const keptTarget = args.keptTarget === true;
      const postCard = deps.approvals?.postCard;
      const readCards = deps.approvals?.readCards;
      if (!postCard || !readCards) throw new Error(`${BRAND.NAME} can't update cards in this chat here.`);
      const requestKey = `${chatSessionId}\0${requestId}`;
      return await oneAtATime(requestKey, async () => {
        // The card is read and marked under the chat's own turn; the agent is told after it. Null: nothing to tell.
        const telling = await oneAtATime(chatSessionId, async () => {
          const cards = await readCards(chatSessionId, CLOUD_TIER_REQUEST_CARD_VARIANT);
          const card = cards.find((entry) => entry.card.cardId === cloudTierRequestCardId(requestId))?.card ?? null;
          const request = card ? cloudTierRequestOfCard(card, chatSessionId) : null;
          if (!card || !request) throw new Error(`This chat has no such ${BRAND.CLOUD_NAME} size request.`);
          const answeredBefore = cloudTierRequestAnswerOfCard(card);
          // The yes that arrives after its change already ended changes nothing.
          if (!outcome && answer !== "dismiss" && answeredBefore?.outcome) return null;
          // Nor does a "keep the size" from a screen that still shows the card after a yes: that change is on its way.
          if (answer === "dismiss" && answeredBefore && answeredBefore.answer !== "dismiss") return null;
          // Nor does an older client's plain "failed" of a move whose new computer stayed: a Retry would have nothing to move.
          if (answeredBefore?.keptTarget && outcome === "failed" && !keptTarget) return null;
          // Nor does a change that stopped when they kept the size since: it has its size, and the agent knows the no.
          // Not so a move whose old computer is gone: its lane is on the new one.
          if (answeredBefore?.answer === "dismiss" && (outcome === "failed" || outcome === "cancelled") && !keptTarget) return null;
          const told = cloudTierRequestToldKey(answer, outcome, keptTarget);
          const toldBefore = toldOffCard.get(requestKey) ?? cloudTierRequestToldOfCard(card);
          if (toldBefore === told) return null;
          const message = cloudTierRequestAgentMessage(request, { answer, outcome, error, keptTarget });
          const mark = async (toldNow: string | null) => {
            await postCard(chatSessionId, buildCloudTierRequestAnsweredCard(card, request, { answer, outcome, error, keptTarget, told: toldNow }));
            toldOffCard.delete(requestKey);
          };
          // One answer covers every card of the chat that still asks about this computer.
          const closeOthers = async () => {
            if (answeredBefore) return;
            await closeRequests(chatSessionId, requestsForComputer(cards, chatSessionId, request.instanceId).filter((entry) => entry.card !== card && isOpen(entry)));
          };
          // The change restarted this chat's own computer and the person already wrote here since: no stale
          // "Sends next" wake then, a quiet notice for them instead.
          const alreadyResumed = outcome === "online" && request.ownComputer === true && deps.approvals?.noteForNextTurn !== undefined
            && await deps.approvals?.chatResumedSince?.(chatSessionId, card.createdAt ?? null).catch(() => false) === true;
          const deliver = (message.via === "wake" && !alreadyResumed ? deps.approvals?.tellAgent : deps.approvals?.noteForNextTurn) ?? null;
          // Shown at once, unless the card says it already (a try again). "Told" is written after the send, or a crash
          // between the two would leave the agent waiting for good.
          if (outcome || answeredBefore?.answer !== answer) await mark(toldBefore);
          await closeOthers();
          const markTold = () => oneAtATime(chatSessionId, async () => {
            // A new emit of the card starts "the person wrote since" over (`standingAnswer`): what they wrote meanwhile stays the newest.
            if (!outcome && (await readCards(chatSessionId, CLOUD_TIER_REQUEST_CARD_VARIANT)).some((entry) => entry.card.cardId === card.cardId && entry.personWroteSince)) {
              toldOffCard.set(requestKey, told);
              return;
            }
            await mark(told);
          }).catch((markError: unknown) => {
            // It may then hear it twice; that is better than never.
            logger.warn?.("cloud.tier_request_mark_told_failed", { answer, outcome, error: getErrorMessage(markError) });
          });
          // Not told: a first "keep the size" asks again, so the person can retry it; a yes stays, untold.
          const firstNo = answer === "dismiss" && !answeredBefore;
          /** True: the agent read this no meanwhile, as the answer to the same request made again, so the card stays answered. */
          const reopen = () => oneAtATime(chatSessionId, async () => {
            if (dismissalsOnTheWay.get(requestKey)?.heard) return true;
            if (!firstNo) return false;
            // The agent can have asked for another size while this was on its way: that request took this one's place.
            const now = requestsForComputer(await readCards(chatSessionId, CLOUD_TIER_REQUEST_CARD_VARIANT), chatSessionId, request.instanceId);
            const at = now.findIndex((entry) => entry.request.requestId === requestId);
            const replaced = at >= 0 && at < now.length - 1;
            await postCard(chatSessionId, replaced ? buildCloudTierRequestClosedCard(card, request) : card);
            return false;
          });
          if (deliver && firstNo) dismissalsOnTheWay.set(requestKey, { heard: false });
          // The notice is for the person alone. The agent reads the note with their next message, whatever that asks and whenever it comes.
          const words = alreadyResumed
            ? `The person said yes to your request, and ${request.computerName} was changed to ${request.toLabel}. Your files and this chat stayed.`
            : message.text;
          const notice = alreadyResumed ? `${request.computerName} now runs at ${request.toLabel}.` : null;
          return deliver ? { deliver, words, notice, via: alreadyResumed ? "already_resumed" : message.via, markTold, reopen } : null;
        });
        if (!telling) return { answered: true, toldAgent: false };
        const { deliver, words, notice, via, markTold, reopen } = telling;
        try {
          await deliver(chatSessionId, words);
        } catch (tellError) {
          // Not told, and the card doesn't say so: the next report (or the person's try again) tells it.
          const heard = await reopen().catch((postError: unknown) => {
            logger.warn?.("cloud.tier_request_reopen_failed", { error: getErrorMessage(postError) });
            return false;
          });
          if (heard) {
            await markTold();
            logger.info?.("cloud.tier_request_answered", { answer, outcome, via: "asked_again" });
            return { answered: true, toldAgent: true };
          }
          logger.warn?.("cloud.tier_request_tell_failed", { answer, outcome, via, error: getErrorMessage(tellError) });
          throw tellError;
        } finally {
          dismissalsOnTheWay.delete(requestKey);
        }
        await markTold();
        if (notice) deps.approvals?.notice?.(chatSessionId, notice);
        logger.info?.("cloud.tier_request_answered", { answer, outcome, via });
        return { answered: true, toldAgent: true };
      });
    },
  };
  return { actions };
}
