import { isUsageLimitFailureText } from "../../../shared/usageLimitResumePresentation";
import { deriveSubagentCardName, isInlineCardSpawnNotice, isSubagentPlaceholderSummary } from "../../../shared/chatSubagents";
import { collectConsecutiveRun, sameRunMembers } from "./chatTranscriptRunCollector";
import { transcriptEventDrawsNothing } from "./chatThoughtRuns";
import type {
  ChatTranscriptGroupedEnvelope,
  ChatTranscriptRenderEnvelope,
  SpawnWakeDividerRenderEvent,
  SpawnWakeDividerSibling,
  SubagentCardGridMember,
  SubagentResultCardRenderEvent,
  SubagentSpawnAnchorRenderEvent,
  SubagentStoppedGroupCause,
  SubagentStoppedGroupEvent,
  SubagentStoppedGroupItem,
} from "./chatTranscriptRows";

export const SUBAGENT_CARD_GRID_MAX_COLUMNS = 3;
export const SUBAGENT_CARD_MIN_WIDTH_PX = 200;
export const SUBAGENT_CARD_GRID_GAP_PX = 6;
export const SUBAGENT_CARD_GRID_TRACKS = 6;

export function subagentCardGridColumns(count: number, widthPx: number): number {
  const fit = Math.floor((widthPx + SUBAGENT_CARD_GRID_GAP_PX) / (SUBAGENT_CARD_MIN_WIDTH_PX + SUBAGENT_CARD_GRID_GAP_PX));
  const maxCols = count === 4 ? 2 : SUBAGENT_CARD_GRID_MAX_COLUMNS;
  return Math.max(1, Math.min(count, maxCols, fit));
}

export function subagentCardGridSpan(index: number, count: number, columns: number): number {
  const perRow = Math.max(1, Math.min(columns, SUBAGENT_CARD_GRID_MAX_COLUMNS));
  if (perRow === 1) return SUBAGENT_CARD_GRID_TRACKS;
  // A lone card stays compact (half width on wide panes) instead of stretching edge-to-edge.
  if (count === 1) return 3;
  // Four cards form a balanced 2 × 2 grid rather than 3 + 1 full-width orphan.
  if (count === 4) return 3;
  const remainder = count % perRow;
  const inShortLastRow = remainder > 0 && index >= count - remainder;
  // Never stretch a single trailing card across the entire width; keep normal column width.
  if (inShortLastRow && remainder === 1) return SUBAGENT_CARD_GRID_TRACKS / perRow;
  return SUBAGENT_CARD_GRID_TRACKS / (inShortLastRow ? remainder : perRow);
}

export function subagentSpawnKey(agentKey: string): string {
  return `subagent-spawn:${agentKey}`;
}

export function subagentResultKey(agentKey: string): string {
  return `subagent-result:${agentKey}`;
}

export function subagentCardRowKeyCandidates(key: string): string[] {
  if (key.startsWith("subagent-result:")) {
    const agentKey = key.slice("subagent-result:".length);
    return [key, subagentSpawnKey(agentKey)];
  }
  if (key.startsWith("subagent-spawn:")) {
    const agentKey = key.slice("subagent-spawn:".length);
    return [key, subagentResultKey(agentKey)];
  }
  return [key];
}

export function meaningfulStoppedSummary(
  event: Pick<SubagentResultCardRenderEvent, "summaryPreview">,
): string | null {
  const summary = event.summaryPreview?.trim();
  if (!summary || isSubagentPlaceholderSummary(summary) || SUBAGENT_STOP_SENTENCE.test(summary)) return null;
  return summary;
}

const SUBAGENT_STOP_SENTENCE = /^(interrupted(\s+by\b.*)?|stopped(\s*[:—-].*)?|agent (stopped|interrupted))[.!]*$/is;

type SubagentResultCardRow = ChatTranscriptGroupedEnvelope & { event: SubagentResultCardRenderEvent };
type SubagentCardRow = ChatTranscriptGroupedEnvelope & {
  event: SubagentSpawnAnchorRenderEvent | SubagentResultCardRenderEvent;
};

/** "Turn failed." and its kin say only that it failed; they name no cause. */
const GENERIC_FAILURE_LINE = /^(?:(?:subagent|chat|agent)\s+)?(?:turn\s+)?failed[.!]*$/i;

/**
 * The first line of a failed card's message, or null when it is only the
 * generic "Turn failed." — so generic failures fold together, and identical
 * specific errors fold together under that error.
 */
