import path from "node:path";
import type { CtoMemoryHealth, CtoTidySummary, CtoTidyTrigger } from "../../../shared/types/cto";
import type { CtoLearnedChange } from "../../../shared/types/chat";
import { writeTextAtomic } from "../shared/utils";
import { diffLineItems, type CtoLearnedPayload, type CtoLearningService } from "./ctoLearningService";
import { ctoNoteKey, type CtoArchiveRecord, type CtoMemoryArchive } from "./ctoMemoryArchive";
import {
  acceptTidyMerge,
  buildTidyMergePrompt,
  parseTidyMergeAnswer,
  planDeterministicTidy,
  subtractiveViolation,
  tidyAutoEligible,
  tidyHotBytes,
  tidyHotLimitBytes,
  TIDY_AREAS,
  type TidyAreaText,
  type TidyLineArea,
  type TidyPlan,
} from "./ctoMemoryTidy";
import { parseNoteLines, readFileOrEmpty, utf8Bytes } from "./ctoNoteText";

/** One small-model call for the tidy's merge pass: the prompt in, the raw answer and the model's id out. */
export type CtoTidyMergeRunner = (prompt: string) => Promise<{ answer: unknown; model: string }>;

export type CtoTidyOutcome =
  | { tidied: true; payload: CtoLearnedPayload; summary: CtoTidySummary; note?: string }
  | { tidied: false; note: string };

type TidyState = { personTurns: number; lastTidyAt: string | null };

/** Finished open work older than this is cleared by a tidy (it is out of the injected list soon anyway). */
const TIDY_DONE_WORK_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** A write that needed the archive to keep a note, when the archive write failed. */
export const NOT_ARCHIVED_ERROR = "Couldn't save to the archive, so the notes did not change. Try again.";

/**
 * The scout memory's tidy (`ctoMemoryTidy.ts` plans it): the activity gate's
 * counter, the health read, and the tidy itself, which writes only when the
 * memory shrinks and archives every project note before it leaves. One tidy
 * runs at a time; a second caller gets the one in flight.
 */
