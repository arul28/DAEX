import { userMessageStartsTurn } from "../../../../shared/chatTranscript";
import { deriveSubagentCardName } from "../../../../shared/chatSubagents";
import type { ChatTranscriptGroupedEnvelope } from "../chatTranscriptRows";
import {
  ctoChipForEntry,
  ctoRowTurnId,
  ctoSpawnObjective,
  type CtoChipKind,
  type CtoToolChip,
} from "./ctoToolWords";

export type CtoTurnChips = {
  /** The chips each row draws. A row that is not here draws none. */
  byRowKey: ReadonlyMap<string, readonly CtoToolChip[]>;
  /** For a chip whose own call sits in the row that draws it: that row (`ctoChipsForDrawnRow`). */
  ownRowKeys: ReadonlyMap<CtoToolChip, string>;
};

/** One thing a turn did: a chip of a tool row, or a task its subagent card already draws. */
type TurnStep =
  | { rowKey: string; chip: CtoToolChip }
  | { chip: null; objective: string };

/** Ends that hold: once a turn got there, another try at the same one says nothing new. */
const SETTLING_KINDS: ReadonlySet<CtoChipKind> = new Set(["cancelled", "wait_stopped", "done"]);

/**
 * Gives a turn's chips their rows:
 * - A failure the turn recovered from is left out, and so is a repeat of the
 *   same failure. The calls stay in the turn's tool list.
 * - The chips share one row, the last that has one, so nothing shows above a
 *   message the person sent before it happened.
 * - A task started on another machine stays on the row that started it.
 */
function placeTurnChips(
  steps: readonly TurnStep[],
  byRowKey: Map<string, CtoToolChip[]>,
  ownRowKeys: Map<CtoToolChip, string>,
): void {
  const settled = new Set<string>();
  for (const { chip } of steps) {
    if (chip && !chip.failed && SETTLING_KINDS.has(chip.kind)) for (const key of chip.objectives) settled.add(key);
  }
  const later = new Set<string>();
  const kept: Array<{ rowKey: string; chip: CtoToolChip }> = [];
  let sharedRowKey: string | null = null;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (!step.chip) {
      later.add(step.objective);
      continue;
    }
    const { chip, rowKey } = step;
    const repeated = chip.objectives.some((key) => later.has(key));
    if (chip.failed) {
      if (repeated || chip.objectives.some((key) => settled.has(key))) continue;
    } else if (repeated && SETTLING_KINDS.has(chip.kind)) {
      continue;
    }
    for (const key of chip.objectives) later.add(key);
    kept.push({ rowKey, chip });
    if (!chip.remote) sharedRowKey ??= rowKey;
  }
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const { chip, rowKey } = kept[index]!;
    const target = chip.remote ? rowKey : sharedRowKey ?? rowKey;
    if (target === rowKey) ownRowKeys.set(chip, rowKey);
    const chips = byRowKey.get(target);
    if (chips) chips.push(chip);
    else byRowKey.set(target, [chip]);
  }
}

/** `previous` when nothing changed; else the new chips, with the arrays of the rows that did not. */
function reuseChips(
  previous: CtoTurnChips | null,
  byRowKey: Map<string, readonly CtoToolChip[]>,
  ownRowKeys: ReadonlyMap<CtoToolChip, string>,
): CtoTurnChips {
  if (!previous) return { byRowKey, ownRowKeys };
  let same = previous.byRowKey.size === byRowKey.size;
  for (const [key, chips] of byRowKey) {
    const before = previous.byRowKey.get(key);
    if (before && before.length === chips.length && before.every((chip, index) => chip === chips[index])) {
      byRowKey.set(key, before);
    } else {
      same = false;
    }
  }
  return same ? previous : { byRowKey, ownRowKeys };
}

/**
 * True when nothing but thinking or reply text grew since `previous`: no turn
 * changed what it did, so its chips and spawn marks stand. The grouping pass
 * makes new tool rows on every event but keeps their entries, so those are
 * compared by entry. A pointer walk that stops at the first other change.
 */
export function onlyProseGrew(
  previous: readonly ChatTranscriptGroupedEnvelope[],
  rows: readonly ChatTranscriptGroupedEnvelope[],
): boolean {
  if (previous.length !== rows.length) return false;
  for (let index = 0; index < rows.length; index += 1) {
    const before = previous[index]!;
    const row = rows[index]!;
    if (before === row) continue;
    if (before.key !== row.key || ctoRowTurnId(before) !== ctoRowTurnId(row)) return false;
    if (before.event.type === "work_log_group" && row.event.type === "work_log_group") {
      const { entries } = row.event;
      if (before.event.entries.length !== entries.length) return false;
      if (!before.event.entries.every((entry, position) => entry === entries[position])) return false;
      continue;
    }
    const { type } = row.event;
    if (before.event.type !== type || (type !== "reasoning" && type !== "text")) return false;
  }
  return true;
}

