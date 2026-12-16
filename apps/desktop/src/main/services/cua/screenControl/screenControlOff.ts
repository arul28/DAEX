import fs from "node:fs";
import { isBotId, type BotId } from "../../../../shared/types/bots";
import type { Logger } from "../../logging/logger";
import { writeTextAtomic } from "../../shared/utils";
import type { ScreenControlDeps } from "./screenControl";

/** The Scouts turned off; or, once the list was lost, every Scout but these. */
type Saved = { off: Set<BotId> } | { allBut: Set<BotId> };

/**
 * Keeps which Scouts the person turned off on this computer, over a restart.
 * One file in DAEX's own folder of this computer, not the project database:
 * that one syncs, and another computer must not turn a Scout on again here.
 *
 * A file that cannot be read turns every Scout off, and the file then says so:
 * a Scout goes on again only when the person picks a mode for it.
 */
export function createScreenControlOffFile(file: string, logger: Pick<Logger, "warn">): NonNullable<ScreenControlDeps["saved"]> {
  let known: Saved | null = null;
  /** Changes that the file did not take. The next change saves them too. */
  const unsaved = new Map<BotId, boolean>();

  const read = (): Saved => {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { off?: unknown; allBut?: unknown } | null;
      if (Array.isArray(saved?.allBut)) return { allBut: new Set(saved.allBut.filter(isBotId)) };
      if (Array.isArray(saved?.off)) return { off: new Set(saved.off.filter(isBotId)) };
      throw new Error("not a list");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { off: new Set() };
      logger.warn("screen_control.off_unreadable", { error: String(error) });
      return { allBut: new Set() };
    }
  };

  return {
    isOff(botId) {
      known ??= read();
      return "off" in known ? known.off.has(botId) : !known.allBut.has(botId);
    },
    setOff(botId, next) {
      unsaved.set(botId, next);
      // Each project's runtime, and the Scouts' own, has a store on this one
      // file, so a change goes into what the file says now.
      known = read();
      const list = "off" in known ? known.off : known.allBut;
      for (const [id, off] of unsaved) {
        if (off === "off" in known) list.add(id);
        else list.delete(id);
      }
      try {
        writeTextAtomic(file, JSON.stringify("off" in known ? { off: [...list] } : { allBut: [...list] }));
        unsaved.clear();
        return true;
      } catch (error) {
        logger.warn("screen_control.off_not_saved", { error: String(error) });
        return false;
      }
    },
  };
}