function subagentFailureReasonOf(
  event: Pick<SubagentResultCardRenderEvent, "error" | "summaryPreview">,
): string | null {
  const text = event.error?.trim() || event.summaryPreview?.trim() || "";
  const firstLine = (text.split(/\r?\n/, 1)[0] ?? "").trim();
  if (!firstLine || GENERIC_FAILURE_LINE.test(firstLine) || isSubagentPlaceholderSummary(firstLine)) return null;
  return firstLine;
}

function stoppedGroupCauseOf(event: SubagentResultCardRenderEvent): SubagentStoppedGroupCause | null {
  if (event.status === "stopped") {
    return event.resultLanded || meaningfulStoppedSummary(event) ? null : "interrupt";
  }
  if (event.status !== "failed") return null;
  const reason = event.error?.trim() || event.summaryPreview?.trim() || null;
  if (isUsageLimitFailureText(reason)) return "usage_limit";
  return event.resultLanded ? null : "failed";
}

function isFoldableStoppedCard(row: ChatTranscriptGroupedEnvelope): row is SubagentResultCardRow {
  return row.event.type === "subagent_result_card" && stoppedGroupCauseOf(row.event) !== null;
}

function stopSourceOf(event: SubagentResultCardRenderEvent): SubagentStoppedGroupEvent["stopSource"] {
  if (event.status === "failed") return "provider";
  return event.stopSource ?? "unknown";
}

function stopReasonOf(event: SubagentResultCardRenderEvent, cause: SubagentStoppedGroupCause | null): string | null {
  if (cause === "failed") return subagentFailureReasonOf(event);
  return event.stopReason?.trim() || null;
}

/**
 * A user message the timeline never draws: a child's report (its divider or
 * card says it), a queued steer. A burst of children failing interleaves these
 * with the cards, and they must not split a grid or a fold.
 */
function isHiddenUserMessage(row: { event: ChatTranscriptGroupedEnvelope["event"] }): boolean {
  return row.event.type === "user_message" && transcriptEventDrawsNothing(row.event);
}

function isHiddenBetweenStoppedCards(row: ChatTranscriptGroupedEnvelope): boolean {
  return row.event.type === "work_log_group" || isInlineCardSpawnNotice(row.event) || isHiddenUserMessage(row);
}

/** Collapse only adjacent stopped/limit casualties with the same cause and attribution. */
export function groupStoppedSubagentResultCards(
  rows: ChatTranscriptGroupedEnvelope[],
  previousRows: readonly ChatTranscriptGroupedEnvelope[] = [],
): ChatTranscriptGroupedEnvelope[] {
  const previousByKey = new Map(previousRows.map((row) => [row.key, row]));
  let result: ChatTranscriptGroupedEnvelope[] | null = null;
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    const run = collectConsecutiveRun(rows, index, {
      isMember: isFoldableStoppedCard,
      isIgnorable: isHiddenBetweenStoppedCards,
      canJoin: (first, candidate) => {
        const firstCause = stoppedGroupCauseOf(first.event);
        const candidateCause = stoppedGroupCauseOf(candidate.event);
        return (
          firstCause === candidateCause
          && stopSourceOf(first.event) === stopSourceOf(candidate.event)
          && stopReasonOf(first.event, firstCause) === stopReasonOf(candidate.event, candidateCause)
        );
      },
    });
    if (!run) {
      result?.push(row);
      index += 1;
      continue;
    }

    if (!result) result = rows.slice(0, index);
    index = run.nextIndex;
    if (run.members.length <= SUBAGENT_CARD_GRID_MAX_COLUMNS) {
      result.push(...rows.slice(index - run.members.length - run.skipped.length, index));
      continue;
    }

    const first = run.members[0]!;
    const last = run.members[run.members.length - 1]!;
    const cause = stoppedGroupCauseOf(first.event)!;
    const stopSource = stopSourceOf(first.event);
    const stopReason = stopReasonOf(first.event, cause);
    const items: SubagentStoppedGroupItem[] = run.members.map(({ event }) => {
      const childSessionId = event.childSessionId?.trim() || null;
      return {
        agentKey: event.agentKey,
        title: deriveSubagentCardName(event),
        lastActivity: event.lastActivity?.trim() || null,
        resultLanded: event.resultLanded === true,
        // Only a spawned chat has one; runtime-native items keep their shape.
        ...(childSessionId ? { childSessionId } : {}),
      };
    });
    result.push(...run.skipped);
    const key = `subagent-stopped-group:${cause}:${stopSource}:${stopReason ?? "unknown"}:${first.event.agentKey}`;
    const timestamp = last.timestamp;
    const memberKeys = run.members.map((member) => member.key);
    const previous = previousByKey.get(key);
    if (
      previous?.event.type === "subagent_stopped_group"
      && previous.timestamp === timestamp
      && previous.event.cause === cause
      && previous.event.stopSource === stopSource
      && previous.event.stopReason === stopReason
      && sameRunMembers(previous.event.memberKeys, memberKeys)
      && previous.event.items.length === items.length
      && previous.event.items.every((item, itemIndex) => {
        const next = items[itemIndex]!;
        return item.agentKey === next.agentKey
          && item.title === next.title
          && item.lastActivity === next.lastActivity
          && item.resultLanded === next.resultLanded
          && (item.childSessionId ?? null) === (next.childSessionId ?? null);
      })
    ) {
      result.push(previous);
      continue;
    }
    result.push({
      key,
      timestamp,
      event: {
        type: "subagent_stopped_group",
        cause,
        stopSource,
        stopReason,
        count: run.members.length,
        items,
        memberKeys: run.members.map((member) => member.key),
      },
    });
  }
  return result ?? rows;
}