/**
 * The CTO thread's chips, one shared row per turn. A message the person sends
 * mid-turn splits the turn's tool calls into several rows; the turn is still
 * one, so its chips stay together and the message keeps its place.
 *
 * One pass over the rows; each tool result is read once (`ctoChipForEntry`).
 * The caller skips the pass while only prose grows (`onlyProseGrew`). Pass the
 * last result as `previous`: rows whose chips did not change keep their array.
 */
export function deriveCtoTurnChips(
  rows: readonly ChatTranscriptGroupedEnvelope[],
  suppressedTrackedSessionIdsByRowKey: ReadonlyMap<string, ReadonlySet<string>>,
  previous: CtoTurnChips | null,
): CtoTurnChips {
  const byRowKey = new Map<string, CtoToolChip[]>();
  const ownRowKeys = new Map<CtoToolChip, string>();
  let steps: TurnStep[] = [];
  let turnId: string | null = null;
  // A message that may open a turn came by. A queued one lands in the middle
  // of the live turn, so the next row's turn id decides.
  let mayStartTurn = false;
  const endTurn = () => {
    if (steps.length) placeTurnChips(steps, byRowKey, ownRowKeys);
    steps = [];
    turnId = null;
    mayStartTurn = false;
  };

  for (const row of rows) {
    const { event } = row;
    if (event.type === "done") {
      endTurn();
      continue;
    }
    if (event.type === "user_message") {
      if (userMessageStartsTurn(event, turnId)) mayStartTurn = true;
      continue;
    }
    const rowTurn = ctoRowTurnId(row);
    if (rowTurn) {
      if (turnId ? rowTurn !== turnId : mayStartTurn) endTurn();
      turnId = rowTurn;
      mayStartTurn = false;
    }
    if (event.type === "work_log_group") {
      const merged = suppressedTrackedSessionIdsByRowKey.get(row.key);
      for (const entry of event.entries) {
        const chip = ctoChipForEntry(entry);
        // The spawn row of the chat it tracks carries this one as its mark.
        if (!chip || (chip.tracked && merged?.has(chip.tracked.sessionId))) continue;
        if (mayStartTurn) endTurn();
        steps.push({ rowKey: row.key, chip });
      }
    } else if (event.type === "subagent_spawn_anchor" || event.type === "subagent_result_card") {
      // A started chat's own call is off the rows (`ctoTranscriptRows`); its card stands for it.
      const objective = event.childSessionId && !mayStartTurn ? ctoSpawnObjective(deriveSubagentCardName(event)) : null;
      if (objective) steps.push({ chip: null, objective });
    }
  }
  endTurn();
  return reuseChips(previous, byRowKey, ownRowKeys);
}

/**
 * The chips a row of the drawn timeline shows. Computer-use rows that end up
 * next to each other draw as one, under the first one's key
 * (`arrangeComputerUseRuns`), so that row also shows the chips of the rows it
 * took in; it still holds their calls.
 */
export function ctoChipsForDrawnRow(
  turnChips: CtoTurnChips,
  row: ChatTranscriptGroupedEnvelope,
): readonly CtoToolChip[] | undefined {
  const own = turnChips.byRowKey.get(row.key);
  if (row.event.type !== "work_log_group" || row.event.computerUseCompact === undefined) return own;
  const rowKeys = new Set<string>();
  for (const entry of row.event.entries) {
    const chip = ctoChipForEntry(entry);
    const rowKey = chip ? turnChips.ownRowKeys.get(chip) : undefined;
    if (rowKey) rowKeys.add(rowKey);
  }
  if (rowKeys.size === 0) return own;
  const drawn = [...rowKeys].map((rowKey) => turnChips.byRowKey.get(rowKey) ?? []);
  return drawn.length === 1 ? drawn[0] : drawn.flat();
}

/** What a chip row draws: a chip, or several of one kind as a count that opens to list them. */
export type CtoChipRowItem = CtoToolChip | { group: "cancelled" | "wait_stopped"; chips: CtoToolChip[] };

/** Two or more cancelled schedules (or stopped waits) read as one, in the first one's place. */
export function groupCtoChips(chips: readonly CtoToolChip[]): CtoChipRowItem[] {
  const items: CtoChipRowItem[] = [];
  const grouped = new Set<CtoChipKind>();
  for (const chip of chips) {
    const { kind } = chip;
    if (chip.failed || (kind !== "cancelled" && kind !== "wait_stopped")) {
      items.push(chip);
      continue;
    }
    if (grouped.has(kind)) continue;
    const alike = chips.filter((other) => other.kind === kind && !other.failed);
    if (alike.length === 1) {
      items.push(chip);
      continue;
    }
    grouped.add(kind);
    items.push({ group: kind, chips: alike });
  }
  return items;
}
