import {
  CTO_PROJECT_NOTES_MAX_BYTES,
  CTO_RULES_MAX_BYTES,
  CTO_TIDY_AUTO_MIN_PERSON_TURNS,
  CTO_TIDY_PRESSURE_RATIO,
  CTO_TIDY_STALE_DAYS,
  CTO_USER_NOTES_MAX_BYTES,
} from "../../../shared/types/cto";
import type { CtoLearnedArea } from "../../../shared/types/chat";
import { ctoNoteKey } from "./ctoMemoryArchive";
import { coldestFirst } from "./ctoMemoryArchiveOps";
import { noteSimilarity, noteTerms, parseNoteLines, utf8Bytes } from "./ctoNoteText";
import { clipText, redactSecrets } from "../shared/utils";

/*
 * Memory tidy: the part of a scout's memory that rides every turn (rules,
 * project notes, notes about the person) only ever gets smaller.
 *
 * - The deterministic pass runs no model: it folds duplicate lines, moves
 *   project notes nobody used for `TIDY_STALE_DAYS` to the archive, and, when
 *   the project notes are past `TIDY_PRESSURE_RATIO` of their cap, moves the
 *   coldest ones out until they are at `TIDY_TARGET_RATIO`. Archived notes stay
 *   searchable and recallable; nothing is deleted.
 * - The optional merge pass asks a small model once to merge overlapping
 *   lines. Its answer is used only when `acceptTidyMerge` passes it: every
 *   area no bigger than before, the total strictly smaller, no more lines, and
 *   every line traceable to a line it replaces (no new rule can come in).
 * - Nothing here runs on a timer. The host runs a tidy when the person asks
 *   (Settings › Memory › Tidy now, or in chat), or when the activity gate
 *   (`tidyAutoEligible`) says the person has been talking and memory is full.
 *
 * Pure: the caller reads the files and heat, and applies the plan.
 */

export type TidyLineArea = Exclude<CtoLearnedArea, "skill">;
export type TidyAreaText = Record<TidyLineArea, string>;

const TIDY_STALE_DAYS = CTO_TIDY_STALE_DAYS;
const TIDY_PRESSURE_RATIO = CTO_TIDY_PRESSURE_RATIO;
/** Crowded project notes are thinned to this share of their cap. */
const TIDY_TARGET_RATIO = 0.6;
/** Two lines this alike are one line said twice. Same bar as a new note's duplicate check. */
const TIDY_DUPLICATE_SIMILARITY = 0.8;
/** The automatic tidy also waits at least this long since the last tidy of any kind. */
const TIDY_AUTO_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** A merged line must share at least this much with one line it replaces. */
const MERGE_TRACE_SIMILARITY = 0.3;
const MERGE_LINE_MAX_CHARS = 400;

const TIDY_AREA_LIMIT: Readonly<Record<TidyLineArea, number>> = {
  rules: CTO_RULES_MAX_BYTES,
  project_notes: CTO_PROJECT_NOTES_MAX_BYTES,
  user_notes: CTO_USER_NOTES_MAX_BYTES,
};

export const TIDY_AREAS: readonly TidyLineArea[] = ["rules", "project_notes", "user_notes"];

export type TidyRemoval = {
  area: TidyLineArea;
  text: string;
  why: "duplicate" | "stale" | "crowded";
  /** The line it folded into (a duplicate). */
  keptAs?: string;
};

export type TidyPlan = {
  next: TidyAreaText;
  removals: TidyRemoval[];
  /** Project notes that leave for the archive (every project-note removal). */
  archive: Array<{ text: string; reason: "cold" | "tidied" }>;
  beforeBytes: number;
  afterBytes: number;
};

function renderTidyLines(lines: readonly string[]): string {
  return lines.length ? `${lines.map((line) => `- ${line}`).join("\n")}\n` : "";
}

export function tidyHotBytes(text: TidyAreaText): number {
  return TIDY_AREAS.reduce((sum, area) => sum + utf8Bytes(text[area]), 0);
}

export function tidyHotLimitBytes(): number {
  return TIDY_AREAS.reduce((sum, area) => sum + TIDY_AREA_LIMIT[area], 0);
}

/** The rule part of a `rule — why` line: two rules are the same rule when their rule parts are. */
function rulePart(line: string): string {
  const at = line.indexOf(" — ");
  return at >= 0 ? line.slice(0, at) : line;
}