type SubagentCardOrGridRow = SubagentCardRow | (ChatTranscriptGroupedEnvelope & {
  event: { type: "subagent_card_grid"; members: SubagentCardGridMember[]; memberKeys: string[] };
});

function isSubagentCardRow(row: ChatTranscriptGroupedEnvelope): row is SubagentCardRow {
  return row.event.type === "subagent_spawn_anchor" || row.event.type === "subagent_result_card";
}

function isSubagentCardOrGridRow(row: ChatTranscriptGroupedEnvelope): row is SubagentCardOrGridRow {
  return isSubagentCardRow(row) || row.event.type === "subagent_card_grid";
}

function isInvisibleBetweenSubagentCards(row: ChatTranscriptGroupedEnvelope): boolean {
  return isInlineCardSpawnNotice(row.event)
    || isHiddenUserMessage(row)
    || transcriptEventDrawsNothing(row.event);
}

/**
 * Fold adjacent running/result cards (and already-grouped grids that became
 * adjacent after turn folds or non-drawing row filters) into one grid row;
 * preserve the input when nothing groups.
 */
export function groupSubagentCardGrids(
  rows: ChatTranscriptGroupedEnvelope[],
  previousRows: readonly ChatTranscriptGroupedEnvelope[] = [],
): ChatTranscriptGroupedEnvelope[] {
  const previousByKey = new Map(previousRows.map((row) => [row.key, row]));
  let result: ChatTranscriptGroupedEnvelope[] | null = null;
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    const run = collectConsecutiveRun(rows, index, {
      isMember: isSubagentCardOrGridRow,
      isIgnorable: isInvisibleBetweenSubagentCards,
    });
    if (!run) {
      result?.push(row);
      index += 1;
      continue;
    }
    if (!result) result = rows.slice(0, index);
    const members: SubagentCardGridMember[] = [];
    for (const item of run.members) {
      if (item.event.type === "subagent_card_grid") {
        members.push(...item.event.members);
      } else {
        members.push(item as SubagentCardGridMember);
      }
    }
    result.push(...run.skipped);
    const timestamp = members[members.length - 1]!.timestamp;
    const memberKeys = members.map((member) => member.key);
    const key = members[0]!.key;
    const previous = previousByKey.get(key);
    if (
      previous?.event.type === "subagent_card_grid"
      && previous.timestamp === timestamp
      && sameRunMembers(previous.event.members, members)
      && sameRunMembers(previous.event.memberKeys, memberKeys)
    ) {
      result.push(previous);
      index = run.nextIndex;
      continue;
    }
    result.push({
      key,
      timestamp,
      event: { type: "subagent_card_grid", members, memberKeys },
    });
    index = run.nextIndex;
  }
  return result ?? rows;
}

export function subagentCardGridKeyByMemberKey(
  rows: readonly ChatTranscriptGroupedEnvelope[],
): Map<string, string> {
  const byMember = new Map<string, string>();
  const byAlias = new Map<string, string>();
  const add = (cardKey: string, rowKey: string) => {
    byMember.set(cardKey, rowKey);
    for (const alias of subagentCardRowKeyCandidates(cardKey).slice(1)) byAlias.set(alias, rowKey);
  };
  for (const row of rows) {
    if (row.event.type === "subagent_card_grid" || row.event.type === "subagent_stopped_group") {
      for (const memberKey of row.event.memberKeys) add(memberKey, row.key);
    } else if (isSubagentCardRow(row)) {
      add(row.key, row.key);
    }
  }
  for (const [alias, rowKey] of byAlias) {
    if (!byMember.has(alias)) byMember.set(alias, rowKey);
  }
  return byMember;
}

