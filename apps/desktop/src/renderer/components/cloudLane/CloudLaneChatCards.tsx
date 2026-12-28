import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { CaretDown, X } from "@phosphor-icons/react";
import type { AdeCardPayload } from "../../../shared/adeCard";
import { cloudCatalogOf, type CloudAccountState } from "../../../shared/adeCloud";
import type { CloudLaneJobSnapshot } from "../../../shared/cloudLaneLife";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import {
  CLOUD_TIER_REQUEST_CARD_VARIANT,
  cloudTierRequestAnswerOfCard,
  cloudTierRequestOfCard,
  cloudTierRequestReportOfJob,
  cloudTierRequestTitle,
  isCloudTierRequestClosed,
  isCloudTierRequestCurrent,
  type CloudTierRequest,
  type CloudTierRequestAnswer,
} from "../../../shared/cloudTierRequest";
import { cloudAllSizes, cloudTierOfMachine, type CloudSizeId } from "../../../shared/cloudTiers";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { ipcErrorMessage } from "../../lib/format";
import { useStableIdentity } from "../../lib/stableIdentity";
import { CHAT_CARD_WIDTH_CLASS } from "../chat/chatCardPrimitives";
import { useChatRuntimeScope } from "../chat/ChatRuntimeScope";
import { CloudMark } from "../remoteTargets/cloudBrand";
import { useCloudMachines } from "../remoteTargets/useCloudMachines";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { CloudLaneJobBar, CloudLaneJobCard } from "./CloudLaneJobCard";
import { CloudTierChangeCard, type TierChangeUnread } from "./CloudTierChangeCard";
import { tierChangeComputerOf } from "./cloudTierChangeFacts";
import { answerCloudTierRequest, cloudTierRequestAnswersAvailable } from "./cloudLaneActions";
import { useCloudLaneJobs } from "./cloudLaneStores";
import "./cloudLane.css";
import { BRAND } from "../../../shared/brand";

/**
 * The ADE Cloud lane cards a chat shows:
 *
 * - `CloudTierRequestsAboveComposer`: an agent's `ade cloud resize --request`
 *   that still waits for the person, pinned above the prompt box (where an
 *   "ADE asks" question or a secret request shows), with an × that keeps the
 *   size. The newest open one is pinned; its transcript card turns to one
 *   line that points there.
 * - `CloudTierRequestCard`: the request in the transcript. Unanswered and not
 *   pinned (an older one, or a transcript with no prompt box), the full card;
 *   answered, one line with the answer; once the person says yes, the
 *   change's steps in its place.
 * - The person's answer goes to the chat's OWN machine by the chat's pin
 *   (`cloud.tier_request_answer`): the card is marked answered there for every
 *   surface, and the agent is told in ADE's words. How a change the person
 *   said yes to ended goes there from whatever runs the change (this app's
 *   main process, ADE Web's tab), given the chat's pin at the yes: never
 *   from a window that happens to show the chat.
 * - `CloudLaneChatStatus`: above the prompt box of a chat on a cloud lane,
 *   the lane's size change or move as one slim bar (`CloudLaneJobBar`),
 *   opening to its steps; gone shortly after it finishes. A lane
 *   whose computer was deleted says so in the chat's banner stack instead
 *   (`CloudLaneComputerDeletedBanner`).
 */

// ---------------------------------------------------------------------------
// Requests this window closed, and which request is pinned above the box
// ---------------------------------------------------------------------------

const DISMISSED_KEY = "ade.cloudTierRequestsDismissed.v1";

