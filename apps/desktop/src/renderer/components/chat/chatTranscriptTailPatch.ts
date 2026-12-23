import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import { foldedOverAppends } from "../../../shared/chatHistoryMerge";
import { SCENE_FENCE_LANGUAGE } from "../../../shared/chatScene";
import type {
  ChatTranscriptGroupedEnvelope,
  ChatTranscriptRenderEnvelope,
} from "./chatTranscriptRows";

const SCENE_FENCE_PROBE = new RegExp(`^ {0,3}(?:\`{3,}|~{3,})\\s*${SCENE_FENCE_LANGUAGE}\\b`, "im");

function hasSceneFenceText(text: string): boolean {
  return (text.includes("```") || text.includes("~~~")) && SCENE_FENCE_PROBE.test(text);
}

/**
 * Returns true iff `nextRows` differs from `prevRows` SOLELY by growing the
 * text content of an already-visible tail `text` row (same key, same turnId,
 * same `sceneScopeKey`, same non-empty trimmed state, same scene-fence
 * presence, and referentially identical prefix `[0..N-2]`).
 *
 * The tail row's `timestamp` MAY advance as new streaming tokens arrive: every
 * row-list memo patches the tail row with `nextTail` (preserving its fresh
 * timestamp), and timestamp-sensitive memos (`turnProofTimeline` when proof
 * artifacts exist, `groupedRows` when `unreadSince` is set) ask
 * `tailStaysNewerThan` themselves.
 *
 * When true, every structural transcript derivation (`doneTurnIds`,
 * `compactOnlyTurnIds`, `turnFolds`, `wakeChains`, `sceneAnswers`,
 * `subagentGridKeyByMemberKey`, `backgroundJobGroupKeyByMemberKey`,
 * `actionShownProofIds`, `turnEndDurationByRowKey`, `thoughtRunKeyByMember`,
 * `presentedRowKeys`, etc.) is mathematically invariant, and ordered row lists
 * only need their last element patched.
 */
export function detectTailOnlyTextGrowth(
  prevRows: readonly ChatTranscriptRenderEnvelope[],
  nextRows: readonly ChatTranscriptRenderEnvelope[],
): boolean {
  const len = nextRows.length;
  if (len === 0 || len !== prevRows.length || prevRows === nextRows) return false;
  const lastIndex = len - 1;
  const prevTail = prevRows[lastIndex]!;
  const nextTail = nextRows[lastIndex]!;
  if (prevTail === nextTail) return false;
  if (prevTail.key !== nextTail.key) return false;
  if (prevTail.event.type !== "text" || nextTail.event.type !== "text") return false;
  if (prevTail.event.turnId !== nextTail.event.turnId) return false;
  if ((prevTail.sceneScopeKey ?? null) !== (nextTail.sceneScopeKey ?? null)) return false;
  // Whitespace-only text rows may be filtered out by visibility predicates;
  // require both sides to have non-empty trimmed text so visibility never flips.
  if (!prevTail.event.text.trim().length || !nextTail.event.text.trim().length) return false;
  // Opening a scene fence mid-stream changes `sceneAnswers` and scene parsing.
  if (hasSceneFenceText(prevTail.event.text) !== hasSceneFenceText(nextTail.event.text)) return false;
  // Verify the entire prefix is referentially unchanged (O(N) pointer comparison).
  for (let i = 0; i < lastIndex; i += 1) {
    if (prevRows[i] !== nextRows[i]) return false;
  }
  return true;
}

/**
 * Whether the growing tail row was, and still is, newer than each of `times`
 * (epoch ms; an unreadable one is skipped). What places those times among the
 * rows then gives the same answer, although each token moves the tail's time.
 */
export function tailStaysNewerThan(
  prevTail: ChatTranscriptRenderEnvelope | null,
  nextTail: ChatTranscriptRenderEnvelope | null,
  times: readonly number[],
): boolean {
  if (!prevTail || !nextTail) return false;
  if (prevTail.timestamp === nextTail.timestamp) return true;
  const earlier = Math.min(Date.parse(prevTail.timestamp), Date.parse(nextTail.timestamp));
  return Number.isFinite(earlier) && !times.some((at) => at >= earlier);
}

/**
 * Shallow-patches the last element of a derived row list when its tail key
 * matches `nextTailRow.key`. Returns `null` if the tail row is not present at
 * the end (e.g. folded, filtered, or empty), signalling a safe full recompute.
 */