type SpawnWakeDividerRow = ChatTranscriptRenderEnvelope & { event: SpawnWakeDividerRenderEvent };

function isSpawnWakeDividerRow(row: ChatTranscriptRenderEnvelope): row is SpawnWakeDividerRow {
  return row.event.type === "spawn_wake_divider";
}

/** Something the reader sees as a new beat: their own message, or the agent's prose. */
function isSpawnWakeBurstBoundary(row: ChatTranscriptRenderEnvelope): boolean {
  const { event } = row;
  if (event.type === "user_message") return !transcriptEventDrawsNothing(event);
  if (event.type === "text") return event.text.trim().length > 0;
  return false;
}

function isUnhappySpawnWakeDivider(row: ChatTranscriptRenderEnvelope): row is SpawnWakeDividerRow {
  return isSpawnWakeDividerRow(row) && (row.event.status === "failed" || row.event.status === "stopped");
}

function firstNonEmptyLine(text: string | null | undefined): string {
  return (text?.trim().split(/\r?\n/, 1)[0] ?? "").trim();
}

function cardCoversWakeDivider(
  card: SubagentResultCardRenderEvent,
  divider: SpawnWakeDividerRenderEvent,
): boolean {
  if (card.status !== divider.status) return false;
  const cardTurnId = card.childTurnId?.trim() || null;
  const dividerTurnId = divider.childTurnId?.trim() || null;
  if (cardTurnId || dividerTurnId) {
    // Only prove equivalence when both sides name the same child turn; if one
    // side lacks a turn id (mixed/older data), match the first line too.
    if (cardTurnId && dividerTurnId) return cardTurnId === dividerTurnId;
  }
  const cardLine = firstNonEmptyLine(card.error || card.summaryPreview);
  const dividerLine = firstNonEmptyLine(divider.summary);
  return !cardLine || !dividerLine || cardLine === dividerLine;
}

/**
 * Drop a failed or stopped child's wake divider when that child's own settled
 * card (failed or stopped too) sits in the same burst — no reader message or
 * agent prose between them — and represents the same child turn. The card
 * already says the child failed; the divider repeated it, so a fan-out that
 * failed showed every agent twice and split the card grid. A divider with no
 * matching card beside it (an older page, a direct wake, or an earlier failed
 * turn replaced by a newer turn on the card) keeps its row. Returns `rows`
 * itself when nothing drops.
 */
export function dropRedundantSpawnWakeDividers(rows: ChatTranscriptRenderEnvelope[]): ChatTranscriptRenderEnvelope[] {
  if (!rows.some(isUnhappySpawnWakeDivider)) return rows;
  let dropped: Set<ChatTranscriptRenderEnvelope> | null = null;
  let start = 0;
  for (let end = 0; end <= rows.length; end += 1) {
    if (end < rows.length && !isSpawnWakeBurstBoundary(rows[end]!)) continue;
    let settledCards: Map<string, SubagentResultCardRenderEvent[]> | null = null;
    for (let index = start; index < end; index += 1) {
      const { event } = rows[index]!;
      if (event.type !== "subagent_result_card") continue;
      if (event.status !== "failed" && event.status !== "stopped") continue;
      const childSessionId = event.childSessionId?.trim();
      if (!childSessionId) continue;
      const list = (settledCards ??= new Map()).get(childSessionId);
      if (list) list.push(event);
      else settledCards.set(childSessionId, [event]);
    }
    if (settledCards) {
      for (let index = start; index < end; index += 1) {
        const row = rows[index]!;
        if (!isUnhappySpawnWakeDivider(row)) continue;
        const cards = settledCards.get(row.event.childSessionId);
        if (cards?.some((card) => cardCoversWakeDivider(card, row.event))) {
          (dropped ??= new Set()).add(row);
        }
      }
    }
    start = end + 1;
  }
  if (!dropped) return rows;
  const drop = dropped;
  return rows.filter((row) => !drop.has(row));
}