function readSavedDismissed(): ReadonlySet<string> {
  try {
    const raw = window.localStorage.getItem(DISMISSED_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * Requests closed in this window: hidden at once. The answer itself lives on
 * the card (its machine marks it), so this only covers the moment before that
 * lands, and a machine too old to take the answer. Read from this computer's
 * copy once, on first use.
 */
let dismissedRequests: ReadonlySet<string> | null = null;
const dismissedListeners = new Set<() => void>();

function dismissedNow(): ReadonlySet<string> {
  dismissedRequests ??= readSavedDismissed();
  return dismissedRequests;
}

function rememberDismissed(requestId: string): void {
  const next = [...dismissedNow(), requestId].slice(-100);
  dismissedRequests = new Set(next);
  try {
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
  } catch {
    // Only this window forgets it; the card can show again after a reload.
  }
  for (const listener of dismissedListeners) listener();
}

function subscribeDismissed(listener: () => void): () => void {
  dismissedListeners.add(listener);
  return () => {
    dismissedListeners.delete(listener);
  };
}

const NO_DISMISSED: ReadonlySet<string> = new Set();

function useDismissedRequests(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeDismissed, dismissedNow, () => NO_DISMISSED);
}

/** The request pinned above the prompt box now: its transcript card says so in one line. */
const pinnedRequests = new Set<string>();
const pinnedListeners = new Set<() => void>();

function setPinned(requestId: string, pinned: boolean): void {
  if (pinned === pinnedRequests.has(requestId)) return;
  if (pinned) pinnedRequests.add(requestId);
  else pinnedRequests.delete(requestId);
  for (const listener of pinnedListeners) listener();
}

function subscribePinned(listener: () => void): () => void {
  pinnedListeners.add(listener);
  return () => {
    pinnedListeners.delete(listener);
  };
}

function useRequestPinned(requestId: string | null): boolean {
  return useSyncExternalStore(subscribePinned, () => (requestId ? pinnedRequests.has(requestId) : false), () => false);
}

// ---------------------------------------------------------------------------
// The chat's tier request cards
// ---------------------------------------------------------------------------

/** Each tier request card of a transcript once, with its later emits (the answer) merged in. */
export function cloudTierRequestCardsOf(events: readonly AgentChatEventEnvelope[]): AdeCardPayload[] {
  let byId: Map<string, AdeCardPayload> | null = null;
  for (const envelope of events) {
    const event = envelope.event;
    if (event.type !== "ade_card" || event.variant !== CLOUD_TIER_REQUEST_CARD_VARIANT) continue;
    byId ??= new Map();
    const previous = byId.get(event.cardId);
    // A repeat emit with the same id is the same card, answered.
    byId.set(event.cardId, previous ? { ...previous, ...event, createdAt: previous.createdAt ?? event.createdAt } : event);
  }
  return byId ? [...byId.values()] : NO_CARDS;
}

const NO_CARDS: AdeCardPayload[] = [];

function cardsFingerprint(cards: readonly AdeCardPayload[]): string {
  return cards.map((card) => `${card.cardId}|${card.updatedAt ?? card.createdAt ?? ""}|${card.state}|${card.rows?.length ?? 0}`).join("\n");
}

const sameCards = (previous: readonly AdeCardPayload[], next: readonly AdeCardPayload[]) => cardsFingerprint(previous) === cardsFingerprint(next);

/**
 * The chat's tier request cards, the same array while they don't change: a
 * streaming turn rewrites the events many times a second, and the box above
 * the composer re-renders only when a request card changes. The scan is one
 * pass over the events for one type and variant.
 */
export function useCloudTierRequestCards(events: readonly AgentChatEventEnvelope[]): readonly AdeCardPayload[] {
  const cards = useMemo(() => cloudTierRequestCardsOf(events), [events]);
  return useStableIdentity<readonly AdeCardPayload[]>(cards, sameCards);
}

/**
 * The job a confirmed request started, the newest when there are several (a
 * Retry on ADE Web is a new job of the same request; the old, closed failure
 * stays in the store). A job that names its request matches only that card,
 * so an older request never claims a later change (a failed Large request
 * and a Medium one asked after it). An older record without the id falls
 * back to same chat, same computer, started after the card. `started`, the
 * change this card started, stands unless a newer job names the request.
 */
function jobOfRequest(
  jobs: ReadonlyMap<string, CloudLaneJobSnapshot>,
  input: { requestId: string; chatSessionId: string; instanceId: string; since: string | null },
  started: CloudLaneJobSnapshot | null = null,
): CloudLaneJobSnapshot | null {
  let named: CloudLaneJobSnapshot | null = started;
  let best: CloudLaneJobSnapshot | null = null;
  for (const job of jobs.values()) {
    if (job.requestId) {
      if (job.requestId === input.requestId && (!named || job.startedAt > named.startedAt)) named = job;
      continue;
    }
    if (job.requestedByChat !== input.chatSessionId) continue;
    if (job.fromInstanceId !== input.instanceId && job.instanceId !== input.instanceId) continue;
    if (input.since && job.startedAt < input.since) continue;
    if (!best || job.startedAt > best.startedAt) best = job;
  }
  return named ?? best;
}

// ---------------------------------------------------------------------------
// Answers, to the chat's own machine
// ---------------------------------------------------------------------------

/**
 * The person's answers to one request: the yes (after its change started) and
 * Keep the size. A closed request leaves through the dismissed store.
 */
function useTierRequestAnswer(input: {
  request: CloudTierRequest | null;
  binding: OpenProjectBinding | null;
}) {
  const { request, binding } = input;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (answer: CloudTierRequestAnswer) => {
    if (!request) return;
    if (!binding) throw new Error(`${BRAND.NAME} doesn't know which computer this chat is on.`);
    await answerCloudTierRequest(binding, { chatSessionId: request.chatSessionId, requestId: request.requestId, answer });
  };
  /** Keep the size: the agent is told, then the card closes here. */
  const dismiss = async () => {
    if (!request) return;
    setBusy(true);
    setError(null);
    try {
      // A window that can't send it (an older desktop) keeps the size here only, as before.
      if (cloudTierRequestAnswersAvailable()) await send("dismiss");
      rememberDismissed(request.requestId);
    } catch (dismissError) {
      setError(`${BRAND.NAME} couldn't tell the agent: ${ipcErrorMessage(dismissError) || "its computer didn't answer"}.`);
    } finally {
      setBusy(false);
    }
  };
  /** Closes it here without telling the agent, after a failed answer. */
  const hideAnyway = () => {
    if (!request) return;
    rememberDismissed(request.requestId);
    setError(null);
  };
  /** The change started: the card says so for every surface at once. A wait and the end are told by what runs the change (`cloudTierRequestReportOfJob`). */
  const started = async (job: CloudLaneJobSnapshot): Promise<void> => {
    if (!cloudTierRequestAnswersAvailable() || cloudTierRequestReportOfJob(job)) return;
    try {
      await send(job.timing);
    } catch (startError) {
      console.warn("[cloud] marking the size request answered failed", ipcErrorMessage(startError));
    }
  };
  /** What the change card needs so the chat hears how the change ended. */
  const changeRequest = request ? { requestId: request.requestId, chatSessionId: request.chatSessionId, chatPin: binding } : null;
  return { busy, error, dismiss, hideAnyway, started, changeRequest, clearError: () => setError(null) };
}

function AnswerError({ error, onHide, onClose }: { error: string; onHide: () => void; onClose: () => void }) {
  return (
    <Banner
      layout="inline"
      style={{ marginTop: 6 }}
      model={{
        id: "cloud-tier-request-answer-error",
        tone: "error",
        title: error,
        detail: "Try again, or hide the card without telling the agent.",
        actions: [{ label: "Hide it anyway", onClick: onHide }],
        report: { surface: "cloud_tier_request_answer" },
        dismiss: { onDismiss: onClose },
      }}
    />
  );
}

/** The account (sizes, rates, credits) and the computer's disk, read only while a card still asks. */
function useRequestFacts(request: CloudTierRequest | null, enabled: boolean): {
  account: CloudAccountState | null;
  computer: ReturnType<typeof tierChangeComputerOf> | null;
  unread: TierChangeUnread | null;
  /** The size it runs at now, for a request that names none: one with no tier. */
  computerSize: CloudSizeId | null;
} {
  const machines = useCloudMachines(enabled);
  // The read starts as the card subscribes, before this: from then on, no read running means it ended.
  const [asked, setAsked] = useState(false);
  useEffect(() => setAsked(enabled), [enabled]);
  const result = machines.result?.state === "ok" ? machines.result : null;
  const account = result?.account ?? null;
  const box = (request && result?.machines.find((entry) => entry.instanceId === request.instanceId)) || null;
  const why = result && !result.computersUnread && !machines.loadError ? "gone" : "unreachable";
  const laneOnCloud = Boolean(
    box?.runnerLaneId
    && result?.machines.some((entry) => (entry as CloudLaneMachine).lane?.laneId === box.runnerLaneId),
  );
  return {
    account,
    computer: box ? tierChangeComputerOf(box, Date.now(), { laneOnCloud }) : null,
    unread: box || !asked || machines.loading ? null : { why, onReadAgain: machines.refresh },
    computerSize: box ? cloudTierOfMachine(box, cloudAllSizes(cloudCatalogOf(account)))?.id ?? null : null,
  };
}

// ---------------------------------------------------------------------------
// In the transcript
// ---------------------------------------------------------------------------

export function CloudTierRequestCard({ card, sessionId }: { card: AdeCardPayload; sessionId: string | null }) {
  // The chat's own machine, never the tab's: the answer goes where the chat lives.
  const binding = useChatRuntimeScope().homeBinding ?? null;
  const request = sessionId ? cloudTierRequestOfCard(card, sessionId) : null;
  const answered = cloudTierRequestAnswerOfCard(card);
  const pinned = useRequestPinned(request?.requestId ?? null);
  const jobs = useCloudLaneJobs();
  const dismissedHere = useDismissedRequests();
  const dismissed = request ? dismissedHere.has(request.requestId) : false;
  const [started, setStarted] = useState<CloudLaneJobSnapshot | null>(null);
  // The change this card started (as the store has it now), unless a newer job of the same request replaced it (a Retry on ADE Web).
  const job = request
    ? jobOfRequest(
      jobs,
      { requestId: request.requestId, chatSessionId: request.chatSessionId, instanceId: request.instanceId, since: card.createdAt ?? null },
      started ? jobs.get(started.jobId) ?? started : null,
    )
    : null;
  const asking = Boolean(request) && !answered && !dismissed && !job;
  const { account, computer, unread, computerSize } = useRequestFacts(request, asking && !pinned);
  const answer = useTierRequestAnswer({ request, binding });
  // The change's card names sizes and rates too, once nothing here asks any more.
  const jobAccount = useCloudAccount(job != null);

  if (!request) {
    return <p className={cn(CHAT_CARD_WIDTH_CLASS, "adecl-muted px-3.5 py-2.5")}>{card.fallbackText}</p>;
  }
  if (job) {
    // The chat's card is the last word: the lane is on the new computer, so there is no move to try again.
    // Its key opens that computer, unless this job still names the old one, which is gone.
    const ended = job.phase === "failed" && !job.keptTarget && answered?.keptTarget === true
      ? { ...job, keptTarget: { instanceId: job.instanceId, machineKey: job.instanceId !== job.fromInstanceId ? job.machineKey : null } }
      : job;
    return <CloudLaneJobCard job={ended} account={account ?? jobAccount} />;
  }
  if (answered || dismissed) {
    return (
      <p className={cn(CHAT_CARD_WIDTH_CLASS, "adecl-answered")}>
        The agent asked to change {request.computerName} to {request.toLabel}. {answered ? card.subtitle : `You kept ${request.computerName} at its size.`}
      </p>
    );
  }
  if (pinned) {
    return (
      <p className={cn(CHAT_CARD_WIDTH_CLASS, "adecl-answered")} data-cloud-tier-request={request.requestId}>
        The agent asks to change {request.computerName} to {request.toLabel}. Answer it above the prompt box.
      </p>
    );
  }
  return (
    <div className={CHAT_CARD_WIDTH_CLASS} data-cloud-tier-request={request.requestId}>
      <CloudTierChangeCard
        className="adecl-tier-card"
        facts={{
          laneName: request.computerName,
          instanceId: request.instanceId,
          fromSizeId: request.fromSizeId ?? computerSize,
          toSizeId: request.toSizeId,
          reason: request.reason || null,
        }}
        account={account}
        computer={computer}
        unread={unread}
        pickable={false}
        request={answer.changeRequest}
        onStarted={(next) => {
          setStarted(next);
          void answer.started(next);
        }}
        notNowLabel="Keep the size"
        notNowBusy={answer.busy}
        onNotNow={() => void answer.dismiss()}
      />
      {answer.error ? <AnswerError error={answer.error} onHide={answer.hideAnyway} onClose={answer.clearError} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Above the prompt box: the open request
// ---------------------------------------------------------------------------

/**
 * Above the prompt box of the chat: its newest tier request that still waits
 * for the person, pinned there. Only a computer's newest request counts: an
 * older one about it never comes up once that one is answered. The answer
 * goes to the chat's own machine (`useChatRuntimeScope().homeBinding`).
 */
export function CloudTierRequestsAboveComposer({ cards, sessionId }: { cards: readonly AdeCardPayload[]; sessionId: string }) {
  const binding = useChatRuntimeScope().homeBinding ?? null;
  const jobs = useCloudLaneJobs(cards.length > 0);
  const dismissed = useDismissedRequests();
  const open = useMemo(() => {
    if (cards.length === 0) return null;
    const asked = new Set<string>();
    // By the time each was posted: a long chat loads its end only, where a late answer to an older card can come last.
    const postedAt = (card: AdeCardPayload) => Date.parse(card.createdAt ?? "") || 0;
    const newestFirst = [...cards].reverse().sort((left, right) => postedAt(right) - postedAt(left));
    for (const card of newestFirst) {
      const request = isCloudTierRequestClosed(card) ? null : cloudTierRequestOfCard(card, sessionId);
      if (!request || asked.has(request.instanceId)) continue;
      asked.add(request.instanceId);
      if (cloudTierRequestAnswerOfCard(card) || dismissed.has(request.requestId) || !isCloudTierRequestCurrent(card.createdAt)) continue;
      if (jobOfRequest(jobs, { requestId: request.requestId, chatSessionId: sessionId, instanceId: request.instanceId, since: card.createdAt ?? null })) continue;
      return { card, request };
    }
    return null;
  }, [cards, dismissed, jobs, sessionId]);
  const openId = open?.request.requestId ?? null;
  useEffect(() => {
    if (!openId) return;
    setPinned(openId, true);
    return () => setPinned(openId, false);
  }, [openId]);
  if (!open) return null;
  return <PinnedTierRequest key={open.request.requestId} card={open.card} request={open.request} binding={binding} />;
}

function PinnedTierRequest({
  card,
  request,
  binding,
}: {
  card: AdeCardPayload;
  request: CloudTierRequest;
  binding: OpenProjectBinding | null;
}) {
  const [folded, setFolded] = useState(false);
  const [starting, setStarting] = useState(false);
  /** The change started: no second answer; the jobs or the answered card close this one. */
  const [started, setStarted] = useState(false);
  const bodyId = `adecl-tier-pinned-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const { account, computer, unread, computerSize } = useRequestFacts(request, !folded);
  // Closed by the dismissed store: the box above reads it again and lets this go.
  const answer = useTierRequestAnswer({ request, binding });
  return (
    <div className={cn(CHAT_CARD_WIDTH_CLASS, "adecl-tier-pinned")} data-cloud-tier-request-pinned={request.requestId} role="group" aria-label="The agent asks for a new size">
      <div className="adecl-tier-pinned-head">
        <span className="adecl-tier-mark" aria-hidden><CloudMark size={13} bold /></span>
        <span className="adecl-tier-pinned-title">
          <b>{cloudTierRequestTitle(request, request.fromSizeId ?? computerSize)}</b>
          {folded && request.reason ? <span className="adecl-tier-pinned-reason">{request.reason}</span> : null}
        </span>
        <span className="adecl-tier-pinned-who">The agent asks</span>
        <button
          type="button"
          className="adecl-job-fold"
          aria-expanded={!folded}
          aria-controls={bodyId}
          aria-label={folded ? "Show the request" : "Fold the request"}
          title={folded ? "Show the request" : "Fold it to one line; it stays here until you answer"}
          // Folded, the card below forgets that its change is starting.
          disabled={starting}
          onClick={() => setFolded((value) => !value)}
        >
          <CaretDown size={11} weight="bold" aria-hidden data-open={folded ? "0" : "1"} />
        </button>
        <button
          type="button"
          className="adecl-job-dismiss"
          aria-label={`Keep ${request.computerName} at its size`}
          title={`Keep the size (${BRAND.NAME} tells the agent)`}
          disabled={answer.busy || starting || started}
          onClick={() => void answer.dismiss()}
        >
          <X size={10} weight="bold" aria-hidden />
        </button>
      </div>
      {folded ? null : (
        <div id={bodyId} className="adecl-tier-pinned-body">
          <CloudTierChangeCard
            facts={{
              laneName: request.computerName,
              instanceId: request.instanceId,
              fromSizeId: request.fromSizeId ?? computerSize,
              toSizeId: request.toSizeId,
              reason: request.reason || null,
            }}
            account={account}
            computer={computer}
            unread={unread}
            pickable={false}
            headless
            request={answer.changeRequest}
            onStarted={(job) => {
              setStarted(true);
              void answer.started(job);
            }}
            onStartingChange={setStarting}
            notNowLabel="Keep the size"
            notNowBusy={answer.busy || started}
            onNotNow={() => void answer.dismiss()}
          />
        </div>
      )}
      {answer.error ? <AnswerError error={answer.error} onHide={answer.hideAnyway} onClose={answer.clearError} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Above the prompt box: the lane's size change or move, as a slim bar
// ---------------------------------------------------------------------------

/**
 * Above the prompt box of a chat on an ADE Cloud lane. Nothing for any other
 * chat, and nothing while the lane's computer is simply there. `job` is the
 * chat's own lane job (`useChatCloudLaneJob` with the chat's binding and lane
 * id), the one its Send reads too.
 */
export function CloudLaneChatStatus({ job }: { job: CloudLaneJobSnapshot | null }) {
  // A job's rates need the account; read only while its bar shows.
  const machines = useCloudMachines(Boolean(job));
  const account = machines.result?.state === "ok" ? machines.result.account : null;
  if (!job) return null;
  return <CloudLaneJobBar key={job.jobId} job={job} account={account} className={CHAT_CARD_WIDTH_CLASS} />;
}