function comparable(area: TidyLineArea, line: string): string {
  return area === "rules" ? rulePart(line) : line;
}

function isSubset(small: ReadonlySet<string>, big: ReadonlySet<string>): boolean {
  for (const term of small) if (!big.has(term)) return false;
  return true;
}

/**
 * Two lines are one line said twice when they read alike and neither has a
 * word the other lacks on both sides: "against staging" / "against production"
 * are two rules however alike, "Use pnpm" / "Use pnpm here" are one.
 */
function sameLine(area: TidyLineArea, a: string, b: string): boolean {
  const left = comparable(area, a);
  const right = comparable(area, b);
  if (left.trim().toLowerCase() === right.trim().toLowerCase()) return true;
  if (noteSimilarity(left, right) < TIDY_DUPLICATE_SIMILARITY) return false;
  const leftTerms = noteTerms(left);
  const rightTerms = noteTerms(right);
  return isSubset(leftTerms, rightTerms) || isSubset(rightTerms, leftTerms);
}

/**
 * Folds lines that say the same thing into one. The survivor is the line
 * used most recently (project notes, by heat), else the longer one (it says
 * more), else the earlier one; it takes the earlier line's place. A line the
 * person undid the removal of is never folded away.
 */
function foldDuplicates(
  area: TidyLineArea,
  lines: readonly string[],
  heatAt: (line: string) => string | null,
  isProtected: (area: TidyLineArea, text: string) => boolean,
): { kept: string[]; removals: TidyRemoval[] } {
  const kept: string[] = [];
  const removals: TidyRemoval[] = [];
  for (const line of lines) {
    const at = kept.findIndex((existing) => sameLine(area, existing, line));
    if (at < 0) {
      kept.push(line);
      continue;
    }
    const existing = kept[at]!;
    const existingHeat = heatAt(existing) ?? "";
    const lineHeat = heatAt(line) ?? "";
    const lineWins = lineHeat !== existingHeat ? lineHeat > existingHeat : line.length > existing.length;
    const loser = lineWins ? existing : line;
    const winner = lineWins ? line : existing;
    if (isProtected(area, loser)) {
      kept.push(line);
      continue;
    }
    kept[at] = winner;
    removals.push({ area, text: loser, why: "duplicate", keptAs: winner });
  }
  return { kept, removals };
}

/**
 * The deterministic pass. `heat` is the project notes' last use by
 * `ctoNoteKey`. `archiveAvailable` false: no project note leaves (each one
 * that goes must reach the archive first); rules and notes about the person
 * still fold their duplicates, whose meaning stays in the kept line.
 */
export function planDeterministicTidy(input: {
  before: TidyAreaText;
  heat: ReadonlyMap<string, string>;
  now: number;
  archiveAvailable: boolean;
  /** The person undid a removal of this line: a tidy leaves it alone. */
  isProtected?: (area: TidyLineArea, text: string) => boolean;
}): TidyPlan {
  const isProtected = input.isProtected ?? (() => false);
  const heatAt = (line: string): string | null => input.heat.get(ctoNoteKey(line)) ?? null;
  const removals: TidyRemoval[] = [];
  const next = { ...input.before };

  for (const area of TIDY_AREAS) {
    const lines = parseNoteLines(input.before[area]);
    const folded = foldDuplicates(area, lines, area === "project_notes" ? heatAt : () => null, isProtected);
    if (!folded.removals.length) continue;
    // Project-note duplicates fold only when the archive can keep the loser.
    if (area === "project_notes" && !input.archiveAvailable) continue;
    removals.push(...folded.removals);
    next[area] = renderTidyLines(folded.kept);
  }

  if (input.archiveAvailable) {
    let notes = parseNoteLines(next.project_notes);
    const staleBefore = new Date(input.now - TIDY_STALE_DAYS * 24 * 60 * 60 * 1000).toISOString();
    // Stale: a note with a recorded last use older than the window. A note
    // with no record is unknown, not stale (it may predate the heat table).
    const stale = new Set(notes.flatMap((line, index) => {
      const at = heatAt(line);
      return at != null && at < staleBefore && !isProtected("project_notes", line) ? [index] : [];
    }));
    for (const index of stale) removals.push({ area: "project_notes", text: notes[index]!, why: "stale" });
    notes = notes.filter((_, index) => !stale.has(index));

    const limit = TIDY_AREA_LIMIT.project_notes;
    let bytes = utf8Bytes(renderTidyLines(notes));
    if (bytes > limit * TIDY_PRESSURE_RATIO) {
      const keep = new Set(notes.flatMap((line, index) => (isProtected("project_notes", line) ? [index] : [])));
      const drop = new Set<number>();
      // A line that just absorbed its duplicate was said twice: it goes last,
      // so a tidy never folds a pair and then archives the line it kept.
      const saidTwice = new Set(removals.flatMap((removal) => (removal.area === "project_notes" && removal.keptAs ? [removal.keptAs] : [])));
      const order = coldestFirst(notes, input.heat, keep);
      const ranked = [...order.filter((index) => !saidTwice.has(notes[index]!)), ...order.filter((index) => saidTwice.has(notes[index]!))];
      for (const index of ranked) {
        if (bytes <= limit * TIDY_TARGET_RATIO) break;
        drop.add(index);
        bytes = utf8Bytes(renderTidyLines(notes.filter((_, at) => !drop.has(at))));
      }
      for (const index of drop) removals.push({ area: "project_notes", text: notes[index]!, why: "crowded" });
      notes = notes.filter((_, index) => !drop.has(index));
    }
    if (stale.size || removals.some((removal) => removal.area === "project_notes")) {
      next.project_notes = renderTidyLines(notes);
    }
  }

  const archive = removals
    .filter((removal) => removal.area === "project_notes")
    .map((removal) => ({ text: removal.text, reason: removal.why === "stale" || removal.why === "crowded" ? "cold" as const : "tidied" as const }));
  return assertSubtractive({ next, removals, archive, beforeBytes: tidyHotBytes(input.before), afterBytes: tidyHotBytes(next) }, input.before);
}

