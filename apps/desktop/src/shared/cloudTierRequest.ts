/**
 * An agent's size request (`cloud.tier_request`) and its answer: the card in
 * the agent's chat, the person's answer, what ADE tells the agent, and how
 * the change the person said yes to ended, told to the chat's own machine by
 * the layer that ran it (this app's main process, ADE Web's tab). The change
 * itself is a lane job (`cloudLaneLife.ts`).
 */

import type { AdeCardPayload, AdeCardRow } from "./adeCard";
import { isAccountAnsweredPin, isAdeCloudTargetId } from "./adeCloud/binding";
import type { CloudLaneJobSnapshot } from "./cloudLaneLife";
import { savedChatsMachineKey } from "./cloudSavedChats";
import { cloudShapeOfSizeId, cloudSizeIdOf, cloudSizeWithArticle, type CloudSizeId } from "./cloudTiers";
import { sameMachineKey } from "./machineAddress";
import type { MachineProjectRef } from "./projectIdentity";
import type { OpenProjectBinding, RemoteOpenProjectBinding } from "./types/core";
import { BRAND } from "./brand";

/** The size request a change names (`CloudLaneChangeTierArgs`), trimmed; null for each one left out. */
export function cloudTierRequestIdsOf(
  raw: { requestId?: unknown; requestedByChat?: unknown } | null | undefined,
): { requestId: string | null; requestedByChat: string | null } {
  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
  return { requestId: text(raw?.requestId), requestedByChat: text(raw?.requestedByChat) };
}

// ---------------------------------------------------------------------------
// An agent asks for a tier change
// ---------------------------------------------------------------------------

/** The card an agent's `cloud.tier_request` posts in its chat. A person confirms it; the agent never changes a tier. */
export const CLOUD_TIER_REQUEST_CARD_VARIANT = "cloud_tier_request";

/**
 * The card's buttons. The client answers `idle` and `now` with `changeTier`;
 * every answer, `dismiss` too, then goes to the chat's own machine
 * (`cloud.tier_request_answer`), which marks the card answered and tells the
 * agent. How the change ended goes there from the layer that runs it.
 */
export const CLOUD_TIER_REQUEST_ACTIONS = {
  idle: "cloud_tier_change_idle",
  now: "cloud_tier_change_now",
  dismiss: "cloud_tier_request_dismiss",
} as const;

export type CloudTierRequest = {
  requestId: string;
  instanceId: string;
  /** The computer's name (the lane's name). */
  computerName: string;
  /** The size it has, as `toSizeId` names one; null when its shape is no size. */
  fromSizeId: CloudSizeId | null;
  /**
   * The size asked for: its tier, or its own id when it has none. Never a
   * nearest tier in its place: an app that knows only tiers finds no such size
   * and refuses, so nobody says yes to a size the card doesn't name.
   */
  toSizeId: CloudSizeId;
  /** The new size's name ("Large"), as the card was built with it. */
  toLabel: string;
  /** The agent's reason, in its words. */
  reason: string;
  chatSessionId: string;
  /** It is the computer the chat itself runs on, so the change restarts that one. */
  ownComputer?: boolean;
};

/** Row keys the card carries its request in, so a client reads it back without parsing text. */
const ROW = {
  computer: "tier_request_computer",
  size: "tier_request_size",
  toLabel: "tier_request_to_label",
  reason: "tier_request_reason",
  from: "tier_request_from",
  own: "tier_request_own",
} as const;

const TIER_REQUEST_CARD_PREFIX = "cloud-tier-request:";

/** How long a request waits for the person, and an answer stands for a repeat of it: past it, it is history. */
const TIER_REQUEST_CURRENT_MS = 24 * 60 * 60_000;

/** Whether a request's time (its card's `createdAt`, or `updatedAt` at the answer) still counts; an unknown one does. */
export function isCloudTierRequestCurrent(at: string | null | undefined, now = Date.now()): boolean {
  const ms = at ? Date.parse(at) : Number.NaN;
  return !Number.isFinite(ms) || now - ms <= TIER_REQUEST_CURRENT_MS;
}