export function patchTailRow<T extends { key: string }>(
  prevRows: readonly T[],
  nextTailRow: T,
): T[] | null {
  const len = prevRows.length;
  if (len === 0 || prevRows[len - 1]!.key !== nextTailRow.key) return null;
  const next = prevRows.slice();
  next[len - 1] = nextTailRow;
  return next;
}

type PendingInterruptReceipt = {
  identity: string;
  turnId: string | undefined;
  donesAfter: number;
};

type InterruptReceiptFoldState = {
  stale: Set<string>;
  pending: PendingInterruptReceipt[];
};

const interruptReceiptFoldCache = new WeakMap<
  readonly AgentChatEventEnvelope[],
  { value: InterruptReceiptFoldState }
>();

function advanceInterruptReceiptFold(
  state: InterruptReceiptFoldState,
  envelopes: readonly AgentChatEventEnvelope[],
  startIndex: number,
  interruptReceiptIdentity: (event: Extract<AgentChatEventEnvelope["event"], { type: "interrupt_receipt" }>) => string,
): InterruptReceiptFoldState {
  let relevant = false;
  for (let i = startIndex; i < envelopes.length; i += 1) {
    const type = envelopes[i]!.event.type;
    if (type === "interrupt_receipt" || type === "done") {
      relevant = true;
      break;
    }
  }
  if (!relevant) return state;

  const stale = new Set(state.stale);
  const pending = state.pending.map((item) => ({ ...item }));
  for (let i = startIndex; i < envelopes.length; i += 1) {
    const evt = envelopes[i]!.event;
    if (evt.type === "interrupt_receipt") {
      pending.push({
        identity: interruptReceiptIdentity(evt),
        turnId: evt.turnId,
        donesAfter: 0,
      });
    } else if (evt.type === "done") {
      for (const p of pending) {
        if (stale.has(p.identity)) continue;
        if (p.turnId && evt.turnId && evt.turnId !== p.turnId) {
          stale.add(p.identity);
        } else if (p.turnId && evt.turnId === p.turnId) {
          // Interrupted turn's own done — wait for the next turn.
        } else {
          p.donesAfter += 1;
          if (p.donesAfter >= 2) stale.add(p.identity);
        }
      }
    }
  }
  return { stale, pending };
}

/**
 * Incremental fold for `staleInterruptReceipts` over live transcript appends.
 * Returns the exact previous `Set<string>` in O(1) when appended events contain
 * neither `interrupt_receipt` nor `done`.
 */
export function deriveStaleInterruptReceiptsIncremental(
  events: AgentChatEventEnvelope[],
  interruptReceiptIdentity: (event: Extract<AgentChatEventEnvelope["event"], { type: "interrupt_receipt" }>) => string,
): Set<string> {
  const result = foldedOverAppends<InterruptReceiptFoldState>(
    interruptReceiptFoldCache,
    events,
    (before, append) => (
      append.replacedIndexes.length > 0
        ? null
        : { value: advanceInterruptReceiptFold(before, events, append.appendedFrom, interruptReceiptIdentity) }
    ),
    () => advanceInterruptReceiptFold(
      { stale: new Set<string>(), pending: [] },
      events,
      0,
      interruptReceiptIdentity,
    ),
  );
  return result.stale;
}

type SentSubagentAnswersFoldState = {
  offered: Set<string>;
  userMessageTexts: Set<string>;
  sent: Set<string>;
};

const sentSubagentAnswersFoldCache = new WeakMap<
  readonly AgentChatEventEnvelope[],
  { value: SentSubagentAnswersFoldState }
>();