/** A grouped divider, cached on its leader so an unchanged line keeps its identity. */
const spawnWakeLineCache = new WeakMap<
  ChatTranscriptRenderEnvelope,
  { siblings: SpawnWakeDividerSibling[]; row: ChatTranscriptRenderEnvelope }
>();

function spawnWakeLine(
  leader: ChatTranscriptRenderEnvelope,
  siblings: SpawnWakeDividerSibling[],
): ChatTranscriptRenderEnvelope {
  const cached = spawnWakeLineCache.get(leader);
  if (
    cached
    && cached.siblings.length === siblings.length
    && cached.siblings.every((sibling, index) => sibling.key === siblings[index]!.key && sibling.event === siblings[index]!.event)
  ) {
    return cached.row;
  }
  const row: ChatTranscriptRenderEnvelope = { ...leader, spawnWakeSiblings: siblings };
  spawnWakeLineCache.set(leader, { siblings, row });
  return row;
}

/** A scout's answer draws the scout's own face; it keeps its own line. */
function isFoldableSpawnWakeDivider(row: ChatTranscriptRenderEnvelope): row is SpawnWakeDividerRow {
  return isSpawnWakeDividerRow(row) && !row.event.bot;
}

/**
 * Two or more wake dividers in a row (stepping over rows that draw nothing,
 * such as each child's hidden report message) draw as ONE line on the first
 * divider's row, which keeps its key. A lone divider is returned untouched.
 * Returns `rows` itself when nothing folds.
 */
export function foldSpawnWakeDividers(rows: ChatTranscriptRenderEnvelope[]): ChatTranscriptRenderEnvelope[] {
  let dividers = 0;
  for (const row of rows) {
    if (isFoldableSpawnWakeDivider(row) && ++dividers >= 2) break;
  }
  if (dividers < 2) return rows;
  let result: ChatTranscriptRenderEnvelope[] | null = null;
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    const run = collectConsecutiveRun(rows, index, {
      isMember: isFoldableSpawnWakeDivider,
      isIgnorable: (candidate) => transcriptEventDrawsNothing(candidate.event),
    });
    if (!run) {
      result?.push(row);
      index += 1;
      continue;
    }
    const [leader, ...rest] = run.members;
    if (!leader) {
      result?.push(row);
      index += 1;
      continue;
    }
    if (!result) result = rows.slice(0, index);
    const siblings = rest.map((member) => ({ key: member.key, event: member.event }));
    // The leader stays where it was, so the line does not move as children join.
    result.push(spawnWakeLine(leader, siblings), ...run.skipped);
    index = run.nextIndex;
  }
  return result ?? rows;
}

/** How a wake line names each ending; the lone divider uses the same words. */
export const SPAWN_WAKE_STATUS_LABEL: Readonly<Record<SpawnWakeDividerRenderEvent["status"], string>> = {
  completed: "done",
  failed: "failed",
  stopped: "stopped",
};

/**
 * The one sentence a grouped wake line says: `7 subagents failed · usage limit`
 * when every child ended the same way, `7 subagents · 2 done · 5 failed` when
 * they did not.
 */
export function describeSpawnWakeGroup(dividers: readonly SpawnWakeDividerRenderEvent[]): string {
  const count = dividers.length;
  const singular = dividers.every((divider) => divider.spawnKind === "peer")
    ? "chat"
    : dividers.every((divider) => divider.spawnKind === "subagent")
      ? "subagent"
      : "spawned chat";
  const noun = count === 1 ? singular : `${singular}s`;
  const statuses = (["completed", "failed", "stopped"] as const)
    .map((status) => ({ status, count: dividers.filter((divider) => divider.status === status).length }))
    .filter((entry) => entry.count > 0);
  const failureKinds = new Set(dividers.map((divider) => divider.failureKind?.trim() || ""));
  const [onlyFailureKind = ""] = failureKinds;
  const sharedFailureKind = failureKinds.size === 1 ? onlyFailureKind : "";
  const [onlyStatus] = statuses;
  if (statuses.length === 1 && onlyStatus) {
    const label = SPAWN_WAKE_STATUS_LABEL[onlyStatus.status];
    const base = `${count} ${noun} ${label}`;
    const prettyKind = sharedFailureKind.replace(/[_-]+/g, " ").trim();
    return onlyStatus.status === "failed" && prettyKind ? `${base} · ${prettyKind}` : base;
  }
  return [`${count} ${noun}`, ...statuses.map((entry) => `${entry.count} ${SPAWN_WAKE_STATUS_LABEL[entry.status]}`)].join(" · ");
}