/** The `cardId` of a request's card: the chat's machine reads the card back by it. */
export function cloudTierRequestCardId(requestId: string): string {
  return `${TIER_REQUEST_CARD_PREFIX}${requestId}`;
}

/**
 * The request as a question. A size of the other kind is a move to a new
 * computer, and says so; `fromSizeId` is the size it has where the request
 * itself names none.
 */
export function cloudTierRequestTitle(request: CloudTierRequest, fromSizeId: CloudSizeId | null = request.fromSizeId): string {
  const move = fromSizeId != null && cloudShapeOfSizeId(fromSizeId).type !== cloudShapeOfSizeId(request.toSizeId).type;
  return move
    ? `Move ${request.computerName} to ${cloudSizeWithArticle(request.toLabel)} computer?`
    : `Change ${request.computerName} to ${request.toLabel}?`;
}

/**
 * `labels.rate` is the size row's words, rates now and after
 * (`cloudTierRequestRateText`: "1 credit an hour on Medium (4 now)"), and
 * `lessMemory` what follows it when the memory goes down (`cloudMemoryDownText`).
 * `askedAt` makes a repeat of the same words a new emit of the card, so a
 * client that holds only the end of a long chat has it.
 */
export function buildCloudTierRequestCard(
  request: CloudTierRequest,
  labels: { from: string | null; rate: string | null; lessMemory?: string | null; askedAt?: string | null },
): AdeCardPayload {
  const to = request.toLabel;
  const rows: AdeCardRow[] = [
    { key: ROW.computer, icon: "info", text: request.computerName, detail: request.instanceId },
    // Its text is for people; an older ADE reads the size id from its detail.
    { key: ROW.size, icon: "info", text: [labels.rate ?? `To ${to}`, labels.lessMemory].filter(Boolean).join(". "), detail: request.toSizeId },
    { key: ROW.toLabel, icon: "info", text: to, detail: null },
    ...(request.fromSizeId ? [{ key: ROW.from, icon: "info" as const, text: `Now ${labels.from ?? request.fromSizeId}`, detail: request.fromSizeId }] : []),
    { key: ROW.reason, icon: "info", text: request.reason, detail: labels.askedAt ?? null },
    ...(request.ownComputer ? [{ key: ROW.own, icon: "info" as const, text: "This chat runs on it", detail: "1" }] : []),
  ];
  return {
    cardId: cloudTierRequestCardId(request.requestId),
    variant: CLOUD_TIER_REQUEST_CARD_VARIANT,
    state: "live",
    title: cloudTierRequestTitle(request),
    subtitle: "The agent asks. It changes nothing until you confirm.",
    rows,
    actions: [
      { id: CLOUD_TIER_REQUEST_ACTIONS.idle, label: "Change when the agent is idle", kind: "primary" },
      { id: CLOUD_TIER_REQUEST_ACTIONS.now, label: "Do it now", kind: "default" },
      { id: CLOUD_TIER_REQUEST_ACTIONS.dismiss, label: "Keep the size", kind: "default" },
    ],
    fallbackText: `The agent asks to change ${request.computerName} to ${to}: ${request.reason} Change it in ${BRAND.NAME} (Settings › ${BRAND.CLOUD_NAME}).`,
  };
}

/** A card from before the label row: its size row says "To Large, uses 4 hours an hour". */
function legacyToLabel(sizeText: string): string | null {
  return /^To (.+?)(?:,|$)/.exec(sizeText)?.[1]?.trim() || null;
}