/**
 * The invariant every tidy must hold before anything is written: no area
 * grows, none is over its cap unless it already was (and then only smaller),
 * and the total does not grow. The broken rule, or null when it holds.
 */
export function subtractiveViolation(before: TidyAreaText, next: TidyAreaText): string | null {
  for (const area of TIDY_AREAS) {
    const was = utf8Bytes(before[area]);
    const now = utf8Bytes(next[area]);
    if (now > was) return `Tidy would grow ${area} from ${was} to ${now} bytes.`;
    if (now > TIDY_AREA_LIMIT[area] && now >= was) return `Tidy would leave ${area} over its cap.`;
  }
  return tidyHotBytes(next) > tidyHotBytes(before) ? "Tidy would grow memory." : null;
}

/** A deterministic plan that breaks the invariant is a bug: writing it would bloat the prompt. */
function assertSubtractive(plan: TidyPlan, before: TidyAreaText): TidyPlan {
  const violation = subtractiveViolation(before, plan.next);
  if (violation) throw new Error(violation);
  return plan;
}

/** The merge pass's question: the lines as they are, and what to answer. */
export function buildTidyMergePrompt(text: Pick<TidyAreaText, "rules" | "project_notes">): string {
  const rules = parseNoteLines(text.rules);
  const notes = parseNoteLines(text.project_notes);
  return [
    "You tidy an assistant's memory. Merge lines that overlap and drop lines another line already covers.",
    "Hard rules:",
    "- Only shorten. Never add a fact, rule or instruction that is not in the lines below.",
    "- Keep every distinct fact and rule. When two rules contradict, keep the one listed later (it is newer).",
    "- Keep each rule as `rule — why`. One line per item, no bullets.",
    "- Answer with JSON only: {\"rules\": [\"…\"], \"notes\": [\"…\"]}.",
    "",
    "<rules>",
    ...rules,
    "</rules>",
    "<notes>",
    ...notes,
    "</notes>",
  ].join("\n");
}

export const TIDY_MERGE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["rules", "notes"],
  properties: {
    rules: { type: "array", items: { type: "string" } },
    notes: { type: "array", items: { type: "string" } },
  },
} as const;

/** Reads the model's answer; null when it is not the JSON asked for. */
export function parseTidyMergeAnswer(raw: unknown): { rules: string[]; notes: string[] } | null {
  let value = raw;
  if (typeof raw === "string") {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      value = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const list = (entry: unknown): string[] | null =>
    Array.isArray(entry) && entry.every((item) => typeof item === "string") ? entry as string[] : null;
  const rules = list(record.rules);
  const notes = list(record.notes);
  return rules && notes ? { rules, notes } : null;
}

function cleanMergedLines(lines: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of lines) {
    const line = clipText(redactSecrets(raw.replace(/^(?:[-*•]\s+)+/, "").replace(/\s+/g, " ").trim()), MERGE_LINE_MAX_CHARS);
    if (!line || seen.has(line.toLowerCase())) continue;
    seen.add(line.toLowerCase());
    out.push(line);
  }
  return out;
}