function advanceSentSubagentAnswersFold(
  state: SentSubagentAnswersFoldState,
  envelopes: readonly AgentChatEventEnvelope[],
  startIndex: number,
  unsentNoticeStatus: string,
): SentSubagentAnswersFoldState {
  let relevant = false;
  for (let i = startIndex; i < envelopes.length; i += 1) {
    const evt = envelopes[i]!.event;
    if (
      (evt.type === "system_notice" && evt.status === unsentNoticeStatus && typeof evt.detail === "string")
      || evt.type === "user_message"
    ) {
      relevant = true;
      break;
    }
  }
  if (!relevant) return state;

  let offered = state.offered;
  let userMessageTexts = state.userMessageTexts;
  let sent = state.sent;
  let offeredCloned = false;
  let userCloned = false;
  let sentCloned = false;

  for (let i = startIndex; i < envelopes.length; i += 1) {
    const evt = envelopes[i]!.event;
    if (evt.type === "system_notice" && evt.status === unsentNoticeStatus && typeof evt.detail === "string") {
      if (!offered.has(evt.detail)) {
        if (!offeredCloned) { offered = new Set(offered); offeredCloned = true; }
        offered.add(evt.detail);
        if (userMessageTexts.has(evt.detail) && !sent.has(evt.detail)) {
          if (!sentCloned) { sent = new Set(sent); sentCloned = true; }
          sent.add(evt.detail);
        }
      }
    } else if (evt.type === "user_message") {
      if (!userMessageTexts.has(evt.text)) {
        if (!userCloned) { userMessageTexts = new Set(userMessageTexts); userCloned = true; }
        userMessageTexts.add(evt.text);
      }
      if (offered.has(evt.text) && !sent.has(evt.text)) {
        if (!sentCloned) { sent = new Set(sent); sentCloned = true; }
        sent.add(evt.text);
      }
    }
  }
  if (!offeredCloned && !userCloned && !sentCloned) return state;
  return { offered, userMessageTexts, sent };
}

/**
 * Incremental fold for `sentSubagentAnswers` over live transcript appends.
 * O(1) when appended events contain no `system_notice` or `user_message`.
 */
export function deriveSentSubagentAnswersIncremental(
  events: AgentChatEventEnvelope[],
  unsentNoticeStatus: string,
  emptySet: Set<string>,
): Set<string> {
  const result = foldedOverAppends<SentSubagentAnswersFoldState>(
    sentSubagentAnswersFoldCache,
    events,
    (before, append) => (
      append.replacedIndexes.length > 0
        ? null
        : { value: advanceSentSubagentAnswersFold(before, events, append.appendedFrom, unsentNoticeStatus) }
    ),
    () => advanceSentSubagentAnswersFold(
      { offered: new Set<string>(), userMessageTexts: new Set<string>(), sent: emptySet },
      events,
      0,
      unsentNoticeStatus,
    ),
  );
  return result.sent.size > 0 ? result.sent : emptySet;
}

const settledQueueRecoveryFoldCache = new WeakMap<
  readonly AgentChatEventEnvelope[],
  { value: Set<string> }
>();

function advanceSettledQueueRecoveryFold(
  prev: Set<string>,
  envelopes: readonly AgentChatEventEnvelope[],
  startIndex: number,
): Set<string> {
  let next: Set<string> | null = null;
  for (let i = startIndex; i < envelopes.length; i += 1) {
    const evt = envelopes[i]!.event;
    if (evt.type === "queue_recovery" && evt.state !== "available" && !prev.has(evt.recoveryId)) {
      if (!next) next = new Set(prev);
      next.add(evt.recoveryId);
    }
  }
  return next ?? prev;
}

/**
 * Incremental fold for `settledQueueRecoveryIds` over live transcript appends.
 * O(1) when appended events contain no `queue_recovery`.
 */
export function deriveSettledQueueRecoveryIdsIncremental(
  events: AgentChatEventEnvelope[],
  emptySet: Set<string>,
): Set<string> {
  return foldedOverAppends<Set<string>>(
    settledQueueRecoveryFoldCache,
    events,
    (before, append) => (
      append.replacedIndexes.length > 0
        ? null
        : { value: advanceSettledQueueRecoveryFold(before, events, append.appendedFrom) }
    ),
    () => advanceSettledQueueRecoveryFold(emptySet, events, 0),
  );
}

/**
 * Tail-safe equality helper for checking whether `presentedRows` changed only
 * at its tail text row (allowing `useWakeLoopFolds` to skip rescanning).
 */
export function isTailOnlyTextGroupedPatch(
  prevRows: readonly ChatTranscriptGroupedEnvelope[],
  nextRows: readonly ChatTranscriptGroupedEnvelope[],
): boolean {
  const len = nextRows.length;
  if (len === 0 || len !== prevRows.length || prevRows === nextRows) return false;
  const last = len - 1;
  const prevTail = prevRows[last]!;
  const nextTail = nextRows[last]!;
  if (prevTail === nextTail || prevTail.key !== nextTail.key) return false;
  if (prevTail.event.type !== "text" || nextTail.event.type !== "text") return false;
  if (prevTail.event.turnId !== nextTail.event.turnId) return false;
  for (let i = 0; i < last; i += 1) {
    if (prevRows[i] !== nextRows[i]) return false;
  }
  return true;
}