/** The request a `cloud_tier_request` card carries, or null for any other card. */
export function cloudTierRequestOfCard(card: AdeCardPayload, chatSessionId: string): CloudTierRequest | null {
  if (card.variant !== CLOUD_TIER_REQUEST_CARD_VARIANT) return null;
  const requestId = card.cardId.startsWith(TIER_REQUEST_CARD_PREFIX) ? card.cardId.slice(TIER_REQUEST_CARD_PREFIX.length) : "";
  const row = (key: string) => card.rows?.find((entry) => entry.key === key) ?? null;
  const computer = row(ROW.computer);
  const size = row(ROW.size);
  if (!requestId || !computer?.detail || !size?.detail) return null;
  return {
    requestId,
    instanceId: computer.detail,
    computerName: computer.text,
    fromSizeId: cloudSizeIdOf(row(ROW.from)?.detail),
    toSizeId: cloudSizeIdOf(size.detail) ?? size.detail as CloudSizeId,
    toLabel: row(ROW.toLabel)?.text.trim() || legacyToLabel(size.text) || size.detail,
    reason: row(ROW.reason)?.text ?? "",
    chatSessionId,
    ...(row(ROW.own) ? { ownComputer: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// The person's answer to a tier request, and how the change ended
// ---------------------------------------------------------------------------

/**
 * The person's answer: change it once the agent is idle, now, or keep the
 * size (`CLOUD_TIER_REQUEST_ACTIONS`).
 */
export type CloudTierRequestAnswer = "idle" | "now" | "dismiss";
/** How a change the person said yes to ended. */
export type CloudTierRequestOutcome = "online" | "failed" | "cancelled";

/**
 * `cloud.tier_request_answer`, on the chat's own machine: the person's answer
 * from their client, and how the change ended from the layer that ran it
 * (this app's main process, or ADE Web's tab for a size change it ran). That
 * machine reads the card from the chat itself.
 */
export type CloudTierRequestAnswerArgs = {
  chatSessionId: string;
  requestId: string;
  answer: CloudTierRequestAnswer;
  /** How the change the person said yes to ended; unset at the answer itself. */
  outcome?: CloudTierRequestOutcome | null;
  /** A failed change's reason. */
  error?: string | null;
  /** A failed move that left only the new computer (`CloudLaneJobSnapshot.keptTarget`): there is nothing to retry. */
  keptTarget?: boolean;
};

export function isCloudTierRequestAnswer(value: unknown): value is CloudTierRequestAnswer {
  return value === "idle" || value === "now" || value === "dismiss";
}

export function isCloudTierRequestOutcome(value: unknown): value is CloudTierRequestOutcome {
  return value === "online" || value === "failed" || value === "cancelled";
}

/** How a job ended, as a request's outcome; null while it waits or runs. */
export function cloudTierRequestOutcomeOfJob(job: Pick<CloudLaneJobSnapshot, "phase">): CloudTierRequestOutcome | null {
  return job.phase === "online" || job.phase === "failed" || job.phase === "cancelled" ? job.phase : null;
}

/** What a job has to tell the chat that asked: the yes, while it waits for the agent to be idle, then how it ended. */
export type CloudTierRequestReport = CloudTierRequestOutcome | "waiting";

/** Null while the change runs: its computer may be restarting, and the end says it all. */
export function cloudTierRequestReportOfJob(job: Pick<CloudLaneJobSnapshot, "phase">): CloudTierRequestReport | null {
  return cloudTierRequestOutcomeOfJob(job) ?? (job.phase === "waiting" ? "waiting" : null);
}

/**
 * What tells the asking chat of its job (`cloud.tier_request_answer`): the
 * one call this app's main process and ADE Web's tab make. A job that waits
 * tells the yes, so no other screen still asks; one that ended tells how.
 * Throws while it runs, so a try then fails and nothing is marked told.
 */
export function cloudTierRequestReportArgs(
  job: Pick<CloudLaneJobSnapshot, "phase" | "timing" | "error" | "keptTarget">,
  request: { requestId: string; chatSessionId: string },
): CloudTierRequestAnswerArgs {
  const outcome = cloudTierRequestOutcomeOfJob(job);
  if (!cloudTierRequestReportOfJob(job)) throw new Error("This change runs, so there is nothing to tell the chat yet.");
  return {
    chatSessionId: request.chatSessionId,
    requestId: request.requestId,
    answer: job.timing,
    outcome,
    error: outcome === "failed" ? job.error : null,
    ...(outcome === "failed" && job.keptTarget ? { keptTarget: true } : {}),
  };
}

/**
 * The machine to tell a size request's chat on when its pin alone doesn't
 * reach it now, or null to call through the pin as it is:
 * - a chat on the lane's own computer moved with the lane: it is on the new
 *   computer now, in the same folder;
 * - a pin that names no machine (`isAccountAnsweredPin`): a saved chat's
 *   stand-in names its machine by key (`cloud-saved:<key>`), and the ADE
 *   Cloud tab's names the account, so the chat is on the job's lane computer.
 *
 * `pinMachineKey` is the machine the pin's connection reaches as the caller
 * knows it (null when it knows none). Throws for a pin that names no machine
 * and gives no key to reach one by.
 */
export function cloudTierRequestChatMachineKey(input: {
  pin: OpenProjectBinding;
  pinMachineKey: string | null;
  job: Pick<CloudLaneJobSnapshot, "kind" | "machineKey">;
  /** The machine the job started on: a move's old computer. */
  fromMachineKey: string | null;
  /** True when the request was confirmed from a chat living on the lane's own computer. */
  requestedFromLaneComputer?: boolean;
}): string | null {
  const { pin, job, fromMachineKey } = input;
  if (pin.kind !== "remote") return null;
  const pinKey = isAdeCloudTargetId(pin.targetId) ? job.machineKey : input.pinMachineKey ?? savedChatsMachineKey(pin.targetId);
  // A chat on the lane's own computer moved with it even if gone-target redirection
  // already mapped `pin.targetId` to `job.machineKey` (or forgot the old target).
  const movedWithLane = job.kind === "move"
    && job.machineKey != null
    && fromMachineKey != null
    && !sameMachineKey(job.machineKey, fromMachineKey)
    && (input.requestedFromLaneComputer === true || sameMachineKey(pinKey, fromMachineKey) || sameMachineKey(pinKey, job.machineKey));
  if (movedWithLane) return job.machineKey;
  if (!isAccountAnsweredPin(pin)) return null;
  if (!pinKey) throw new Error(`${BRAND.NAME} doesn't know which computer this chat is on, so it can't tell the agent.`);
  return pinKey;
}

/**
 * The asking chat's project on the machine `cloudTierRequestChatMachineKey`
 * names, for `pickMachineProject`: the pin's project and folder, the
 * account's project the ADE Cloud tab's pin names, and the repository's
 * origin (the pin's, else the job's lane's). Main and ADE Web find the chat
 * there with this one reference.
 */
export function cloudTierRequestProjectRef(
  pin: RemoteOpenProjectBinding,
  job: Pick<CloudLaneJobSnapshot, "projectOrigin">,
): MachineProjectRef {
  return {
    projectId: pin.projectId,
    rootPath: pin.rootPath,
    accountProjectId: pin.projectId,
    originUrl: pin.gitOriginUrl ?? job.projectOrigin ?? null,
  };
}

/** One telling's calls. The newest `note` of a key gives them; each try reads them again. */
export type CloudTierRequestTell<End extends string = string> = {
  /** The end (or the wait) to tell now, or null while the change runs (a Retry too). */
  read: () => End | null;
  /** Tells the chat that end; throws when its machine can't take it now. Returns with nothing sent when `read` gives another end by then. */
  tell: (end: End) => Promise<void>;
  isTold: (end: End) => boolean;
  /** That end was told, and the change still ends so (a Retry that started meanwhile keeps its own end to tell). */
  markTold: (end: End) => void;
};

/** The waits between tries of a telling: quick first (the chat's machine restarts, wakes or pairs), then long. */
export const TIER_REQUEST_TELL_RETRY_MS: readonly number[] = [1_500, 3_000, 6_000, 15_000, 30_000, 60_000, 10 * 60_000, 30 * 60_000];

/**
 * Tells the chat whose size request started a change how it ended: the loop
 * this app's main process and ADE Web's tab share, each with its own reach.
 * One telling per key at a time; each try reads the end
 * again, so a change that runs again is told when it ends; a new end starts
 * its tries over; an end told stops it; and an end that comes while a try
 * waits wakes that wait, so it is told at once. A woken wait clears its timer.
 */
export function createTierRequestTelling<End extends string = string>(options: {
  /** A try that failed; `final` when no try of that end follows (`TIER_REQUEST_TELL_RETRY_MS` is over). */
  onFailed: (error: unknown, info: { key: string; end: End; attempt: number; final: boolean }) => void;
}) {
  type Telling = { calls: CloudTierRequestTell<End>; trying: End | null; wake: (() => void) | null };
  const tellings = new Map<string, Telling>();

  const waitOrWake = (telling: Telling, ms: number): Promise<void> => new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      if (telling.wake === done) telling.wake = null;
      resolve();
    };
    const timer = setTimeout(done, ms);
    telling.wake = done;
  });

  const run = async (key: string, telling: Telling): Promise<void> => {
    let attempt = 0;
    try {
      for (;;) {
        const end = telling.calls.read();
        if (end == null || telling.calls.isTold(end)) return;
        if (end !== telling.trying) {
          telling.trying = end;
          attempt = 0;
        }
        try {
          await telling.calls.tell(end);
          if (telling.calls.read() === end) telling.calls.markTold(end);
        } catch (error) {
          // The change went on while this try ran: what it says now is told at once, with its own tries.
          const wentOn = telling.calls.read() !== end;
          const wait = TIER_REQUEST_TELL_RETRY_MS[attempt];
          options.onFailed(error, { key, end, attempt, final: !wentOn && wait == null });
          if (wentOn) continue;
          attempt += 1;
          if (wait == null) return;
          await waitOrWake(telling, wait);
        }
      }
    } finally {
      tellings.delete(key);
    }
  };

  return {
    /** A change published: its end is told unless it was. A telling of `key` that runs reads `calls` from now on. */
    note(key: string, calls: CloudTierRequestTell<End>): void {
      const current = tellings.get(key);
      if (current) {
        current.calls = calls;
        if (calls.read() !== current.trying) current.wake?.();
        return;
      }
      const end = calls.read();
      if (end == null || calls.isTold(end)) return;
      const telling: Telling = { calls, trying: null, wake: null };
      tellings.set(key, telling);
      void run(key, telling);
    },
  };
}

/**
 * Row keys the answered card carries: the answer, how the change ended, and
 * what ADE told the agent of it (so the chat's machine tells it once, from
 * the card itself, however often and from wherever it is reported).
 * `closed` marks one the person never answered (`buildCloudTierRequestClosedCard`).
 * `keptTarget` marks a move that failed with its old computer gone: the lane
 * is on the new one, so no client offers a Retry (the phone reads this key too).
 */
const ANSWER_ROW = {
  answer: "tier_request_answer",
  outcome: "tier_request_outcome",
  told: "tier_request_told",
  closed: "tier_request_closed",
  keptTarget: "tier_request_kept_target",
} as const;
const ANSWER_ROW_KEYS: ReadonlySet<string> = new Set(Object.values(ANSWER_ROW));

/**
 * What the card says the person answered, and how the change ended; null while
 * it still asks. `keptTarget`: the change failed, but the lane is on its new
 * computer and the old one is gone, so there is nothing to retry.
 */
export function cloudTierRequestAnswerOfCard(
  card: AdeCardPayload,
): { answer: CloudTierRequestAnswer; outcome: CloudTierRequestOutcome | null; keptTarget: boolean } | null {
  if (card.variant !== CLOUD_TIER_REQUEST_CARD_VARIANT) return null;
  const answer = card.rows?.find((entry) => entry.key === ANSWER_ROW.answer)?.detail;
  if (!isCloudTierRequestAnswer(answer)) return null;
  const outcome = card.rows?.find((entry) => entry.key === ANSWER_ROW.outcome)?.detail;
  return {
    answer,
    outcome: isCloudTierRequestOutcome(outcome) ? outcome : null,
    keptTarget: outcome === "failed" && (card.rows?.some((entry) => entry.key === ANSWER_ROW.keptTarget) ?? false),
  };
}

/** Whether another request or answer closed this card, not the person's own answer to it. */
export function isCloudTierRequestClosed(card: AdeCardPayload): boolean {
  return card.rows?.some((entry) => entry.key === ANSWER_ROW.closed) ?? false;
}

/**
 * The key of one thing ADE tells the agent: an answer, or an answer and how its
 * change ended. A failure that kept the new computer has a key of its own: a
 * plain "failed" told first (an older client, while the server still undid the
 * move) must not keep the agent from hearing that the lane moved after all.
 */
export function cloudTierRequestToldKey(
  answer: CloudTierRequestAnswer,
  outcome: CloudTierRequestOutcome | null | undefined,
  keptTarget = false,
): string {
  const ended = answer === "dismiss" ? "" : outcome ?? "";
  return `${answer}:${ended}${ended === "failed" && keptTarget ? ":kept" : ""}`;
}

/** What ADE last told the card's agent (`cloudTierRequestToldKey`), or null. */
export function cloudTierRequestToldOfCard(card: AdeCardPayload): string | null {
  return card.rows?.find((entry) => entry.key === ANSWER_ROW.told)?.detail ?? null;
}

/**
 * What ADE tells the agent that asked, in ADE's words, never a message from
 * the person: `wake`, a host-authored wake now (it waits for a running turn
 * to end); `next_turn`, a note its next turn starts with and no turn of its
 * own. A yes is a note: a turn started then would hold up a change that waits
 * for the agent to be idle, and one that runs now stops the turn anyway.
 */
export type CloudTierRequestAgentMessage = { via: "wake" | "next_turn"; text: string };

/** The person's sentence on the card and the agent's message, for one answer and how its change ended. */
function tierRequestWords(
  request: CloudTierRequest,
  input: ReturnType<typeof answerInput>,
): { sentence: string; agent: CloudTierRequestAgentMessage } {
  const { computerName: name, toLabel: to } = request;
  const why = input.error ? `: ${input.error.replace(/\.$/, "")}` : "";
  if (input.answer === "dismiss") {
    return {
      sentence: `You kept ${name} at its size.`,
      agent: { via: "wake", text: `The person kept ${name} at its size: they said no to your request to change it to ${to}. Don't ask again for this. Carry on at this size, or tell them what you can't do without ${to}.` },
    };
  }
  switch (input.outcome) {
    case "online":
      return {
        sentence: `${name} is on ${to} now.`,
        agent: { via: "wake", text: `The person said yes to your request: ${name} now runs at ${to}. DAEX changed the lane's computer for it; your files and this chat stayed. Carry on with the work that needed it.` },
      };
    case "failed":
      if (input.keptTarget) {
        return {
          sentence: `The change to ${to} stopped${why}. ${name} is on the new computer now.`,
          agent: { via: "wake", text: `The person said yes to your request, but the change of ${name} to ${to} stopped partway${why}. The lane is on the new computer now, at ${to}, and the old one is gone, so there is nothing to retry. Check that your files arrived before you carry on.` },
        };
      }
      return {
        sentence: `The change to ${to} stopped${why}.`,
        agent: { via: "wake", text: `The person said yes to your request, but the change of ${name} to ${to} stopped${why}. It keeps its size for now. The person can retry it from this chat; carry on at this size or wait for them.` },
      };
    case "cancelled":
      return {
        sentence: `You cancelled the change. ${name} kept its size.`,
        agent: { via: "wake", text: `The person cancelled the change of ${name} to ${to}, so it keeps its size. Carry on at this size, or tell them what you can't do without ${to}.` },
      };
    default: {
      const now = input.answer === "now";
      return {
        sentence: now ? `You said yes. ${BRAND.NAME} changes it to ${to} now.` : `You said yes. ${BRAND.NAME} changes it to ${to} once the agent is idle.`,
        // True after the change too, when the agent reads it later.
        agent: { via: "next_turn", text: `The person said yes to your request to change ${name} to ${to}. DAEX changes it ${now ? "at once (DAEX stops the running turn for it)" : "once you are idle"}; the lane's computer restarts for it, and your files and this chat stay. DAEX tells you in this chat when the change is done.` },
      };
    }
  }
}

/** One answer, and how the change it said yes to ended (`CloudTierRequestAnswerArgs`). */
type AnswerInput = Pick<CloudTierRequestAnswerArgs, "answer" | "outcome" | "error" | "keptTarget">;

function answerInput(input: AnswerInput) {
  return {
    answer: input.answer,
    outcome: input.answer === "dismiss" ? null : input.outcome ?? null,
    error: input.error?.trim() || null,
    keptTarget: input.keptTarget === true,
  };
}

/** What ADE tells the agent of one answer, and of how the change it said yes to ended. */
export function cloudTierRequestAgentMessage(
  request: CloudTierRequest,
  input: AnswerInput,
): CloudTierRequestAgentMessage {
  return tierRequestWords(request, answerInput(input)).agent;
}

/** A card that no longer asks: no buttons, `sentence` wherever it is read, and the `ended` rows in place of the ones it had. */
function endedCard(card: AdeCardPayload, request: CloudTierRequest, sentence: string, ended: AdeCardRow[]): AdeCardPayload {
  return {
    ...card,
    state: "terminal",
    subtitle: sentence,
    rows: [...(card.rows ?? []).filter((entry) => !ANSWER_ROW_KEYS.has(entry.key ?? "")), ...ended],
    actions: [],
    fallbackText: `The agent asked to change ${request.computerName} to ${request.toLabel}. ${sentence}`,
  };
}

/**
 * The card once the person answered (and again once the change ended): no
 * buttons, the answer in its subtitle and rows, so every surface (another
 * window, ADE Web, the phone's fallback text) shows the same answer. `told`
 * is what ADE told the agent (`cloudTierRequestToldKey`); null keeps none.
 */
export function buildCloudTierRequestAnsweredCard(
  card: AdeCardPayload,
  request: CloudTierRequest,
  input: AnswerInput & { told: string | null },
): AdeCardPayload {
  const ended = answerInput(input);
  const { answer, outcome, keptTarget } = ended;
  const { sentence } = tierRequestWords(request, ended);
  const rows: AdeCardRow[] = [{ key: ANSWER_ROW.answer, icon: "info", text: sentence, detail: answer }];
  if (outcome) rows.push({ key: ANSWER_ROW.outcome, icon: outcome === "online" ? "pass" : outcome === "failed" ? "fail" : "skipped", text: sentence, detail: outcome });
  if (outcome === "failed" && keptTarget) rows.push({ key: ANSWER_ROW.keptTarget, icon: "info", text: "The lane is on the new computer", detail: "true" });
  if (input.told) rows.push({ key: ANSWER_ROW.told, icon: "info", text: "Told the agent", detail: input.told });
  return endedCard(card, request, sentence, rows);
}

/**
 * An open card that needs no answer any more: the agent asked for another
 * size of the same computer, or the person answered another card about it.
 * It carries `dismiss` as its answer, so a client that doesn't know the
 * `closed` row stops asking too, and as told, so the agent hears nothing.
 * The phone shows its sentence alone.
 */
export function buildCloudTierRequestClosedCard(card: AdeCardPayload, request: CloudTierRequest): AdeCardPayload {
  const sentence = `${BRAND.NAME} closed the ${request.toLabel} request, because the agent asked more than once.`;
  return endedCard(card, request, sentence, [
    { key: ANSWER_ROW.answer, icon: "info", text: sentence, detail: "dismiss" },
    { key: ANSWER_ROW.told, icon: "info", text: sentence, detail: cloudTierRequestToldKey("dismiss", null) },
    { key: ANSWER_ROW.closed, icon: "skipped", text: sentence, detail: null },
  ]);
}