/**
 * Whether a merge answer may replace the lines. Refused, with the reason,
 * unless it only shrinks: each area no bigger and no more lines than before,
 * the total strictly smaller, every area within its cap, and every line
 * traceable to an input line (so a model can't slip in a new rule).
 */
export function acceptTidyMerge(
  before: Pick<TidyAreaText, "rules" | "project_notes">,
  answer: { rules: string[]; notes: string[] },
  guard: {
    /** The person undid removing this line: the merge must keep it word for word. */
    isProtected?: (area: TidyLineArea, text: string) => boolean;
    /** The person undid writing this line: the merge must not bring it back. */
    isRefusedWrite?: (area: TidyLineArea, text: string) => boolean;
  } = {},
): { ok: true; next: Pick<TidyAreaText, "rules" | "project_notes"> } | { ok: false; reason: string } {
  const inputs = {
    rules: parseNoteLines(before.rules),
    project_notes: parseNoteLines(before.project_notes),
  };
  const outputs = { rules: cleanMergedLines(answer.rules), project_notes: cleanMergedLines(answer.notes) };
  if (inputs.rules.length && !outputs.rules.length) return { ok: false, reason: "it dropped every rule" };
  if (inputs.project_notes.length && !outputs.project_notes.length) return { ok: false, reason: "it dropped every note" };
  const next = { rules: renderTidyLines(outputs.rules), project_notes: renderTidyLines(outputs.project_notes) };
  let total = 0;
  let was = 0;
  for (const area of ["rules", "project_notes"] as const) {
    if (outputs[area].length > inputs[area].length) return { ok: false, reason: `it had more ${area === "rules" ? "rules" : "notes"} than before` };
    const bytes = utf8Bytes(next[area]);
    if (bytes > utf8Bytes(before[area])) return { ok: false, reason: `its ${area === "rules" ? "rules" : "notes"} were longer than before` };
    if (bytes > TIDY_AREA_LIMIT[area]) return { ok: false, reason: "it was over the cap" };
    if (inputs[area].some((line) => !outputs[area].includes(line) && guard.isProtected?.(area, line))
      || outputs[area].some((line) => !inputs[area].includes(line) && guard.isRefusedWrite?.(area, line))) {
      return { ok: false, reason: "it changed a line you had undone" };
    }
    // Every word the merge writes (the reason included) was already in this
    // area, and every line reads like one it replaces: it can only shorten.
    const known = new Set(inputs[area].flatMap((input) => [...noteTerms(input)]));
    for (const line of outputs[area]) {
      const traced = inputs[area].some((input) => input === line || noteSimilarity(comparable(area, input), comparable(area, line)) >= MERGE_TRACE_SIMILARITY);
      const invented = [...noteTerms(line)].find((term) => !known.has(term));
      if (!traced || invented) return { ok: false, reason: `it wrote a line that was not there before: "${clipText(line, 80)}"` };
    }
    total += bytes;
    was += utf8Bytes(before[area]);
  }
  if (total >= was) return { ok: false, reason: "it saved nothing" };
  return { ok: true, next };
}

/** The activity gate for the automatic tidy: talk, not time, and only when memory is crowded. */
export function tidyAutoEligible(input: {
  personTurnsSinceTidy: number;
  lastTidyAt: string | null;
  hotBytes: number;
  projectNotesBytes: number;
  now: number;
}): boolean {
  if (input.personTurnsSinceTidy < CTO_TIDY_AUTO_MIN_PERSON_TURNS) return false;
  const last = input.lastTidyAt ? Date.parse(input.lastTidyAt) : Number.NaN;
  if (Number.isFinite(last) && input.now - last < TIDY_AUTO_MIN_INTERVAL_MS) return false;
  return input.hotBytes >= tidyHotLimitBytes() * TIDY_PRESSURE_RATIO
    // The project notes alone can be crowded while the total is not.
    || input.projectNotesBytes >= TIDY_AREA_LIMIT.project_notes * TIDY_PRESSURE_RATIO;
}
