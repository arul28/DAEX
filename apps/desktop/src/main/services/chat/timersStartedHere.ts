import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BRAND } from "../../../shared/brand";
import type { ChatScheduledWorkRecord } from "./chatScheduledWorkScheduler";

/**
 * Which timers of a project's chats were set, or resumed, on this computer.
 *
 * The timers are in the project's database, so a project folder that is copied
 * to another computer brings them along, and both computers would run them. A
 * timer runs here only with a note; one without waits for Resume. The notes
 * are in the project's folder in DAEX's own home (`projectHome.ts`):
 *
 *   <DAEX home>/project-data/<key>/timers/
 *     <hash>         this timer runs here (`noteName`)
 *     <hash>.told    the agent of its chat knows that it waits
 *     complete       every timer of this computer has its note. Without it, this
 *                    computer had the project before there were notes: the
 *                    timers that are there get one at the next start
 *
 * One empty file each, so two processes of DAEX never write over each other.
 * A copy of the project on the same computer gets a copy of the notes.
 */
export type TimersStartedHere = {
  /** The timers that have no note, so they wait for Resume. Called once, with the stored timers that are not over. */
  withoutNote(timers: readonly ChatScheduledWorkRecord[]): ChatScheduledWorkRecord[];
  /** This timer runs here from now on. */
  note(timer: ChatScheduledWorkRecord): void;
  /** Those of `timers` that their agent does not know of yet. It counts as told from now on. */
  tell(timers: readonly ChatScheduledWorkRecord[]): ChatScheduledWorkRecord[];
};

type Logger = {
  info(event: string, data: Record<string, unknown>): void;
  warn(event: string, data: Record<string, unknown>): void;
};

const NOTES_DIR = "timers";
const COMPLETE = "complete";
const TOLD = ".told";
/** A note goes when its timer is over. Another process may have set a timer just now, so not a new one. */
const UNUSED_NOTE_KEPT_MS = 24 * 60 * 60_000;

/** In a project's folder in DAEX's home: `openProjectHome` makes it for a project that is new on this computer. */
export const TIMER_NOTES_COMPLETE_FILE = `${NOTES_DIR}/${COMPLETE}`;

export const MADE_ELSEWHERE_OUTCOME_SUMMARY = "Made on another computer. Resume to run it here.";

/** Told once to the agent of a chat, ahead of its next turn. */
export function timersMadeElsewhereNote(count: number): string {
  const [timers, them] = count === 1 ? ["A timer of this chat was", "it"] : [`${count} timers of this chat were`, "them"];
  return `${timers} made on another computer, so ${BRAND.NAME} paused ${them} on this one. `
    + `The person starts ${them} here with Resume in this chat. Do not resume ${them} or set ${them} again on your own.`;
}

/** What a timer does and for which chat. Not its time: a cron moves on with each run. */
function noteName(timer: ChatScheduledWorkRecord): string {
  const does = JSON.stringify([timer.id, timer.sessionId, timer.prompt, timer.check?.trim() ? timer.check : null]);
  return createHash("sha256").update(does).digest("hex").slice(0, 32);
}

export function createTimersStartedHere(projectHome: string, logger: Logger): TimersStartedHere {
  const dir = path.join(projectHome, NOTES_DIR);
  const known = new Set<string>();

  const write = (name: string): boolean => {
    if (known.has(name)) return true;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, name), "", { mode: 0o600 });
      known.add(name);
      return true;
    } catch (error) {
      // The timer runs until the next start, and waits for Resume then.
      logger.warn("agent_chat.timer_note_failed", { code: (error as NodeJS.ErrnoException).code ?? null });
      return false;
    }
  };

  const remove = (name: string, unusedFor = 0): void => {
    const file = path.join(dir, name);
    try {
      if (unusedFor > 0 && Date.now() - fs.statSync(file).mtimeMs < unusedFor) return;
      fs.rmSync(file, { force: true });
      known.delete(name);
    } catch (error) {
      // The next start tries again.
      logger.warn("agent_chat.timer_note_not_removed", { code: (error as NodeJS.ErrnoException).code ?? null });
    }
  };

  return {
    withoutNote(timers) {
      let unreadable = false;
      try {
        for (const name of fs.readdirSync(dir)) known.add(name);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        unreadable = code !== "ENOENT";
        if (unreadable) logger.warn("agent_chat.timer_notes_unreadable", { code: code ?? null });
      }
      const takeExisting = !unreadable && !known.has(COMPLETE);
      // Last, when every note is there: after a stop halfway, the next start takes the rest.
      if (takeExisting && timers.map((timer) => write(noteName(timer))).every(Boolean)) write(COMPLETE);
      const waiting = takeExisting ? [] : timers.filter((timer) => !known.has(noteName(timer)));
      if (timers.length > 0) {
        logger.info("agent_chat.timers_loaded", { timers: timers.length, taken: takeExisting, waiting: waiting.length });
        const used = new Set([COMPLETE, ...timers.map(noteName)]);
        for (const name of [...known]) if (!used.has(name.replace(TOLD, ""))) remove(name, UNUSED_NOTE_KEPT_MS);
      }
      return waiting;
    },
    note(timer) {
      write(noteName(timer));
    },
    tell(timers) {
      const news = timers.filter((timer) => !known.has(`${noteName(timer)}${TOLD}`));
      for (const timer of news) write(`${noteName(timer)}${TOLD}`);
      return news;
    },
  };
}