export function createCtoMemoryTidier(deps: {
  ctoDir: string;
  learning: CtoLearningService;
  archive: CtoMemoryArchive | null;
  openWork: {
    planPruneFinished: (cutoffIso: string) => { before: string; after: string; cleared: number } | null;
    replaceOpenWorkText: (text: string | null) => void;
  };
  warn: (message: string, error: unknown) => void;
  info?: ((message: string, meta?: Record<string, unknown>) => void) | null;
  onChanged?: (() => void) | null;
}) {
  const { learning, archive } = deps;
  const statePath = path.join(deps.ctoDir, "tidy.json");

  const readState = (): TidyState => {
    try {
      const parsed = JSON.parse(readFileOrEmpty(statePath) || "{}") as Partial<TidyState>;
      return {
        personTurns: Number.isFinite(parsed.personTurns) ? Math.max(0, Math.floor(Number(parsed.personTurns))) : 0,
        lastTidyAt: typeof parsed.lastTidyAt === "string" ? parsed.lastTidyAt : null,
      };
    } catch (error) {
      deps.warn("cto_memory.tidy_state_read_failed", error);
      return { personTurns: 0, lastTidyAt: null };
    }
  };
  const writeState = (state: TidyState): void => {
    try {
      writeTextAtomic(statePath, `${JSON.stringify(state)}\n`);
    } catch (error) {
      deps.warn("cto_memory.tidy_state_write_failed", error);
    }
  };
  /** The gate starts over: a tidy ran, or found nothing it could do. */
  const resetTurns = (lastTidyAt?: string): void => {
    writeState({ personTurns: 0, lastTidyAt: lastTidyAt ?? readState().lastTidyAt });
  };

  const hotText = (): TidyAreaText => ({
    rules: learning.readLineArea("rules"),
    project_notes: learning.readLineArea("project_notes"),
    user_notes: learning.readLineArea("user_notes"),
  });
  /** Note heat, as text: a note repeated (used) while the model ran changes it. */
  const heatSignature = (): string => (archive?.available() ? JSON.stringify([...archive.noteHeat("project")]) : "");
  const removalUndone = (area: TidyLineArea, text: string): boolean => learning.undoneRefusal(area, "remove", text) != null;
  const writeUndone = (area: TidyLineArea, text: string): boolean => learning.undoneRefusal(area, "write", text) != null;

  const planNow = (before: TidyAreaText, now: number): TidyPlan => {
    const archiveAvailable = archive?.available() ?? false;
    return planDeterministicTidy({
      before,
      heat: archiveAvailable && archive ? archive.noteHeat("project") : new Map(),
      now,
      archiveAvailable,
      isProtected: removalUndone,
    });
  };

  /** How full the injected memory is and what a tidy without a model would take out now. No model runs. */
  const getHealth = (now = Date.now()): CtoMemoryHealth => {
    const state = readState();
    const before = hotText();
    let preview: CtoMemoryHealth["preview"] = { savedBytes: 0, items: 0, finishedWork: 0 };
    try {
      const plan = planNow(before, now);
      const work = deps.openWork.planPruneFinished(new Date(now - TIDY_DONE_WORK_AGE_MS).toISOString());
      preview = { savedBytes: plan.beforeBytes - plan.afterBytes, items: plan.removals.length, finishedWork: work?.cleared ?? 0 };
    } catch (error) {
      deps.warn("cto_memory.tidy_preview_failed", error);
    }
    return {
      hotBytes: tidyHotBytes(before),
      hotLimitBytes: tidyHotLimitBytes(),
      personTurnsSinceTidy: state.personTurns,
      lastTidyAt: state.lastTidyAt,
      preview,
    };
  };

  /**
   * A turn the person typed ended. Counts toward the automatic tidy, and says
   * whether it is due: enough of the person's own turns since the last tidy,
   * that long ago, and memory crowded. Never due on a quiet chat.
   */
  const noteTidyActivity = (now = Date.now()): boolean => {
    const state = readState();
    const next = { ...state, personTurns: state.personTurns + 1 };
    writeState(next);
    const text = hotText();
    return tidyAutoEligible({
      personTurnsSinceTidy: next.personTurns,
      lastTidyAt: next.lastTidyAt,
      hotBytes: tidyHotBytes(text),
      projectNotesBytes: utf8Bytes(text.project_notes),
      now,
    });
  };

  /**
   * The optional merge pass over the deterministic result. Used only when it
   * passes `acceptTidyMerge` (smaller, invents nothing, keeps what the person
   * undid); else a note says why. `runTidy` checks memory did not change meanwhile.
   */
  const runMerge = async (
    merge: CtoTidyMergeRunner,
    planned: TidyAreaText,
  ): Promise<{ next: TidyAreaText; mergedLines: number; model?: string; note?: string }> => {
    try {
      const { answer, model } = await merge(buildTidyMergePrompt(planned));
      const parsed = parseTidyMergeAnswer(answer);
      const verdict = parsed
        ? acceptTidyMerge(planned, parsed, { isProtected: removalUndone, isRefusedWrite: writeUndone })
        : { ok: false as const, reason: "its answer was not the JSON asked for" };
      if (!verdict.ok) return { next: planned, mergedLines: 0, note: `The merge pass was left out: ${verdict.reason}.` };
      let mergedLines = 0;
      for (const area of ["rules", "project_notes"] as const) {
        const kept = new Set(parseNoteLines(verdict.next[area]));
        mergedLines += parseNoteLines(planned[area]).filter((line) => !kept.has(line)).length;
      }
      return { next: { ...planned, ...verdict.next }, mergedLines, model };
    } catch (error) {
      deps.warn("cto_memory.tidy_merge_failed", error);
      return { next: planned, mergedLines: 0, note: "The merge pass couldn't run, so only duplicates and stale notes were tidied." };
    }
  };

  const runTidy = async (input: {
    trigger: CtoTidyTrigger;
    sessionId?: string | null;
    merge?: CtoTidyMergeRunner | null;
    now?: number;
  }): Promise<CtoTidyOutcome> => {
    const now = input.now ?? Date.now();
    const before = hotText();
    const heatBefore = input.merge ? heatSignature() : "";
    const plan = planNow(before, now);
    const merged = input.merge
      ? await runMerge(input.merge, plan.next)
      : { next: plan.next, mergedLines: 0 } as { next: TidyAreaText; mergedLines: number; model?: string; note?: string };
    if (input.merge && (TIDY_AREAS.some((area) => hotText()[area] !== before[area]) || heatSignature() !== heatBefore)) {
      // The model can take a minute: a note or rule written (or a note used)
      // meanwhile must not lose to a plan made before it. Plan again on what is there now.
      const again = await runTidy({ ...input, merge: null });
      const left = "The merge pass was left out: memory changed while it ran.";
      return { ...again, note: again.note ? `${left} ${again.note}` : left } as CtoTidyOutcome;
    }
    const { model, note: mergeNote } = merged;
    // An area whose lines are all the same (a merge that only dropped a
    // heading or blank line) is not rewritten: no line changed, so no Undo row.
    const next: TidyAreaText = { ...merged.next };
    for (const area of TIDY_AREAS) {
      if (next[area] !== before[area] && diffLineItems(area, before[area], next[area]).length === 0) next[area] = before[area];
    }
    // From here on nothing awaits, so the files read above are the files written over.
    const violation = subtractiveViolation(before, next);
    if (violation) {
      deps.warn("cto_memory.tidy_refused", new Error(violation));
      return { tidied: false, note: "Nothing changed: the tidy would have made memory bigger." };
    }
    const work = deps.openWork.planPruneFinished(new Date(now - TIDY_DONE_WORK_AGE_MS).toISOString());
    const beforeBytes = tidyHotBytes(before);
    const afterBytes = tidyHotBytes(next);
    if (afterBytes >= beforeBytes && !work) {
      resetTurns();
      return { tidied: false, note: mergeNote ?? "Memory is already tidy: no duplicates, stale notes or finished work to clear." };
    }

    // Every project note that leaves goes to the archive first, in one transaction.
    const leavingNotes = new Set(parseNoteLines(before.project_notes));
    for (const line of parseNoteLines(next.project_notes)) leavingNotes.delete(line);
    const reasons = new Map(plan.archive.map((entry) => [entry.text, entry.reason]));
    if (leavingNotes.size) {
      const records = [...leavingNotes].map((text): CtoArchiveRecord => ({ kind: "note", scope: "project", text, reason: reasons.get(text) ?? "tidied" }));
      if (!archive?.available() || archive.addMany(records) == null) {
        resetTurns();
        return { tidied: false, note: NOT_ARCHIVED_ERROR };
      }
    }

    const changes: Array<Omit<CtoLearnedChange, "id">> = [];
    const beforeFiles: Partial<TidyAreaText> = {};
    const afterFiles: Partial<TidyAreaText> = {};
    for (const area of TIDY_AREAS) {
      if (next[area] === before[area]) continue;
      // Removals and merges. A rewrite too different to pair with its old line
      // shows as a removal plus an addition: both are kept, so Undo takes the
      // new line out as well as putting the old one back.
      changes.push(...diffLineItems(area, before[area], next[area]));
      beforeFiles[area] = before[area];
      afterFiles[area] = next[area];
    }

    const summary: CtoTidySummary = {
      trigger: input.trigger,
      beforeBytes,
      afterBytes,
      merged: plan.removals.filter((removal) => removal.why === "duplicate").length + merged.mergedLines,
      // Folded duplicates and merged lines reach the archive too, but they are
      // counted in `merged`: `archived` is the notes that left for being unused.
      archived: [...leavingNotes].filter((text) => reasons.get(text) === "cold").length,
      clearedWork: work?.cleared ?? 0,
      ...(model ? { model } : {}),
    };
    // Several files change: if one write (or the Undo record) fails, put back
    // the ones already written, so no tidy lands without its Undo.
    const written: TidyLineArea[] = [];
    let payload: CtoLearnedPayload | null;
    try {
      for (const area of Object.keys(afterFiles) as TidyLineArea[]) {
        learning.writeLineArea(area, next[area]);
        written.push(area);
      }
      if (work) deps.openWork.replaceOpenWorkText(work.after);
      payload = learning.recordTidy({
        sessionId: input.sessionId ?? null,
        before: beforeFiles,
        after: afterFiles,
        changes,
        summary,
        openWork: work ? { before: work.before, after: work.after } : null,
      });
    } catch (error) {
      deps.warn("cto_memory.tidy_write_failed", error);
      let restored = true;
      for (const area of written) {
        try {
          learning.writeLineArea(area, before[area]);
        } catch (restoreError) {
          restored = false;
          deps.warn("cto_memory.tidy_restore_failed", restoreError);
        }
      }
      if (work) {
        try {
          deps.openWork.replaceOpenWorkText(work.before);
        } catch (restoreError) {
          restored = false;
          deps.warn("cto_memory.tidy_restore_failed", restoreError);
        }
      }
      // Pin only the notes that are back in the file: one the rollback could
      // not put back stays findable in the archive.
      if (leavingNotes.size) {
        let present: string[] = [];
        try {
          present = parseNoteLines(learning.readLineArea("project_notes"));
        } catch (readError) {
          deps.warn("cto_memory.tidy_restore_failed", readError);
        }
        archive?.markPinnedMatching(new Set(present.map(ctoNoteKey)));
      }
      return {
        tidied: false,
        note: restored
          ? "Couldn't save the tidy, so memory is as it was. Try again."
          : "Couldn't save the tidy or fully put memory back. Anything missing is in the memory archive.",
      };
    }
    resetTurns(new Date(now).toISOString());
    deps.onChanged?.();
    deps.info?.("cto_memory.tidied", {
      trigger: input.trigger,
      beforeBytes,
      afterBytes,
      archived: summary.archived,
      merged: summary.merged,
      clearedWork: summary.clearedWork,
      model: model ?? null,
    });
    if (!payload) return { tidied: false, note: "Nothing changed." };
    return { tidied: true, payload, summary, ...(mergeNote ? { note: mergeNote } : {}) };
  };

  let inFlight: Promise<CtoTidyOutcome> | null = null;
  /**
   * Tidy the injected memory. The deterministic pass always runs (no model);
   * `merge`, when given, runs one bounded small-model pass (`runMerge`).
   * Writes nothing unless the total shrinks. Saved as one "Tidied memory" row
   * with Undo all.
   */
  const tidy = (input: Parameters<typeof runTidy>[0]): Promise<CtoTidyOutcome> => {
    if (inFlight) return inFlight;
    const running = runTidy(input).finally(() => {
      if (inFlight === running) inFlight = null;
    });
    inFlight = running;
    return running;
  };

  return { tidy, getHealth, noteTidyActivity };
}
